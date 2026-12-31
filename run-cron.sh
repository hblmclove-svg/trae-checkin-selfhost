#!/bin/sh
# 定时触发一轮签到（供 crontab 调用）
# 说明：读取同目录 .env 里的 PORT / CRON_SECRET，向本机 /cron 发 POST（即 runAll，含汇总通知）。
# 用法：/opt/trae-checkin/run-cron.sh
set -u

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if [ -f "$DIR/.env" ]; then
  set -a
  . "$DIR/.env"
  set +a
fi

PORT=${PORT:-8787}
CRON_SECRET=${CRON_SECRET:-}
LOG="$DIR/data/cron.log"

if [ -z "$CRON_SECRET" ]; then
  echo "$(date '+%F %T') CRON_SECRET 为空，请检查 $DIR/.env" >>"$LOG"
  exit 1
fi

mkdir -p "$DIR/data"
TS=$(date '+%F %T')
RESP=$(curl -sS -m 900 -X POST "http://127.0.0.1:$PORT/cron" \
  -H "X-Cron-Secret: $CRON_SECRET" \
  -w ' |HTTP:%{http_code}' 2>&1 | tr '\n' ' ' | cut -c1-500)
echo "[$TS] $RESP" >>"$LOG"

# 日志只留最近 500 行
if [ "$(wc -l <"$LOG")" -gt 500 ]; then
  tail -n 500 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi
