# Niuma Bot

一个参照 xAI **Grok Bot** 功能形态的开源 AI 同事平台，**模型可以自由配置**：任意 OpenAI 兼容接口（DeepSeek、通义千问、Kimi、智谱、OpenRouter、xAI、Ollama、vLLM…）、Anthropic 原生、OpenAI 官方，每个 Bot 可以用不同的模型。

## 功能（MVP）

| 功能 | 说明 |
|---|---|
| 🦾 本机 Agent 引擎 | Bot 可以直接驱动你电脑上已登录的 **Codex**、**Claude Code** 或 **Antigravity CLI** 干活，不需要配置任何服务商；会话可续接，过程实时显示，Claude Code / Antigravity 的权限请求会变成 Niuma Bot 的审批卡片；还能通过 MCP 操作云电脑的浏览器和终端 |
| 🧠 自定义模型 | 在「模型」页添加服务商（选预设或自定义 Base URL + API Key），保存前就能「检测连接并拉取模型」，模型用标签增删；卡片显示有几个 Bot 在用、测试连接。API Key 用 AES-256-GCM 加密存储，不会返回给前端 |
| 🤖 多 Bot 团队 | 每个 Bot 有自己的名字、角色、模型、温度、步数上限；一个主 Bot 可以把任务委派给其他 Bot |
| 💻 云电脑 | 每个团队一个 Docker 容器（Ubuntu + Chromium + git/python/node），`/workspace` 持久化，所有 Bot 共享；每个 Bot 有自己的浏览器标签页，几个 Bot 同时上网互不干扰，登录状态共享并会保留 |
| 🧩 浏览器扩展 | 没有云电脑时，Bot 可以在你自己的 Chrome 里上网（你的登录状态和网络）；扩展默认没有任何网站的访问权限，逐个网站点「允许」，Bot 只在自己的标签组里操作；输入并提交一律先问你；有云电脑时仍优先用云电脑。见 [apps/extension](apps/extension/README.md) |
| 🛠️ 工具 | bash、读写文件、浏览器（打开/读取/点击/输入/滚动/截图）、长期记忆、技能、团队委派 |
| 🔌 MCP | 每个 Bot 可以接入任意 MCP 服务（stdio 或 HTTP） |
| 📚 技能 | Markdown 写的可复用流程，Bot 自动按需加载，也可以在对话中输入 `/技能名` 调用 |
| 🧷 记忆 | Bot 在对话中用 remember 记下偏好；对话结束后**复盘**补上它漏记的纠正、解决新旧说法的冲突（只在有信号时才调用模型：有反馈、用户说了像偏好或纠正的话而 Bot 没记、或该检查重复的事了）；对话底部显示「学到了什么」，不对的一键删 |
| 👍 反馈 | 每条回复下可以 👍/👎 并写一句意见，差评会马上复盘、记成以后的规则 |
| 💡 主动建议 | 同一类事做了 3 次以上，Bot 会建议做成定时任务或技能；在通知里改一下时间就能采纳，忽略过的不再提；每日简报里列出新学到的和待定的建议 |
| 📌 一次性提醒 | “明天 10 点提醒我…”“一小时后回来检查…”：到点回到原来的对话里执行（对话正忙会稍后重试），执行后自动关闭 |
| 🔔 条件触发 | 定时任务的一种触发方式（对应 Grok Bot 的 event_source）：每隔一段时间自动调用连接器里的**只读工具**（比如查 Sentry 告警、Linear Issue、Notion 数据库），按字段条件过滤，**只有出现符合条件的新内容才叫醒 Bot**；没有的时候什么都不发生——不调用模型、不产生消息和通知。可选「出现新的」或「新的或内容变了」，条件可以组合（等于、包含、大于、距今超过多久…），说不清的可以让模型判断（置信度 ≥ 80% 才触发），还有触发后的冷却时间。第一次检查只记下现状，不会把存量都触发一遍；保存前可以「预览」现在查到什么；只允许标明只读的工具。也可以直接在对话里说「帮我盯着 Sentry 有没有新的严重报错」，Bot 会自己查有哪些只读工具、试查确认、再创建（创建前按审批模式先问你） |
| 🔕 Bot 静音 | 每个 Bot 的「接收更新通知」开关：关掉后任务完成、建议类通知不再弹出和推送，需要你审批、接管或失败时照常通知 |
| ⏰ 定时任务 | 按时间（cron）、收到邮件、或外部系统调用 **Webhook** 时执行；可以直接在对话里让 Bot 创建、修改、暂停、测试（智能模式下先弹卡片确认）；保留最近 20 次运行记录；间隔不少于 5 分钟，每个 Bot 最多 50 个，有每小时次数上限 |
| 🖥️ 实时画面与接管 | 在对话页打开云电脑的实时画面（noVNC），可以只看 Bot 在做什么，也可以接管鼠标键盘；Bot 遇到登录、验证码时会调用 `request_human_takeover` 请你接管，完成后交还 |
| 🔔 通知 | 任务完成、失败、需要审批时：收件箱 + 未读角标 + 页面提醒 + 浏览器系统通知；可选推送到 Telegram 或 Webhook（飞书/钉钉/Slack） |
| 🖼️ 多媒体 | 聊天里直接预览图片、视频、音频、PDF（Bot 产出的文件、截图、Markdown 链接）；支持上传/粘贴/拖拽附件，图片作为多模态输入 |
| 🤝 委派回流 | 主 Bot 把任务交给专业 Bot，结果自动送回原对话并由委派方继续汇总；最多 3 层，防止互相委派死循环 |
| 🔑 凭据保险箱 | 网站账号、API 密钥加密保存；Bot 只知道名称，由服务端代为填写或注入环境变量，工具输出中的明文会被自动替换成 *** |
| 📧 邮件触发 | 连接一个 IMAP 邮箱后，定时任务可以设置为“收到某类邮件时”执行，邮件正文和附件一起交给 Bot |
| 👥 多团队 | 一个账号可加入多个团队并随时切换；每个团队的 Bot、对话、模型服务商、凭据、邮箱设置、附件和云电脑完全隔离；成员分所有者 / 管理员 / 成员三种角色 |
| 📜 审计与用量 | 审计日志记录每次工具调用、审批、凭据使用与成员/设置变更；用量页按天、按 Bot 统计任务和 token，可设置团队每月 token 额度 |
| 🪶 飞书 | 团队配置一个飞书自建应用后，成员用绑定码绑定自己的飞书账号：单聊直接派活，群聊里 @机器人（能分清是谁说的）；支持文字、富文本、图片、文件；结果以 Markdown 卡片发回（群里回复原消息），审批和切换 Bot 是卡片按钮；默认用**长连接**接收消息，不需要公网地址，也支持事件回调地址（校验 Token、签名，支持加密）；飞书和 Lark 都可以 |
| ✈️ Telegram | 团队配置一个 Telegram 机器人后，成员连接自己的聊天即可在 Telegram 里派活（文字 / 图片 / 文件）、收结果、点按钮审批、切换 Bot；用长轮询，不需要公网地址 |
| 👥 群聊协作 | 2～6 个 Bot 和你在同一个对话里：@ 点名谁回答；协调者用 ask_members **并行分派**子任务（各自在子线程里同时做，完成后自动汇总回群里），或用 handoff 交给某个成员（做完自动交回协调者）；**群聊看板**记录目标、分工、结果和共享产出；Bot 发言时你可以**插话排队或打断**；连续接力有上限 |
| 🧭 浏览器 | 文字快照 + 视觉快照（截图上标注元素编号，多模态模型可“看着”操作）；支持 iframe、悬停、下拉、拖拽、坐标点击、上传、下载、等待、多标签页、表格提取 |
| 📊 Canvas 画布 | Bot 用 React 写数据看板、对比、可交互小工具，在**聊天旁边**实时打开（`canvas_write` 发布、`canvas_edit` 局部修改、`canvas_read` 读取）。内置组件库 `@openbot/canvas`（指标卡、可排序表格、柱/折线/面积/饼图、标签页、提示、进度），自动适配深色模式；发布前服务端校验语法和导入，页面运行出错时一键「让 Bot 修复」；每次修改留历史版本，可查看、恢复；页面里的按钮可以直接向 Bot 提问；点「选择元素」选中页面上的一块，写一句话，Bot 只改这一处；单聊和群聊都能用。运行时在沙箱 iframe 里编译渲染，拿不到你的登录状态 |
| 🗂️ 成果 | Bot 用 publish_page 发布网页报告（带版本），产出的文件和截图自动归档到「成果」页；网页可一键生成公开分享链接，始终在沙箱中展示 |
| 🛡️ 审批 | 三种模式：**智能**（默认：只读命令、写工作区、普通点击直接执行；**云电脑里的删除先自动备份到回收站再执行，可以撤销，不用问你**——认不准要删哪些路径时才问；**本机 Agent 用默认工作目录（`data/agents/<Bot>`）时，效果不出这个目录的命令全部直接执行**（转码、生成、复制、删除自己的产物都不问），写到或删到工作目录以外、推送、提权、往外发数据、结束进程、操作其他应用和系统设置才问——这是按效果落在哪里判断，不是按命令名猜；每次运行前会给这个工作目录做快照（写时复制克隆，不占空间），运行里删掉、改掉的文件可以在回复下方「工作目录的改动」里一键恢复，保留最近 5 次、最多 3 天；工作目录指向真实项目的本机 Bot 仍只放行只读命令；付款/提交类按钮、上传、填凭据先问你）/ 每次都问 / 全自动；可以写「允许 / 询问」规则细到命令或网址（卡片上点「以后这类都允许」会生成规则，注意本机的 `rm *` 规则放行所有删除且没有备份），卡片上写明为什么需要确认 |
| 🖼️ 图片生成 | 和对话模型一样挂在服务商下面（同一个 Key）：「模型」页的**「图片模型」标签**（`/models?tab=image`）集中管理——登记图片模型（OpenAI 的 gpt-image-1 / dall-e-3，或任何提供 `/images/generations` 的 OpenAI 兼容服务：xAI、智谱 CogView、硅基流动…；可填单张估价）、自定义描述试生成一张、看哪些 Bot 在用和近 30 天张数、**给每个 Bot 选图片模型**（也可在 Bot 自己的设置里选），选了才有 `generate_image` 能力（可传工作区里的图片当参考图）。生成的图保存到 `/workspace/images`、登记到「成果」并显示在对话里。团队级只有一个设置：**24 小时内最多生成几张**（默认 50，0 = 不限制，图片标签和「用量」页都能看），到了上限 Bot 会被告知停止；「用量」页显示张数和估价。没给 Bot 选图片模型时，用户要图，Bot 会告诉他去哪里设置，而不是自己用代码画一张凑数，也不许改用第三方在线图片服务 |
| 🎬 录制生成技能 | 在云电脑画面里点「录制」，自己操作一遍，系统把打开、点击、输入、选择整理成技能草稿（密码等不记录内容，付款/提交类步骤标出来），确认后存给 Bot |
| 🧬 复制 Bot | 一键复制设置、技能、定时任务（默认暂停）和头像，不复制对话和记忆 |
| 📦 Bot 模板 | 把 Bot 的角色、技能、定时任务、审批规则（可选记忆）导出成文件，分享或导入到别的团队；密钥不会导出；内置几个常用模板 |
| 📋 每日简报 | 主 Bot 每天定时汇总所有 Bot 做完了什么、哪里失败、哪些在等你确认，发到「每日简报」对话并推送 |
| 📱 PWA 与系统推送 | 可安装到桌面 / 手机主屏幕；关掉网页后，任务完成、失败、需要确认时也会弹系统通知（Web Push） |
| ✅ 请你审阅 | Bot 用 request_review 提交成果，你在卡片上「通过」或写修改意见退回，结论自动回到 Bot 继续；群聊里多人协作时，Bot 能分清是哪位成员说的话 |
| 🔍 自动审核 | 只有你本人说的话才算指令：一次运行读过网页、搜索结果、连接器数据、邮件、Webhook 之后，智能模式按风险放行的操作要先交给模型复查“这一步是不是你要的”，不是就弹卡片；带长参数的网址也要复查；你自己定的允许规则、始终允许、全自动不受影响 |
| 🍪 导入浏览器登录 | 在保险箱页面选择本机 Chrome / Edge / Brave 里已经登录的网站，把登录状态带到云电脑（只解密选中的网站，macOS 会弹窗请你授权；只有管理员能用） |
| 🐙 GitHub 触发 | 定时任务可以监听仓库的 PR、Issue、评论、代码审阅、推送、CI 失败；每分钟查询一次（ETag 条件请求，不需要公网地址），忽略令牌主人自己的操作 |
| 📮 Bot 专属邮箱 | 连接邮箱后每个 Bot 有一个加号地址（me+ob-xxxxxx@…）：发给它的邮件由它处理，同一封邮件的往来进同一个对话；Bot 用 send_email 回信，**每封都先给你看草稿**（全自动模式也一样） |
| 💬 Slack | Socket Mode 连接（不需要公网地址），提供一键创建应用的配置；私聊派活、频道里 @它（回复在消息串里）；审批按钮直接点；先绑定账号才能用 |
| 🔌 连接器 | 一键接入 Notion、Linear、Jira / Confluence、Asana、Sentry、Stripe 等官方远程 MCP：按 MCP 规范自动发现授权服务器、动态注册、PKCE，不需要自己注册应用；GitHub 等用保险箱里的令牌；每个 Bot 可选用哪些；消息里 `@名字` 点名使用 |
| 🔗 模板分享链接 | 生成链接，别人在「新建 Bot」里粘贴就能导入（不含密钥，可选是否带记忆），可以随时更新或停止分享 |
| 🧳 导入记忆 | 把一段提示词发给 ChatGPT / Claude 等，粘贴它列出的关于你的信息，逐条确认后存成记忆 |
| 📱 iMessage | 用手机给 Bot 发 iMessage，结果和审批请求发回手机（回复「允许」「拒绝」）；需要 macOS 的「完全磁盘访问权限」；先从手机发绑定码证明号码是你的，陌生号码一律忽略 |
| ⚡ 快捷对话 | 任何页面按 ⌘K 直接发消息；生成快捷对话令牌（只能用来发快捷消息），配合「快捷指令」App 绑定全局快捷键，`wait: true` 时直接返回回复 |
| 📲 操作手机 | Bot 可以操作连在电脑上的 Android 手机（ADB + DroidRun Portal，也支持远程 ADB）和 iPhone / iOS 模拟器（WebDriverAgent）：读界面树、截图、点击、滑动、输入、打开应用、传文件；保险箱里的凭据可直接填进手机输入框，模型看不到明文；网页「云电脑与设备」页能看实时画面和接管，也能录制操作生成技能；可以给手机操作单独选一个模型 |
| 🌐 中英文界面 | 网页界面有简体中文和英文，按浏览器语言自动选择 |
| ⚡ 实时 | 通过 SSE 实时显示模型输出和每一步工具调用，可随时停止 |

