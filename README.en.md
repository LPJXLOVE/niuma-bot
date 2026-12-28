<div align="center">
  <img src="website/assets/logo.png" alt="Niuma Bot Logo" width="76" height="76" />
  <h1>Niuma Bot</h1>
  <p><strong>Production-ready open-source AI digital employees — bots execute, humans approve.</strong></p>
  <p>
    Connect isolated cloud browsers, real mobile devices, internal business systems, and any LLM to automate e-commerce ops, cross-system AI-RPA reconciliation, incident triage, and operational reporting.<br />
    Interactive approval cards · AES-256-GCM credential vault · Full audit logs · AGPL-3.0 + Commercial dual licensing.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2B%20Commercial-0fb981?style=flat-square" alt="License: AGPL-3.0 + Commercial" /></a>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522-339933?style=flat-square" alt="Node.js >= 22" />
    <img src="https://img.shields.io/badge/Deploy-Docker%20%7C%20Cloud%20%7C%20Air--Gapped-2496ED?style=flat-square" alt="Deploy: Docker | Cloud | Air-Gapped" />
    <img src="https://img.shields.io/badge/Channels-Feishu%20%7C%20WeCom%20%7C%20Slack%20%7C%20Telegram%20%7C%20Email-6366f1?style=flat-square" alt="Channels" />
  </p>
  <p>
    <a href="README.md">中文</a> · <strong>English</strong>
  </p>
  <p>
    <a href="#quick-start"><strong>Quick Start</strong></a> ·
    <a href="#why-niuma-bot">Comparison</a> ·
    <a href="#core-capabilities">Capabilities</a> ·
    <a href="#speed--cost-engineering">Speed & Cost</a> ·
    <a href="#architecture--repository-layout">Architecture</a> ·
    <a href="#enterprise-licensing--white-labeling">Enterprise</a> ·
    <a href="https://t136hk4p6g.feishu.cn/share/base/shrcn8KhvleidaicIKULJ0jV8Xe?theme=light"><strong>Book 1-on-1 Demo</strong></a>
  </p>
</div>

<br />

<p align="center">
  <img src="website/assets/app/en/done.jpg" alt="Niuma Bot multi-agent collaboration and group board" width="49%" />
  <img src="website/assets/app/en/mail-card.jpg" alt="Niuma Bot approval card for high-risk actions" width="49%" />
</p>

---

## Why Niuma Bot

Most AI agents stop at chat demos, while traditional RPA scripts break the moment a web page changes or a CAPTCHA appears. Niuma Bot is built for **real production workflows**:

| Dimension | Typical Chat AI Agents | Traditional RPA | **Niuma Bot** |
|---|---|---|---|
| **UI-only systems & mobile apps** | Chat or existing APIs only | Brittle desktop selectors; hard to control real phones | **Isolated cloud browser + real Android / iOS control + record-to-skill** |
| **Multi-account isolation & egress proxies** | Not supported | Requires separate antidetect browsers | **Per-profile isolated cookies + dedicated HTTP/SOCKS5 proxies + egress IP check + zero-LLM login keep-alive** |
| **UI changes / sliders / CAPTCHAs** | Blind retries or silent failure | Hard crash | **Visual self-healing + one-click human takeover (noVNC / cloud phone live view) with seamless resume** |
| **Risk control & compliance audit** | Prone to accidental actions; hard to trace | No semantic guardrails | **Feishu / WeCom / Slack approval cards + AES-256-GCM credential autofill + pre-delete snapshots + full audit log** |
| **Model cost & data ownership** | Vendor lock-in / marked-up credits | Expensive commercial seats | **Bring any cloud or self-hosted LLM at zero markup + conditional triggers burn 0 tokens when idle + air-gapped ready** |

