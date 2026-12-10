# Niuma Relay：没有域名也能从外网访问本机 Niuma Bot

状态：设计稿 v3（2026-12-09），未实现、未验证。
v2 → v3：第一阶段只做 Routine Webhook，免费用户登录 Niuma 账号后可用（§0.5）；飞书走长连接不需要 Relay，企业微信受备案主体校验限制用不上；网页访问推到 P2。
v1 → v2：中转改为部署在 Cloudflare Workers + Durable Objects 上；补充隐私、访问门、旧回调路径、离线 Webhook 等问题；增加方案对比和成本估算。

## 0. 背景与结论

**要解决的问题**：选了「在这台电脑上使用」（本机模式）的用户，Niuma Bot 只在 `127.0.0.1` 上运行。他们想用手机打开，或者接收飞书、企业微信、Routine 的外部回调，就需要一个公网地址。

**现在的做法**：`deploy/start-mobile-tunnel.sh` + `deploy/Caddyfile.local-tunnel` + `deploy/setup-cloudflare-webhooks.sh`。用户要有自己的域名和 Cloudflare 账号，要建 Tunnel、粘贴令牌、配置 Access 规则，还要一直开着终端。小白用户做不到。

**结论**：
- 我们自己运营 **Niuma Relay**，给每台电脑分配一个 `<随机串>.niumahook.stream` 地址。用户在桌面端打开一个开关就能用。
- Relay 运行在 **Cloudflare Workers + Durable Objects（下称 DO）** 上：每台设备对应一个 DO。只需要一条通配符 DNS，不收流量费，没有服务器要维护。
- 现有的 `/api/nodes/ws` 长连接**不能直接拿来用**，因为它连的是本机模式下用户自己电脑上的服务器。能复用的是 `node-client.ts` 里的写法：重连退避、心跳、`tlsTrustForHost`。
- `start-mobile-tunnel.sh` 保留，给想用自己域名的高级用户和私有化部署。

## 0.5 第一阶段只做 Routine Webhook（2026-12-09 确定范围）

P1 只让 **Routine 的 Webhook**（GitHub、Linear、支付、表单工具等外部服务的回调）能到达本机，**不开放手机或浏览器访问网页**，也**不转发飞书和企业微信的回调**（原因见下一小节）。下文 §5–§9 里和网页访问相关的部分（SSE、远程画面、访问门、扫码授权、流量控制、iOS 改动）都推到 P2。

### 各渠道在本机模式下的情况（2026-12-09 查证）
| 渠道 | 本机模式下怎么接收 | 需要 Relay 吗 |
|---|---|---|
| 飞书 | 长连接，是默认方式（`apps/server/src/routes/feishu.ts:82` 默认 `mode: 'ws'`，实现在 `lib/feishu/ws.ts`），不需要公网地址 | 不需要 |
| 企业微信 | 回调域名必须是企业自己备案的域名（见下） | 用不上 |
| Routine Webhook | 外部服务主动调用 | **需要** |

**企业微信为什么用不上**（依据开发者社区的官方问答和大量报错反馈；官方回调文档 90238、90930 里没有写，是后台配置时才校验）：
1. 企业做过认证后，配置「接收消息服务器 URL」会校验域名：要求「备案主体与当前企业主体相同或有关联关系」。服务商提供的域名、个人备案的域名都不行。`niumahook.stream` 托管在海外、没有备案、主体也不是用户的公司，一定过不了。没有认证的企业是否也受这条限制，没有查到明确说法。
2. 2022-06-20 之后新建的自建应用必须配置「企业可信 IP」才能调用接口，否则报 60020，Bot 无法回复。可信 IP 只能填企业自己服务器的出口 IP。本机模式下出口 IP 是用户的宽带 IP，通常是动态的。**这一条和 Relay 无关**，是企业微信在本机模式下本身的问题，单独处理（§11-7）。

### 范围收窄后省掉的东西
| v2 里的内容 | P1 |
|---|---|
| 访问门、扫码授权、iOS/Android 改动 | 不需要。Worker 只放行 Routine Webhook 路径，其它一律 404 |
| SSE、远程画面 WebSocket、WS_* 帧 | 不需要 |
| 流量控制、分块传输 | 不需要。请求体 ≤ 1MB，一个请求一条消息 |
| 网页空闲时断开 SSE | 不需要 |
| 运行时长成本 | 每个 Webhook 只占用 DO 几十毫秒；内测阶段免费版就够，正式上线用 $5/月的付费版（§7.1） |

### 协议简化
一条 WebSocket 上只有一问一答，消息用 JSON：
```
DO → 设备  {type:"req", id, method, path, query, headers, bodyB64}
设备 → DO  {type:"res", id, status, headers, bodyB64}
```
§5 的二进制分帧留给 P2。握手、签名、协议版本号、心跳都和 §5 一样。

### 放行的路径
- `POST /api/webhooks/routines/:id`（`apps/server/src/routes/hooks.ts:126`）
- 旧路径 `/api/hooks/routines/:id`（`hooks.ts:127`）**不放行**。用户开启 Relay 后拿到的是新地址，本来就要重新填写，没必要多暴露一个入口。

### Routine 接口适合转发（已核对代码）
- 先鉴权再处理：支持 Bearer、`X-Webhook-Secret`、`?key=`、HMAC-SHA256 签名头；不存在的 id 和密钥错误返回同样的 401，不暴露哪些 id 存在。
- 很快返回：任务开始返回 200 和 `runId`，上一次还没跑完就排队返回 202。
- HMAC 校验（`lib/webhook-rules.ts:54`）**不检查时间戳**，所以过几个小时再补发，签名照样能通过。
- 鉴权失败的限流按 `req.ip` 计算，所以桌面端转发时必须用真实访客 IP **覆盖** `X-Forwarded-For`（§6），否则一台设备的所有请求会被当成同一个 IP，或者能被伪造的 XFF 绕过。

