/* ==========================================================================
   Niuma Bot Official Website — Interactive Behaviors (openbot.run Architecture)
   ========================================================================== */
(() => {
  // ===== 1. Header Mega-Dropdown & Hero Split Download Popover =====
  const megaTrigger = document.getElementById('mega-trigger');
  const megaMenu = document.getElementById('nav-mega');
  const dlTrigger = document.getElementById('dl-split-trigger');
  const dlPopover = document.getElementById('platform-popover');

  megaTrigger?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = megaMenu?.classList.toggle('open');
    megaTrigger.classList.toggle('active', Boolean(isOpen));
    dlPopover?.classList.remove('open');
  });

  dlTrigger?.addEventListener('click', (e) => {
    e.stopPropagation();
    dlPopover?.classList.toggle('open');
    megaMenu?.classList.remove('open');
    megaTrigger?.classList.remove('active');
  });

  document.addEventListener('click', () => {
    megaMenu?.classList.remove('open');
    megaTrigger?.classList.remove('active');
    dlPopover?.classList.remove('open');
  });

  megaMenu?.addEventListener('click', (e) => e.stopPropagation());
  dlPopover?.addEventListener('click', (e) => e.stopPropagation());

  // ===== 2. Hero Real Application Window Switcher =====
  const screens = {
    group: {
      route: 'localhost:3000/g/grp_release',
      liveHref: 'http://localhost:3000/g/grp_release',
      badge: '群聊协作 & 看板',
      caption: '多个不同模型与引擎的 Bot 在同一群聊中并行分工（ask_members），右侧「群聊看板」实时同步目标、任务状态与共享产出文件。',
    },
    chat: {
      route: 'localhost:3000/b/bot_dev?c=conv_dev_1',
      liveHref: 'http://localhost:3000/b/bot_dev',
      badge: '本机 Agent & 审批',
      caption: '直驱本机 Claude Code 引擎定位修复代码、运行单测并产出文件；写时复制快照支持一键恢复改动，对外 git push 自动弹出智能审批卡片。',
    },
    models: {
      route: 'localhost:3000/models',
      liveHref: 'http://localhost:3000/models',
      badge: '模型与本机引擎',
      caption: '集中管理对话模型、图片模型、联网搜索与本机 Agent 引擎（Codex / Claude Code / Antigravity / DeepSeek Harness / Ollama）。',
    },
    connectors: {
      route: 'localhost:3000/connectors',
      liveHref: 'http://localhost:3000/connectors',
      badge: '官方 MCP 连接器',
      caption: '一键 OAuth / 令牌接入 Notion、Linear、Sentry、GitHub、Jira、Stripe 等远程 MCP 服务，对话中输入 @名字 点名调用。',
    },
  };

  let currentScreen = 'group';
  let screenTheme = 'dark';

  const imgEl = document.getElementById('real-screen-img');
  const lightboxEl = document.getElementById('screen-lightbox');
  const lightboxImg = document.getElementById('lightbox-img');
  const routeEl = document.getElementById('mac-route-text');
  const badgeEl = document.getElementById('caption-badge');
  const textEl = document.getElementById('caption-text');
  const liveLinkEl = document.getElementById('open-live-app');
  const screenThemeBtn = document.getElementById('screen-theme-toggle');
  const previewTabs = document.querySelectorAll('.preview-tab');

  const renderScreen = () => {
    const meta = screens[currentScreen];
    const src = `./assets/screens/${currentScreen}-${screenTheme}.png?v=3`;
    if (imgEl) {
      imgEl.src = src;
      imgEl.alt = `Niuma Bot ${meta.badge}`;
    }
    if (lightboxImg) lightboxImg.src = src;
    if (routeEl) routeEl.textContent = meta.route;
    if (badgeEl) badgeEl.textContent = meta.badge;
    if (textEl) textEl.textContent = meta.caption;
    if (liveLinkEl) liveLinkEl.href = meta.liveHref;
    if (screenThemeBtn) {
      screenThemeBtn.textContent = screenTheme === 'dark' ? '☀️ 预览浅色界面' : '🌙 预览深色界面';
    }
    previewTabs.forEach((t) => {
      const on = t.dataset.stage === currentScreen;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
  };

  previewTabs.forEach((t) => {
    t.addEventListener('click', () => {
      currentScreen = t.dataset.stage || 'group';
      renderScreen();
    });
  });

  document.querySelectorAll('.screen-hotspot').forEach((hs) => {
    hs.addEventListener('click', (e) => {
      e.stopPropagation();
      currentScreen = hs.dataset.target || 'group';
      renderScreen();
    });
  });

  screenThemeBtn?.addEventListener('click', () => {
    screenTheme = screenTheme === 'dark' ? 'light' : 'dark';
    renderScreen();
  });

  const openLightbox = () => lightboxEl?.classList.add('open');
  const closeLightbox = () => lightboxEl?.classList.remove('open');
  imgEl?.addEventListener('click', openLightbox);
  document.getElementById('zoom-screen-btn')?.addEventListener('click', openLightbox);
  lightboxEl?.addEventListener('click', closeLightbox);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeLightbox();
  });

  renderScreen();

  // ===== 3. Section 1: Animated Agent Collaboration Network Canvas =====
  const canvas = document.getElementById('network-canvas');
  if (canvas instanceof HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    const logoImg = new Image();
    logoImg.src = './assets/logo.png';

    const nodes = [
      { id: 'hub', label: 'Niuma Bot', sub: '团队工作区中枢', rx: 0.5, ry: 0.52, r: 34, color: '#4cf5c7', isHub: true },
      { id: 'ada', label: '产品协调者', sub: 'DeepSeek-V3', rx: 0.2, ry: 0.34, r: 25, color: '#74b9ff', bubble: 'Safari 登录单测挂了，@代码工程 Bot 能接手吗？' },
      { id: 'linus', label: '代码工程 Bot', sub: 'Claude Code', rx: 0.78, ry: 0.28, r: 26, color: '#ee9a7d', bubble: '已在 session.ts 修复并通过 42 项测试，请 @数据分析 复核' },
      { id: 'grace', label: '数据分析师', sub: 'Claude Sonnet', rx: 0.24, ry: 0.76, r: 24, color: '#61c985', bubble: '本周通过率 96.4%，已发布到右侧 Canvas 画布' },
      { id: 'scout', label: 'Sentry 值班', sub: 'Codex CLI', rx: 0.8, ry: 0.75, r: 24, color: '#e3b866', bubble: '静默轮询中 · 0 新增 P0 · 零 Token 消耗' },
    ];
    const edges = [
      [0, 1], [0, 2], [0, 3], [0, 4], [1, 2], [2, 3],
    ];

    let t = 0;
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = rect.width * dpr;
      canvas.height = rect.height * dpr;
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);

    const drawRoundedRect = (x, y, w, h, r) => {
      if (!ctx) return;
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    };

    const tick = () => {
      if (!ctx) return;
      t += 0.008;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      ctx.clearRect(0, 0, w, h);

      // Draw dotted edges + traveling glowing pulses
      edges.forEach(([i, j], idx) => {
        const a = nodes[i];
        const b = nodes[j];
        const ax = a.rx * w;
        const ay = a.ry * h;
        const bx = b.rx * w;
        const by = b.ry * h;

        ctx.save();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
        ctx.lineWidth = 2;
        ctx.setLineDash([3, 9]);
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
        ctx.restore();

        const p = (t * (0.7 + idx * 0.12) + idx * 0.23) % 1;
        const px = ax + (bx - ax) * p;
        const py = ay + (by - ay) * p;
        ctx.save();
        ctx.fillStyle = b.color;
        ctx.shadowColor = b.color;
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.arc(px, py, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      });

      // Draw nodes + blinking eyes + speech bubbles
      nodes.forEach((n, idx) => {
        const x = n.rx * w;
        const y = n.ry * h + Math.sin(t * 2.2 + idx) * 3.5;
        const r = n.r;

        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = 20;
        drawRoundedRect(x - r, y - r, r * 2, r * 2, r * 0.56);
        if (n.isHub && logoImg.complete && logoImg.naturalWidth > 0) {
          ctx.clip();
          ctx.drawImage(logoImg, x - r, y - r, r * 2, r * 2);
        } else {
          ctx.fillStyle = n.color;
          ctx.fill();
        }
        ctx.restore();

        if (!n.isHub) {
          const blink = Math.sin(t * 3 + idx * 1.7) > 0.96 ? 1.5 : 6.5;
          ctx.fillStyle = '#09030e';
          ctx.beginPath();
          ctx.ellipse(x - r * 0.24, y - 1, 3.6, blink, 0, 0, Math.PI * 2);
          ctx.ellipse(x + r * 0.24, y - 1, 3.6, blink, 0, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.fillStyle = '#ffffff';
        ctx.font = '600 13px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(n.label, x, y + r + 18);
        ctx.fillStyle = '#8e8e93';
        ctx.font = '500 11px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(n.sub, x, y + r + 34);

        if (n.bubble && w > 640) {
          ctx.font = '400 12px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
          const textW = Math.min(270, ctx.measureText(n.bubble).width + 24);
          const bx = x - textW / 2;
          const by = y - r - 44;
          ctx.save();
          ctx.fillStyle = 'rgba(28, 28, 30, 0.92)';
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
          ctx.lineWidth = 1;
          drawRoundedRect(bx, by, textW, 30, 10);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#e5e5ea';
          ctx.textAlign = 'center';
          ctx.fillText(n.bubble, x, by + 19);
          ctx.restore();
        }
      });

      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // ===== 4. Section 2 Bento Interactive Controls =====
  const provSelect = document.getElementById('bento-provider-select');
  const swapBadge1 = document.getElementById('swap-prov-1');
  const swapBadge2 = document.getElementById('swap-prov-2');
  const swapReply = document.getElementById('swap-reply-text');

  const provMeta = {
    'Codex CLI': '已完成重构：修改了 4 个结算模块文件并生成数据库迁移脚本（复用 ~/.codex 本机登录）。',
    'Claude Code': '已完成重构：通过 stream-json 连续修改 4 个文件并跑通全部 42 个单元测试。',
    'Antigravity': '已完成重构：PreToolUse 钩子审批通过，4 个 Schema 文件已迁移并自动还原 MCP 配置。',
    'DeepSeek Harness': '已完成重构：通过本机 DeepSeek Harness (dsh) 迁移 6 张计费表，会话自动续接。',
  };

  provSelect?.addEventListener('change', (e) => {
    const val = e.target.value;
    if (swapBadge1) swapBadge1.textContent = `⚙ ${val}`;
    if (swapBadge2) swapBadge2.textContent = `⚙ ${val}`;
    if (swapReply && provMeta[val]) swapReply.textContent = provMeta[val];
  });

  const wfApproveBtn = document.getElementById('wf-approve-btn');
  wfApproveBtn?.addEventListener('click', () => {
    const done = wfApproveBtn.dataset.done === 'true';
    wfApproveBtn.dataset.done = String(!done);
    wfApproveBtn.textContent = done ? 'Approve · 批准推送' : '✓ 已批准并推送到飞书群';
    wfApproveBtn.style.background = done ? 'var(--surface-light)' : 'var(--pastel-green)';
  });

  // ===== 5. Section 4 Teams Sticky Stepper =====
  const stepLinks = document.querySelectorAll('.teams-step-link');
  const teamCards = document.querySelectorAll('.pastel-team-card');

  stepLinks.forEach((btn) => {
    btn.addEventListener('click', () => {
      const step = btn.dataset.step;
      stepLinks.forEach((b) => b.classList.toggle('active', b.dataset.step === step));
      const target = document.getElementById(`team-card-${step}`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  if ('IntersectionObserver' in window && teamCards.length) {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const step = entry.target.getAttribute('data-step');
            stepLinks.forEach((b) => b.classList.toggle('active', b.dataset.step === step));
          }
        });
      },
      { threshold: 0.55 },
    );
    teamCards.forEach((c) => io.observe(c));
  }

  // ===== 6. Section 5 FAQ Accordion =====
  document.querySelectorAll('.faq-q').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = btn.closest('.faq-item');
      item?.classList.toggle('open');
    });
  });

  // ===== 7. Section 6 Quickstart Terminal Tabs & Copy =====
  const snippets = {
    dev: `# 1. 克隆并准备环境变量（生成随机 SECRET_KEY）
cp .env.example .env
# 把 SECRET_KEY 改为 openssl rand -hex 32 的输出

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
# 启动本地假模型服务：http://127.0.0.1:11999/v1 (OpenAI 兼容)
# 消息带「命令」触发 bash，带「写文件」触发 write_file，带「记住」触发 remember`,

    desktop: `# 启动或打包 Niuma Bot Desktop (Electron 桌面端)
npm run dev:desktop
npm run dist:mac -w @openbot/desktop    # macOS (.dmg + .zip)
npm run dist:win -w @openbot/desktop    # Windows (NSIS .exe)
npm run dist:linux -w @openbot/desktop  # Linux (.AppImage)`,
  };

  let currentQs = 'dev';
  const qsCode = document.getElementById('qs-code');
  const qsTabs = document.querySelectorAll('.qs-tab');
  const qsCopy = document.getElementById('qs-copy');

  const renderQs = (key) => {
    currentQs = key;
    qsTabs.forEach((t) => t.classList.toggle('active', t.dataset.qs === key));
    if (qsCode) qsCode.textContent = snippets[key];
  };

  qsTabs.forEach((t) => t.addEventListener('click', () => renderQs(t.dataset.qs)));
  renderQs('dev');

  qsCopy?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(snippets[currentQs]);
      const prev = qsCopy.textContent;
      qsCopy.textContent = '✓ 已复制';
      setTimeout(() => {
        qsCopy.textContent = prev;
      }, 1800);
    } catch {
      qsCopy.textContent = '请手动复制';
    }
  });

  // ===== 8. Section 7 Honeycomb Character Mosaic Wall =====
  const wall = document.getElementById('honeycomb-wall');
  if (wall) {
    const palette = ['#4cf5c7', '#d6adf2', '#61c985', '#e3b866', '#74b9ff', '#ee9a7d', '#5dd9c1', '#9b72cf'];
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 60; i++) {
      const cell = document.createElement('div');
      cell.className = 'hex-cell';
      cell.style.background = palette[i % palette.length];
      cell.innerHTML = '<span class="hex-eyes"><i></i><i></i></span>';
      frag.appendChild(cell);
    }
    wall.appendChild(frag);
  }
})();
