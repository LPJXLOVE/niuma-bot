<div align="center">
  <img src="website/assets/logo.png" alt="Niuma Bot Logo" width="76" height="76" />
  <h1>Niuma Bot</h1>
  <p><strong>能进生产环境的开源 AI 数字员工 —— 执行归它，拍板归你。</strong></p>
  <p>
    连接隔离云电脑浏览器、真机手机、企业业务系统与任意大模型，自动完成电商巡检、跨系统 AI-RPA 对账、告警排查与运营汇报。<br />
    高风险操作卡片审批 · AES-256-GCM 凭据隔离 · 全程可审计 · AGPL-3.0 开源与企业私有化双许可。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2B%20Commercial-0fb981?style=flat-square" alt="License: AGPL-3.0 + Commercial" /></a>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522-339933?style=flat-square" alt="Node.js >= 22" />
    <img src="https://img.shields.io/badge/Deploy-Docker%20%7C%20Cloud%20%7C%20Air--Gapped-2496ED?style=flat-square" alt="Deploy: Docker | Cloud | Air-Gapped" />
    <img src="https://img.shields.io/badge/Channels-Feishu%20%7C%20WeCom%20%7C%20Slack%20%7C%20Telegram%20%7C%20Email-6366f1?style=flat-square" alt="Channels" />
  </p>
  <p>
    <strong>中文</strong> · <a href="README.en.md">English</a>
  </p>
  <p>
    <a href="#快速部署"><strong>快速部署</strong></a> ·
    <a href="#为什么选择-niuma-bot">产品对比</a> ·
    <a href="#核心能力">核心能力</a> ·
    <a href="#速度与成本工程">速度与成本工程</a> ·
    <a href="#系统架构与目录">系统架构</a> ·
    <a href="#企业商业授权与白标">私有化与白标</a> ·
    <a href="https://t136hk4p6g.feishu.cn/share/base/shrcn8KhvleidaicIKULJ0jV8Xe?theme=light"><strong>预约 1v1 企业演示</strong></a>
  </p>
</div>

<br />

<p align="center">
  <img src="website/assets/app/zh/done.jpg" alt="Niuma Bot 多 Agent 协作与群聊看板" width="49%" />
  <img src="website/assets/app/zh/mail-card.jpg" alt="Niuma Bot 高风险操作审批卡片" width="49%" />
</p>

---

## 为什么选择 Niuma Bot

多数 AI Agent 停留在「聊天演示」，传统 RPA 一遇页面改版或风控弹窗就中断。Niuma Bot 专为**真实业务生产闭环**设计：

| 对比维度 | 普通聊天型 AI Agent | 传统 RPA | **Niuma Bot** |
|---|---|---|---|
| **操作无 API 系统 / 手机 App** | 只能对话或调已有 API | 仅桌面规则脚本，难控真机 | **独立云电脑浏览器 + Android / iOS 真机操控 + 录制生成技能** |
| **多账号防关联与内网出口** | 不支持 | 需额外采购指纹浏览器 | **按浏览器身份隔离 Cookie + 独立 HTTP/SOCKS5 代理与出口 IP 检测** |
| **遇到改版 / 滑块 / 验证码** | 盲试或直接失败 | 直接报错中断 | **视觉自愈 + 一键呼叫人工接管（noVNC / 云手机画面），完成后断点续跑** |
| **高危操作防资损与审计** | 容易误执行、难追责 | 无语义风控 | **飞书/企微/Slack 卡片审批 + AES-256-GCM 凭据代填 + 删除前快照 + 全量审计** |
| **模型成本与数据归属** | 绑定厂商 / 加价卖积分 | 商业授权昂贵 | **自带任意国产/海外/私有模型零差价 + 条件触发无异常不烧 Token + 支持纯内网离线** |