### 设备离线时：暂存并先替本机回复
外部服务的重试规则各不相同，很多只重试几次，电脑一合盖就会丢事件。这是 P1 的核心功能。
- 设备在线：实时转发，等待本机的响应，10 秒超时。
- 设备离线或超时：请求原样存进 DO 的 SQLite（每台最多 500 条、24 小时，单条 ≤ 1MB），立即回复 `202 {ok:true, queued:true, relay:true}`。外部服务看到 2xx 就不会再重试。
- 设备重新上线后按收到的顺序补发，本机返回 2xx 才删除这一条；返回 4xx（密钥已改、任务已删除或暂停）直接丢弃，并在桌面端的访问记录里显示出来；返回 5xx 或超时，就保留下来下次重试，最多 5 次。
- 最多处理一次：本机已经处理了、但确认还没传回 Relay 时隧道断了，Relay 会再补发一次。现在的去重（`lib/webhook-dedup-rules.ts`）只在对方带了投递编号（`x-github-delivery`、`idempotency-key` 等）时保留 24 小时；没带编号的内容只去重 30 秒。所以：
  - Relay 给每个请求加上 `x-relay-delivery-id`，补发时保持不变；
  - **服务端改动**：把 `x-relay-delivery-id` 加到 `DELIVERY_ID_HEADERS` 的**最后**，这样对方自己的编号优先，没有编号时就按 Relay 的编号去重 24 小时。暂存的保留时间也因此定为 24 小时。
- 代价：离线期间的 Webhook 内容会**在我们的存储里最多保留 24 小时**，补发成功后立即删除。开启时的告知文案要写清楚。

### 账号：免费用户登录 Niuma 账号后即可使用（2026-12-09 确定）
本机版（免费）用户在桌面端点「登录以开启外网回调」，注册或登录一个**免费的 Niuma 账号**，就能拿到 Relay 地址。不登录不能用，也不做匿名注册。

为什么要登录
- **追责和防滥用**：限额、封禁都落到账号上，不用只靠 IP 限流去猜。
- **找回**：重装系统或换电脑后，重新登录就能把原来的地址迁移到新设备上，外部服务里填的 Webhook 地址不用改。
- **通知**：电脑离线期间积压了 Webhook、暂存快满了，可以发邮件提醒。
- **后续复用**：P2（手机访问网页）和以后升级到云托管版，用的是同一个账号。

现状：仓库里**没有**云端统一账号。`apps/server/src/routes/auth.ts` 是每个 Niuma 实例自己的登录，本机版的账号只存在用户自己的电脑上；仓库里的 OAuth 只用于连接器（`routes/connectors.ts`）。所以要新建一个轻量的 **Niuma 账号服务**，和 Relay 一起放在 Workers + D1 上（`relay.niumabots.com`）。

登录方式（建议）
| 方式 | P1 | 说明 |
|---|---|---|
| **邮箱验证码** | 做 | 不需要密码，也不需要第三方资质；邮件服务**用 Resend**（2026-12-09 定），见下方「邮件服务」 |
| GitHub 登录 | 可选 | 开发者用户多，接入简单 |
| 微信扫码登录 | 不做 | 微信开放平台的网站应用要求 ICP 备案的域名和企业主体，等国内合规问题（§11-2）定了再说 |
| Google 登录 | 不做 | 国内打不开 |

邮件服务：Resend
- 发信域名用单独的子域名，例如 `mail.niumabots.com`，在 Cloudflare DNS 里加上 Resend 要求的 SPF、DKIM 记录，再加一条 DMARC。不用 `niumahook.stream` 发信，避免用户子域名的名声影响到邮件到达率。
- 套餐：免费版每天 100 封、每月 3000 封，超出不能按量付费，**不够正式上线用**（验证码和离线提醒都算在里面）。内测阶段用免费版；正式上线前升级到 Pro（$20/月，5 万封，不限每日数量）。
- 到达率：Resend 从海外发信，**QQ 邮箱、163 邮箱可能延迟或进垃圾箱**。P1 开发时先实测；如果到达率不行，验证码邮件改走阿里云邮件推送，Resend 只发其它通知。
- 验证码：6 位数字，10 分钟有效，最多尝试 5 次；同一个邮箱 60 秒内只能发一次，每小时最多 5 次。

桌面端登录流程
1. 用户点「登录以开启外网回调」→ 用系统浏览器打开 `https://relay.niumabots.com/login?device_code=…`。不在应用里内嵌登录页，这样用户能看到真实的网址和证书。
2. 登录成功后，浏览器跳回 `http://127.0.0.1:<桌面端临时端口>/relay/callback?code=…`，或者使用设备码轮询：桌面端每 2 秒查一次，直到用户在浏览器里完成登录。用一次性 code 换取 `deviceRegistrationToken`，有效期 5 分钟。
3. 桌面端生成 Ed25519 密钥，带着 `deviceRegistrationToken` 注册公钥，拿到 `deviceId` 和子域名。
4. 之后隧道只用设备密钥鉴权，**不依赖账号登录状态**；账号会话过期也不会断开。用户在账号页移除设备，或者账号被封禁，隧道才会断。

免费额度（先定，按实际用量再调）
- 每个账号最多 3 台设备
- 每台设备每天 200 次 Webhook，每分钟 30 次（防止单个用户刷量把整个账号的额度用光，见 §7.1）
- 离线暂存每台 500 条、24 小时
- 超出额度：在线时直接转发不受影响；离线暂存满了以后，新的 Webhook 返回 `503` 让对方自己重试，并给用户发一封邮件

防滥用
- Worker 只放行上面列出的路径，其它一律 404
- 响应强制改为 `Content-Type: application/json`，去掉 `Set-Cookie`，加上 `Content-Security-Policy: sandbox`，响应体 ≤ 64KB
- 注册：同一个 IP 每小时最多注册 5 个账号；拒绝一次性邮箱的域名
- 账号 90 天没有登录、设备也没在线，就回收子域名，回收前 7 天发邮件提醒

