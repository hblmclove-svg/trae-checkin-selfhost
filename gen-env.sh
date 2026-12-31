#!/usr/bin/env sh
# 生成 .env：随机 ADMIN_TOKEN / CRON_SECRET / MASTER_KEY
# 用法：./gen-env.sh        （.env 已存在时不会覆盖）
set -eu
cd "$(dirname "$0")"

if [ -f .env ]; then
  echo ".env 已存在，未覆盖。要重新生成请先备份并删除它。" >&2
  exit 1
fi

rand_b64_32() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 32 | tr -d '\n'
  else
    node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))"
  fi
}

rand_hex_24() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24 | tr -d '\n'
  else
    node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))"
  fi
}

MASTER_KEY_VALUE="$(rand_b64_32)"
if [ "${#MASTER_KEY_VALUE}" -ne 44 ]; then
  echo "生成 MASTER_KEY 失败（长度 ${#MASTER_KEY_VALUE}，应为 44）" >&2
  exit 1
fi

cat > .env <<EOF
# 由 gen-env.sh 生成于 $(date '+%Y-%m-%d %H:%M:%S')

# 控制台登录密码
ADMIN_TOKEN=$(rand_hex_24)
# /cron 独立定时口令（留空则回退用 ADMIN_TOKEN）
CRON_SECRET=$(rand_hex_24)
# 数据加密主密钥：丢了 = 已托管令牌全部解不开，只能重新扫码。请单独备份到密码管理器！
MASTER_KEY=${MASTER_KEY_VALUE}
EOF

chmod 600 .env
echo "已生成 .env（权限 600）："
echo "  ADMIN_TOKEN  控制台登录密码"
echo "  CRON_SECRET  /cron 定时口令"
echo "  MASTER_KEY   数据加密主密钥（请另行备份！）"