## 架构

```
Next.js（apps/web）──REST + SSE──▶ Fastify API（apps/server/src/api.ts）
                                        │
                     Postgres ◀─────────┼─────────▶ Redis（BullMQ 队列 / 定时任务 / 事件 pub-sub / 审批）
                                        │
                              Worker（apps/server/src/worker.ts，可开多个）
                                ├─ 智能体循环：Vercel AI SDK streamText + 多步工具调用
                                ├─ 模型层：openai-compatible / anthropic / openai
                                ├─ MCP 客户端
                                └─ 云电脑：Docker 容器内的 sandbox daemon（sandbox/daemon.mjs）
```

## 客户端

| 客户端 | 说明 |
|---|---|
| 🖥️ 桌面版（[apps/desktop](apps/desktop/README.md)） | macOS / Windows / Linux。安装包自带数据库和 Niuma Bot 服务，**装上就能用**，不需要 Docker、Node 或服务器；第一次打开选「在这台电脑上使用」或「连接团队服务器」。还有托盘常驻、全局快捷对话、系统通知 |
| 📱 iPhone（[apps/ios](apps/ios/README.md)） | SwiftUI 原生 App，iOS 17+：对话、附件、成果预览、审批、问卷、待办收件箱 |
| 🤖 Android（[apps/android](apps/android/README.md)） | 原生 App，Android 8.0+，功能同 iPhone |
| 🧩 Chrome 扩展（[apps/extension](apps/extension/README.md)） | 让 Bot 用你自己的浏览器上网 |
| 🌍 网页 / PWA | 任何浏览器打开部署地址即可，手机上可添加到主屏幕 |

