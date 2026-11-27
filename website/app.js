/* ==========================================================================
   Niuma Bot Official Website — Interactive Behaviors (ZH & EN unified)
   ========================================================================== */
(() => {
  const isEN = (document.documentElement.lang || '').toLowerCase().startsWith('en');
  const assetBase = isEN ? '../assets' : './assets';

  // ===== 1. Mobile Nav Drawer =====
  const menuBtn = document.getElementById('mobile-menu-btn');
  const navPills = document.getElementById('nav-pills');
  menuBtn?.addEventListener('click', () => {
    const open = navPills?.classList.toggle('mobile-open');
    menuBtn.setAttribute('aria-expanded', String(Boolean(open)));
  });
  navPills?.querySelectorAll('a').forEach((a) => {
    a.addEventListener('click', () => navPills.classList.remove('mobile-open'));
  });

  // ===== 2. Hero Embedded Promo Video & Chapter Jump =====
  const video = document.getElementById('promo-video');
  const overlay = document.getElementById('video-overlay');
  const heroWatchBtn = document.getElementById('hero-watch-btn');
  const chapterBtns = Array.from(document.querySelectorAll('.chapter-btn'));

  const startPlayback = (seekSec) => {
    if (!(video instanceof HTMLVideoElement)) return;
    if (typeof seekSec === 'number') {
      video.currentTime = seekSec;
    }
    video.controls = true;
    overlay?.classList.add('hidden');
    video.play().catch(() => {
      // Fallback muted if browser autoplay blocks sound
      video.muted = true;
      video.play().catch(() => {});
    });
  };

  overlay?.addEventListener('click', () => startPlayback());
  heroWatchBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    document.getElementById('promo-film')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => startPlayback(0), 260);
  });

  chapterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const sec = parseFloat(btn.dataset.time || '0');
      startPlayback(sec);
    });
  });

  if (video instanceof HTMLVideoElement) {
    video.addEventListener('play', () => {
      overlay?.classList.add('hidden');
      video.controls = true;
    });
    video.addEventListener('ended', () => {
      overlay?.classList.remove('hidden');
    });
    video.addEventListener('timeupdate', () => {
      const t = video.currentTime;
      let activeIdx = 0;
      chapterBtns.forEach((btn, idx) => {
        const start = parseFloat(btn.dataset.time || '0');
        if (t >= start - 0.15) activeIdx = idx;
      });
      chapterBtns.forEach((btn, idx) => btn.classList.toggle('active', idx === activeIdx));
    });
  }

  // ===== 3. Interactive Real UI Explorer =====
  const screens = isEN
    ? {
        group: {
          route: 'localhost:3000/g/grp_release',
          badge: 'Group Chat & Kanban',
          caption: 'Multiple specialized bots collaborate in one room via ask_members, syncing goals, task status, and shared deliverables in the live right-hand Kanban workspace.',
        },
        chat: {
          route: 'localhost:3000/b/bot_dev',
          badge: 'Native Agent & Smart Approval',
          caption: 'Drives local Claude Code / Codex to debug, edit, and run tests—automatically snapping copy-on-write backups and pausing with an approval card before external git push.',
        },
        models: {
          route: 'localhost:3000/models',
          badge: 'Models & Local Engines',
          caption: 'Mix DeepSeek, Anthropic, OpenAI, Ollama, image models, and native CLI engines per bot. API keys are encrypted with AES-256-GCM.',
        },
        connectors: {
          route: 'localhost:3000/connectors',
          badge: 'Official MCP Connectors',
          caption: 'One-click OAuth & token integration for Notion, Linear, Sentry, GitHub, Jira, and Stripe. Pair with 0-token read-only conditional triggers.',
        },
      }
    : {
        group: {
          route: 'localhost:3000/g/grp_release',
          badge: '多 Bot 群聊 & 看板',
          caption: '多个不同模型与引擎的 Bot 在同一群聊并行分工（ask_members），右侧「群聊看板」实时同步目标、任务进度与共享产出文件。',
        },
        chat: {
          route: 'localhost:3000/b/bot_dev',
          badge: '本机 Agent & 智能审批',
          caption: '直驱本机 Claude Code / Codex 排查并修复代码、跑通单测；运行前自动做写时复制快照，对外 git push 精准弹出审批卡片。',
        },
        models: {
          route: 'localhost:3000/models',
          badge: '模型与本机引擎',
          caption: '集中管理 DeepSeek、Anthropic、OpenAI、Ollama 本地与图片模型，以及本机 Agent 引擎；API Key 采用 AES-256-GCM 加密。',
        },
        connectors: {
          route: 'localhost:3000/connectors',
          badge: '官方 MCP 连接器',
          caption: '一键 OAuth 接入 Notion、Linear、Sentry、GitHub、Jira、Stripe 等远程 MCP 服务，支持无新告警 0 Token 静默条件触发。',
        },
      };

  let curScreen = 'group';
  let curTheme = 'dark';
  const uiImg = document.getElementById('real-screen-img');
  const lb = document.getElementById('screen-lightbox');
  const lbImg = document.getElementById('lightbox-img');
  const routeEl = document.getElementById('ui-route-text');
  const tagEl = document.getElementById('ui-caption-tag');
  const textEl = document.getElementById('ui-caption-text');
  const themeBtn = document.getElementById('screen-theme-toggle');
  const tabBtns = document.querySelectorAll('.tab-btn[data-stage]');

  const renderScreen = () => {
    const meta = screens[curScreen];
    const src = `${assetBase}/screens/${curScreen}-${curTheme}.png?v=4`;
    if (uiImg) {
      uiImg.src = src;
      uiImg.alt = `Niuma Bot — ${meta.badge}`;
    }
    if (lbImg) lbImg.src = src;
    if (routeEl) routeEl.textContent = meta.route;
    if (tagEl) tagEl.textContent = meta.badge;
    if (textEl) textEl.textContent = meta.caption;
    if (themeBtn) {
      themeBtn.textContent =
        curTheme === 'dark'
          ? isEN ? '☀️ Light UI' : '☀️ 浅色界面'
          : isEN ? '🌙 Dark UI' : '🌙 深色界面';
    }
    tabBtns.forEach((b) => {
      const on = b.dataset.stage === curScreen;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
  };

  tabBtns.forEach((b) =>
    b.addEventListener('click', () => {
      curScreen = b.dataset.stage || 'group';
      renderScreen();
    }),
  );
  themeBtn?.addEventListener('click', () => {
    curTheme = curTheme === 'dark' ? 'light' : 'dark';
    renderScreen();
  });

  const openLb = () => lb?.classList.add('open');
  const closeLb = () => lb?.classList.remove('open');
  uiImg?.addEventListener('click', openLb);
  document.getElementById('zoom-screen-btn')?.addEventListener('click', openLb);
  lb?.addEventListener('click', closeLb);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeLb();
  });
  renderScreen();

  // ===== 4. Live Multi-Bot Collaboration Canvas =====
  const canvas = document.getElementById('network-canvas');
  if (canvas instanceof HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    const logo = new Image();
    logo.src = `${assetBase}/logo.png`;

    const nodes = isEN
      ? [
          { label: 'Niuma Hub', sub: 'Shared Workspace', rx: 0.5, ry: 0.5, r: 28, color: '#4cf5c7', hub: true },
          { label: 'Coordinator', sub: 'DeepSeek-V3', rx: 0.18, ry: 0.3, r: 20, color: '#38bdf8' },
          { label: 'Code Bot', sub: 'Claude Code', rx: 0.82, ry: 0.28, r: 21, color: '#f28b73' },
          { label: 'Data Analyst', sub: 'Canvas React', rx: 0.22, ry: 0.76, r: 20, color: '#4ade80' },
          { label: 'Sentry Watch', sub: '0-Token Trigger', rx: 0.8, ry: 0.76, r: 20, color: '#f5b95b' },
        ]
      : [
          { label: 'Niuma 中枢', sub: '共享工作区', rx: 0.5, ry: 0.5, r: 28, color: '#4cf5c7', hub: true },
          { label: '产品协调者', sub: 'DeepSeek-V3', rx: 0.18, ry: 0.3, r: 20, color: '#38bdf8' },
          { label: '代码工程 Bot', sub: 'Claude Code', rx: 0.82, ry: 0.28, r: 21, color: '#f28b73' },
          { label: '数据分析师', sub: 'Canvas 画布', rx: 0.22, ry: 0.76, r: 20, color: '#4ade80' },
          { label: 'Sentry 值班', sub: '0 Token 条件触发', rx: 0.8, ry: 0.76, r: 20, color: '#f5b95b' },
        ];
    const edges = [[0, 1], [0, 2], [0, 3], [0, 4], [1, 2], [2, 3]];

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, rect.width * dpr);
      canvas.height = Math.max(1, rect.height * dpr);
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);

    const roundRect = (x, y, w, h, r) => {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    };

    let t = 0;
    const draw = () => {
      if (!ctx) return;
      t += 0.01;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      ctx.clearRect(0, 0, w, h);

      // Subtle radar pulse at center
      const pRing = (t * 0.35) % 1;
      ctx.beginPath();
      ctx.arc(w * 0.5, h * 0.5, 32 + pRing * 120, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(76, 245, 199, ${(1 - pRing) * 0.22})`;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      edges.forEach(([i, j], idx) => {
        const a = nodes[i], b = nodes[j];
        const ax = a.rx * w, ay = a.ry * h;
        const bx = b.rx * w, by = b.ry * h;
        ctx.save();
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 7]);
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
        ctx.restore();

        const p = (t * (0.55 + idx * 0.07) + idx * 0.19) % 1;
        const px = ax + (bx - ax) * p;
        const py = ay + (by - ay) * p;
        ctx.save();
        ctx.fillStyle = b.color;
        ctx.shadowColor = b.color;
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.arc(px, py, 3.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      });

      nodes.forEach((n, idx) => {
        const x = n.rx * w;
        const y = n.ry * h + Math.sin(t * 2 + idx) * 2.5;
        ctx.save();
        roundRect(x - n.r, y - n.r, n.r * 2, n.r * 2, n.r * 0.52);
        if (n.hub && logo.complete && logo.naturalWidth > 0) {
          ctx.clip();
          ctx.drawImage(logo, x - n.r, y - n.r, n.r * 2, n.r * 2);
        } else {
          ctx.fillStyle = n.color;
          ctx.fill();
          ctx.fillStyle = '#090c0e';
          ctx.beginPath();
          ctx.arc(x - 5, y - 1, 2.8, 0, Math.PI * 2);
          ctx.arc(x + 5, y - 1, 2.8, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();

        ctx.textAlign = 'center';
        ctx.fillStyle = '#f5f7f9';
        ctx.font = '600 12.5px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(n.label, x, y + n.r + 17);
        ctx.fillStyle = '#7d8792';
        ctx.font = '500 11px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(n.sub, x, y + n.r + 32);
      });

      requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
  }

  // ===== 5. Interactive Smart Approval Simulator =====
  const apFeedback = document.getElementById('approval-feedback');
  const apCopy = isEN
    ? {
        allow: '✓ Approved once — pushed to fix/webhook-null-guard. Copy-on-write snapshot retained for instant rollback.',
        always: '✓ Approved & rule saved — future pushes to fix/* branches run automatically without asking.',
        deny: '✕ Denied — bot halted before git push and awaits your next instruction.',
      }
    : {
        allow: '✓ 本次已批准 — 已推送到 fix/webhook-null-guard，运行前写时复制快照已自动保留。',
        always: '✓ 已批准并保存规则 — 后续推送到 fix/* 分支将自动放行，不再打扰你。',
        deny: '✕ 已拒绝 — Bot 已在推送前安全停止，等待你的下一步指示。',
      };

  document.querySelectorAll('.ap-btn[data-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const choice = btn.dataset.choice || 'allow';
      if (!apFeedback) return;
      apFeedback.textContent = apCopy[choice] || '';
      apFeedback.classList.add('show');
      apFeedback.classList.toggle('denied', choice === 'deny');
    });
  });

  // ===== 6. Interactive Engine Switcher =====
  const engineSelect = document.getElementById('engine-select');
  const engineReply = document.getElementById('engine-reply');
  const engineNotes = isEN
    ? {
        'Claude Code': '<strong>Claude Code (stream-json):</strong> Fixed 4 billing files and passed 42/42 tests—full memory, skills & /workspace preserved.',
        'Codex CLI': '<strong>Codex CLI (~/.codex):</strong> Reused your local Codex login, migrated 6 tables & kept thread context seamlessly.',
        'Antigravity': '<strong>Antigravity CLI:</strong> Executed with PreToolUse approval hook and restored MCP config automatically.',
        'DeepSeek Harness': '<strong>DeepSeek Harness (dsh):</strong> Resumed session ID natively with zero extra API markup.',
        'Ollama Local': '<strong>Ollama (qwen3:32b):</strong> Running 100% offline on local GPU with zero cloud tokens spent.',
      }
    : {
        'Claude Code': '<strong>Claude Code（原生续接）：</strong>修改 4 个结算文件并跑通 42/42 项单测，完整保留历史记忆、技能与 /workspace。',
        'Codex CLI': '<strong>Codex CLI（~/.codex）：</strong>免配 API Key 直接复用本机登录态，无缝接管上下文继续完成迁移脚本。',
        'Antigravity': '<strong>Antigravity CLI：</strong>通过 PreToolUse 钩子接入统一审批卡片，运行结束后自动还原工作区 MCP 配置。',
        'DeepSeek Harness': '<strong>DeepSeek Harness (dsh)：</strong>自动保持会话 ID 与权限审批桥接，极速低成本完成开发任务。',
        'Ollama 本地': '<strong>Ollama (qwen3:32b)：</strong>纯本机离线推理，零云端 Token 消耗，敏感代码完全不出内网。',
      };

  engineSelect?.addEventListener('change', (e) => {
    const v = e.target.value;
    if (engineReply && engineNotes[v]) engineReply.innerHTML = engineNotes[v];
  });

  // ===== 7. Quickstart Terminal Tabs & Copy =====
  const snippets = isEN
    ? {
        dev: `# 1. Configure secrets (replace SECRET_KEY with: openssl rand -hex 32)
cp .env.example .env

# 2. Install dependencies & boot Postgres(5433) + Redis(6380)
npm install && docker compose up -d && npm run db:push

# 3. Build Docker Cloud Computer image & start API(4000) / Worker / Web(3000)
npm run sandbox:build && npm run dev`,
        deploy: `# One-command server deploy with automatic Caddy HTTPS & Cloud Computer
cd deploy
cp .env.example .env   # Set DOMAIN and SECRET_KEY
docker compose up -d --build`,
        mock: `# Try tools, memory & approval cards at $0 API cost
npm run mock-llm -w @openbot/server
# Local OpenAI-compatible mock endpoint: http://127.0.0.1:11999/v1`,
        desktop: `# Run or package Niuma Bot Desktop (Electron)
npm run dev:desktop
npm run dist:mac -w @openbot/desktop    # macOS (.dmg / .zip)
npm run dist:win -w @openbot/desktop    # Windows (.exe)
npm run dist:linux -w @openbot/desktop  # Linux (.AppImage)`,
      }
    : {
        dev: `# 1. 准备环境变量（把 SECRET_KEY 改为 openssl rand -hex 32）
cp .env.example .env

# 2. 安装依赖并启动 Postgres(5433) + Redis(6380)
npm install && docker compose up -d && npm run db:push

# 3. 构建 Docker 云电脑镜像并同时启动 API(4000) / Worker / Web(3000)
npm run sandbox:build && npm run dev`,
        deploy: `# 服务器一键部署（含 Caddy 自动 HTTPS、登录鉴权与 Docker 云电脑）
cd deploy
cp .env.example .env   # 填写 DOMAIN 与 SECRET_KEY
docker compose up -d --build`,
        mock: `# 零 API 费用体验完整工具调用、长期记忆与智能审批
npm run mock-llm -w @openbot/server
# 本地假模型服务：http://127.0.0.1:11999/v1（OpenAI 兼容）`,
        desktop: `# 启动或打包 Niuma Bot Desktop (Electron 桌面端)
npm run dev:desktop
npm run dist:mac -w @openbot/desktop    # macOS (.dmg / .zip)
npm run dist:win -w @openbot/desktop    # Windows (.exe)
npm run dist:linux -w @openbot/desktop  # Linux (.AppImage)`,
      };

  let curQs = 'dev';
  const qsCode = document.getElementById('qs-code');
  const qsTabs = document.querySelectorAll('.qs-tab');
  const qsCopy = document.getElementById('qs-copy');

  const renderQs = (key) => {
    curQs = key;
    qsTabs.forEach((t) => t.classList.toggle('active', t.dataset.qs === key));
    if (qsCode) qsCode.textContent = snippets[key];
  };
  qsTabs.forEach((t) => t.addEventListener('click', () => renderQs(t.dataset.qs || 'dev')));
  renderQs('dev');

  qsCopy?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(snippets[curQs]);
      const prev = qsCopy.textContent;
      qsCopy.textContent = isEN ? '✓ Copied' : '✓ 已复制';
      setTimeout(() => { qsCopy.textContent = prev; }, 1600);
    } catch {
      qsCopy.textContent = isEN ? 'Copy manually' : '请手动复制';
    }
  });

  // ===== 8. FAQ Accordion =====
  document.querySelectorAll('.faq-q').forEach((btn) => {
    btn.addEventListener('click', () => {
      btn.closest('.faq-item')?.classList.toggle('open');
    });
  });
})();