核心差异点：
- **真干活、能兜底**：80% 确定性工具/脚本 + 20% AI 决策；需要人工扫码、过滑块或确认改价时，直接在飞书 / 企业微信 / Slack 弹出卡片，**执行归它，拍板归你**。
- **原生融入国内与海外办公流**：支持 **飞书 / Lark、企业微信、Slack、Telegram、专属邮箱、iMessage**，配齐 macOS / Windows / Linux 桌面端、iOS / Android App 与 Chrome 扩展，不逼员工换工具。
- **不绑定模型、不锁死部署**：支持每个 Bot 独立配置 DeepSeek、通义千问、Kimi、智谱、Claude、OpenAI、Gemini、Ollama / vLLM，也可直接驱动本机 **Codex / Claude Code / Antigravity CLI / DeepSeek Harness**；支持自托管、单租户云托管与纯内网离线私有化。

---

## 典型生产落地场景

| 场景 | 解决什么痛点 | 用到的核心能力 |
|---|---|---|
| **🛒 电商与社媒运营** | 多平台店铺价格/库存/差评人工巡检慢、多店易关联、移动端后台无接口 | 云电脑浏览器（多身份 + 独立代理 IP）+ 真机控制 + 条件触发 + 飞书/企微日报 |
| **🏢 跨老旧系统 AI-RPA** | 传统 RPA 维护贵、老旧 ERP/财务/报关系统无开放 API | 录制生成技能 + 视觉标注浏览器 + 凭据保险箱 + 提交前人工审批卡 |
| **⚙️ 研发与运维值守** | Sentry 告警与 CI 失败排查慢、重复回归测试占研发人力 | GitHub / Sentry 条件触发 + 本机编码 Agent 桥接 + 审计日志 |
| **🔎 供应链寻源与客服** | 多方比价整理耗时、邮件/工单回复怕出错 | 多 Bot 群聊并行分工 + Canvas 交互看板 + Bot 专属邮箱草稿审批 |

---

## 核心能力

### 1. 执行引擎与工具手脚
- **自定义模型与多服务商**：支持任意 OpenAI 兼容接口、Anthropic 原生、OpenAI 官方、Ollama / vLLM；保存前自动连通性检测与模型发现，API Key 采用 AES-256-GCM 加密存储且永不返回前端。
- **本机 Agent 引擎**：直接驱动本机已登录的 `Codex`、`Claude Code`、`Antigravity CLI` 与 `DeepSeek Harness`，支持会话续接、权限请求转审批卡片，并通过 MCP 桥接操作云电脑。
- **隔离云电脑沙箱**：每团队独立 Docker 容器（Ubuntu + Chromium + Python/Node/Git），`/workspace` 持久化、多 Bot 独立标签页互不干扰；内置 noVNC 实时接管（`request_human_takeover`）、受控录屏与剪贴板，支持浏览器多身份独立代理与**零 Token 定时保活**。
- **浏览器与手机操控**：文字快照 + 元素编号视觉快照，穿透 Shadow DOM 与 iframe，支持拖拽、上传下载与表格提取；内置 `browser_run` / `mobile_run` 批量动作合并执行、点击**因果 Diff 反馈（`actionEffect`）**与快捷键自动归一化；支持 Android（ADB + DroidRun Portal）与 iPhone / iOS 模拟器（WebDriverAgent）。
- **MCP 与官方连接器**：兼容任意 stdio / HTTP MCP；内置 Notion、Linear、Jira / Confluence、Asana、Sentry、Stripe 等远程 MCP 自动 OAuth / PKCE 授权，聊天中 `@连接器` 直接点名调用。
- **图片生成**：服务商级统一登记图片模型（`gpt-image-1`、CogView、xAI 等），支持参考图输入与 24 小时团队张数上限管控。

---

## 速度与成本工程

生产环境跑长链路 Agent，真正的成本和耗时大头不在“单次对话”，而在**多步累积的 $O(N^2)$ 上下文税、缓存击穿与无效重试**。Niuma Bot 在执行层内置了 5 项生产级省钱提速机制：