### 桌面版

从 [Releases](../../releases) 或 desktop-release 工作流的产物下载对应平台的安装包（`Niuma-Bot-<版本>-<系统>-<架构>`）。目前安装包**没有签名**，只适合内部测试：macOS 第一次打开需要在「系统设置 → 隐私与安全性」里点「仍要打开」，Windows 会弹 SmartScreen 提示。打包、发布和签名见 [apps/desktop/RELEASING.md](apps/desktop/RELEASING.md)。

## 部署到服务器

一条命令拉起整套服务（含自动 HTTPS、登录、云电脑）：见 **[deploy/README.md](deploy/README.md)**。

### 手机使用

在手机浏览器打开已部署实例的 HTTPS 地址，用同一个账号登录。底部导航可打开「对话」「待处理」「成果」，团队和账号设置在「更多」。

- iPhone：在 Safari 的分享菜单里选择「添加到主屏幕」。
- Android：在 Chrome 菜单里选择「安装应用」或「添加到主屏幕」。
- 从主屏幕打开后，可在「更多 → 账号设置 → 系统通知」开启本机推送。

## 快速开始（本机开发）

依赖：Node.js ≥ 22、Docker。

```bash
cp .env.example .env            # 然后把 SECRET_KEY 改成随机值：openssl rand -hex 32
npm install
docker compose up -d            # Postgres(5433) + Redis(6380)
npm run db:push                 # 建表
npm run sandbox:build           # 构建云电脑镜像（约 1GB，首次需要几分钟）
npm run dev                     # 同时启动 API(4000)、Worker、Web(3000)
```

