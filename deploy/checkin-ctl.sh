#!/usr/bin/env sh
# checkin-ctl.sh — 不用 Docker / 不用 systemd 的启停脚本（适用于群晖、威联通、飞牛、软路由、任意 Linux）
#
# 用法：deploy/checkin-ctl.sh start|stop|restart|status|log
# 环境变量：NODE_BIN 指定 node 路径（默认用 PATH 里的 node）
#
# 开机自启：把 `sh /你的路径/trae-checkin/deploy/checkin-ctl.sh start` 加到
#   - 群晖 DSM：控制面板 → 任务计划 → 新增 → 触发的任务 → 开机 → 用户定义的脚本
#   - 威联通 QTS：control panel → 任务计划 / autorun.sh
#   - 任意 Linux：crontab -e 加一行  @reboot sh /你的路径/trae-checkin/deploy/checkin-ctl.sh start

set -u

APP_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PID_FILE="$APP_DIR/data/checkin.pid"
LOG_FILE="$APP_DIR/data/server.log"
NODE="${NODE_BIN:-node}"

if [ ! -f "$APP_DIR/.env" ]; then
  echo "找不到 $APP_DIR/.env，先在项目目录运行 ./gen-env.sh 生成。" >&2
  exit 1
fi

if ! command -v "$NODE" >/dev/null 2>&1; then
  echo "找不到 node（${NODE}）。请安装 Node.js 20+，或用 NODE_BIN=/path/to/node 指定。" >&2
  exit 1
fi

node_major() {
  "$NODE" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0
}

is_running() {
  [ -f "$PID_FILE" ] || return 1
  pid=$(cat "$PID_FILE" 2>/dev/null || true)
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null
}

do_start() {
  if is_running; then
    echo "已在运行（PID $(cat "$PID_FILE")）"
    return 0
  fi
  major=$(node_major)
  if [ "${major:-0}" -lt 20 ]; then
    echo "需要 Node.js 20+，当前是 $("$NODE" -v 2>/dev/null || echo 未知)。" >&2
    exit 1
  fi
  mkdir -p "$APP_DIR/data"
  rm -f "$PID_FILE"
  cd "$APP_DIR" || exit 1
  # nohup 让进程脱离终端；输出全部追加到 data/server.log
  nohup "$NODE" "$APP_DIR/server.mjs" >> "$LOG_FILE" 2>&1 &
  echo $! > "$PID_FILE"
  sleep 1
  if is_running; then
    echo "已启动（PID $(cat "$PID_FILE")），日志：$LOG_FILE"
    tail -n 3 "$LOG_FILE"
  else
    echo "启动失败，最近的日志：" >&2
    tail -n 20 "$LOG_FILE" >&2
    rm -f "$PID_FILE"
    exit 1
  fi
}

do_stop() {
  if ! is_running; then
    echo "没有在运行"
    rm -f "$PID_FILE"
    return 0
  fi
  pid=$(cat "$PID_FILE")
  kill "$pid" 2>/dev/null || true
  i=0
  while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 10 ]; do
    sleep 1
    i=$((i + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
  echo "已停止（PID ${pid}）"
}

do_status() {
  if is_running; then
    echo "运行中（PID $(cat "$PID_FILE")）"
  else
    echo "未运行"
    exit 3
  fi
}

do_log() {
  [ -f "$LOG_FILE" ] || { echo "还没有日志：$LOG_FILE"; exit 1; }
  tail -n 50 -f "$LOG_FILE"
}

case "${1:-}" in
  start) do_start ;;
  stop) do_stop ;;
  restart) do_stop; do_start ;;
  status) do_status ;;
  log) do_log ;;
  *) echo "用法：$0 start|stop|restart|status|log" >&2; exit 2 ;;
esac
