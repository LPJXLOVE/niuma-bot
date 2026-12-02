/* Niuma Bot — Homepage behaviors (ZH & EN): mobile nav, FAQ, quick-start tabs. */
(() => {
  const isEN = (document.documentElement.lang || '').toLowerCase().startsWith('en');

  // Mobile nav
  const menuBtn = document.getElementById('mobile-menu-btn');
  const navPills = document.getElementById('nav-pills');
  menuBtn?.addEventListener('click', () => {
    const open = navPills?.classList.toggle('mobile-open');
    menuBtn.setAttribute('aria-expanded', String(Boolean(open)));
  });
  navPills?.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => navPills.classList.remove('mobile-open')));

  // FAQ accordion
  document.querySelectorAll('.faq-q').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = btn.closest('.faq-item');
      const open = item?.classList.toggle('open');
      btn.setAttribute('aria-expanded', String(Boolean(open)));
    });
  });

  // Quick-start terminal (developer section)
  const snippets = isEN
    ? {
        dev: `# 1. Configure secrets (set SECRET_KEY to: openssl rand -hex 32)
cp .env.example .env

# 2. Install dependencies & boot Postgres(5433) + Redis(6380)
npm install && docker compose up -d && npm run db:push

# 3. Build the Cloud Computer image & start API(4000) / Worker / Web(3000)
npm run sandbox:build && npm run dev`,
        deploy: `# One-command server deploy with automatic HTTPS & Cloud Computer
cp deploy/.env.example deploy/.env   # Set DOMAIN, SECRET_KEY & POSTGRES_PASSWORD
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build

# Prebuilt cloud / air-gapped offline deploy:
# bash deploy/provision-tenant.sh --domain ai.example.com --registry ghcr.io/<org>`,
        mock: `# Try tools, memory & approval cards with no API cost
npm run mock-llm -w @openbot/server
# Local OpenAI-compatible mock endpoint: http://127.0.0.1:11999/v1`,
        desktop: `# Run or package the desktop app (Electron)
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

# 3. 构建云电脑镜像并启动 API(4000) / Worker / Web(3000)
npm run sandbox:build && npm run dev`,
        deploy: `# 服务器一键部署（含自动 HTTPS、登录与云电脑）
cp deploy/.env.example deploy/.env   # 填写 DOMAIN、SECRET_KEY 与 POSTGRES_PASSWORD
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build

# 预构建云托管 / 纯内网离线部署：
# bash deploy/provision-tenant.sh --domain ai.example.com --registry ghcr.io/<org>`,
        mock: `# 不花模型费用，体验工具调用、记忆与审批卡片
npm run mock-llm -w @openbot/server
# 本地假模型服务：http://127.0.0.1:11999/v1（OpenAI 兼容）`,
        desktop: `# 启动或打包桌面端（Electron）
npm run dev:desktop
npm run dist:mac -w @openbot/desktop    # macOS (.dmg / .zip)
npm run dist:win -w @openbot/desktop    # Windows (.exe)
npm run dist:linux -w @openbot/desktop  # Linux (.AppImage)`,
      };

  let cur = 'dev';
  const code = document.getElementById('qs-code');
  const tabs = document.querySelectorAll('.qs-tab');
  const copyBtn = document.getElementById('qs-copy');
  const render = (key) => {
    cur = key;
    tabs.forEach((t) => {
      const on = t.dataset.qs === key;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
    if (code) code.textContent = snippets[key];
  };
  const initialKey = document.querySelector('.qs-tab.active')?.dataset.qs || 'deploy';
  tabs.forEach((t) => t.addEventListener('click', () => render(t.dataset.qs || initialKey)));
  if (code) render(initialKey);

  copyBtn?.addEventListener('click', async () => {
    const prev = copyBtn.textContent;
    try {
      await navigator.clipboard.writeText(snippets[cur]);
      copyBtn.textContent = isEN ? '✓ Copied' : '✓ 已复制';
    } catch {
      copyBtn.textContent = isEN ? 'Copy manually' : '请手动复制';
    }
    setTimeout(() => { copyBtn.textContent = prev; }, 1600);
  });
})();
