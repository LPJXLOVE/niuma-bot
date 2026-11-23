/* Niuma Bot 官网交互 */

// 仓库公开后在这里填上地址（例如 https://github.com/xxx/openbot），全站的 GitHub 按钮、
// README 链接和部署命令里的 git clone 都会随之生效。留空时按钮显示「即将开源」。
const REPO_URL = '';

(() => {
  const root = document.documentElement;
  const en = root.lang.startsWith('en');
  const theme = () => (root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');

  // ---- 仓库链接 ----
  document.querySelectorAll('[data-repo]').forEach((a) => {
    if (REPO_URL) {
      a.href = REPO_URL;
      a.rel = 'noopener';
    } else {
      a.removeAttribute('href');
      a.setAttribute('aria-disabled', 'true');
      if (a.dataset.soon) a.textContent = a.dataset.soon;
    }
  });
  if (REPO_URL) {
    document.querySelectorAll('[data-repo-note]').forEach((p) => {
      p.textContent = '';
      const link = document.createElement('a');
      link.href = `${REPO_URL}#readme`;
      link.textContent = p.dataset.repoNote;
      p.append(link);
    });
  }

  // ---- 切换语言时停在同一节 ----
  document.querySelectorAll('a[hreflang]').forEach((a) => {
    a.addEventListener('click', () => {
      if (location.hash) a.href = a.href.split('#')[0] + location.hash;
    });
  });

  // ---- 窄屏导航菜单 ----
  const nav = document.querySelector('.nav');
  const menuBtn = document.getElementById('menu-toggle');
  const setMenu = (open) => {
    nav.toggleAttribute('data-open', open);
    menuBtn.setAttribute('aria-expanded', String(open));
  };
  menuBtn?.addEventListener('click', () => setMenu(!nav.hasAttribute('data-open')));
  nav?.querySelectorAll('.nav-links a').forEach((a) => a.addEventListener('click', () => setMenu(false)));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && nav?.hasAttribute('data-open')) { setMenu(false); menuBtn.focus(); }
  });
  matchMedia('(min-width: 1041px)').addEventListener('change', (e) => { if (e.matches) setMenu(false); });

  // ---- 主题 ----
  const syncTheme = () => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme() === 'dark' ? '#0f1a17' : '#f4f6f5';
  };
  syncTheme();
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    const next = theme() === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('openbot-site-theme', next); } catch {}
    syncTheme();
  });

  // ---- 审批演示 ----
  const demo = document.querySelector('.demo');
  if (demo) {
    demo.classList.add('intro');
    const result = demo.querySelector('.demo-result');
    const text = demo.querySelector('.result-text');
    demo.querySelectorAll('[data-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const choice = btn.dataset.choice;
        demo.classList.remove('intro');
        text.textContent = result.dataset[choice];
        demo.dataset.state = choice;
        demo.querySelector('.replay').focus({ preventScroll: true });
      });
    });
    demo.querySelector('.replay').addEventListener('click', () => {
      demo.dataset.state = 'ask';
      demo.querySelector('[data-choice="allow"]').focus({ preventScroll: true });
    });
  }

  // ---- 部署命令 ----
  const clone = REPO_URL
    ? `git clone ${REPO_URL} openbot && cd openbot\n\n`
    : en
      ? '# Clone the repository first (it will be public soon), then:\n'
      : '# 先克隆仓库（即将公开），然后：\n';

  const snippets = en
    ? {
        dev: `${clone}# Set SECRET_KEY to the output of: openssl rand -hex 32
cp .env.example .env

# Install, start Postgres (5433) and Redis (6380), create tables
npm install
docker compose up -d
npm run db:push

# Build the cloud computer image, then start API, worker and web
npm run sandbox:build
npm run dev

# Open http://localhost:3000 and create the admin account`,
        deploy: `${clone}# Caddy gets the HTTPS certificate; the API listens only internally
cd deploy
cp .env.example .env
# Fill in DOMAIN and SECRET_KEY

docker compose up -d --build`,
        mock: `# No API key needed: start a local mock model (OpenAI-compatible)
npm run mock-llm -w @openbot/server
# Serves http://127.0.0.1:11999/v1

# Add that URL on the Models page, then try messages containing:
#   命令    runs the bash tool
#   写文件  runs write_file
#   记住    saves a long-term memory`,
        desktop: `# Run the desktop app in development
npm run dev:desktop

# Build installers into apps/desktop/release/
npm run dist:mac   -w @openbot/desktop   # .dmg + .zip
npm run dist:win   -w @openbot/desktop   # NSIS .exe
npm run dist:linux -w @openbot/desktop   # .AppImage`,
      }
    : {
        dev: `${clone}# 准备环境变量，把 SECRET_KEY 换成 openssl rand -hex 32 的输出
cp .env.example .env

# 安装依赖，启动 Postgres(5433) 和 Redis(6380)，建表
npm install
docker compose up -d
npm run db:push

# 构建云电脑镜像，同时启动 API / Worker / Web
npm run sandbox:build
npm run dev

# 打开 http://localhost:3000 创建管理员账号`,
        deploy: `${clone}# 服务器部署：Caddy 自动签发 HTTPS 证书，API 只在内网监听
cd deploy
cp .env.example .env
# 填写 DOMAIN 和 SECRET_KEY

docker compose up -d --build`,
        mock: `# 不需要 API Key：启动本地模拟模型（OpenAI 兼容）
npm run mock-llm -w @openbot/server
# 地址是 http://127.0.0.1:11999/v1

# 在「模型」页添加这个地址，然后在对话里试试：
#   消息带「命令」   触发 bash 工具
#   消息带「写文件」 触发 write_file
#   消息带「记住」   写入长期记忆`,
        desktop: `# 开发模式运行桌面端
npm run dev:desktop

# 打包安装包，输出到 apps/desktop/release/
npm run dist:mac   -w @openbot/desktop   # .dmg + .zip
npm run dist:win   -w @openbot/desktop   # NSIS .exe
npm run dist:linux -w @openbot/desktop   # .AppImage`,
      };

  const codeEl = document.getElementById('qs-code');
  const tabs = document.querySelectorAll('.seg-btn');
  const copyBtn = document.getElementById('qs-copy');
  let current = 'dev';

  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const render = (key) => {
    current = key;
    tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.qs === key)));
    codeEl.innerHTML = snippets[key]
      .split('\n')
      .map((line) => {
        const i = line.indexOf('#');
        return i === -1 ? esc(line) : esc(line.slice(0, i)) + `<span class="c">${esc(line.slice(i))}</span>`;
      })
      .join('\n');
  };
  tabs.forEach((t) => t.addEventListener('click', () => render(t.dataset.qs)));
  if (codeEl) render('dev');

  const copyLabel = copyBtn?.textContent;
  copyBtn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(snippets[current]);
      copyBtn.textContent = copyBtn.dataset.done;
    } catch {
      copyBtn.textContent = copyBtn.dataset.fail;
    }
    setTimeout(() => { copyBtn.textContent = copyLabel; }, 1800);
  });
})();