隐私：账号只保存邮箱。界面上只写一句「回调经 Niuma 转发。了解更多」；需要账号、经过转发、离线最多暂存 24 小时这三点写在帮助页里（见「入口与界面」）。

### 先要确认的产品问题
**本机模式的用户对 Routine Webhook 的需求有多大？** 飞书走长连接、企业微信用不上之后，P1 只剩下这一个用途。不过 P1 同时把 Niuma 账号服务建了起来，P2 和以后升级到云托管版都会用到，所以即使 Webhook 的需求一般，P1 也不算白做。

### 入口与界面（2026-12-09）

原则：**只在用户真正需要公网地址时才提登录**。选本机版的用户很多就是不想用云端账号，所以首次启动的引导页、顶部导航栏都不放入口。

**文案原则**：短。每处最多一句话加一个按钮；不出现「隧道」「中转」「DO」这类词；细节放进「了解更多」链接到的帮助页，不堆在界面上。

**入口 1：Routine 的 Webhook 设置面板（主要入口）**
替换现在的提示 `routines.webhookLocalWarn`（`apps/web/components/routines.tsx:861`，原文「当前为本机地址，外部系统无法直接回调，请先配置公网域名或隧道。」）：
```
⚠ 外部服务暂时访问不到这个地址   [开启外网地址]  免费，需登录
```
- 登录完成后，面板里的地址自动换成 `https://<子域名>.niumahook.stream/api/webhooks/routines/<id>`，不额外弹提示。
- 设备离线时，地址旁边显示一个灰色标签：「离线，回调会暂存」。

**入口 2：设置 →「云电脑与设备」（`/mobile`）里的「外网回调」卡片（固定入口）**
```
未登录                                   已开启
┌────────────────────────────────┐      ┌────────────────────────────────┐
│ 外网回调                        │      │ 外网回调                  [开] │
│ 让 GitHub 等服务触发你的 Routine │      │ https://k3f9x2ab.niumahook.stream│
│ [登录并开启]  免费              │      │                          [复制]│
│ 回调经 Niuma 转发。了解更多      │      │ ● 在线 · 最近回调 ›            │
└────────────────────────────────┘      │ a***@qq.com · 退出         ⋯  │
                                         └────────────────────────────────┘
```
「⋯」菜单里放「移除这台设备」。最近回调、暂存条数都放在「最近回调 ›」点开的列表里，卡片上不展示。

**文案表**（中英文，写进 i18n）
| 位置 | 中文 | English |
|---|---|---|
| 面板提示 | 外部服务暂时访问不到这个地址 | External services can't reach this address yet |
| 面板按钮 | 开启外网地址 | Enable public URL |
| 按钮旁 | 免费，需登录 | Free, sign-in required |
| 离线标签 | 离线，回调会暂存 | Offline, requests held |
| 浏览器里访问时 | 请在桌面端开启 | Enable it in the desktop app |
| 卡片标题 | 外网回调 | Public webhooks |
| 卡片说明 | 让 GitHub 等服务触发你的 Routine | Let services like GitHub trigger your routines |
| 卡片按钮 | 登录并开启 | Sign in to enable |
| 隐私一句话 | 回调经 Niuma 转发。了解更多 | Requests go through Niuma. Learn more |
| 状态 | 在线 / 离线 · 暂存 3 条 | Online / Offline · 3 held |
| 额度用完 | 今日额度已用完，明早 8 点恢复 | Daily limit reached, resets 00:00 UTC |
| 换电脑后登录 | 沿用原来的地址？ [沿用] [用新地址] | Keep your previous URL? [Keep] [Use new] |
| 移除设备确认 | 移除后这个地址会失效。 [移除] [取消] | This URL will stop working. [Remove] [Cancel] |

「了解更多」帮助页写完整说明：需要一个免费的 Niuma 账号；回调经过 Niuma 转发、不保存内容；电脑离线时最多暂存 24 小时，补发后删除；免费额度（每台每天 200 次）。

**登录页与邮件**（`relay.niumabots.com`，同样从简）
- 登录页：「输入邮箱」→ [发送验证码] →「验证码已发到 a***@qq.com」→ 输入 6 位数字 → 「已登录，可以回到 Niuma Bot 了」
- 邮件标题：「NiumaBot 验证码：123456」；正文：「10 分钟内有效。不是你本人操作，请忽略。」
- 离线积压提醒邮件标题：「你的电脑离线，有 N 条回调待处理」

**不在桌面端里时**：用浏览器访问本机实例，登录和隧道都由桌面端主进程负责，浏览器里做不了。两个入口都只显示「请在桌面端开启」，不显示按钮。

**实现**
1. **网页 ↔ 桌面端**：preload 已经通过 `window.openbotDesktop` 暴露了一组桌面端接口（`apps/desktop/src/preload.ts:28`），在里面加上 `relay.getState()`、`relay.login()`、`relay.logout()`、`relay.removeDevice()`、`relay.onStateChange(cb)`。网页检测到 `window.openbotDesktop?.relay` 存在，才显示可以点击的入口。
2. **把地址告诉本机服务器**：现在的公网地址只从环境变量读取（`apps/server/src/lib/routines.ts:37` 的 `webhookPublicBaseUrl()`，读 `WEBHOOK_PUBLIC_URL` / `PUBLIC_URL`），运行中不会变。改为：
   - Relay 连上并拿到子域名后，桌面端调用本机服务器的一个内部接口，写入设置 `relay:publicUrl`；关闭 Relay 或移除设备时清掉；
   - `webhookPublicBaseUrl()` 优先读这个设置，没有的话再读环境变量；
   - 这个内部接口只接受桌面端调用（复用桌面端和本机服务器之间已有的鉴权方式，实现时确认），不能让网页随便改。
