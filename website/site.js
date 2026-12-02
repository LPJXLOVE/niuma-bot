/* Niuma Bot — Flagship Homepage interactions (ZH & EN):
   mobile nav, interactive hero window tabs, optical $0 lens parallax,
   synced Teams 01-04 scroll rail, FAQ accordion, and quick-start terminal tabs. */
(() => {
  const isEN = (document.documentElement.lang || '').toLowerCase().startsWith('en');

  // 1. Mobile nav
  const menuBtn = document.getElementById('mobile-menu-btn');
  const navPills = document.getElementById('nav-pills');
  menuBtn?.addEventListener('click', () => {
    const open = navPills?.classList.toggle('mobile-open');
    menuBtn.setAttribute('aria-expanded', String(Boolean(open)));
  });
  navPills?.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => navPills.classList.remove('mobile-open')));

  // 2. Interactive Hero App Window tabs (video + real product screenshots)
  const winImg = document.getElementById('hero-win-img');
  const winVideo = document.getElementById('hero-win-video');
  const winVidControls = document.getElementById('hero-vid-controls');
  const muteBtn = document.getElementById('hero-vid-mute');
  const replayBtn = document.getElementById('hero-vid-replay');
  const winCap = document.getElementById('hero-win-caption');
  const winTabs = document.querySelectorAll('.ob-win-tab');

  const syncMuteLabel = () => {
    if (!muteBtn || !winVideo) return;
    muteBtn.textContent = winVideo.muted
      ? (isEN ? '🔇 Sound off' : '🔇 开启音效')
      : (isEN ? '🔊 Sound on' : '🔊 静音');
  };
  muteBtn?.addEventListener('click', () => {
    if (!winVideo) return;
    winVideo.muted = !winVideo.muted;
    if (winVideo.paused) void winVideo.play().catch(() => {});
    syncMuteLabel();
  });
  replayBtn?.addEventListener('click', () => {
    if (!winVideo) return;
    winVideo.currentTime = 0;
    void winVideo.play().catch(() => {});
  });
  syncMuteLabel();

  winTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      winTabs.forEach((b) => {
        const on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      const isVideo = btn.dataset.mode === 'video';
      if (winVideo && winImg) {
        if (isVideo) {
          winImg.hidden = true;
          winVideo.hidden = false;
          if (winVidControls) winVidControls.hidden = false;
          void winVideo.play().catch(() => {});
        } else {
          winVideo.pause();
          winVideo.hidden = true;
          if (winVidControls) winVidControls.hidden = true;
          winImg.hidden = false;
          if (btn.dataset.src) {
            winImg.style.opacity = '0.25';
            setTimeout(() => {
              winImg.setAttribute('src', btn.dataset.src || '');
              if (btn.dataset.alt) winImg.setAttribute('alt', btn.dataset.alt);
              winImg.style.opacity = '1';
            }, 120);
          }
        }
      }
      if (winCap && btn.dataset.caption) {
        winCap.textContent = btn.dataset.caption;
      }
    });
  });

  // 3. Subtle mouse parallax on the optical glass lens over ¥0 / $0
  const zeroSec = document.querySelector('.ob-zero');
  const lens = document.querySelector('.ob-glass-lens');
  if (zeroSec && lens && window.matchMedia('(pointer: fine)').matches) {
    zeroSec.addEventListener('mousemove', (e) => {
      const r = zeroSec.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width - 0.5) * 34;
      const y = ((e.clientY - r.top) / r.height - 0.5) * 24;
      lens.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    });
    zeroSec.addEventListener('mouseleave', () => {
      lens.style.transform = 'translate3d(0, 0, 0)';
    });
  }

  // 4. Synced 01-04 Enterprise Teams rail
  const teamCards = Array.from(document.querySelectorAll('.team-pastel[data-step]'));
  const railItems = Array.from(document.querySelectorAll('.ob-rail-item[data-step]'));
  const setStep = (step) => {
    railItems.forEach((it) => it.classList.toggle('active', it.dataset.step === step));
  };
  railItems.forEach((it) => {
    it.addEventListener('click', () => {
      const target = teamCards.find((c) => c.dataset.step === it.dataset.step);
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setStep(it.dataset.step);
    });
  });
  if ('IntersectionObserver' in window && teamCards.length && railItems.length) {
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (visible?.target?.dataset?.step) setStep(visible.target.dataset.step);
      },
      { rootMargin: '-28% 0px -42% 0px', threshold: [0.15, 0.5, 0.8] },
    );
    teamCards.forEach((c) => io.observe(c));
  }

  // 5. FAQ accordion
  document.querySelectorAll('.faq-q').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = btn.closest('.faq-item');
      const open = item?.classList.toggle('open');
      btn.setAttribute('aria-expanded', String(Boolean(open)));
    });
  });

  // 6. Quick-start terminal tabs
  const snippets = isEN
    ? {
        deploy: `# 10-minute server deploy (automatic HTTPS + Cloud Computer sandbox)
git clone https://github.com/LPJXLOVE/niuma-bot.git && cd niuma-bot
cp deploy/.env.example deploy/.env   # Set DOMAIN, SECRET_KEY & POSTGRES_PASSWORD
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build`,
        cloud: `# Dedicated single-tenant Managed Cloud / prebuilt image provisioning
bash deploy/provision-tenant.sh \\
  --tenant acme \\
  --domain acme.cloud.example.com \\
  --registry ghcr.io/lpjxlove \\
  --tag latest \\
  --license-key "NB1...."`,
        offline: `# Export 7-image air-gapped bundle (build host)
bash deploy/export-offline-bundle.sh --tag v1.0.0 --platform linux/amd64

# Install inside air-gapped enterprise intranet (zero internet access)
bash deploy/install-offline.sh --domain ai.corp.local --license-key "NB1...."`,
        dev: `# Local development (Node.js >= 22 + Docker)
cp .env.example .env
npm install && docker compose up -d && npm run db:push
npm run sandbox:build && npm run dev`,
      }
    : {
        deploy: `# 10 分钟服务器一键部署（含自动 HTTPS、登录与隔离云电脑）
git clone https://github.com/LPJXLOVE/niuma-bot.git && cd niuma-bot
cp deploy/.env.example deploy/.env   # 填写 DOMAIN、SECRET_KEY 与 POSTGRES_PASSWORD
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build`,
        cloud: `# 专属云托管 / 预构建镜像一键开通单租户实例（目标机零现场构建）
bash deploy/provision-tenant.sh \\
  --tenant acme \\
  --domain acme.cloud.example.com \\
  --registry ghcr.io/lpjxlove \\
  --tag latest \\
  --license-key "NB1...."`,
        offline: `# 打包纯内网离线安装包（含全部 7 个镜像与 SHA256SUMS）
bash deploy/export-offline-bundle.sh --tag v1.0.0 --platform linux/amd64

# 在无公网的企业内网服务器一键导入并启用内网 HTTPS
bash deploy/install-offline.sh --domain ai.corp.local --license-key "NB1...."`,
        dev: `# 本机开发启动（依赖 Node.js >= 22 与 Docker）
cp .env.example .env
npm install && docker compose up -d && npm run db:push
npm run sandbox:build && npm run dev`,
      };

  let cur = 'deploy';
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
    if (code) code.textContent = snippets[key] || '';
  };
  const initialKey = document.querySelector('.qs-tab.active')?.dataset.qs || 'deploy';
  tabs.forEach((t) => t.addEventListener('click', () => render(t.dataset.qs || initialKey)));
  if (code) render(initialKey);

  copyBtn?.addEventListener('click', async () => {
    const prev = copyBtn.textContent;
    try {
      await navigator.clipboard.writeText(snippets[cur] || '');
      copyBtn.textContent = isEN ? '✓ Copied' : '✓ 已复制';
    } catch {
      copyBtn.textContent = isEN ? 'Copy manually' : '请手动复制';
    }
    setTimeout(() => { copyBtn.textContent = prev; }, 1600);
  });
})();
