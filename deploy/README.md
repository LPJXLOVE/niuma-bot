# 部署 Niuma Bot 到服务器

部署后，Bot 跑在你的服务器上：关掉自己的电脑，定时任务和进行中的任务都会继续执行，你可以在任何设备上用浏览器（HTTPS）访问。

## 架构

```
浏览器 ──HTTPS──▶ Caddy（自动证书）
                    ├── /api/*  ─▶ api（REST / SSE / 远程画面 WebSocket）
                    └── 其他     ─▶ web（Next.js）
api / worker ─▶ postgres、redis
worker ──docker.sock──▶ 云电脑容器（niumabot-sandbox，加入同一个内部网络，不对外暴露端口）
```

## 准备

- 一台 Linux 服务器：建议 **4 核 8GB 内存以上**（每个云电脑容器上限 2 核 2GB），硬盘 40GB+
- 已安装 Docker（含 compose 插件）：`curl -fsSL https://get.docker.com | sh`
- 一个域名，DNS **A 记录**指向服务器 IP
- 服务器防火墙放行 **80 和 443** 端口（Caddy 申请证书需要 80）

## 步骤

```bash
git clone <你的仓库地址> openbot && cd openbot

cp deploy/.env.example deploy/.env
# 编辑 deploy/.env：填 DOMAIN；SECRET_KEY 和 POSTGRES_PASSWORD 用下面命令生成
openssl rand -hex 32   # SECRET_KEY
openssl rand -hex 16   # POSTGRES_PASSWORD

docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

首次构建需要 5～10 分钟（云电脑镜像约 1GB）。完成后打开 `https://你的域名`，第一次访问会让你**创建管理员账号和第一个团队**。之后在侧栏顶部的团队菜单里可以新建 / 切换团队，在「团队设置」里添加成员、分配角色。

从旧版本升级时，数据库迁移会自动建立「我的团队」，把已有的 Bot、对话、账号都放进去，原来的云电脑也归这个团队。

## 日常运维

### 从手机访问 Mac 上的 Niuma Bot

本机 API 和 Worker 保持运行。先在 Cloudflare Access 建立匹配整个子域名的自托管应用，并把允许策略设为指定邮箱。为正式 Tunnel 添加该子域名，源站填 `http://127.0.0.1:3080`（因本机 Caddy 仅监听 `127.0.0.1`，外网无法绕过 Cloudflare 边缘直连，Tunnel 路由**无需**再启用 `Protect with Access`）。

在 Mac 终端进入项目目录。将命令中的域名替换成已配置的完整子域名：

```sh
bash deploy/start-mobile-tunnel.sh openbot.example.com
```

首次运行会从官方 GitHub Release 下载缺少的 Caddy 和 `cloudflared`，校验 SHA-256 后放到项目的 `data/mobile-tunnel/bin/`。看到提示时，把 Tunnel 控制台 macOS 页的安装命令或其中的连接令牌粘贴到终端。终端输入会隐藏，令牌不会进入命令历史。

脚本会构建生产网页，启动本机代理，然后在网页和 API 检查均通过后连接隧道，并自动检查公网 `/api/webhooks/*` 是否已放行。看到 `Tunnel connected` 后，用手机流量验证 Access 登录、Niuma Bot 登录和聊天实时更新，再添加到主屏幕。

保持 Mac 唤醒及启动终端打开。按 Ctrl+C 会同时停止本次启动的生产网页、代理和连接器。已有的 API、Worker 和开发网页继续运行。

#### 开启公网 Webhook 回调（Routine / 企业微信 / 飞书）

所有外部机器回调（定时任务 Webhook、企业微信回调、飞书事件回调及未来新增渠道）已统一收敛到 **`/api/webhooks/*`** 前缀下（后端自身已做 Bearer Key 或平台签名校验，并向后兼容旧路径 `/api/hooks/*`、`/api/wecom/callback/*`、`/api/feishu/events/*`）。

因此 Cloudflare 侧只需放行 **`/api/webhooks/*`** 这 **1 条路径**：

**方式一：控制台手动配置（最简 1 步）**

- 在 **Cloudflare One → Access → Applications** 中新建 Self-hosted 应用（如 `OpenBot Webhooks Bypass`），Public Hostname 填 `openbot.example.com/api/webhooks/*`，策略选 Action = `Bypass`、Include = `Everyone`。
- （仅当你之前为 Tunnel 路由开启了 `Protect with Access` 时，需要关闭它，或在 Tunnel 的 Published application routes 中将 `^/api/webhooks/.*` 排在主站路由之上并关闭 `Protect with Access`。）

**方式二：一键脚本配置与自检**

在 Cloudflare 控制台创建一个带最小权限（`Account → Access: Apps and Policies → Edit`、`Account → Cloudflare Tunnel → Edit`）的 API Token，在项目根目录执行（会自动从 `data/mobile-tunnel/token` 解析 Account ID 和 Tunnel ID）：

```bash
bash deploy/setup-cloudflare-webhooks.sh openbot.example.com
```

平时排查 Webhook 连通性可直接运行只读检测（无需 API Token）：

```bash
bash deploy/setup-cloudflare-webhooks.sh openbot.example.com --verify-only
```

### 服务器部署维护

```bash
cd openbot
# 查看状态 / 日志
docker compose -f deploy/docker-compose.yml --env-file deploy/.env ps
docker compose -f deploy/docker-compose.yml --env-file deploy/.env logs -f api worker

# 升级：拉取新代码后重新构建（数据库会自动迁移）
git pull
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build

# 备份数据库
docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec postgres pg_dump -U openbot openbot > backup.sql
```