Key differentiators:
- **Executes reliably, escalates safely**: 80% deterministic tools/scripts + 20% AI reasoning. Whenever a QR login, CAPTCHA, or price change needs human sign-off, an interactive card pops up right in Feishu, WeCom, or Slack — **bots execute, humans approve**.
- **Native to your existing workplace**: Integrates with **Feishu / Lark, WeCom, Slack, Telegram, dedicated Bot Email, and iMessage**, paired with macOS / Windows / Linux desktop apps, native iOS / Android apps, and a Chrome extension.
- **No model lock-in, no deployment lock-in**: Configure DeepSeek, Qwen, Kimi, Zhipu, Claude, OpenAI, Gemini, or Ollama / vLLM per bot, or drive local **Codex / Claude Code / Antigravity CLI / DeepSeek Harness** agents directly. Deploy self-hosted, single-tenant managed cloud, or fully air-gapped on-prem.

---

## Production Use Cases

| Use Case | Pain Points Solved | Key Capabilities Used |
|---|---|---|
| **🛒 E-Commerce & Social Ops** | Slow manual monitoring of prices, stock, and reviews across stores; account-linking risks; mobile-only seller portals | Cloud browser (multi-profile + dedicated proxy IP + keep-alive) + mobile control + conditional triggers + Feishu/WeCom digests |
| **🏢 Cross-System Legacy AI-RPA** | High RPA maintenance costs; legacy ERP/finance/customs portals without APIs | Record-to-skill + vision-annotated browser + credential vault + pre-submit approval cards |
| **⚙️ Engineering & Ops On-Call** | Slow Sentry alert / CI failure triage; repetitive regression testing | GitHub / Sentry conditional triggers + local coding agent bridge + audit logs |
| **🔎 Sourcing & Customer Support** | Time-consuming vendor price comparisons; risky outbound email/ticket replies | Multi-bot group parallel delegation + interactive Canvas boards + dedicated Bot email with draft confirmation |

---

## Core Capabilities

### 1. Execution Engines & Tooling
- **Bring Your Own LLM & Providers**: Any OpenAI-compatible API, native Anthropic, OpenAI, or Ollama / vLLM. Built-in connection checks and model discovery before saving; API keys are encrypted at rest with AES-256-GCM and never returned to the browser.
- **Local Agent Engines**: Drive locally authenticated `Codex`, `Claude Code`, `Antigravity CLI`, and `DeepSeek Harness` sessions with resumable threads, approval-card permission forwarding, and cloud-computer MCP bridging.
- **Isolated Cloud Computer Sandbox**: Per-team Docker container (Ubuntu + Chromium + Python/Node/Git) with persistent `/workspace` and isolated per-bot browser tabs; live noVNC takeover (`request_human_takeover`), controlled screen recording & clipboard tools, dedicated per-profile proxies, and **zero-LLM scheduled login keep-alive**.
- **Vision Browser & Mobile Control**: Text snapshots + numbered visual overlays penetrating Shadow DOM and iframes, with drag-and-drop, uploads/downloads, and table extraction; batched `browser_run` / `mobile_run` execution, **causal diff feedback (`actionEffect`)** on clicks, and automatic shortcut normalization; supports Android (ADB + DroidRun Portal) and iPhone / iOS simulators (WebDriverAgent).
- **MCP & Official Connectors**: Connect any stdio / HTTP MCP server; built-in OAuth / PKCE auto-auth for Notion, Linear, Jira / Confluence, Asana, Sentry, Stripe, and more — mention `@connector` directly in chat.
- **Image Generation**: Provider-level image model registry (`gpt-image-1`, CogView, xAI, etc.) with reference images and rolling 24-hour team quota controls.

---

## Speed & Cost Engineering

In production, multi-step agents rarely get expensive from a single reply — they bleed time and budget on **$O(N^2)$ context growth, broken KV caches, and blind retry loops**. Niuma Bot builds five engineering guardrails directly into the execution layer:

| Mechanism | Problem Solved | How It Works |
|---|---|---|
| **Unified Execution Kernel** | Sub-agents drifting from main loop guardrails | `model-loop.ts` wraps main runs, `run_subtask`, `cloud_task`, and `mobile_task` with sticky `promptCacheKey`, retries, and window compaction |
| **High-Hit Prompt Caching** | Minor prompt edits or rolling trims invalidating KV caches | Static/dynamic system split + one-shot window compaction (`COMPACT_KEEP=1`) + batched snapshot pruning → **90%+** cache hit rate on long tasks |
| **Lazy Tool Loading** | Full tool & large MCP schemas consuming ~87% of input tokens | `toolsets.ts` preloads by intent + dynamic `enable_tools`, skipping unused tool groups and oversized MCP schemas |
| **Batched Actions + Causal Diff** | 1-action-per-turn clicks & blind pixel-guessing loops | `browser_run` / `mobile_run` chains up to 20 deterministic steps per turn; clicks return `actionEffect` (hit element + state delta) with instant no-op warnings |
| **Zero-Token Polling & Subtask Isolation** | Cron jobs burning tokens when idle; noisy research polluting chat | Event Sources only wake an LLM on anomaly matches; `run_subtask` runs in isolated tabs and returns concise findings only |

### 2. Multi-Agent Collaboration, Triggers & Knowledge
- **Multi-Bot Group Collaboration**: 2–6 bots collaborating in one group with `@` mentions, parallel coordinator dispatch (`ask_members`), task handoff (`handoff`), live **Group Board**, mid-run message queuing / interruption, and cross-thread delegation (capped at 3 levels to prevent loops).
- **Interactive Canvas & Published Pages**: Bots build live React dashboards, sortable tables, and charts alongside chat (`@openbot/canvas` sandbox with version history and element-level edits), and publish versioned public web reports via `publish_page`.
- **Event & Zero-Waste Conditional Triggers**: Cron schedules, Webhooks (supported without a public IP via **Niuma Relay** for desktop/local installs), incoming emails, GitHub events (PR / Issue / CI failure), one-shot reminders, and **Conditional Triggers (Event Sources)** that poll read-only tools and **only invoke an LLM when an anomaly matches**. Failed routine runs can be retried in place while preserving conversation context and trigger payloads.
- **Skills, Recording & Long-Term Memory**: Reusable Markdown skill library (`/skill`), browser "Record to Skill", post-conversation memory reflection, 👍/👎 feedback correction, automatic suggestions to turn repeated tasks (3+ times) into routines or skills, daily digests, plus per-conversation draft persistence with WeChat-style `[Draft]` sidebar badges.

### 3. Enterprise Security, Governance & White-Labeling
- **Strict Multi-Team Isolation**: Each team has isolated bots, conversations, model providers, credentials, mailboxes, attachments, cloud computers, and monthly token budgets with Owner / Admin / Member roles.
- **Tiered Approvals & Full Audit**: Choose between Smart / Always Ask / Full Auto modes with command- or domain-level allow rules; relaxing approval policies or "Always Allow" is restricted to team admins, and approvals can only be acted on by the requester or admins. Copy-on-write workspace snapshots enable one-click recovery of deleted files; audit logs record every tool call, approval, and credential access.
- **Offline Ed25519 Licensing & Configurable White-Label**: Purely local signature verification with no phone-home. Inject `LICENSE_KEY` / `BRAND_*` environment variables or a config file to replace brand name, logo, favicon, and login subtitle and hide open-source attribution — no source fork required.