3. **只对 Routine 生效**：Relay 只放行 Routine 的路径，所以这个地址只能用在 Routine Webhook 上。目前 `webhookPublicBaseUrl()` 只有 Routine 在用（`apps/server/src/routes/bots.ts:753`、`bots.ts:763`）；飞书、企业微信的回调设置以后如果也要用公网地址，**不能**直接改用这个函数，否则会显示一个打不通的地址（返回 404）。在函数注释里写明这一点。

### P1 的完成标准
一台本机模式的 Mac 在 Routine 的 Webhook 面板点「免费开启外网地址」，用邮箱验证码登录 Niuma 账号后，面板里的地址自动变成公网地址；把这个地址填进 GitHub 仓库的 Webhook，推送一次代码能实时触发 Routine；合上电脑 10 分钟期间推送的代码，打开电脑后被补发并且只执行一次；一个不带投递编号的 Webhook，在模拟「确认丢失」的情况下补发两次，也只执行一次。

## 1. 方案对比

| | 设备上限 | 单台设备成本 | 流量费 | 运维 | 主要问题 |
|---|---|---|---|---|---|
| A. 用我们的账号，通过 API 给每台设备建一个 Cloudflare Tunnel | 1000 个免费；之后每个 $4.5/月（Tunnels for Platforms）；DNS 记录 Pro 版每个域名 3500 条 | 前 1000 台 $0，之后 $4.5/月 | 无 | 最少 | 超过 1000 台后成本陡增；不在线的 Tunnel 也占名额 |
| **B. Workers + DO 自建中转（选用）** | 实际上没有 | 空闲约 $0；重度使用约 $1.3/月（§7） | 无 | 少 | 要自己写分帧协议和流量控制；只能用 Cloudflare |
| C. 云服务器自建中转（v1 方案） | 实际上没有 | 服务器 + 流量 | 有（服务器出站流量） | 最多 | 要 7×24 值守；要自己做多节点路由 |
| D. frp / ngrok / Tailscale Funnel 等现成服务 | 看具体服务 | — | — | — | ngrok、Tailscale 要用户自己注册账号；frp 本质上就是 C |

选 B 的理由：从第一台设备到上万台都是同一套架构，不会在 1000 台时被迫迁移；起步成本只有 $5/月；没有服务器出站流量费。

A、B、C 都解决不了国内访问的问题，见 §11。

## 2. 目标与非目标

目标
- 用户零配置：不需要域名、不需要 Cloudflare 账号、不需要打开终端
- 地址固定：重启、断线重连、切换网络后地址不变
- 完整的 HTTP 语义：流式响应（SSE）、大文件、WebSocket（远程画面）
- 默认安全：未授权的访客看不到任何页面；只有 Webhook 路径对外开放
- 把隐私影响如实告诉用户（§8.1）

非目标（第一版不做）
- 转发用户指定的任意本机端口（P2）
- 用户绑定自己的域名（P3，用 Cloudflare for SaaS）
- 非 HTTP 协议（TCP/UDP、SSH、数据库端口）
- 端到端加密（见 §8.1 的取舍）

## 3. 整体架构

```
访客 https://k3f9x2ab.niumahook.stream/...
  │  通配符 DNS（代理模式）+ Worker 路由 *.niumahook.stream/*
  ▼
入口 Worker（无状态）
  1. 按 Host 查出 deviceId（KV，Worker 内存里再缓存 60 秒）
  2. 访问门（§8.2）：Webhook 路径直接放行；其它路径检查设备授权 Cookie 或令牌
  3. env.DEVICE.get(env.DEVICE.idFromName(deviceId)).fetch(request)
  ▼
DeviceRelay DO（每台设备一个，全局唯一）
  · 持有这台设备的隧道 WebSocket（休眠 API：ctx.acceptWebSocket）
  · 把访客请求拆成帧发给设备，把设备回的帧组装成流式 Response 返回
  · 持有访客的 WebSocket（远程画面），双向转发
  ▲
  │ wss://connect.niumahook.stream/tunnel
  │（设备主动连接；Worker 验证签名后把这个升级请求交给对应的 DO）
桌面端 RelayClient
  │  /api/*  → 127.0.0.1:<API 端口>
  │  其它    → 127.0.0.1:<Web 端口>
  ▼
本机 Niuma Bot（server + web）
```

存储
- **D1**：账号、设备、子域名、授权记录、举报、封禁
- **KV**：`host:{hostname} → deviceId`，读多写少，全球缓存；封禁时立即删除
- **DO 内存**：当前连着的隧道、正在进行的流、等待重连的 Webhook（§9）

v1 里的 Redis 在线表、多节点之间的内网转发、负载均衡都**不再需要**：`idFromName(deviceId)` 保证每台设备在全世界只有一个 DO 实例。

## 4. 身份、注册与子域名

账号：免费的 Niuma 账号，P1 用邮箱验证码登录（详见 §0.5）。只在用户打开开关时才要求登录，不影响纯本机使用。

注册流程
1. 桌面端打开开关 → 在系统浏览器里登录 Niuma 账号，换回一次性的 `deviceRegistrationToken`（§0.5 的桌面端登录流程）。
2. 桌面端本地生成一对 **Ed25519 密钥**，私钥存进系统钥匙串（macOS Keychain / Windows DPAPI）。公钥注册到 Relay，换回 `deviceId` 和子域名。
3. 之后每次连接隧道，都用私钥对 `{deviceId, ts, nonce}` 签名，不再依赖账号会话。时间戳允许 ±5 分钟误差；nonce 存在 DO 里防止重放。
4. 吊销：在账号页删除设备后，Worker 把吊销通知发给对应的 DO，DO 断开隧道，KV 里的映射也一起删除。

