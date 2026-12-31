// scheduler.mjs — 进程内的轻量定时器
//
// 作用等同 Cloudflare 的 Cron Trigger：到点(默认北京时间 08:10、10:20)触发一次 /cron。
// 之所以不直接把时间写死，是为了可测试：now() 和 trigger() 都可以注入。
// 同一天同一时刻只触发一次：触发前先在 KV 写一个标记，重启进程也不会重复跑。

/** "08:10, 10:20" 或 ['08:10','10:20'] → ['08:10','10:20']（去重、排序、校验） */
export function normalizeSlots(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(',');
  const out = [];
  for (const item of raw) {
    const s = String(item).trim();
    if (!s) continue;
    const m = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (!m) throw new Error(`SCHEDULE_TIMES 里的时间格式不对：「${s}」，应形如 08:10,10:20`);
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 23 || min > 59) throw new Error(`SCHEDULE_TIMES 里的时间不存在：「${s}」`);
    out.push(`${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`);
  }
  return [...new Set(out)].sort();
}

export function createScheduler({ slots, timeZone = 'Asia/Shanghai', kv, trigger, now = () => new Date(), log = () => {} }) {
  const times = normalizeSlots(slots);
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

  let busy = false;
  let timer = null;

  async function tick() {
    if (!times.length || busy) return;
    const parts = Object.fromEntries(fmt.formatToParts(now()).map((p) => [p.type, p.value]));
    const hhmm = `${parts.hour}:${parts.minute}`;
    if (!times.includes(hhmm)) return;

    const day = `${parts.year}-${parts.month}-${parts.day}`;
    const markKey = `sys:sched:${hhmm}`;
    busy = true;
    try {
      if ((await kv.get(markKey)) === day) return; // 今天这一轮已经跑过
      await kv.put(markKey, day, { expirationTtl: 2 * 24 * 3600 });
      try {
        await trigger(hhmm);
      } catch (err) {
        // 这一轮抛异常（比如触发时出错）→ 撤掉标记，接下来的 tick 在同一分钟内还能重试
        await kv.delete(markKey).catch(() => {});
        log(`定时 ${hhmm} 触发异常：${err && err.message ? err.message : err}`);
      }
    } finally {
      busy = false;
    }
  }

  function start(intervalMs = 15000) {
    if (!times.length) return null;
    if (timer) return timer;
    tick().catch((err) => log(`定时检查出错：${err && err.message ? err.message : err}`));
    timer = setInterval(() => {
      tick().catch((err) => log(`定时检查出错：${err && err.message ? err.message : err}`));
    }, intervalMs);
    return timer;
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { times, timeZone, tick, start, stop };
}
