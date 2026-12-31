// server.mjs — 把原版 worker.js 跑在自己的 Node 20+ 服务器上
//
// 设计原则：worker.js 一行不改（上游更新时直接替换该文件即可）。
// 这层只补 4 样 Cloudflare 免费给、而 Node 没有的东西：
//   1. KV 存储        → kv.mjs（JSON 文件 + TTL）
//   2. 监听端口       → 本文件（node:http，把 Node 请求转成标准 Request/Response）
//   3. 环境变量       → process.env / .env
//   4. Cron Trigger   → scheduler.mjs（进程内定时器，到点调 /cron；也可改用系统 crontab）

import http from 'node:http';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import worker from './worker.js';
import { FileKV } from './kv.mjs';
import { createScheduler, normalizeSlots } from './scheduler.mjs';

// ---------------------------------------------------------------- .env 读取
// 裸机直接 `node server.mjs` 时自动读同目录的 .env（与 Docker 的 env_file 行为一致）。
// 已经存在于真实环境里的变量优先（systemd EnvironmentFile / docker compose 不会被覆盖）。

const HERE = path.dirname(fileURLToPath(import.meta.url));

function loadDotEnv(file) {
  let text;
  try {
    text = fsSync.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (!(m[1] in process.env)) process.env[m[1]] = value;
  }
}

loadDotEnv(process.env.ENV_FILE || path.join(HERE, '.env'));

// ---------------------------------------------------------------- 配置

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
// 默认数据目录固定在「程序所在目录/data」而不是当前工作目录，
// 这样 systemd、procd、NAS 任务计划等从任意 cwd 启动都写到同一个地方。
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(HERE, 'data'));
const DATA_FILE = process.env.DATA_FILE ? path.resolve(process.env.DATA_FILE) : path.join(DATA_DIR, 'kv.json');
const SCHEDULE_TZ = process.env.SCHEDULE_TZ || 'Asia/Shanghai';
const SCHEDULE_TIMES = process.env.SCHEDULE_TIMES ?? '08:10,10:20';
const LOG_REQUESTS = process.env.LOG_REQUESTS === '1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

// ---------------------------------------------------------------- 日志

const timeFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: SCHEDULE_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function ts() {
  const p = Object.fromEntries(timeFmt.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

function log(...args) {
  console.log(`[${ts()}]`, ...args);
}

function die(msg) {
  console.error(`\n[配置错误] ${msg}\n`);
  process.exit(1);
}

// ---------------------------------------------------------------- 环境变量校验

const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || '').trim();
const MASTER_KEY = String(process.env.MASTER_KEY || '').trim();
const CRON_SECRET = String(process.env.CRON_SECRET || '').trim();

if (!ADMIN_TOKEN) {
  die('缺少 ADMIN_TOKEN（控制台登录密码）。可运行 ./gen-env.sh 生成 .env，或手动配到环境变量里。');
}
if (!MASTER_KEY) {
  die('缺少 MASTER_KEY（32 字节随机数的 base64，44 字符、= 结尾）。可运行 ./gen-env.sh 生成。');
}
if (Buffer.from(MASTER_KEY, 'base64').length !== 32) {
  die('MASTER_KEY 解码后不是 32 字节。请重新生成：openssl rand -base64 32（结果应为 44 字符且以 = 结尾）。');
}

let slots = [];
try {
  slots = normalizeSlots(SCHEDULE_TIMES);
} catch (err) {
  die(err.message);
}

// ---------------------------------------------------------------- 组装 env 与存储

const kv = await new FileKV(DATA_FILE).init();

const env = {
  KV: kv,
  MASTER_KEY,
  ADMIN_TOKEN,
  CRON_SECRET: CRON_SECRET || undefined,
  // Qoder 设备指纹（可选）：从本机 Qoder 客户端 / qodercli 的 runtime-info 里取，不配也能用
  QODER_MACHINE_TOKEN: process.env.QODER_MACHINE_TOKEN || undefined,
  QODER_MACHINE_CODE: process.env.QODER_MACHINE_CODE || undefined,
  QODER_MACHINE_TYPE: process.env.QODER_MACHINE_TYPE || undefined,
};

// ---------------------------------------------------------------- 定时签到（走 /cron，和外部定时器同一入口）

function summarize(data) {
  const parts = [];
  for (const key of ['trae', 'wb', 'qoder']) {
    const x = data && data[key];
    if (!x || typeof x !== 'object') continue;
    if (x.error) {
      parts.push(`${key} 出错(${x.error})`);
      continue;
    }
    const list = Array.isArray(x.results) ? x.results : [];
    const total = x.accounts ?? x.count ?? list.length;
    const failed =
      typeof x.failed === 'number'
        ? x.failed
        : list.filter((r) => r && /fail|失败|invalid|失效/i.test(String(r.state ?? r.status ?? ''))).length;
    parts.push(`${key} ${total} 个账号${failed ? `（异常 ${failed}）` : ''}`);
  }
  return parts.join('；') || '没有账号或没有返回数据';
}

async function triggerCron(reason) {
  const req = new Request('http://127.0.0.1/cron', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': CRON_SECRET || ADMIN_TOKEN },
    body: '{}',
  });
  const res = await worker.fetch(req, env, { waitUntil() {} });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    log(`签到失败（${reason}）：HTTP ${res.status} ${String(data.error || text).slice(0, 200)}`);
    throw new Error(`HTTP ${res.status}`);
  }
  // 留一份最近一次结果，方便事后在服务器上看
  try {
    await fs.writeFile(
      path.join(DATA_DIR, 'last-cron.json'),
      JSON.stringify({ ranAt: new Date().toISOString(), reason, ...data }, null, 2),
      'utf8',
    );
  } catch {
    /* 写不了就算了，不影响签到 */
  }
  const extra = data.notifyError ? `；通知发送失败：${JSON.stringify(data.notifyError)}` : '';
  log(`签到完成（${reason}）：${summarize(data)}${extra}`);
  return data;
}