### 4. Clients & Workplace Channels
| Client / Channel | Highlights |
|---|---|
| 🪶 **Feishu / Lark** | Long-connection mode by default (no public URL needed; webhook also supported), DM/group `@` dispatch, interactive approval cards & bot switching |
| 💼 **WeCom (WeChat Work)** | Encrypted custom-app callbacks, text/image/file dispatch, template-card approvals & bot switching, automatic result & image replies |
| 💬 **Slack** | Socket Mode (no public URL needed), one-click app manifest, threaded replies & interactive approval buttons |
| ✈️ **Telegram** | Long polling (no public URL needed), text/image/file dispatch & inline approval buttons |
| 📮 **Dedicated Bot Email** | Connect IMAP/SMTP to give every bot a dedicated `+` address; incoming emails trigger runs; outbound replies require draft confirmation |
| 📱 **iMessage** | Dispatch tasks and reply to approvals via SMS/iMessage on macOS with pairing-code auth; unknown senders ignored |
| 🖥️ **Desktop App** ([apps/desktop](apps/desktop/README.md)) | macOS / Windows / Linux installers bundling database & server out of the box, with global `⌘K` Quick Chat, native OS notifications, and Niuma Relay callbacks |
| 📱 **iOS / Android Apps** | Native apps ([apps/ios](apps/ios/README.md) / [apps/android](apps/android/README.md)) and PWA for on-the-go approvals, results, and push notifications |
| 🧩 **Chrome Extension** ([Chrome Web Store](https://chromewebstore.google.com/detail/niuma-bot/ilbcbafbpkaknnfklebifdiooeppnpgn) · [Docs](apps/extension/README.md)) | Reuse your local Chrome sessions when no cloud computer is needed; one-click pairing, prefer-extension toggle, per-site authorization, isolated tab group |

<details>
<summary><strong>Expand: Local Agent Engine Comparison, Async Forms & Cloud Computer MCP Bridge</strong></summary>

#### Local Agent Engine Comparison

| | Codex | Claude Code | Antigravity | DeepSeek Harness |
|---|---|---|---|---|
| Invocation | `codex exec --json` / `resume <thread>` | `claude -p --output-format stream-json` / `--resume` | `agy -p --output-format stream-json` / `--conversation` | `dsh` (ACP protocol) |
| Working Dir | Default `data/agents/<botId>`, customizable | Same | Same | Same |
| Approvals | Sandbox tiers: read-only / workspace / full access | `--permission-prompt-tool` + `PreToolUse` hook → approval cards | `PreToolUse` hook → approval cards | Harness permission requests → approval cards |
| Async Questions | MCP bridge `request_user_form` | Native `AskUserQuestion` | Native `ask_question` | MCP bridge `request_user_form` |
| Cloud Bridge | `agent-bridge/approval-mcp.mjs` exposes `browser_*`, `cloud_*`, `copy_to_cloud` / `copy_from_cloud`, and `cloud_task` with an optional low-cost model | Same | Same | Same |

- Uses your locally signed-in CLI credentials (`~/.claude`, `~/.codex`, `~/.gemini/antigravity-cli`); usage is billed to that account.
- Local agents execute on the Worker host; writing `<remember>…</remember>` in replies automatically saves long-term bot memories.

</details>

---

## Quick Start

### Option 1: One-Command Server Deployment (Recommended for Team POC / Self-Hosting)

Requires a Linux server (**4 vCPU / 8 GB RAM+** recommended, Docker installed) and a domain pointing to the server (ports 80 / 443 open; Caddy provisions HTTPS automatically):

```bash
git clone https://github.com/LPJXLOVE/niuma-bot.git && cd niuma-bot
cp deploy/.env.example deploy/.env
# Edit deploy/.env: set DOMAIN, and generate SECRET_KEY (32 bytes) & POSTGRES_PASSWORD (16 bytes) via openssl rand -hex

docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

Open `https://<your-domain>` to create the first admin account and team.

### Option 2: Dedicated Managed Cloud (Prebuilt Images + Backups) & Air-Gapped On-Prem

Zero on-box builds, automated encrypted daily backups to S3/OSS/COS, and complete offline bundles for air-gapped enterprise intranets:

```bash
# Provision a single-tenant instance from prebuilt images (AWS / Hetzner / Alibaba Cloud / Tencent Cloud)
bash deploy/provision-tenant.sh \
  --tenant acme \
  --domain acme.cloud.example.com \
  --registry ghcr.io/<your-org> \
  --tag v1.0.0 \
  --license-key "NB1...."

# Automated daily backup (supports S3_URI / RCLONE_REMOTE / OSS_URI)
BACKUP_DIR=/var/backups/niumabot RETENTION_DAYS=14 bash deploy/backup.sh

# Export an air-gapped offline bundle (all 7 images + SHA256SUMS + intranet HTTPS config)
bash deploy/export-offline-bundle.sh --tag v1.0.0 --platform linux/amd64 --out-dir ./dist-offline
```

See **[deploy/README.md](deploy/README.md)** for full operations, restore, and offline installation instructions.

### Option 3: Local Development & Zero-Cost Trial

Requirements: Node.js ≥ 22, Docker.

```bash
cp .env.example .env            # Replace SECRET_KEY with `openssl rand -hex 32`
npm install
docker compose up -d            # Start Postgres (5433) + Redis (6380)
npm run db:push                 # Push database schema
npm run sandbox:build           # Build cloud computer image (~1GB; set SANDBOX_DRIVER=local if no Docker)
npm run dev                     # Start API (4000), Worker, and Web (3000)
```

> **Try without LLM API fees**: Run `npm run mock-llm -w @openbot/server` to start a local mock model (`http://127.0.0.1:11999/v1`). Messages containing keywords like `command`, `write file`, or `remember` will exercise tool calls and approval flows.

---

## Enterprise Licensing & White-Labeling

Niuma Bot ships with offline **Ed25519 commercial license verification** and **config-driven white-labeling** (`apps/server/src/lib/license.ts`, `apps/server/src/lib/branding.ts`):

- **Offline Keygen & Signing CLI**:
  ```bash
  # Generate an Ed25519 keypair (never commit the private key)
  npm run license -w @openbot/server -- keygen --out-dir ./private-keys

  # Sign an offline commercial / white-label license for an enterprise customer
  npm run license -w @openbot/server -- sign \
    --private-key ./private-keys/license-private.pem \
    --customer "Acme Corp" \
    --edition enterprise \
    --features commercial_waiver,white_label,priority_sla \
    --days 365
  ```
- **Config-Driven White-Labeling**: Inject `LICENSE_KEY` (`NB1...`), `BRAND_*`, or `BRAND_CONFIG_FILE` to customize product name, logo, favicon, and login subtitle and hide `Powered by Niuma Bot · AGPL-3.0` with zero code forks.

---

## Architecture & Repository Layout

```text
Web / Desktop / iOS / Android / Feishu / WeCom / Slack / Telegram / Email / Niuma Relay
                           │  REST + SSE + WebSocket
                           ▼
             Fastify API (apps/server/src/api.ts)
              ├── Postgres 17 (Drizzle ORM · Multi-team isolation / Audit / Vault)
              ├── Redis 7     (BullMQ queues / Triggers / Leader election / Pub-Sub)
              └── Worker      (apps/server/src/worker.ts · Horizontally scalable via WORKER_ROLE)
                    ├── Execution Kernel (model-loop.ts · Sticky Prompt Cache / Compaction / Stall Guard / Subtasks)
                    ├── Local Agents     (Codex / Claude Code / Antigravity / DeepSeek Harness)
                    ├── Channel Registry (ChannelAdapter for Feishu / WeCom / Slack / Telegram / Email)
                    ├── MCP Client & Official Remote Connectors
                    ├── Mobile Control   (Android ADB / iOS WDA)
                    └── Cloud Sandbox    (sandbox/daemon.mjs · Chromium / browser_run / Causal Diff / noVNC)
```

```text
apps/server/src    Fastify API, Worker, agent loop, approval/security policies, licensing & branding, IM/mobile channels
apps/web           Next.js frontend (chat, group board, Canvas, assets, approvals, settings center)
apps/desktop       Electron desktop app (bundled DB & server, ready out of the box)
apps/ios / android Native SwiftUI & Android apps
apps/extension     Chrome browser extension
packages/contracts Zero-runtime shared TypeScript contracts (@openbot/contracts)
relay/             Niuma Relay public webhook & callback relay (Cloudflare Workers)
sandbox/           Cloud computer image (Dockerfile + daemon)
deploy/            Docker Compose, prebuilt cloud provisioning, backups/restore, air-gapped offline bundle scripts
website/           Bilingual marketing site & enterprise solutions pages
```

---

## Testing & Development Guidelines

```bash
docker compose up -d && npm run sandbox:build   # Requires Postgres, Redis, and sandbox image
npm run typecheck                               # Workspace-wide TypeScript typecheck
npm test -w @openbot/server                     # Full server unit & integration suite (isolated test DB, auto-cleaned)
npm test -w @openbot/desktop                    # Desktop test suite
```

- After modifying `apps/server/src/db/schema.ts`, run `npm run db:generate -w @openbot/server` to generate migrations (enforced by `86-migrations-in-sync`).
- The API binds to `127.0.0.1` by default; expose publicly via Caddy in `deploy/` (auto-HTTPS). Back up `SECRET_KEY` securely once credentials are stored — never rotate it without migrating encrypted data.

---

## Roadmap

### Shipped Milestones
- [x] **Enterprise Core & Governance**: Multi-team isolation, tiered approvals, credential vault, full audit logs, token quotas, offline Ed25519 licensing, config-driven white-labeling, managed cloud & air-gapped offline delivery kit
- [x] **Unified Execution Kernel & Efficiency**: `model-loop.ts` sticky prompt caching, lazy tool loading, one-shot window compaction, isolated `run_subtask` concurrency, batched `browser_run`, and click causal diff (`actionEffect`)
- [x] **Cloud Computer & Device Control**: Isolated Docker cloud computers (noVNC takeover, record-to-skill, per-profile proxies & zero-LLM keep-alive, controlled recording/clipboard), one-click Chrome extension pairing, and Android / iOS control
- [x] **Collaboration, Triggers & Workplace Channels**: Multi-bot group boards, interactive Canvas, conditional triggers, Niuma Relay, Feishu / WeCom / Slack / Telegram / Email / iMessage, 5-platform Desktop releases, and native iOS / Android apps
- [x] **Horizontal Scale & UX Polish**: Redis channel leader election + `WORKER_ROLE` multi-worker scaling, `@openbot/contracts`, per-conversation draft persistence, and in-place retry for failed routine runs

### Up Next
- [ ] Curated e-commerce role templates (daily ops digest & anomaly diagnosis, competitor price/review monitoring, listing & campaign approvals)
- [ ] WeCom org directory sync
- [ ] Enterprise SSO (OIDC / SAML / LDAP)
- [ ] Desktop code signing & auto-updates; background push notifications for mobile apps

---

## License & Enterprise Services

Niuma Bot is dual-licensed under **GNU AGPL-3.0 + Commercial License**:

- **Open-Source Community Edition ([GNU AGPL-3.0](LICENSE))**: Full source code available; free forever for personal use, research, and internal enterprise evaluation/self-hosting without modifying source code.
- **Clear Boundary Commitment**: Your custom **Skills**, standalone **external MCP servers**, and all **documents, code, reports, and data** produced by bots remain 100% yours and are unaffected by AGPL-3.0.
- **Enterprise Commercial Licensing & Delivery ([COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md))**:
  - **Dedicated Managed Cloud**: Single-tenant cloud instance & cloud computer, 24/7 managed ops, automated daily backups, commercial license included;
  - **Enterprise On-Prem / Private Deployment**: Commercial license waiver (proprietary modifications allowed), config-driven OEM white-labeling, air-gapped intranet deployment;
  - **Custom Industry Workflows & Annual SLA**: 2–4 week delivery of custom MCP connectors and skill packs without forking the core platform.

👉 **Book a 1-on-1 Enterprise Demo & Quote**: [Online Booking Form](https://t136hk4p6g.feishu.cn/share/base/shrcn8KhvleidaicIKULJ0jV8Xe?theme=light) ｜ Business Email: [jasonai888888@gmail.com](mailto:jasonai888888@gmail.com)