| 机制 | 解决什么问题 | 工程实现 |
|---|---|---|
| **统一多步执行内核** | 主循环与子任务各自演进、漏传缓存键与护栏 | `model-loop.ts` 统一收口主循环、`run_subtask`、`cloud_task`、`mobile_task`，自动注入粘性 `promptCacheKey`、重试与窗口压缩 |
| **高命中 Prompt Cache** | 系统提示微调或滚动裁剪导致 KV Cache 步步作废 | 静态/动态系统提示分层 + 一次性窗口折叠（`COMPACT_KEEP=1`）+ 快照分批折叠，长任务前缀缓存命中率 **90%+** |
| **按需工具加载** | 全量工具与大型 MCP 定义占单次输入 ~87% Token | `toolsets.ts` 按意图预加载 + `enable_tools` 动态按需启用，跳过未用到的工具与 MCP Schema |
| **批处理 + 因果 Diff** | 网页操作拆成几十轮单步点击，点偏后陷入截图盲猜循环 | `browser_run` / `mobile_run` 单次合并最多 20 步零 LLM 往返；点击返回 `actionEffect`（命中元素 + 页面差量），无变化即时告警 |
| **零 Token 巡检与子任务隔离** | 定时轮询空烧额度；高噪声调研撑爆主会话上下文 | 条件触发（Event Source）无异常不唤醒模型；`run_subtask` 独立标签页并行调研，仅回传精简结论 |

### 2. 多 Agent 协作、触发器与资产沉淀
- **多 Bot 群聊协作**：2~6 个 Bot 同群协作，支持 `@` 点名、协调者并行分派（`ask_members`）、任务交接（`handoff`）、实时**群聊看板**、插话排队与打断；支持主 Bot 跨线程委派回流（最多 3 层防死循环）。
- **Canvas 交互画布与成果归档**：Bot 在聊天旁实时编写 React 数据看板、排序表格与图表（`@openbot/canvas` 沙箱渲染，支持历史版本与选中元素局部修改）；支持 `publish_page` 发布带版本的公开分享网页报告。
- **事件与低成本条件触发**：支持 Cron、Webhook（桌面端/本地部署可通过 **Niuma Relay** 免公网接收）、收到邮件、GitHub 事件（PR / Issue / CI 失败）、一次性提醒，以及**条件触发（Event Source）**——定时调用只读工具过滤新数据，**只有命中异常才唤醒模型**，平时零 Token 消耗；失败定时任务支持保留原会话与触发载荷一键重试。
- **技能、录制与长期记忆**：Markdown 可复用技能库（`/技能名` 调用）、云电脑「录制生成技能」、对话后自动复盘沉淀记忆、👍/👎 反馈纠偏、同类任务超过 3 次主动建议固化为定时任务或技能、每日简报汇总；聊天支持按会话草稿持久化与侧栏 `[草稿]` 实时提示。

### 3. 企业安全、治理与白标
- **多团队完全隔离**：每个团队独立 Bot、对话、模型服务商、凭据、邮箱、附件、云电脑与月度 Token 额度，支持所有者 / 管理员 / 成员三级角色。
- **智能分级审批与审计**：支持「智能 / 每次都问 / 全自动」模式，可细化到命令或网址级放行规则；放宽审批设置与「始终允许」仅限团队管理员，审批只能由发起人或管理员处理；工作目录运行前写时复制快照，可一键恢复误删文件；审计日志记录全量工具调用、审批与凭据访问。
- **离线 Ed25519 商业授权与配置化白标**：纯本地公钥验签不联网，授权后可通过 `LICENSE_KEY` / `BRAND_*` 环境变量或配置文件一键替换品牌名称、Logo、Favicon、登录副标题并隐藏开源标识，无需魔改源码分叉。

