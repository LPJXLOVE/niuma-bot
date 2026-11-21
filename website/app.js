/* OpenBot Official Website — Interactive Behaviors (Real App Screens) */
(() => {
  const root = document.documentElement;

  const screens = {
    group: {
      route: 'localhost:3000/g/grp_release',
      liveHref: 'http://localhost:3000/g/grp_release',
      tag: '真实页面 · 群聊协作',
      caption: '多个不同模型与引擎的 Bot 在同一群聊中并行分工（ask_members），右侧「群聊看板」实时同步目标、任务状态与共享产出文件。',
    },
    chat: {
      route: 'localhost:3000/b/bot_dev?c=conv_dev_1',
      liveHref: 'http://localhost:3000/b/bot_dev',
      tag: '真实页面 · 本机 Agent + 审批',
      caption: '直驱本机 Claude Code 引擎定位修复代码、运行单测并产出文件；对外执行 git push 时自动弹出「智能审批卡片」，支持允许、始终允许或拒绝。',
    },
    models: {
      route: 'localhost:3000/models',
      liveHref: 'http://localhost:3000/models',
      tag: '真实页面 · 模型与服务',
      caption: '集中管理对话模型、图片模型、联网搜索与本机 Agent 引擎（DeepSeek / Claude / OpenAI / Ollama），一键测试连接，API Key 服务端加密存储。',
    },
    connectors: {
      route: 'localhost:3000/connectors',
      liveHref: 'http://localhost:3000/connectors',
      tag: '真实页面 · 官方 MCP 连接器',
      caption: '一键 OAuth / 令牌接入 Notion、Linear、Sentry、GitHub、Jira、Stripe 等远程 MCP 服务，对话中输入 @名字 即可点名调用。',
    },
  };

  let currentScreen = 'group';

  const imgEl = document.getElementById('real-screen-img');
  const lightboxEl = document.getElementById('screen-lightbox');
  const lightboxImg = document.getElementById('lightbox-img');
  const urlEl = document.getElementById('mock-url');
  const tagEl = document.getElementById('caption-tag');
  const textEl = document.getElementById('caption-text');
  const liveLinkEl = document.getElementById('open-live-app');
  const tabs = document.querySelectorAll('.showcase-tab');

  const currentTheme = () => (root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');

  const updateScreenImage = () => {
    const theme = currentTheme();
    const src = `./assets/screens/${currentScreen}-${theme}.png`;
    if (imgEl) {
      imgEl.src = src;
      imgEl.alt = `OpenBot ${screens[currentScreen].tag}`;
    }
    if (lightboxImg) {
      lightboxImg.src = src;
    }
  };

  const activateScreen = (key) => {
    if (!screens[key]) return;
    currentScreen = key;
    tabs.forEach((t) => {
      const on = t.dataset.stage === key;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
    const meta = screens[key];
    if (urlEl) urlEl.textContent = meta.route;
    if (tagEl) tagEl.textContent = meta.tag;
    if (textEl) textEl.textContent = meta.caption;
    if (liveLinkEl) liveLinkEl.href = meta.liveHref;
    updateScreenImage();
  };

  // ===== 1. Theme Toggle =====
  const storedTheme = localStorage.getItem('openbot-site-theme');
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const applyTheme = (theme) => {
    root.setAttribute('data-theme', theme);
    const btn = document.getElementById('theme-toggle');
    if (btn) {
      btn.setAttribute('aria-label', theme === 'dark' ? '切换到浅色模式' : '切换到深色模式');
      btn.textContent = theme === 'dark' ? '☀️' : '🌙';
    }
    updateScreenImage();
  };
  applyTheme(storedTheme || (systemDark ? 'dark' : 'light'));

  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    localStorage.setItem('openbot-site-theme', next);
    applyTheme(next);
  });

  // ===== 2. Showcase Tab & Hotspot Switching =====
  tabs.forEach((t) => t.addEventListener('click', () => activateScreen(t.dataset.stage)));
  document.querySelectorAll('.screen-hotspot').forEach((hs) => {
    hs.addEventListener('click', (e) => {
      e.stopPropagation();
      activateScreen(hs.dataset.target);
    });
  });

  // Lightbox zoom
  const openLightbox = () => lightboxEl?.classList.add('open');
  const closeLightbox = () => lightboxEl?.classList.remove('open');
  imgEl?.addEventListener('click', openLightbox);
  document.getElementById('zoom-screen-btn')?.addEventListener('click', openLightbox);
  lightboxEl?.addEventListener('click', closeLightbox);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeLightbox();
  });

  activateScreen('group');

  // ===== 3. Quickstart Command Tabs & Copy =====
  const snippets = {
    dev: `# 1. 克隆并准备环境变量（生成随机 SECRET_KEY）
cp .env.example .env
# 把 SECRET_KEY 改为 openssl rand -hex 32 的输出

# 2. 安装依赖并启动 Postgres(5433) + Redis(6380)
npm install
docker compose up -d
npm run db:push

# 3. 构建 Docker 云电脑镜像并同时启动 API / Worker / Web
npm run sandbox:build
npm run dev
# 打开 http://localhost:3000 创建管理员账号`,

    deploy: `# 服务器一键部署（含 Caddy 自动 HTTPS、登录鉴权与云电脑）
cd deploy
cp .env.example .env
# 填写域名 DOMAIN 与 SECRET_KEY

docker compose up -d --build
# 自动签发 TLS 证书，API 仅内网监听，对外通过 HTTPS 访问`,

    mock: `# 无需 API Key，零成本体验完整工具调用、记忆与审批流程
npm run mock-llm -w @openbot/server
# 启动本地假模型服务：http://127.0.0.1:11999/v1 (OpenAI 兼容)

# 在「模型」页添加后，对话发送：
# - 带「命令」触发 bash 工具
# - 带「写文件」触发 write_file 工具
# - 带「记住」触发长期记忆 remember`,

    desktop: `# 运行 OpenBot Desktop (Electron 桌面端)
npm run dev:desktop

# 打包各平台安装包（产物输出至 apps/desktop/release/）
npm run dist:mac -w @openbot/desktop    # macOS (.dmg + .zip)
npm run dist:win -w @openbot/desktop    # Windows (NSIS .exe)
npm run dist:linux -w @openbot/desktop  # Linux (.AppImage)`,
  };

  let currentSnippet = 'dev';
  const codeEl = document.getElementById('qs-code');
  const qsTabs = document.querySelectorAll('.qs-tab');
  const copyBtn = document.getElementById('qs-copy');

  const renderSnippet = (key) => {
    currentSnippet = key;
    qsTabs.forEach((t) => t.classList.toggle('active', t.dataset.qs === key));
    if (codeEl) codeEl.textContent = snippets[key];
  };

  qsTabs.forEach((t) => t.addEventListener('click', () => renderSnippet(t.dataset.qs)));
  renderSnippet('dev');

  copyBtn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(snippets[currentSnippet]);
      const prev = copyBtn.textContent;
      copyBtn.textContent = '✓ 已复制';
      setTimeout(() => {
        copyBtn.textContent = prev;
      }, 1800);
    } catch {
      copyBtn.textContent = '请手动复制';
    }
  });
})();