子域名
- 默认 8 位随机串，字符集 `[a-z0-9]`，去掉容易混淆的 0/o/1/l。不能用用户名或手机号拼。
- 自选名字（P2，增值功能）：排除保留词（www、api、admin、login、mail、connect、niuma…）、敏感词和品牌词，并且要审核。
- 换子域名：只能由用户主动操作。旧地址保留 30 天，期间显示「地址已更换」提示页，防止旧地址马上被别人抢注。
- 证书：用 Cloudflare 的通配符证书。只覆盖一级子域名，所以子域名里不能再有点。子域名不会出现在证书透明日志里。

D1 表
```
accounts(id, niuma_user_id, plan, status, created_at)
devices(id, account_id, public_key, name, platform, created_at, last_seen_at, revoked_at)
hostnames(name PK, device_id, kind: random|custom, status: active|suspended|retired, created_at, retired_at)
grants(id, device_id, kind: browser|app, token_hash, label, created_at, last_used_at, revoked_at)
abuse_reports(id, hostname, reason, reporter, status, created_at)
```

## 5. 隧道协议

DO 里跑不了 HTTP/2 服务端，所以用自己定义的二进制分帧，跑在一条 WebSocket 上。

握手（文本帧）
```
→ {type:"hello", v:1, deviceId, ts, nonce, sig, clientVersion, platform}
← {type:"welcome", v:1, hostname, limits:{maxStreams, windowKB, maxBodyMB}}
  或 {type:"reject", reason, upgradeRequired?}
```
`v` 是协议版本号。DO 只接受自己支持的版本，不支持时返回 `upgradeRequired`，桌面端提示用户升级。每次改协议都要保持对上一个版本的兼容，至少一个发布周期。

数据帧（二进制）：`[类型 1 字节][streamId 4 字节][内容]`

| 类型 | 方向 | 内容 |
|---|---|---|
| OPEN | DO → 设备 | 请求方法、路径、请求头（JSON） |
| HEAD | 设备 → DO | 状态码、响应头（JSON） |
| DATA | 双向 | 请求体或响应体的一块，每块 ≤ 64KB |
| END | 双向 | 这个方向的数据传完了 |
| RESET | 双向 | 取消：访客断开、超时、出错 |
| WINDOW | 双向 | 补充流量控制额度（字节数） |
| WS_OPEN / WS_MSG / WS_CLOSE | 双向 | 转发访客的 WebSocket |

流量控制（必须做，DO 内存只有 128MB）
- 每个流的初始额度是 `windowKB`（先定 256KB），整条连接的总额度是 8MB。
- 设备每发一块 DATA 就扣一次额度；DO 往访客那边 `writer.write()` 完成后，再回 `WINDOW` 把额度补回去。
- 反方向（访客上传）用同样的规则。
- 远程画面这类高频消息：设备先在本地合并，每 50ms 左右发一次，避免触到 DO 每秒 1000 次请求的软上限。

心跳：设备每 25 秒发一个 WebSocket 协议层的 ping。运行时会自动回复，**不唤醒 DO，也不计费**。另外每 5 分钟发一次应用层心跳，由 DO 更新 `last_seen_at`（写 D1 时要节流）。

每台设备同时只保留一条隧道。新的隧道连上来会踢掉旧的，防止两台电脑抢同一个地址。

## 6. 桌面端 RelayClient

新增文件 `apps/desktop/src/relay-client.ts`，和 `DesktopNodeClient` 平行，互不影响。
- 只在本机模式、并且用户打开了「从外网访问」时启动。
- 重连：退避参数沿用 `node-client.ts`（3 秒起步、×1.5、最长 30 秒），**再加 0–30 秒的随机延迟**。我们每次发布新版本都会断开所有设备，不加随机延迟会导致几千台设备同时重连。
- 路由：`/api/*` → API 端口，其它路径 → Web 端口，端口从 `ports.ts` 读取。**只允许这两个目标**，帧里带的任何地址都不接受。
- 改写请求头：
  - `Host` 保持公网域名，**不能改成 localhost**。`apps/server/src/lib/grok-local-roster.ts:17` 的本机校验依赖 Host 是回环地址，改成 localhost 会让外网请求被当成本机请求。
  - `X-Forwarded-For`：用 Worker 从 `CF-Connecting-IP` 拿到的访客真实 IP **覆盖**，不能追加。服务器开了 `trustProxy: true`（`apps/server/src/api.ts:49`），登录限流按 `req.ip` 计算（`apps/server/src/routes/auth.ts:87`）；如果透传访客自己伪造的 XFF，限流就能被绕过。
  - `X-Forwarded-Proto: https`，让 `auth.ts:32` 给 Cookie 加上 Secure 标记；`X-Forwarded-Host` 设为公网域名，让 `apps/server/src/routes/connectors.ts:12` 拼出正确的授权回调地址。
- 界面：设置页显示公网地址、在线状态、已授权的设备列表（可以撤销）、最近的访问记录（沿用 `recordActivity` 的展示方式），以及「授权新手机」的二维码和「立即断开」按钮。

## 7. 成本估算

依据当前文档（2026-11/12）：
- Workers Paid 每月最低 $5，包含 1000 万次请求，超出部分每百万次 $0.30。访客的每个 HTTP 请求算 1 次。
- DO 请求：每月含 100 万次，超出部分每百万次 $0.15。DO **收到**的 WebSocket 消息按 20:1 折算，发出的消息不计费；协议层的 ping 不计费。
- DO 运行时长：每月含 40 万 GB·秒，超出部分每百万 GB·秒 $12.5。每个实例按 128MB 计算。**只要还有请求在进行，DO 就处于活跃状态并计时**；休眠期间不计费。
- 文档原话：Workers「不另收出站流量和带宽费用」。

估算（每台设备每月）

| 使用方式 | 运行时长 | 消息 | 合计 |
|---|---|---|---|
| 在线但没人访问 | ≈ 0 | ≈ 0 | ≈ $0 |
| 偶尔用手机查看、收 Webhook | 每天几分钟 | 可以忽略 | < $0.05 |
| 网页每天开着 8 小时（SSE 一直连着） | 8 × 3600 × 0.125 ≈ 3600 GB·秒/天 ≈ 10.8 万/月 | 可以忽略 | ≈ $1.35 |

