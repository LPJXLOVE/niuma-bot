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

本机 API 和 Worker 保持运行。先在 Cloudflare Access 建立匹配整个子域名的自托管应用，并把允许策略设为指定邮箱。为正式 Tunnel 添加该子域名，源站填 `http://127.0.0.1:3080`，路由启用 Protect with Access。

在 Mac 终端进入项目目录。将命令中的域名替换成已配置的完整子域名：

```sh
bash deploy/start-mobile-tunnel.sh openbot.example.com
```

首次运行会从官方 GitHub Release 下载缺少的 Caddy 和 `cloudflared`，校验 SHA-256 后放到项目的 `data/mobile-tunnel/bin/`。看到提示时，把 Tunnel 控制台 macOS 页的安装命令或其中的连接令牌粘贴到终端。终端输入会隐藏，令牌不会进入命令历史。

脚本会构建生产网页，启动本机代理，然后在网页和 API 检查均通过后连接隧道。看到 `Tunnel connected` 后，用手机流量验证 Access 登录、Niuma Bot 登录和聊天实时更新，再添加到主屏幕。

保持 Mac 唤醒及启动终端打开。按 Ctrl+C 会同时停止本次启动的生产网页、代理和连接器。已有的 API、Worker 和开发网页继续运行。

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

- **worker 和 api 挂载了 `/var/run/docker.sock`**，用来创建云电脑容器。这等同于服务器的 root 权限，所以服务器只用来跑 Niuma Bot，不要和其他重要服务混用。需要更强隔离时，可以给云电脑换用 gVisor（`runsc`）或 Sysbox 运行时。
- 云电脑容器以非 root 用户运行，限制 2 核 / 2GB / 512 进程，只在内部网络里，不对外暴露端口；远程画面经过 API 登录校验后才转发。
- 登录会话是 httpOnly + Secure Cookie；登录接口有失败次数限制。
- API Key 用 `SECRET_KEY` 加密存储。**`SECRET_KEY` 一旦设置不要再改**，否则已保存的 API Key 无法解密。
- 本机 Agent 引擎（Codex / Claude Code）在服务器上默认不可用：它们需要装在 worker 容器里并登录。需要的话可以基于 `apps/server/Dockerfile` 扩展镜像。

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