打开 http://localhost:3000，第一次会让你创建管理员账号，然后：

1. **模型** → 添加 → 点预设（如 DeepSeek）→ 填 API Key → 保存 → 测试连接
2. **Bots** → 从模板创建 → 选择服务商和模型
3. **对话** → 交代任务

> 没有 Docker 时可以设置 `SANDBOX_DRIVER=local`，命令会直接在本机 `data/workspace/` 下执行（**没有隔离，仅限开发**；浏览器功能需要本机安装 playwright）。

### 不花钱测试

`npm run mock-llm -w @openbot/server` 会启动一个本地的假模型（http://127.0.0.1:11999/v1，OpenAI 兼容）。把它添加为服务商后：消息里带「命令」会触发 bash，带「写文件」会触发 write_file，带「记住」会触发 remember。

## 本机 Agent 引擎

在 Bot 设置的「引擎」里选择本机 Agent。Niuma Bot 会自动检测 CLI 是否已安装。

| | Codex | Claude Code | Antigravity |
|---|---|---|---|
| 调用方式 | `codex exec --json`，续接用 `codex exec resume <thread>` | `claude -p --output-format stream-json`，续接用 `--resume <session>` | `agy -p --output-format stream-json`，续接用 `--conversation <id>` |
| 工作目录 | 默认 `data/agents/<botId>`，可改成任意项目路径 | 同左 | 同左 |
| 权限 | 沙箱级别：只读 / 可写工作目录 / 完全访问 | 「先征求同意」时通过 `--permission-prompt-tool` 把权限请求转成 Niuma Bot 审批卡片（`apps/server/agent-bridge/approval-mcp.mjs`）；「全部自动」= `bypassPermissions` | 通过 `PreToolUse` 钩子（`apps/server/agent-bridge/agy-approval-hook.mjs`）把权限请求转成 Niuma Bot 审批卡片；「全部自动」= `--dangerously-skip-permissions` |
| 上下文 | 首轮把角色、记忆、技能清单放在任务前 | 每轮用 `--append-system-prompt` 注入 | 首轮把角色、记忆、技能清单放在任务前 |
| MCP | 通过 `-c mcp_servers.*` 传入 | Bot 配置的 MCP 服务通过 `--mcp-config` 传入 | 运行期间合并写入工作区 `.agents/mcp_config.json`，结束后还原 |