停止服务：`docker compose ... down`。注意云电脑容器（`openbot-prod-sandbox-*`）是 worker 动态创建的，不归 compose 管理，需要时手动删除：`docker rm -f openbot-prod-sandbox-default`。

每个团队有自己的云电脑容器 `openbot-prod-sandbox-<团队ID>` 和数据卷；在网页里删除团队时会一起清理。

数据保存在 Docker 数据卷里：`pgdata`（数据库）、`redisdata`、`appdata`（附件、Agent 工作目录）、`openbot-prod-sandbox-ws-default`（云电脑的 /workspace 和浏览器登录状态）。

## 安全说明

- **api 和 worker 不再直接挂载宿主机 `/var/run/docker.sock`**，而是通过仅限内部网络（`docker-proxy-net`）的最小权限代理 `docker-proxy`（`tecnativa/docker-socket-proxy`）操作云电脑容器、镜像与卷，屏蔽了 `EXEC / BUILD / SWARM / SYSTEM / SECRETS` 等高危 Docker API。生产环境仍建议专机部署；需要更强隔离时，可以给云电脑换用 gVisor（`runsc`）或 Sysbox 运行时。
- 云电脑容器以非 root 用户运行，限制 2 核 / 2GB / 512 进程，只在内部网络里，不对外暴露端口；远程画面经过 API 登录校验后才转发。
- 登录会话是 httpOnly + Secure Cookie；登录接口有失败次数限制。
- API Key 用 `SECRET_KEY` 加密存储。**`SECRET_KEY` 一旦设置不要再改**，否则已保存的 API Key 无法解密。
- 本机 Agent 引擎（Codex / Claude Code）在服务器上默认不可用：它们需要装在 worker 容器里并登录。需要的话可以基于 `apps/server/Dockerfile` 扩展镜像。

## 云托管（预构建镜像）与自动备份

适用于专属云托管（一客一机）或在线企业私有化：目标机不现场 `docker build`，直接从 GHCR / 阿里云 ACR / 腾讯云 TCR 拉取预构建镜像（由 [.github/workflows/docker-images.yml](../.github/workflows/docker-images.yml) 在打 `v*` 标签或手动触发时自动构建推送）。

### 一键开通单租户实例

```bash
bash deploy/provision-tenant.sh \
  --tenant acme \
  --domain acme.cloud.example.com \
  --registry ghcr.io/your-org \
  --tag v1.0.0 \
  --license-key "NB1...." \
  --brand-name "星辰 AI 助手" \
  --hide-powered-by
```

脚本会自动生成随机 `SECRET_KEY` 与 `POSTGRES_PASSWORD`（写入 `600` 权限的 `deploy/.env`，已存在时拒绝覆盖以保护密钥）、拉取预构建镜像并等待 `/api/health` 就绪。

### 每日自动备份与恢复

```bash
# 手动执行一次备份（支持通过 S3_URI / RCLONE_REMOTE / OSS_URI 自动上传异地对象存储）
BACKUP_DIR=/var/backups/niumabot RETENTION_DAYS=14 bash deploy/backup.sh

# 加入 cron（每天凌晨 3 点备份，可选配 BACKUP_PASSPHRASE 加密 .env）
0 3 * * * BACKUP_DIR=/var/backups/niumabot RETENTION_DAYS=14 bash /opt/niumabot/deploy/backup.sh >> /var/log/niumabot-backup.log 2>&1

# 从指定备份目录校验并恢复（需确保 .env 中 SECRET_KEY 与原实例一致）
bash deploy/restore.sh --from /var/backups/niumabot/acme-20261201T030000Z --yes
```

---

## 企业纯内网离线私有化交付

适用于无公网访问的金融、政企与强安全内网环境：

1. **在有网的打包机上导出完整离线包**（包含 `server / web / sandbox / postgres / redis / caddy / docker-socket-proxy / alpine` 全部 8 个镜像、脚本与 `SHA256SUMS`）：

```bash
bash deploy/export-offline-bundle.sh --tag v1.0.0 --platform linux/amd64 --out-dir ./dist-offline
```

2. **将生成的 `niumabot-offline-v1.0.0-linux-amd64.tar.gz` 拷入目标内网服务器并一键安装**：

```bash
tar -xzf niumabot-offline-v1.0.0-linux-amd64.tar.gz && cd niumabot-offline-v1.0.0-linux-amd64
bash deploy/install-offline.sh \
  --domain ai.corp.local \
  --license-key "NB1...." \
  --brand-name "星辰 AI 助手" \
  --hide-powered-by
```

安装脚本会自动校验 `SHA256SUMS`、执行 `docker load`，并默认使用 [Caddyfile.internal](Caddyfile.internal) 启用内网 HTTPS（不依赖 Let's Encrypt）；如需替换企业自有 CA 证书，按 `Caddyfile.internal` 顶部注释挂载证书即可。

---

## 在本机试跑生产配置

```bash
cat > /tmp/openbot-test.env <<EOF
DOMAIN=localhost
SECRET_KEY=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 16)
HTTP_PORT=8080
HTTPS_PORT=8443
EOF
docker compose -f deploy/docker-compose.yml --env-file /tmp/openbot-test.env up -d --build
# 打开 https://localhost:8443（Caddy 给 localhost 签的是本地证书，浏览器会提示不受信任）
# 用完删除：docker compose -f deploy/docker-compose.yml --env-file /tmp/openbot-test.env down -v
```
