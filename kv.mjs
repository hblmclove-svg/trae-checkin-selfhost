// kv.mjs — 用单个 JSON 文件实现 worker.js 需要的那几个 KV 接口
//
// worker.js 只用到：get(key) / put(key, string, {expirationTtl}) / delete(key) / list({prefix})
// 所以这里不需要 Redis/SQLite，一个进程独占的 JSON 文件 + 原子写入就够（数据量只有几个账号和会话）。
// 写入是串行排队 + 先写临时文件再 rename，避免写一半掉电把文件写坏。

import { promises as fs } from 'node:fs';
import path from 'node:path';

const now = () => Date.now();

/** 与 Cloudflare KV 同名接口的最小实现（仅单进程使用） */
export class FileKV {
  constructor(file) {
    this.file = file;
    this.data = Object.create(null); // key -> { v: string, e?: number(毫秒时间戳) }
    this.queue = Promise.resolve();  // 写盘串行队列
  }

  async init() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, rec] of Object.entries(parsed)) {
          if (rec && typeof rec === 'object' && typeof rec.v === 'string') this.data[k] = rec;
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new Error(`读取数据文件失败 ${this.file}：${err.message}`);
      }
    }
    // 启动时顺手清掉已过期的键
    let dropped = 0;
    for (const k of Object.keys(this.data)) {
      if (this._expired(this.data[k])) {
        delete this.data[k];
        dropped++;
      }
    }
    if (dropped) await this._persist();
    return this;
  }

  _expired(rec) {
    return Boolean(rec && rec.e && rec.e <= now());
  }

  /** 写盘：排队 + 临时文件 + rename（原子替换） */
  _persist() {
    this.queue = this.queue.then(() => this._writeNow(), () => this._writeNow());
    return this.queue;
  }

  _schedulePersist() {
    // 后台清理过期键时用，不阻塞调用方；失败只吞掉（下次写入会再落一次全量快照）
    this._persist().catch(() => {});
  }

  async _writeNow() {
    const json = JSON.stringify(this.data);
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, json, 'utf8');
    await fs.rename(tmp, this.file);
  }

  async get(key, opts) {
    const rec = this.data[key];
    if (!rec) return null;
    if (this._expired(rec)) {
      delete this.data[key];
      this._schedulePersist();
      return null;
    }
    if (opts && opts.type === 'json') {
      try {
        return JSON.parse(rec.v);
      } catch {
        return null;
      }
    }
    if (opts && opts.type === 'arrayBuffer') {
      const buf = Buffer.from(rec.v, 'utf8');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
    return rec.v;
  }

  async put(key, value, opts = {}) {
    let v;
    if (typeof value === 'string') v = value;
    else if (value instanceof ArrayBuffer) v = Buffer.from(value).toString('utf8');
    else if (ArrayBuffer.isView(value)) v = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
    else v = JSON.stringify(value);

    const rec = { v };
    const ttl = Number(opts.expirationTtl);
    const abs = Number(opts.expiration);
    if (Number.isFinite(ttl) && ttl > 0) rec.e = now() + ttl * 1000;
    else if (Number.isFinite(abs) && abs > 0) rec.e = abs * 1000;

    this.data[key] = rec;
    await this._persist();
  }

  async delete(key) {
    delete this.data[key];
    await this._persist();
  }

  async list(opts = {}) {
    const prefix = opts.prefix ? String(opts.prefix) : '';
    const limit = Math.min(Math.max(Number(opts.limit) || 1000, 1), 1000);
    const keys = [];
    for (const name of Object.keys(this.data).sort()) {
      if (!name.startsWith(prefix)) continue;
      const rec = this.data[name];
      if (this._expired(rec)) {
        delete this.data[name];
        this._schedulePersist();
        continue;
      }
      const item = { name };
      if (rec.e) item.expiration = Math.floor(rec.e / 1000);
      keys.push(item);
      if (keys.length >= limit) break;
    }
    // worker.js 只用前缀列出全部键，不分页；这里也一次给全
    return { keys, list_complete: true, cursor: '' };
  }

  /** 等待所有排队中的写盘完成 */
  async flush() {
    await this.queue;
  }
}