**对成本影响最大的是 SSE 一直挂着。** 网页在后台或空闲时应该断开 SSE（P2 要做），P2 开始前要实测验证。

### 7.1 免费版还是付费版（2026-12-09）

| 项目 | 免费版 | 付费版（$5/月） |
|---|---|---|
| Worker 请求数 | 每天 10 万次 | 每月 1000 万次，超出部分每百万次 $0.30 |
| 每次请求的 CPU 时间 | 10ms | 默认 30 秒 |
| Durable Objects | 可以用，只能用 SQLite 存储（正好是本方案用的） | 可以用 |
| DO 请求数 | 每天 10 万次 | 每月 100 万次，超出部分每百万次 $0.15 |
| DO 运行时长 | 每天 13000 GB·秒 | 每月 40 万 GB·秒，超出部分每百万 GB·秒 $12.5 |
| DO 存储 | 总共 5GB | 每月 5GB，超出部分按量计费 |
| **超出额度时** | **直接失败，到 UTC 零点（北京时间早上 8 点）才恢复** | 按量计费，不中断 |

KV 和 D1 也有各自的每日免费额度（KV 写入大约每天 1000 次），未核实具体数字；本方案只在注册设备时写 KV，影响不大。

P1 用量估算：一次 Webhook ≈ 1 次 Worker 请求 + 1 次 DO 请求 + 1/20 次（设备回复的消息按 20:1 计），DO 活跃约 0.1 秒。

| 情况 | 每天消耗 | 免费版 |
|---|---|---|
| 500 台设备 × 每天 20 次 Webhook | 约 1 万次请求、约 125 GB·秒 | 很宽裕 |
| 设备在线心跳 | 协议层 ping 不计费；应用层心跳 5 分钟一次，每台每天约 15 次 | 可以忽略 |
| 如果单设备上限是每天 1000 次 | 100 台设备同时用满，就会用光整个账号的 10 万次 | 会超 |

结论：正常用量下免费版够用，但**超出额度时所有用户的 Webhook 会同时失败**，离线暂存也跟着失效；一个用户刷量（比如 GitHub 触发了循环）就会影响所有人。另外，DO 在免费版上的 CPU 上限文档里写得不一致，需要实测。

决定
1. **开发和内测用免费版**，顺便实测真实用量。
2. **正式上线前切到付费版**（$5/月）。超出额度只是多付一点钱，不会全体中断。
3. 无论哪个版本：
   - 单设备上限定为每天 200 次、每分钟 30 次（§0.5）；
   - 任何一项用量达到每日（或每月）额度的 70% 就告警：用 Cloudflare 的用量通知，加上 Relay 自己在 D1 里按天统计。

## 8. 安全与隐私

### 8.1 隐私：流量经过云端（需要产品确认）
请求会在 Cloudflare 解密后进入我们的 Worker，**Cloudflare 和我们在技术上能看到明文**，包括对话内容和设置页里填写的模型 API Key。这和用户选择本机模式的初衷可能冲突。

- 第一版的做法：DO 只转发数据，不记录请求和响应内容；日志只保留元数据（时间、子域名、路径前缀、状态码、字节数）。**打开开关时用一句话明确告诉用户**：「开启后，从外网访问的流量会经过 Niuma 的中转服务器（加密传输，不保存内容）」。
- 如果要做端到端加密：中转只按 SNI 转发 TLS 流量，证书放在用户电脑上（由 Relay 帮忙完成 DNS-01 验证来申请）。但 Workers 做不到 TCP 层的透传，要换成方案 C，访问门也只能交给 Niuma 自己的登录。所以列为 P3 的候选，由产品决定是否需要。

### 8.2 访问门：设备授权，不需要登录 Relay
v1 要求访客登录 Relay 账号，有两个问题：iOS 应用用 Cookie 访问服务器（`apps/ios/OpenBot/MediaViews.swift:623`），没法走网页登录跳转；用户还要先登 Relay 再登 Niuma，等于登录两次。改成：

- **授权新手机或浏览器**：桌面端显示一个二维码，里面是一次性授权码，5 分钟有效。手机扫码打开 `https://<host>/__relay/claim?code=…`，Worker 在 `grants` 表里记一条授权，并在**这个子域名下**写一个 HttpOnly、Secure、SameSite=Lax 的授权 Cookie。
- **iOS / Android 应用**：同样扫码，换到一个长期令牌，之后请求时放在 `X-Relay-Grant` 请求头里。Worker 校验后把这个头删掉，再转发给设备。应用要改的只有「扫码」和「加请求头」这两处。
- 授权列表在桌面端显示，可以单独撤销。
- 通过访问门之后，Niuma Bot 自己的登录仍然有效，是第二道防线。

直接放行的路径（不经过访问门）
- `/api/webhooks/*`（规范路径：`feishu.ts:193`、`hooks.ts:126`，以及 `wecom.ts` 里的 `/api/webhooks/wecom/:teamId`）
- **旧路径**：`/api/feishu/events/*`（`feishu.ts:194`）、`/api/wecom/callback/*`（`wecom.ts:214`）、`/api/hooks/routines/*`（`hooks.ts:127`）。**待定**：是放行，还是只支持新路径并在开启时提示用户更新回调地址。建议只支持新路径：新用户本来就要重新配回调，放行的路径越少，暴露面越小。
- 这些接口直接面对公网，只能依靠它们自己的签名校验。P0 前要逐个检查一遍。

