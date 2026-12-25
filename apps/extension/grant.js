const $ = (id) => document.getElementById(id);
const ALL_SITES = ['http://*/*', 'https://*/*'];
const mode = new URLSearchParams(location.search).get('mode') || 'debugger';

const MODES = {
  debugger: {
    title: '开启「完整操作」权限',
    desc: '允许 Niuma Bot 使用 Chrome 调试接口进行截图、拖拽与真实点击。点击下方按钮后请在 Chrome 确认框中选择「允许」。',
    req: { permissions: ['debugger'] },
  },
  all_sites: {
    title: '开启「自动允许所有网站」',
    desc: '允许 Niuma Bot 访问 http/https 网站，免去逐个网站手动确认（仍仅在「Niuma Bot」标签组内操作）。',
    req: { origins: ALL_SITES },
  },
  full: {
    title: '开启「完整操作」与「自动允许所有网站」',
    desc: '一次授予调试接口与所有网站访问权限。点击下方按钮后请在 Chrome 确认框中选择「允许」。',
    req: { origins: ALL_SITES, permissions: ['debugger'] },
  },
};

const cfg = MODES[mode] ?? MODES.debugger;
$('title').textContent = cfg.title;
$('desc').textContent = cfg.desc;

function setStatus(text, cls) {
  const s = $('status');
  s.hidden = false;
  s.className = `status ${cls}`;
  s.textContent = text;
}

async function checkAlreadyGranted() {
  const ok = await chrome.permissions.contains(cfg.req).catch(() => false);
  if (ok) {
    $('grant').disabled = true;
    setStatus('✅ 权限已生效，窗口即将自动关闭…', 'ok');
    setTimeout(() => window.close(), 700);
  }
}

// 必须在点击事件同步调用 chrome.permissions.request（之前绝不能有 await，否则丢失用户手势）
$('grant').onclick = () => {
  $('grant').disabled = true;
  chrome.permissions.request(cfg.req, async (granted) => {
    const err = chrome.runtime.lastError;
    if (err) {
      $('grant').disabled = false;
      return setStatus(`授权失败：${err.message}`, 'bad');
    }
    const verified = granted && (await chrome.permissions.contains(cfg.req).catch(() => false));
    if (!verified) {
      $('grant').disabled = false;
      return setStatus('未获得授权：请在 Chrome 弹出的确认框中点击「允许」。', 'bad');
    }
    if (cfg.req.origins) await chrome.storage.local.set({ pending: [] }).catch(() => {});
    setStatus('✅ 已成功开启，即将自动关闭…', 'ok');
    setTimeout(() => window.close(), 800);
  });
};

$('close').onclick = () => window.close();
checkAlreadyGranted();
