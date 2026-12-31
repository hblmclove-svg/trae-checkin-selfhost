# Trae / WorkBuddy / Qoder 每日签到 · 自建服务器版

把上游 [`ggzhzc/workbuddy-trae-checkin`](https://github.com/ggzhzc/workbuddy-trae-checkin) 的 Cloudflare Worker 搬到自己的 VPS / NAS / 软路由上跑。

**`worker.js` 以上游原版为基础，只加了一处「WorkBuddy 猫猫旅行」补丁**（上游原版保留为 `worker.upstream.js`，改动见 `patches/wb-travel.patch`，不到 250 行）。上游更新时用新原版覆盖 `worker.upstream.js` 并重新应用补丁即可，适配层不用动。

## 它是怎么跑起来的

上游代码只用到 4 样 Cloudflare 免费提供、而普通 Node 进程没有的东西，本目录用三小段零依赖代码补齐：

| Cloudflare 依赖 | 本目录的替代 | 对应文件 |
| --- | --- | --- |
| KV 存储（`env.KV`：get / put+TTL / delete / list） | 单个 JSON 文件 + 串行原子写入（先写临时文件再 rename） | `kv.mjs` |
| 入口 `export default { fetch }`，没有监听端口 | `node:http` 起端口，把请求转成标准 `Request` 交给 `worker.fetch` | `server.mjs` |
| Secret 环境变量 | `.env` / 真实环境变量（真实环境变量优先） | `server.mjs` |
| Cron Trigger `scheduled` | 进程内定时器，到点调 `POST /cron`（和外部定时器同一入口） | `scheduler.mjs` |

登录、令牌续期、签到、通知、控制台页面全部走 `worker.js`（上游原版 + 猫猫旅行补丁）。

```
trae-checkin-selfhost/
├── worker.js              # 实际运行的 worker（上游原版 + 猫猫旅行补丁）
├── worker.upstream.js     # 上游原版（4821 行，SHA-256 fba82236…，仅作升级对照）
├── patches/
│   └── wb-travel.patch    # worker.upstream.js → worker.js 的 diff
├── server.mjs             # HTTP 服务 + 环境变量校验 + 定时接线
├── kv.mjs                 # 文件版 KV（TTL、前缀列出、原子写入）
├── scheduler.mjs          # 内置定时器（默认北京时间 08:10、10:20）
├── run-cron.sh            # 外部定时脚本：读 .env 里的 PORT/CRON_SECRET 调本机 /cron，写 data/cron.log
├── package.json           # {"type":"module"}，无任何依赖，不需要 npm install
├── .env.example           # 环境变量说明
├── gen-env.sh             # 一键生成 .env（随机三个口令/密钥）
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
└── deploy/
    ├── checkin-ctl.sh         # 无 Docker / 无 systemd 的启停脚本（start/stop/restart/status/log）
    ├── trae-checkin.init      # OpenWrt / iStoreOS 的 procd 开机自启脚本
    ├── trae-checkin.service   # systemd 单元
    └── Caddyfile              # HTTPS 反代示例
```

**环境要求**：Node.js ≥ 20（推荐 22 LTS）。**不需要 Docker、不需要数据库、不需要 npm install**；内存占用约 60 MB。Docker 只是可选部署方式之一。

---

## 一、先在本机试跑（1 分钟）

```bash
cd trae-checkin-selfhost
./gen-env.sh          # 生成 .env（含随机 ADMIN_TOKEN / CRON_SECRET / MASTER_KEY）
node server.mjs       # 自动读取同目录 .env
```

浏览器打开 <http://127.0.0.1:8787>，输入 `.env` 里的 `ADMIN_TOKEN` 登录。

> 请用 `http://127.0.0.1:8787` 访问（实际部署时可把 `127.0.0.1` 替换成自己的域名并配 HTTPS）：页面上的「复制」按钮依赖浏览器剪贴板 API，纯 `http://IP` 下不可用（签到功能本身不受影响）。

> `gen-env.sh` 只负责生成密钥，不会打印出来；`cat .env` 自己保存好，尤其是 `MASTER_KEY`。

---

## 二、正式部署（不需要 Docker）

只要机器能跑 Node.js ≥ 20 就能部署，不需要 Docker。按机器类型选一种：

### 情况 1：有 systemd 的 Linux（Debian / Ubuntu / CentOS / 飞牛 fnOS 等 VPS 或 NAS）

```bash
# 获取代码（二选一）：直接 git clone，或把当前目录拷过去
sudo git clone https://github.com/hblmclove-svg/trae-checkin-selfhost.git /opt/trae-checkin
# 或者：sudo mkdir -p /opt/trae-checkin && sudo cp -r . /opt/trae-checkin

cd /opt/trae-checkin
sudo ./gen-env.sh                     # 生成 .env（server.mjs 会自动读取它，无需另配环境变量）

# 把单元里的 node 路径换成实际路径（先确认 which node 有输出）
NODE_BIN=$(command -v node)
sudo sed -i "s#/usr/bin/node#${NODE_BIN}#" deploy/trae-checkin.service
sudo cp deploy/trae-checkin.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now trae-checkin
journalctl -u trae-checkin -f
```

- 日志、数据在 `/opt/trae-checkin/data/`；服务默认以 root 运行，`HOST=127.0.0.1`、`PORT=8787`。
- 判断有没有 systemd：`ps -p 1 -o comm=` 显示 `systemd` 即表示有。
- 可选加固：取消 unit 里 `User=` / `Group=` 的注释并 `sudo chown -R 该用户 /opt/trae-checkin`。
- 想用 `/etc/trae-checkin.env` 存密钥也行：`sudo cp .env /etc/trae-checkin.env`，unit 里的 `EnvironmentFile=-` 会自动读（真实环境变量优先于 `.env`）。

### 情况 2：没有 systemd 的 NAS（群晖 DSM / 威联通 QTS 等）或任意 Linux

用项目自带的 `deploy/checkin-ctl.sh`（纯 POSIX sh，不依赖 Docker / systemd）：

```bash
# 先像情况 1 那样把项目放到持久化路径（如 git clone https://github.com/hblmclove-svg/trae-checkin-selfhost.git /volume1/docker/trae-checkin）
cd /volume1/docker/trae-checkin     # 换成你的持久化路径
./gen-env.sh
sh deploy/checkin-ctl.sh start      # 启动；日志写到 data/server.log
sh deploy/checkin-ctl.sh status     # 运行中（PID xxx）
sh deploy/checkin-ctl.sh log        # tail -f 日志
sh deploy/checkin-ctl.sh restart
sh deploy/checkin-ctl.sh stop
```

- `node` 不在 PATH 里（NAS 的计划任务环境常见）：`NODE_BIN=/你的/node/路径 sh deploy/checkin-ctl.sh start`。
- 开机自启（三选一，把路径换成你的实际路径）：
  - **群晖 DSM**：控制面板 → 任务计划 → 新增 → 触发的任务 → 开机 → 用户定义的脚本：`sh /volume1/docker/trae-checkin/deploy/checkin-ctl.sh start`
  - **威联通 QTS**：在 `autorun.sh` 里加同样一行（或「任务计划 → 开机」）
  - **任意 Linux**：`crontab -e` 加一行 `@reboot sh /你的路径/trae-checkin/deploy/checkin-ctl.sh start`
- 只要进程在跑，内置定时器到点就会自动签到；不配开机自启就在每次重启后手动 `start` 一次。

### 情况 3：OpenWrt / iStoreOS 等软路由

用项目里的 procd 启动脚本 `deploy/trae-checkin.init`：

```sh
# 先改脚本开头两行：APP_DIR=项目目录  NODE_BIN=node 的实际路径（which node）
vi deploy/trae-checkin.init
cp deploy/trae-checkin.init /etc/init.d/trae-checkin
chmod +x /etc/init.d/trae-checkin
/etc/init.d/trae-checkin enable
/etc/init.d/trae-checkin start
logread -e trae-checkin     # 或看 项目目录/data/server.log
```

- **注意 Node 版本**：本项目要 Node ≥ 20；OpenWrt 软件源里的 node 可能低于 20，先 `node -v` 确认，不够就参考下面装官方包。
- 项目必须放在持久化存储（`/mnt/...`、`/opt`、`/root`），不要放 tmpfs。

### 服务器上还没有 Node？

官方静态包免 root、免包管理器，Linux x64 与 arm64 通用：

```bash
uname -m                     # x86_64 还是 aarch64
cd /tmp
# x86_64 用 linux-x64；aarch64 把两处 x64 改成 arm64
curl -fsSLO https://nodejs.org/dist/v22.12.0/node-v22.12.0-linux-x64.tar.gz
tar -xzf node-v22.12.0-linux-x64.tar.gz -C "$HOME"
mv "$HOME/node-v22.12.0-linux-x64" "$HOME/node"
"$HOME/node/bin/node" -v     # 应显示 v22.x
```

之后用 `"$HOME/node/bin/node"` 启动，或 `NODE_BIN=$HOME/node/bin/node sh deploy/checkin-ctl.sh start`；systemd 则把 `ExecStart` 换成这个绝对路径。
> 32 位 ARM（`armv7l`，老款硬路由）官方没有预编译包，只能试 `opkg install node` 并确认版本 ≥ 20；不满足就别在这台设备上跑程序本体。官方源若慢，可换国内镜像 `https://npmmirror.com/mirrors/node/v22.12.0/`（文件名相同）。

### 有 Docker 才用：Docker Compose（可选）

```bash
cd trae-checkin-selfhost
./gen-env.sh
docker compose up -d --build
docker compose logs -f
```

- 容器内监听 `8787`，默认只映射到宿主机回环 `127.0.0.1:8787`，要经反代（见第三节）才能从外部访问。
- 数据存在 named volume `trae-checkin_data`（容器内 `/data`）。
- **反代本身也是 Docker 容器时**（Nginx Proxy Manager、Traefik 等），`127.0.0.1:8787` 从别的容器访问不到：把 `docker-compose.yml` 里 `ports` 改成 `"8787:8787"`，靠防火墙或内网隔离，不要把 8787 暴露到公网。

---

## 三、暴露到外网（HTTPS，Caddy 示例）

> `deploy/Caddyfile` 默认站点地址用 `127.0.0.1`（仅本机可访问）；**对外部署时，把配置站点地址那一行的 `127.0.0.1` 替换成自己的域名即可**（`reverse_proxy 127.0.0.1:8787` 那行保持不变；域名 A/AAAA 记录指向服务器、防火墙放行 80/443），Caddy 会自动申请并续期 Let's Encrypt 证书。

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile   # 默认站点地址 127.0.0.1，直接可用
sudo systemctl reload caddy
```

- 本机访问：`http://127.0.0.1`（Caddy 反代到 `127.0.0.1:8787`）。
- 对外访问：编辑 `/etc/caddy/Caddyfile`，把站点地址 `127.0.0.1` 替换成自己的域名（不要带 `http://`），再 `sudo systemctl reload caddy`，之后访问 `https://自己的域名`。
- 防火墙只放行 80/443。**不要把 8787 直接暴露公网**（登录密码在 header 里明文走）。
- 没有公网 IP / 没有域名：用 **Cloudflare Tunnel**（`cloudflared tunnel --url http://127.0.0.1:8787`）或只在内网 + Tailscale 访问。
- 用 Nginx 反代时记得传 `X-Forwarded-Proto https`（`proxy_set_header X-Forwarded-Proto $scheme;`）。

---

## 四、添加账号

登录后按平台添加，流程与上游完全一致（详见上游 README）：

- **Trae（抖音扫码）**：点「添加账号」→ 抖音扫码确认 → 浏览器停在一个打不开的 `127.0.0.1:17388/...` 页面，这是正常的 → 复制地址栏**整段链接**贴回控制台输入框（粘贴即生效）。
- **WorkBuddy（微信扫码）**：点「添加账号」→ 新窗口打开官方登录页 → 微信扫码确认 → 账号自动出现，窗口自动关闭。
- **Qoder（设备授权）**：点「添加账号（国内版）」→ 新窗口登录并确认授权 → 自动入库。

三个平台都不要求你的域名事先在官方登记为回调域名，所以自建用域名、IP、内网地址都能扫码；Trae 的回调固定为 `127.0.0.1:17388`，由你自己把链接粘回来。

---

## 五、定时签到

**默认内置两轮（按北京时间，与服务器系统时区无关）**：

| 时间 | 说明 |
| --- | --- |
| 08:10 | 三个平台各跑一遍 |
| 10:20 | 补 Qoder（其每日活动 10:00 后才下发；Trae / WorkBuddy 当天已签会自动跳过） |

- 改时间：`.env` 里设 `SCHEDULE_TIMES=08:10,10:20`（`SCHEDULE_TZ` 默认 `Asia/Shanghai`）。清空 `SCHEDULE_TIMES=` 即关闭内置定时。
- 幂等：签到接口当天已签会跳过，多跑不会重复加分。
- 每轮结束日志会有一行汇总，例如 `签到完成（定时 08:10 (Asia/Shanghai)）：trae 1 个账号；wb 1 个账号；qoder 1 个账号`；同时把完整 JSON 写到数据目录的 `last-cron.json`。

**改用系统 crontab / 宝塔计划任务**（先清空 `SCHEDULE_TIMES=`，Docker 下改 `environment` 里的同名项，避免与内置定时重复触发）：

最省事的是用 `run-cron.sh`（已含端口、口令、日志，口令改动无需改 crontab）：

```cron
# 服务器时区为 Asia/Shanghai 时；若为 UTC 则写 00:10 与 02:20
10 8 * * *  /opt/trae-checkin/run-cron.sh
20 10 * * * /opt/trae-checkin/run-cron.sh
```

宝塔面板：左侧「计划任务」→ 添加任务 → 类型 Shell脚本 → 任务名称 `签到-08:10`、执行周期「每天 08:10」、脚本内容 `/opt/trae-checkin/run-cron.sh >/dev/null 2>&1`（再建一条 `签到-10:20`）。点「日志」可看每次执行是否 `Successful`。

不想用脚本时，也可写等价的一行命令（口令直接写进 crontab/脚本里）：

```cron
CRON_TZ=Asia/Shanghai
10 8 * * *  curl -fsS -m 120 -X POST http://127.0.0.1:8787/cron -H "X-Cron-Secret: 你的CRON_SECRET"
20 10 * * * curl -fsS -m 120 -X POST http://127.0.0.1:8787/cron -H "X-Cron-Secret: 你的CRON_SECRET"
```

`run-cron.sh` 每次执行会把一行结果（时间 + 接口返回 + HTTP 状态）追加到 `data/cron.log`，只保留最近 500 行。

**手动立刻跑一轮**：

```bash
curl -s -X POST http://127.0.0.1:8787/cron -H "X-Cron-Secret: 你的CRON_SECRET"
# 或直接 /opt/trae-checkin/run-cron.sh
```

（或直接点控制台的「全部签到」。）

### WorkBuddy 猫猫旅行（本版新增，上游没有）

上游只做了 WorkBuddy 每日签到，没做「派猫猫旅行」。本版在 `worker.js` 里补上了，每次 WorkBuddy 账号运行（定时、控制台「立即签到」或「全部签到」）时，签到之后顺带跑旅行状态机：

| 当前状态 | 动作 |
| --- | --- |
| `arrived`（已到达） | `POST /v2/activity/growth/buddy/travel/claim` 领积分，再查一次状态 |
| `idle` 且 `daily_limit_reached=false` | 选地点 `POST /v2/activity/growth/buddy/travel/depart`（优先 `expire_at` 非空的当期限定地点） |
| `traveling` | 跳过，等下一轮 |
| `idle` 且今日已派过 | 只记录「今日已派过」 |

- 当天已签到（签到请求被跳过）时也会刷新令牌去跑旅行，所以 08:10 / 10:20 两轮都能领取或派出。
- 旅行失败不影响签到结果；结果写在控制台 WorkBuddy 列表状态列（`猫猫旅行：领到 N 积分；已派去「…」`），也会出现在 `/cron` 返回和 `data/last-cron.json` 的 `wb.results[].travel` 里。
- 每天只能派一次，一次 1–4 小时、奖励 5–10 积分，所以「今天派、明天领、领完再派」是常态，不是没跑。

---

## 六、环境变量

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ADMIN_TOKEN` | 是 | — | 控制台登录密码 |
| `MASTER_KEY` | 是 | — | 32 字节随机数的 base64（44 字符、`=` 结尾），加密所有托管令牌。**丢失 = 令牌全部解不开，只能重新扫码** |
| `CRON_SECRET` | 否 | 回退 `ADMIN_TOKEN` | `/cron` 定时入口的独立口令 |
| `HOST` | 否 | `127.0.0.1` | 监听地址；Dockerfile 里设为 `0.0.0.0` |
| `PORT` | 否 | `8787` | 监听端口 |
| `DATA_DIR` | 否 | 程序目录下的 `data/` | 数据目录（`kv.json`、`last-cron.json`）；按程序所在位置解析，与启动时的工作目录无关 |
| `DATA_FILE` | 否 | `$DATA_DIR/kv.json` | 想单独指定 KV 文件路径时用 |
| `SCHEDULE_TIMES` | 否 | `08:10,10:20` | 内置定时点，逗号分隔；留空关闭 |
| `SCHEDULE_TZ` | 否 | `Asia/Shanghai` | 定时与日志所用时区（IANA 名称） |
| `LOG_REQUESTS` | 否 | 关 | `1` = 每个请求打一行访问日志 |
| `QODER_MACHINE_TOKEN/CODE/TYPE` | 否 | — | Qoder 设备指纹三件套，不配也能用 |
| `ENV_FILE` | 否 | 同目录 `.env` | 指定 `.env` 路径 |

读取顺序：真实环境变量（systemd `EnvironmentFile` / compose `env_file`）> 同目录 `.env` > 代码默认值。

---

## 七、数据、备份与迁移

- **数据文件**：`data/kv.json`（账号索引、AES-256-GCM 密文令牌、登录会话、定时标记；TTL 过期的键自动清理）和 `data/last-cron.json`（最近一次定时结果）。Docker 下位于 named volume `trae-checkin_data`。
- **备份**：

  ```bash
  # 裸机
  tar czf checkin-backup-$(date +%F).tar.gz data/

  # Docker
  docker run --rm -v trae-checkin_data:/data -v "$PWD:/backup" alpine \
    sh -c 'tar czf /backup/checkin-backup-$(date +%F).tar.gz -C /data .'
  ```

- **`kv.json` 里没有 `MASTER_KEY`**（密钥在环境变量里），备份文件请和 `MASTER_KEY` 分开存放：`MASTER_KEY` 建议抄进密码管理器，它丢了备份也解不开。
- **换机器 / 迁移**：恢复 `data/`（或 volume）+ 同一个 `MASTER_KEY` + 同一个 `ADMIN_TOKEN` 即可，无需重新扫码。只丢 `kv.json` 或只丢 `MASTER_KEY`，都只能清空数据重新添加账号。

---

## 八、升级上游

```bash
# 1. 取上游最新原版，先存成 worker.upstream.js 并备份旧补丁
cp worker.js worker.js.bak
curl -fsSL -o worker.upstream.js https://raw.githubusercontent.com/ggzhzc/workbuddy-trae-checkin/main/worker.js

# 2. 重新应用猫猫旅行补丁（若上游改动不大，patch 通常能直接打上）
cp worker.upstream.js worker.js
patch -p0 worker.js < patches/wb-travel.patch || echo "有冲突：按 patch 里 4 处改动手工合并"

# 3. 语法检查后重启
node --check worker.js
docker compose restart        # Docker
sudo systemctl restart trae-checkin   # systemd
# 裸机：Ctrl-C 后重新 node server.mjs
```

补丁只碰 4 个地方：WorkBuddy 模块里的旅行函数与 `signinOne`、`handleList` 的 `lastTravel` 字段、控制台 `msgWb` 的显示、`formatReport` 的旅行行。若上游改动导致补丁冲突，按 `patches/wb-travel.patch` 手工合并这 4 处即可。

适配层只依赖上游的两个约定：`export default { fetch, scheduled }`，以及 `env.KV` 的 `get/put/delete/list`。启动后看一眼日志和首页是否正常即可。

---

## 九、安全与风险

- **非官方工具**：三个平台的接口均来自逆向，平台客户端升级可能导致失效；账号风控风险自负，建议只签自己的号、不要多号批量刷。
- **自建的收益**：令牌密文（AES-256-GCM，每条独立 salt/IV，密钥由 `MASTER_KEY` 经 HKDF 派生）只存在你自己的磁盘上，`MASTER_KEY` 只在你的环境变量和进程内存里。
- **自建要自己负责的**：`.env` 权限 600（`gen-env.sh` 已设）；8787 不暴露公网、控制台必须走 HTTPS；机器本身的安全和备份。
- 令牌在进程内存中必然有一刻是明文。
- 出口 IP：VPS 机房 IP 可能比家庭宽带更容易触发风控；若签到频繁异常，可把服务挪到家里的 NAS/软路由（它不需要公网入口也能靠内置定时签到）。

---

## 十、排障

| 现象 | 处理 |
| --- | --- |
| 启动打印 `[配置错误] ...` 并退出 | 按提示补 `.env`：多半是没跑 `./gen-env.sh`，或 `MASTER_KEY` 解码后不足 32 字节（重新 `openssl rand -base64 32`，须 44 字符、`=` 结尾） |
| Docker 改了 `.env` / `SCHEDULE_TIMES` 不生效 | 重建容器：`docker compose up -d`（不是 `restart`） |
| 端口被占 | 改 `PORT`，或停掉占用进程 |
| 页面打不开 / 复制按钮无效 | 用 `http://127.0.0.1:8787` 访问（对外部署可替换成自己的域名走 HTTPS），不要用 `http://IP` |
| 定时没跑 | 日志应有 `内置定时（Asia/Shanghai）：08:10、10:20`；确认没把 `SCHEDULE_TIMES` 清空、当前北京时间已到点。也可 `curl -X POST http://127.0.0.1:8787/cron -H "X-Cron-Secret: ..."` 手动验证 |
| 想看完整签到结果 | 裸机 `cat data/last-cron.json`；Docker `docker compose exec checkin cat /data/last-cron.json` |
| 「今日已签 / 限流 N 分钟 / 令牌失效 / 无可领」等状态含义 | 见上游 README「控制台」「常见问题」两节 |
| 进程反复重启 | 看日志最后一行错误；`journalctl -u trae-checkin -n 50` 或 `docker compose logs --tail=50` |

---

## 已做的验证

在本机（macOS，Node v22.23.4）实测通过：

- 首页 HTML、`/api/ping` 鉴权（401/200）、未知路由 404、`/cron` 口令错误 401 / 正确 200、三平台 `/api/list`、`/api/notify` 均正常，与上游路由一致。
- KV 适配：字符串读写、JSON 读取、前缀 `list`、删除、TTL 到期失效、重载后数据保留、中文与换行保真。
- 定时器：按北京时间判断、同日同刻只触发一次、跨日再次触发、异常后同分钟重试、UTC 时间不误触发、`SCHEDULE_TIMES=` 为空时不启动。
- 端到端：把定时点设为当前下一分钟的实例真实触发，日志打出 `签到完成（定时 18:51 (Asia/Shanghai)）：…`，`kv.json` 写入当日标记，`last-cron.json` 生成。
- 配置错误提示（缺 `ADMIN_TOKEN`、`MASTER_KEY` 长度不对、`SCHEDULE_TIMES` 非法）均按预期退出并给出中文提示。

未在本机（macOS）实测的部分：`Dockerfile`、`docker-compose.yml`、`deploy/Caddyfile`、`deploy/trae-checkin.init`（OpenWrt procd）。

**已在真实 Linux 服务器（Debian 13 / x86_64，Node v22.24.0、nginx 1.28.3，无 Docker）上实测通过**：

- 解压到 `/opt/trae-checkin`，`./gen-env.sh` 生成 `.env`，`deploy/trae-checkin.service` 改为实际 node 路径后 `systemctl enable --now trae-checkin`，服务 `active (running)`，默认监听 `127.0.0.1:8787`（端口冲突时改 `.env` 里的 `PORT` 即可）。
- nginx 反向代理到该端口，用 acme.sh（webroot 模式）签发 Let's Encrypt 证书并配置自动续期。
- 公网 HTTPS 验证：首页返回控制台页面（200）；无口令访问 `/api/ping` 返回 401，带 `ADMIN_TOKEN` 返回 `{"ok":true}`；三个平台 `/api/list`、`/api/notify` 均正常；浏览器实际登录后看到三平台控制台。
- 猫猫旅行补丁：本地 mock 端到端测试通过（未领→领取→派出、已领未派→派出、今日已派→跳过、未到时间/限流/接口报错等场景）；真实账号实测成功领到奖励并派出旅行，控制台列表显示旅行状态。