- 使用的是你本机已登录的账号和配置（包括 `~/.claude`、`~/.codex`、`~/.gemini/antigravity-cli` 里的设置），费用计入该账号。
- Agent 在回复里写 `<remember>…</remember>` 时，内容会自动存入这个 Bot 的长期记忆。
- 本机 Agent 运行在 worker 所在的机器上（不在 Docker 云电脑里），登录信息也只留在本机。
- **审批的覆盖范围（Claude Code）**：它以 `acceptEdits` 运行，改文件（Edit / Write / MultiEdit / NotebookEdit）由 Niuma Bot 的钩子交给审批策略判断（「每次都问」和读过外部内容后的自动审核都对它们生效）；其余需要权限的操作走审批卡片。**已知的例外**：工作目录内的 `rm`、`mv` 由 Claude Code 自己放行，不经过审批，也没有删除前备份（工作目录之外的操作仍会走审批卡片）。工作目录默认是 `data/agents/<botId>` 这样的暂存目录，如果把它改成真实的项目路径，请留意这一点。

### DeepSeek Harness

在 Niuma Bot Worker 所在机器安装官方 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，确认服务进程的 `PATH` 能找到 `dsh`。可在 Harness 的模型设置中保存 API Key，也可通过服务进程的 `DEEPSEEK_API_KEY` 提供。