const scheduler = createScheduler({
  slots,
  timeZone: SCHEDULE_TZ,
  kv,
  trigger: (hhmm) => triggerCron(`定时 ${hhmm} (${SCHEDULE_TZ})`),
  log,
});

// ---------------------------------------------------------------- HTTP 服务

const HOP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'expect',
  'content-length',
]);

async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('请求体过大'), { statusCode: 413 });
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  try {
    const host = req.headers.host || `127.0.0.1:${PORT}`;
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
    const url = new URL(req.url || '/', `${proto}://${host}`);

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_HEADERS.has(k.toLowerCase())) continue;
      headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
    }

    const body = await readBody(req);
    const request = new Request(url, {
      method: req.method,
      headers,
      body: body && body.length ? body : undefined,
    });

    // worker.js 里的 ctx.waitUntil 只在 scheduled 路径用，且都是立即 await 的 promise；
    // HTTP 路径传个占位即可。
    const ctx = {
      waitUntil(p) {
        Promise.resolve(p).catch((err) => log('waitUntil 任务出错：', err && err.message ? err.message : err));
      },
    };

    const response = await worker.fetch(request, env, ctx);
    const buf = Buffer.from(await response.arrayBuffer());
    const outHeaders = {};
    response.headers.forEach((v, k) => {
      outHeaders[k] = v;
    });
    res.writeHead(response.status, outHeaders);
    res.end(req.method === 'HEAD' ? undefined : buf);

    if (LOG_REQUESTS || response.status >= 500) {
      log(`${req.method} ${url.pathname} → ${response.status} (${Date.now() - started}ms)`);
    }
  } catch (err) {
    if (!res.headersSent) {
      const code = err && err.statusCode ? err.statusCode : 500;
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: code === 413 ? '请求体过大' : '内部错误' }));
    } else {
      res.end();
    }
    if (!err || err.statusCode !== 413) log('请求处理出错：', err && err.stack ? err.stack : err);
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') die(`端口 ${PORT} 已被占用，换个 PORT 或停掉占用的进程。`);
  if (err.code === 'EACCES') die(`没有权限监听 ${HOST}:${PORT}（1024 以下端口需要 root，建议用反代）。`);
  die(`HTTP 服务启动失败：${err.message}`);
});

server.listen(PORT, HOST, () => {
  log(`签到服务已启动：http://${HOST}:${PORT}`);
  log(`数据文件：${DATA_FILE}`);
  log(`控制台登录密码：ADMIN_TOKEN（${ADMIN_TOKEN.length} 位）`);
  if (slots.length) {
    scheduler.start(15000);
    log(`内置定时（${SCHEDULE_TZ}）：${slots.join('、')}`);
  } else {
    log('内置定时已关闭（SCHEDULE_TIMES 为空），请用外部 crontab 定时调 POST /cron');
  }
});

// ---------------------------------------------------------------- 退出

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  log(`收到 ${sig}，正在退出…`);
  scheduler.stop();
  server.close();
  server.closeAllConnections?.();
  try {
    await kv.flush();
  } catch {
    /* ignore */
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