### 8.3 域名隔离与滥用防护
- 用户地址放在单独的 `niumahook.stream` 域名上，不用官网主域名。Relay 自己的页面（账号、举报）放在 `relay.niumabots.com`。
- P1 阶段有访问门挡着，外人基本看不到任何内容，被拿来钓鱼的风险很低。**加入 Public Suffix List 和完整的举报流程放到 P2**（开放任意端口时再做）；P1 只做一键封禁（返回 451）。
- 限额：每台设备的并发流数、单个请求体大小（先定 10MB，和服务器的 `bodyLimit` 一致）、每月流量；访客按 IP 限流（Cloudflare 的 Rate Limiting 规则）。

## 9. 离线与可用性

- **设备离线**：Worker 返回一个友好的「这台电脑当前不在线」页面，状态码 503，不显示 Cloudflare 的报错页。
- **离线期间的 Webhook 会丢**：合上笔记本时，飞书、企业微信只会有限次重试，Routine 的触发也就错过了。
  - P1：`/api/webhooks/*` 在设备离线时由 DO 暂存（每台最多 100 条、24 小时，单条 ≤ 1MB），设备重新上线后按顺序补发。**暂存意味着请求内容会落在我们的存储里**，要和 §8.1 的告知文案保持一致，并且补发完立即删除。
  - 不能暂存的情况：需要同步返回结果的回调（比如企业微信 URL 验证时的 echo）。这类请求在离线时直接返回 503，让对方按它自己的规则重试。
- **隧道断开**（我们发布新版本、Cloudflare 更新运行时）：正在进行的请求会失败，SSE 由网页自己重连（现在已经支持）。
- **DO 位置**：创建时固定在第一次请求附近。设备通常比访客先连上，所以一般会落在用户附近；也可以手动指定区域（`locationHint`）。

## 10. 分阶段

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| P1 只做 Routine Webhook（见 §0.5） | Niuma 账号（邮箱验证码登录）与设备注册、免费额度、随机子域名、JSON 一问一答协议、离线暂存与补发（含 `x-relay-delivery-id` 去重）、路径白名单、响应限制、限流、一键封禁、桌面端开关和访问记录 | 见 §0.5 的完成标准 |
| P2 网页访问 | 二进制分帧与流量控制、SSE、远程画面、设备授权访问门（网页 + iOS）、网页空闲时断开 SSE、账号体系；先做 §10.1 的验证 | 一台本机模式的 Mac，用手机 4G 完成扫码授权、对话（SSE）、远程画面（WS） |
| P2.5 | 转发用户指定的本机端口（每个端口一个子域名）、自选子域名、加入 Public Suffix List、举报流程 | — |
| P3 | 自定义域名（Cloudflare for SaaS）、按流量计费、国内节点、端到端加密（如果需要） | — |

### 10.1 P2 开始前要回答的问题（先写预测，结果可以推翻它们）
P1 只有 Webhook，不需要这些验证。
1. **SSE 能不能逐字推送**：经过 Worker 和 DO 后，每个 token 到达手机的延迟比直接访问 localhost 多不超过 150ms，并且不会被攒成一大块再发出。
2. **远程画面**：经过 WS_* 帧转发后，帧率不低于直连时的 80%。
3. **流量控制**：下载 100MB 文件、同时把手机网速限到 1Mbps，DO 的内存（看 Cloudflare 后台指标）保持平稳，不会持续上涨。
4. **成本**：一台设备的网页开 8 小时，第二天在 Cloudflare 账单里看到的 GB·秒数在 3600 的 ±50% 以内。

基线：先用同一套测量脚本直接测 localhost，确认脚本本身测得准（如果直连时测出来也有延迟，说明脚本有问题），再测经过 Relay 的情况。

## 11. 待定问题（需要产品决定）

1. **账号体系**：已定（2026-12-09）。免费的 Niuma 账号，P1 先做邮箱验证码登录，邮件服务用 Resend（§0.5）；**以后云托管版的注册也统一用这个账号**，免费用户升级时不用重新注册。云托管实例怎么接入这个账号（单点登录）不在 P1 范围，做云托管注册流程时再设计。
2. **国内访问**：Cloudflare 在中国大陆没有免费节点，速度和稳定性都差；要用大陆节点需要企业版的 China Network 和 ICP 备案，给用户分配子域名、对外提供内容可能还有其它合规义务。P1 影响小：调用方是外部服务的服务器，不是国内用户的浏览器；域名托管在海外，不需要备案。P2 开放手机访问时才是关键问题，需要先找懂合规的人确认。
3. **隐私立场**（§8.1）：接受「经过云端中转 + 明确告知」，还是必须端到端加密。
4. **费用**：免费用户是否可用、每月给多少额度。需要和现有定价（社区版免费 / 云托管按实例 / 私有化报价）对齐。
5. **旧回调路径**：P1 已定为不放行（§0.5）；P2 如果要转发飞书事件回调模式，再决定是否放行 `/api/feishu/events/*`。
6. **开源边界**：Relay 的代码是开源（AGPL）还是只作为云服务提供？私有化部署的客户是否需要自己搭一套（那样他们就得有 Cloudflare 账号）。
7. **企业微信在本机模式下怎么办**（和 Relay 无关）：回调域名要企业自己备案、出口 IP 要固定。可选做法：界面上说明这两个前提，并引导使用 `deploy/start-mobile-tunnel.sh` 配合企业自己的域名；或者查证企业微信「智能机器人」有没有不需要公网地址的接入方式（未核实）。
8. **P1 值不值得做**：只剩 Routine Webhook 一个用途，需要先确认本机模式用户的需求（§0.5）。

## 12. 对现有代码的改动