1. 打开「模型 → 本机引擎」，在 **DeepSeek Harness** 卡片上检测 ACP 或测试默认模型。
2. 在 Bot 设置中选择 **DeepSeek Harness**。工作目录留空时使用 `data/agents/<botId>`。模型留空时沿用 Harness 的会话设置。
3. 在会话中发送任务。Niuma Bot 会保留 Harness 的会话 ID，并将 Harness 发出的权限请求显示为审批卡片。

如果 API 和 Worker 分开部署，两侧都需要安装 CLI 并配置相应凭据，页面上的连接检测由 API 执行，Bot 任务由 Worker 执行。

### Agent 向你提问

Agent 遇到自己拿不了主意的事，会在对话里弹出一张表单（单选、多选、可以自己写「其他」、选项带说明），你提交后答案回到 Agent 手里，它接着往下做。统一的问题格式就是表单字段，每个引擎只需要一个很薄的翻译（`apps/server/src/lib/question-adapters.ts`），引擎的声明在 `ENGINE_CAPABILITIES.question`。

| 引擎 | 怎么接 | 状态 |
|---|---|---|
| 模型 API | 自带 `request_user_form` 工具 | 可用 |
| Claude Code | 原生 `AskUserQuestion`：审批桥收到权限请求，答案放进 `updatedInput.answers` | 可用（智能、全自动模式都用真实 CLI 验证过） |
| Antigravity | 原生 `ask_question`：`PreToolUse` 钩子拒绝这次调用，答案写在拒绝理由里，模型据此继续 | 智能 / 每次都问模式用真实 CLI 验证过；**全自动模式下钩子会不会被调用没有验证** |
| Codex | 没有原生提问工具；通过 MCP 桥提供 `request_user_form`，指令里要求模型用它 | 用真实 CLI 验证过一次；靠模型照指令使用，不保证每次都用 |
| DeepSeek Harness、通用 ACP | 同 Codex（经桥提供 `request_user_form`） | **没有验证**，不确定它们会不会用 |