### 4. 多端客户端与办公入口
| 客户端 / 入口 | 说明 |
|---|---|
| 🪶 **飞书 / Lark** | 默认长连接免公网地址（亦支持回调），单聊/群聊 `@` 派活、卡片按钮审批与切换 Bot |
| 💼 **企业微信** | 自建应用加密回调，文字/图片/文件派活，模板卡片按钮审批与切换 Bot，结果与图片自动回传 |
| 💬 **Slack** | Socket Mode 免公网地址，一键应用配置，私聊/频道消息串回复与审批按钮 |
| ✈️ **Telegram** | 长轮询免公网地址，支持文字/图片/文件派活与按钮审批 |
| 📮 **Bot 专属邮箱** | 连接 IMAP/SMTP 后每个 Bot 拥有独立加号地址，来信触发处理，回信强制草稿确认 |
| 📱 **iMessage** | macOS 手机短信派活与审批回复，绑定码鉴权、陌生号码自动忽略 |
| 🖥️ **桌面版**（[apps/desktop](apps/desktop/README.md)） | macOS / Windows / Linux 安装包自带数据库与服务，装上即用，支持 `⌘K` 全局快捷对话、系统原生通知与 Niuma Relay 回调 |
| 📱 **iOS / Android App** | 原生 App（[apps/ios](apps/ios/README.md) / [apps/android](apps/android/README.md)）与 PWA，随时审批、查成果与收系统推送 |
| 🧩 **Chrome 扩展**（[Chrome 应用商店](https://chromewebstore.google.com/detail/niuma-bot/ilbcbafbpkaknnfklebifdiooeppnpgn) · [说明](apps/extension/README.md)） | 无云电脑时复用本机 Chrome 登录态，一键配对、支持优先扩展模式、按网站逐个授权、仅在专属标签组运行 |

<details>
<summary><strong>展开查看：本机 Agent 引擎对比、异步表单提问与云电脑 MCP 桥接细节</strong></summary>

#### 本机 Agent 引擎对比

| | Codex | Claude Code | Antigravity | DeepSeek Harness |
|---|---|---|---|---|
| 调用方式 | `codex exec --json` / `resume <thread>` | `claude -p --output-format stream-json` / `--resume` | `agy -p --output-format stream-json` / `--conversation` | `dsh`（ACP 协议） |
| 工作目录 | 默认 `data/agents/<botId>`，可自定义 | 同左 | 同左 | 同左 |
| 权限审批 | 沙箱分级：只读 / 工作目录 / 完全访问 | `--permission-prompt-tool` + `PreToolUse` 钩子转审批卡片 | `PreToolUse` 钩子转审批卡片 | Harness 权限请求转审批卡片 |
| 异步提问 | MCP 桥 `request_user_form` | 原生 `AskUserQuestion` | 原生 `ask_question` | MCP 桥 `request_user_form` |
| 云电脑桥接 | 通过 `agent-bridge/approval-mcp.mjs` 提供 `browser_*`、`cloud_*`、`copy_to_cloud` / `copy_from_cloud`、可指定独立低成本模型执行 `cloud_task` | 同左 | 同左 | 同左 |

- 使用你本机已登录的账号与配置（`~/.claude`、`~/.codex`、`~/.gemini/antigravity-cli`），费用计入该账号。
- 本机 Agent 运行在 Worker 所在机器上；在回复中写 `<remember>…</remember>` 会自动沉淀为 Bot 长期记忆。

</details>

---

## 快速部署

### 方式一：服务器一键部署（推荐团队 POC / 自托管）

需要一台 Linux 服务器（建议 **4 核 8G+**、已装 Docker）和一个指向该服务器的域名（放行 80 / 443，Caddy 自动申请 HTTPS 证书）：

```bash
git clone https://github.com/LPJXLOVE/niuma-bot.git && cd niuma-bot
cp deploy/.env.example deploy/.env
# 编辑 deploy/.env：填写 DOMAIN，并用 openssl rand -hex 32 / 16 生成 SECRET_KEY 和 POSTGRES_PASSWORD

docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

访问 `https://<你的域名>` 创建首个管理员账号与团队即可使用。

### 方式二：专属云托管（预构建镜像 + 自动备份）与纯内网离线私有化

目标机零现场构建、支持每日自动加密备份至 S3/OSS/COS，以及无公网金融/政企内网的完整离线安装：

```bash
# 预构建镜像一键开通单租户实例（阿里云 / 腾讯云 / AWS / Hetzner 通用）
bash deploy/provision-tenant.sh \
  --tenant acme \
  --domain acme.cloud.example.com \
  --registry ghcr.io/<your-org> \
  --tag v1.0.0 \
  --license-key "NB1...."

# 每日自动备份（支持 S3_URI / RCLONE_REMOTE / OSS_URI 异地上传）
BACKUP_DIR=/var/backups/niumabot RETENTION_DAYS=14 bash deploy/backup.sh

# 打包纯内网离线安装包（含全部 7 个镜像 + SHA256SUMS + 内网 HTTPS 配置）
bash deploy/export-offline-bundle.sh --tag v1.0.0 --platform linux/amd64 --out-dir ./dist-offline
```

完整运维、恢复与离线安装指南见 **[deploy/README.md](deploy/README.md)**。

### 方式三：本机开发与零成本试用

依赖：Node.js ≥ 22、Docker。

```bash
cp .env.example .env            # 把 SECRET_KEY 改为 openssl rand -hex 32
npm install
docker compose up -d            # 启动 Postgres(5433) + Redis(6380)
npm run db:push                 # 同步数据库表结构
npm run sandbox:build           # 构建云电脑镜像（约 1GB；无 Docker 可设 SANDBOX_DRIVER=local）
npm run dev                     # 同时启动 API(4000)、Worker、Web(3000)
```

> **不花模型费体验**：运行 `npm run mock-llm -w @openbot/server` 启动本地假模型（`http://127.0.0.1:11999/v1`），消息含「命令」「写文件」「记住」即可触发对应工具与审批链路。

---

## 企业商业授权与白标

Niuma Bot 内置纯离线 **Ed25519 商业许可证校验**与**配置化白标**（`apps/server/src/lib/license.ts`、`apps/server/src/lib/branding.ts`）：

- **离线签发与验签 CLI**：
  ```bash
  # 生成 Ed25519 公私钥（私钥严禁提交到仓库）
  npm run license -w @openbot/server -- keygen --out-dir ./private-keys

  # 为企业客户离线签发商业/白标许可证
  npm run license -w @openbot/server -- sign \
    --private-key ./private-keys/license-private.pem \
    --customer "星辰科技有限公司" \
    --edition enterprise \
    --features commercial_waiver,white_label,priority_sla \
    --days 365
  ```
- **配置化白标定制**：通过环境变量 `LICENSE_KEY`（`NB1...` 离线授权）/ `BRAND_*` / `BRAND_CONFIG_FILE` 注入，即可替换产品名称、Logo、Favicon、登录副标题并隐藏 `Powered by Niuma Bot · AGPL-3.0`，零代码分叉。

---

## 系统架构与目录

```text
Web / Desktop / iOS / Android / 飞书 / 企微 / Slack / Telegram / 邮件 / Niuma Relay
                           │  REST + SSE + WebSocket
                           ▼
             Fastify API (apps/server/src/api.ts)
              ├── Postgres 17 (Drizzle ORM · 多团队隔离 / 审计 / 凭据保险箱)
              ├── Redis 7     (BullMQ 队列 / 定时与条件触发 / 通道选主 / 事件 pub-sub)
              └── Worker      (apps/server/src/worker.ts · WORKER_ROLE 支持横向扩展)
                    ├── 统一执行内核 (model-loop.ts · 粘性 Prompt Cache / 窗口压缩 / 进展守卫 / 子任务)
                    ├── 本机引擎桥 (Codex / Claude Code / Antigravity / DeepSeek Harness)
                    ├── 通道注册表 (ChannelAdapter 统一飞书 / 企微 / Slack / Telegram / 邮件)
                    ├── MCP 客户端 & 官方远程连接器
                    ├── 手机控制   (Android ADB / iOS WDA)
                    └── 云电脑沙箱 (sandbox/daemon.mjs · Chromium / browser_run / 因果 Diff / noVNC)
```

```text
apps/server/src    Fastify API、Worker、智能体循环、审批/安全策略、离线授权与白标、移动端/IM 通道
apps/web           Next.js 前端（聊天、群聊看板、Canvas、成果、审批、设置中心）
apps/desktop       Electron 桌面端（内置数据库与服务端，装上即用）
apps/ios / android SwiftUI / Android 原生 App
apps/extension     Chrome 浏览器扩展
packages/contracts 零运行时共享类型契约（@openbot/contracts）
relay/             Niuma Relay 公网 Webhook 与回调中继（Cloudflare Workers）
sandbox/           云电脑镜像（Dockerfile + daemon）
deploy/            Docker Compose、预构建云托管、自动备份/恢复、纯内网离线打包与安装脚本
website/           中英文官网与企业方案页
```

---

## 测试与开发规范

```bash
docker compose up -d && npm run sandbox:build   # 需 Postgres、Redis 与云电脑镜像
npm run typecheck                               # 全工作区 TypeScript 类型检查
npm test -w @openbot/server                     # 全部服务端集成与单元测试（自动使用独立测试库并清理）
npm test -w @openbot/desktop                    # 桌面端测试
```

- 修改 `apps/server/src/db/schema.ts` 后请执行 `npm run db:generate -w @openbot/server` 生成迁移文件（`86-migrations-in-sync` 测试会强制校验迁移一致性）。
- API 默认监听 `127.0.0.1`，公网部署请通过 `deploy/` 里的 Caddy（自动 HTTPS）暴露；`SECRET_KEY` 一旦生成并存储了凭据后请妥善备份，切勿随意修改。

---

## 路线图

### 已完成里程碑
- [x] **企业底座与治理**：多团队隔离、分级审批、凭据保险箱、全量审计、月度额度、离线 Ed25519 商业授权、配置化白标、预构建云托管与纯内网离线交付
- [x] **统一执行内核与降本增效**：`model-loop.ts` 粘性 Prompt Cache、按需工具加载、窗口一次性折叠、`run_subtask` 隔离并发、`browser_run` 批处理与点击因果 Diff（`actionEffect`）
- [x] **云电脑与多端操控**：隔离 Docker 云电脑（noVNC 接管、录制技能、多身份独立代理与零 Token 保活、受控录屏/剪贴板）、Chrome 扩展一键配对、Android / iOS 真机操控
- [x] **协作、触发与全办公入口**：多 Bot 群聊看板、Canvas 画布、条件触发、Niuma Relay 公网中继、飞书 / 企业微信 / Slack / Telegram / 邮箱 / iMessage、桌面端（5 平台自动发布）与 iOS / Android 原生 App
- [x] **横向扩展与体验细节**：Redis 通道选主 + `WORKER_ROLE` 多 Worker 扩展、`@openbot/contracts` 共享契约、会话草稿持久化与失败定时任务原会话重试

### 下一步规划
- [ ] 电商运营精选岗位模板（经营日报与异常诊断、竞品调价与差评巡检、商品上架与种草审批）
- [ ] 企业微信组织架构同步
- [ ] 企业 SSO（OIDC / SAML / LDAP）
- [ ] 桌面版代码签名与自动更新；手机 App 后台推送

---

## 许可证与企业服务

Niuma Bot 采用 **GNU AGPL-3.0 + 商业双许可（Dual Licensing）** 模式：

- **开源社区版（[GNU AGPL-3.0](LICENSE)）**：完整源代码公开，个人使用、技术研究，以及企业**不修改源码**的内部评估与自部署永久免费。
- **免传染边界承诺**：你编写的 **技能（Skills）**、独立接入的 **外部 MCP 服务** 以及 Bot 产出的所有 **文档、代码、报表和数据** 100% 归你所有，不受 AGPL-3.0 影响。
- **企业商业授权与交付服务（[COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md)）**：
  - **专属云托管版**：单租户独立云实例与专属云电脑，免运维 7×24 运行、每日自动备份，内置商业授权；
  - **企业私有化版**：商业双许可（豁免 AGPL 传染、支持闭源二开）、配置化白标 OEM、纯内网离线部署；
  - **行业化工作流定制与年度维保（SLA）**：2~4 周原厂交付专属 MCP 连接器与行业技能包，不魔改底座、可持续平滑升级。

👉 **预约 1v1 企业演示与报价**：[在线填写飞书预约表单](https://t136hk4p6g.feishu.cn/share/base/shrcn8KhvleidaicIKULJ0jV8Xe?theme=light) ｜ 商务邮箱：[jasonai888888@gmail.com](mailto:jasonai888888@gmail.com)