| 位置 | 改动 |
|---|---|
| `apps/relay/`（新增） | Worker + DeviceRelay DO + D1 迁移脚本 + `wrangler.toml`；Niuma 账号服务：邮箱验证码登录、账号页（设备列表、移除设备、用量） |
| `apps/desktop/src/relay-client.ts`（新增） | 见 §6 |
| `apps/desktop` | P1：`preload.ts` 增加 `openbotDesktop.relay.*` 接口；Relay 连上后把地址写进本机服务器的设置（§0.5「入口与界面」）。P2：授权二维码、授权列表 |
| `apps/web` | P1：Routine Webhook 面板的「免费开启外网地址」入口（替换 `routines.webhookLocalWarn`）；`/mobile` 页面的「外网回调」卡片；对应的中英文文案。P2：网页在后台或空闲时断开 SSE（§7）、扫码授权落地页 |
| `apps/ios` / `apps/android` | 扫码换取长期令牌，请求时带 `X-Relay-Grant` 头 |
| `apps/server` | P1：在 `lib/webhook-dedup-rules.ts` 的 `DELIVERY_ID_HEADERS` 末尾加上 `x-relay-delivery-id`（§0.5），补一个单元测试；`webhookPublicBaseUrl()` 优先读设置 `relay:publicUrl`，并新增只给桌面端用的写入接口。其它基本不改。P0 前逐个检查放行的 Webhook 接口有没有签名校验；确认 `connectors.ts:12` 用 `x-forwarded-host` 拼出的回调地址正确 |
| `deploy/` | 保留 `start-mobile-tunnel.sh`，README 里说明它是「自带域名」的高级方案 |
| `/api/nodes/ws` | 不改 |

## 附：参考文档
- Durable Objects 限额：https://developers.cloudflare.com/durable-objects/platform/limits/
- Durable Objects 计费：https://developers.cloudflare.com/durable-objects/platform/pricing/
- Durable Objects WebSocket 最佳实践：https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- Workers 限额：https://developers.cloudflare.com/workers/platform/limits/
- Workers 计费：https://developers.cloudflare.com/workers/platform/pricing/
- Resend 价格与额度：https://resend.com/pricing 、https://resend.com/docs/knowledge-base/account-quotas-and-limits
- Tunnels for Platforms：https://developers.cloudflare.com/tunnel/features/tunnels-for-platforms/
- DNS 记录上限：https://developers.cloudflare.com/dns/manage-dns-records/
- 企业微信「域名主体校验未通过」官方问答：https://developer.work.weixin.qq.com/community/question/detail?content_id=16384636813953214351
- 企业微信「域名归属校验 / 域名主体校验」常见问题：https://developer.work.weixin.qq.com/community/article/detail?content_id=16526195469746891698
- 企业微信 60020 与企业可信 IP：https://developer.work.weixin.qq.com/community/article/detail?content_id=16393566093602657085
- 企业微信接收消息与事件：https://developer.work.weixin.qq.com/document/path/90238

## 13. P1 实现记录（2026-12-10）

和设计稿不同的地方（以代码为准）：
- **代码位置**：Relay 放在仓库根目录的 `relay/`，不在 `apps/` 下，避免把 wrangler 加进根目录的 npm 工作区和锁文件。桌面端是 `apps/desktop/src/relay-tunnel.ts`（不依赖 Electron，可直接测试）和 `relay-client.ts`。
- **地址怎么告诉本机服务器**：不用设置项加内部接口，改成桌面端写本机服务器数据目录里的 `relay/public-url.json`（`apps/server/src/lib/relay-public-url.ts`）。网页改不了文件，也就不需要单独鉴权。
- **地址的优先级**：管理员配置的 `WEBHOOK_PUBLIC_URL` / `PUBLIC_URL` 优先，其次才是 Relay 地址。
- **DO 按子域名建**（`idFromName(hostname)`），不是按 deviceId：Worker 不用查 KV，换电脑沿用地址时 DO 不变。KV 没有用到。
- **本机 Niuma Bot 没开**：设备回 `unavailable`，中转先存着、不算重试次数、暂停补发；设备每 10 秒探测一次本机，恢复后发 `ready` 继续补发。
- **退出**：只有一个「退出」操作：这台设备作废、地址失效，地址留在账号下 30 天，重新登录可以沿用。没有单独的「移除这台设备」。
- **Relay 地址**：桌面端默认 `https://relay.niumabots.com`，开发和测试时用环境变量 `NIUMA_RELAY_ORIGIN` 指向本地 wrangler dev。
- **「了解更多」**：先做成卡片里展开的一段说明，没有单独的帮助页。

已验证：
- Relay 测试（11 项）：登录、配对、注册、实时转发、请求头处理、路径白名单、离线补发、永久离线时按 24 小时到期清理、4xx 丢弃、本机没开时暂停与恢复、签名防重放、退出与沿用地址、限流、设备数上限。
- `apps/server/test/relay-real.manual.ts`（5 项，测试环境的真实 API + 假模型）：公网地址返回、GitHub 原始 JSON 签名实时触发运行、正文改动或密钥错误返回 401、离线补发触发运行、同一中转编号只执行一次、退出后地址失效。
- 服务端单元测试：去重编号、`public-url.json` 读取。
- Cloudflare 生产环境：HTTPS 登录页和健康检查、Resend 验证码投递到 Gmail、验证码验证、测试设备配对、公网子域名在线转发、离线返回 202 并重连补发一次、退出后地址返回 404。

未验证：
- 桌面端 Electron 里的完整流程（点按钮 → 浏览器登录 → 地址出现在 Routine 面板），网页界面没有实际打开看过。
- 从真实 GitHub 仓库推送、Mac 合盖 10 分钟后补发，以及 QQ 邮箱和 163 邮箱的到达率。

### 域名（2026-12-10 确定）
- Relay 自己（登录页、账号接口、隧道入口）：主域名下的子域名，如 `relay.niumabots.com`。
- 验证码邮件发信：主域名下的子域名，如 `mail.niumabots.com`。
- **分配给用户的地址：单独的域名**（`<随机串>.niumahook.stream`），不放在主域名下。原因：P2 开放网页访问后，用户能在自己的地址上放任意内容，被安全浏览之类的拦截名单标记时不会连累主站；也不用为二级通配证书付费，以后不用迁移用户已经填出去的地址。