实测过的死路：MCP 标准的 `elicitation/create` 在 `codex exec` 里会被自动 decline，没法用来向用户提问。

### 本机 Agent 使用云电脑

Codex / Claude Code 始终在本机运行，但可以通过 Niuma Bot 的 MCP 服务（`agent-bridge/approval-mcp.mjs`）操作云电脑（Bot 设置里的「可以使用云电脑」，默认开启）：

- `browser_*`：云电脑里的浏览器（登录状态保留，实时画面可见，每个 Bot 自己的标签页）
- `cloud_bash` / `cloud_read_file` / `cloud_write_file` / `cloud_list_files`：在云电脑上执行（加 `cloud_` 前缀，和本机自带的命令、文件工具区分）
- `list_secrets` / `browser_fill_secret` / `request_human_takeover` / `publish_page`
- `copy_to_cloud` / `copy_from_cloud`：本机工作目录 ↔ 云电脑互传文件（最大 50 MB）。上传只能传工作目录里的文件；取回只能放进工作目录下的 `from-cloud/`，拒绝隐藏文件、软链接和硬链接（MCP 桥不在 Codex 沙箱里，`.git/hooks`、`package.json` 这类会被自动执行的文件不能让它改）。Codex 设成「只读」时不提供 `copy_from_cloud`

**云电脑上的操作交给另一个模型**：Bot 设置里「云电脑上的操作交给」默认是 Agent 自己；选成某个服务商的模型后，本机 Agent 只拿到 `cloud_task`（以及传文件的两个工具），把云电脑上的事整段交给这个模型完成，拿回结果摘要：
- 浏览器操作步骤多、每步都带页面内容，交给便宜的模型能省下 Codex / Claude 的额度；也可以选能看图的模型
- 网页原文不进本机 Agent 的上下文，网页里的恶意指令更难影响到你的 Mac（但摘要仍可能夹带，不能当成绝对的隔离）
- 子任务的每一步照样审批、审计，实时显示在原对话里；点「停止」会一起停下；用量单独记一条（`runs.trigger = 'cloud'`，不算一次任务）

点「停止」时，这次运行在云电脑上启动的命令（包括后台进程）会一起结束（模型 Bot 也一样）。

这些工具在 Niuma Bot 服务端执行（`/api/internal/tools*`，每次运行独立的 token，运行结束即失效），审批、审计、凭据脱敏和模型 Bot 完全一样；Claude Code 用 `--allowedTools mcp__openbot` 避免重复确认，Codex 的工具超时调到 1 小时以便等审批。

## 测试

```bash
docker compose up -d && npm run sandbox:build   # 需要 Postgres、Redis 和云电脑镜像
npm test -w @openbot/server                     # 全部服务端测试，约 1 分钟
(cd apps/server && node --import tsx --test --test-global-setup=test/global-setup.ts test/86-migrations-in-sync.test.ts)   # 只跑某个文件
npm test -w @openbot/desktop                    # 桌面端
```

改了 `apps/server/src/db/schema.ts` 要用 `npm run db:generate -w @openbot/server` 生成迁移：`86-migrations-in-sync` 测试会检查迁移文件和表结构是否一致（开发时用的 `db:push` 不会生成迁移，桌面版和服务器升级只认迁移）。

测试会自建独立环境（`openbot_test` 数据库、Redis 第 1 号库、独立端口、假模型、模拟 Telegram、测试邮件服务器、单独的云电脑容器前缀），跑完自动清理，不影响开发数据。

## 目录

```
apps/server/src
  api.ts / worker.ts        入口
  agent/run.ts              智能体循环（流式、审批、取消、持久化）
  agent/prompt.ts           系统提示词
  agent/approval.ts         审批策略
  agent/tools/              内置工具、MCP 桥接
  agent/external.ts         本机 Agent（Codex / Claude Code / Antigravity）驱动
  mobile/                   操作手机（adb.ts：Android，ios.ts：iPhone / 模拟器）
  lib/command.ts            找到并启动本机 CLI（含 Windows 的 npm .cmd 解析）
  models/registry.ts        模型服务商与预设
  sandbox/index.ts          云电脑管理（docker / local 驱动）
  queue/index.ts            任务队列、定时任务
  routes/                   REST API
apps/web                    Next.js 前端
apps/desktop                Electron 桌面版（内置 Postgres、Redis 和服务）
apps/ios / apps/android     手机 App
apps/extension              Chrome 扩展（让 Bot 用你自己的浏览器）
sandbox/                    云电脑镜像（Dockerfile + daemon）
deploy/                     服务器部署（Docker Compose + Caddy）
website/                    官网
```

## 安全说明

- 网页使用账号密码登录（首次访问创建管理员和第一个团队，之后在「团队设置」里添加成员）；所有接口按当前团队隔离，访问其他团队的资源一律返回 404；会话为 httpOnly Cookie，登录有失败次数限制。
- `ADMIN_TOKEN`（可选）供脚本调用 API：`Authorization: Bearer <token>`，用 `x-openbot-team: <团队ID>` 指定团队（默认 `default`）。
- API 默认只监听 127.0.0.1；对外提供服务请用 `deploy/` 里的配置（Caddy 自动 HTTPS）。
- 云电脑容器以非 root 用户运行，限制 2 CPU / 2GB 内存 / 512 进程，端口只绑定到 127.0.0.1，并用随机 token 鉴权。
- MCP 的 stdio 服务运行在 worker 所在机器上，不在容器里，只配置你信任的命令。

## 路线图（与 Grok Bot 的差距）

- [x] 通知与收件箱、实时画面与接管、多媒体、长对话压缩、审批不占运行名额
- [x] 登录、HTTPS 一键部署
- [x] 委派结果回流、凭据保险箱、邮件触发
- [x] 多团队隔离（每个团队独立的数据和云电脑）
- [x] Telegram 双向对话（派活、结果、审批按钮、切换 Bot）
- [x] Bot 群聊（@ 点名、并行分派、交接、看板、插话 / 打断、审阅）
- [x] 录制生成技能、远程桌面接管（处理登录和验证码）
- [x] 凭据保险箱、审计日志、用量统计与限额
- [x] 智能审批、Bot 模板、每日简报
- [x] PWA（可安装、系统推送）
- [x] 飞书入口（长连接 / 事件回调）
- [x] Slack 入口
- [x] 桌面版（自带服务，装上就能用）、iPhone / Android App
- [x] Bot 操作手机（Android / iPhone）
- [ ] 企业微信入口
- [ ] 桌面版签名与自动更新；手机 App 后台推送

## 许可证与企业服务

Niuma Bot 采用 **AGPL-3.0 + 商业双许可（Dual Licensing）** 模式：

- **开源版（[GNU AGPL-3.0](LICENSE)）**：完整源代码公开，个人使用、技术研究、以及企业**不修改源码**的内部评估与部署免费。你编写的技能（Skills）、独立对接的外部 MCP 服务以及 Bot 产出的所有成果均归你所有，不受 AGPL 传染。
- **企业商业授权与服务（[COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md)）**：提供**专属云托管版**（单租户独立实例、免运维 7×24 运行）、**企业私有化部署与商业双许可**（豁免 AGPL 传染、闭源二开、白标去品牌），以及**行业化工作流定制交付与年度维保（SLA）**。详情见[企业方案页](website/pricing.html)，可[在线预约 1v1 演示](https://t136hk4p6g.feishu.cn/share/base/shrcn8KhvleidaicIKULJ0jV8Xe?theme=light)或发邮件至 [jasonai888888@gmail.com](mailto:jasonai888888@gmail.com)。
