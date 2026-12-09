const $ = (id) => document.getElementById(id);
const store = chrome.storage.local;
const STATE = { idle: '未连接', connecting: '连接中…', connected: '已连接', error: '连接失败', paused: '已暂停' };

const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };

async function serverOrigin() {
  const { server } = await store.get({ server: '' });
  try { return new URL(server).origin; } catch { return ''; }
}

async function render() {
  const { server, token, paused, pending = [], log = [] } = await store.get({ server: '', token: '', paused: false, pending: [], log: [] });
  const paired = !!(server && token);
  const st = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => ({ state: 'idle', error: '' }));
  $('dot').className = `dot ${st.state}`;
  $('state').textContent = STATE[st.state] ?? '';
  $('err').hidden = !st.error;
  $('err').textContent = st.error ?? '';
  $('pair').hidden = paired;
  $('connBox').hidden = !paired;
  $('prefsBox').hidden = !paired;
  $('ctl').hidden = !paired;
  $('connUrl').textContent = server ? server.replace(/^https?:\/\//, '') : '';
  $('connUrl').title = server;
  $('pause').textContent = paused ? '继续使用' : '暂停';
  if (!paired) await suggestServer();

  $('pendingBox').hidden = !pending.length;
  $('pending').replaceChildren(...pending.map((origin) => el('div', { className: 'row' },
    el('span', { textContent: origin, title: origin }),
    el('span', {}, el('button', { className: 'primary', textContent: '允许', onclick: () => allow(origin) }), ' ',
      el('button', { textContent: '忽略', onclick: async () => { await store.set({ pending: pending.filter((o) => o !== origin) }); render(); } })))));

  const { origins = [] } = await chrome.permissions.getAll();
  const mine = await serverOrigin();
  const sites = origins.filter((o) => o !== `${mine}/*` && !/^\*:\/\/|^https?:\/\/\*\/\*$/.test(o));
  const all = await allSitesGranted();
  $('auto').checked = all;
  $('shot').checked = await chrome.permissions.contains({ permissions: ['debugger'] });
  $('sitesBox').hidden = !paired || all || !sites.length;
  $('sitesTitle').textContent = `已允许的网站 (${sites.length})`;
  $('sites').replaceChildren(...sites.map((o) => el('div', { className: 'row' },
    el('span', { textContent: o.replace(/\/\*$/, ''), title: o }),
    el('button', { className: 'link', textContent: '撤销', onclick: async () => { await chrome.permissions.remove({ origins: [o] }); render(); } }))));

  $('logBox').hidden = !paired || !log.length;
  $('logTitle').textContent = `最近的操作 (${Math.min(log.length, 8)})`;
  $('log').replaceChildren(...log.slice(0, 8).map((l) => el('div', { className: `row ${l.ok ? '' : 'bad'}` },
    el('span', { textContent: `${l.action}${l.site ? ` · ${l.site}` : ''}${l.ok ? '' : ` ✗ ${l.error ?? ''}`}`, title: l.error ?? '' }),
    el('span', { className: 'muted', textContent: new Date(l.ts).toLocaleTimeString() }))));
}

async function allow(origin) {
  // 必须在点击事件里直接调用：浏览器要求授权由用户手势触发
  const ok = await chrome.permissions.request({ origins: [`${origin}/*`] });
  if (ok) await store.set({ pending: (await store.get({ pending: [] })).pending.filter((o) => o !== origin) });
  render();
}

const fail = (msg) => { $('err').hidden = false; $('err').textContent = msg; };
const IGNORED_SUGGEST_HOSTS = new Set([
  'chromewebstore.google.com',
  'chrome.google.com',
  'microsoftedge.microsoft.com',
  'addons.mozilla.org',
  'github.com',
  'lpjxlove.github.io',
]);
function isIgnoredServerHost(hostname) {
  return IGNORED_SUGGEST_HOSTS.has(hostname) || hostname.endsWith('.github.io');
}
/** 桌面端安装包（38930→38940）与本地开发（3000→4000）网页和 API 分在两个端口；把网页端口自动映射成 API 端口 */
const LOCAL_WEB_TO_API = { '38930': '38940', '3000': '4000' };
const LOCAL_API_TO_WEB = { '38940': '38930', '4000': '3000' };
function resolveApiOrigin(origin) {
  try {
    const u = new URL(origin);
    if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && LOCAL_WEB_TO_API[u.port]) {
      return `${u.protocol}//${u.hostname}:${LOCAL_WEB_TO_API[u.port]}`;
    }
  } catch {}
  return origin;
}
function loginOriginFor(origin) {
  try {
    const u = new URL(origin);
    if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && LOCAL_API_TO_WEB[u.port]) {
      return `${u.protocol}//${u.hostname}:${LOCAL_API_TO_WEB[u.port]}`;
    }
  } catch {}
  return origin;
}
/** 地址可以不写 https://，也可以带路径；只取源（协议 + 主机 + 端口） */
function normalizeServer(raw) {
  let v = raw.trim();
  if (!v) return null;
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  try { return new URL(v).origin; } catch { return null; }
}
/** 解析配对码：支持纯配对码（如 6134E0B847）或带服务器地址的格式（如 6134E0B847@https://bot.example.com） */
function parsePairingInput(raw) {
  const v = raw.trim();
  const at = v.indexOf('@');
  if (at > 0) {
    const code = v.slice(0, at).trim();
    const origin = normalizeServer(v.slice(at + 1));
    if (code && origin) return { code, origin };
  }
  const hash = v.indexOf('#');
  if (hash > 0 && /^https?:\/\//i.test(v)) {
    const origin = normalizeServer(v.slice(0, hash));
    const code = v.slice(hash + 1).trim();
    if (code && origin) return { code, origin };
  }
  return { code: v, origin: null };
}
/** 弹窗里 fetch 服务器需要它的主机权限；首次连接时一并申请所有网站与 debugger（完整操作），拒绝时退回仅申请服务器权限。必须在点击事件里直接申请 */
async function serverAccess(origin) {
  const [hasDebug, hasAll] = await Promise.all([
    chrome.permissions.contains({ permissions: ['debugger'] }).catch(() => false),
    allSitesGranted().catch(() => false),
  ]);
  if (!hasDebug || !hasAll) {
    const full = await chrome.permissions.request({ origins: ALL_SITES, permissions: ['debugger'] }).catch(() => false);
    if (full) {
      await store.set({ pending: [] });
      return true;
    }
  }
  if (await chrome.permissions.request({ origins: [`${origin}/*`] })) return true;
  fail('需要允许扩展访问你的服务器，才能完成连接。');
  return false;
}
const done = async (origin, token) => { await store.set({ server: origin, token, paused: false }); $('err').hidden = true; setTimeout(render, 600); };

// 主路径：带着用户在这个 Chrome 里的登录状态，直接向服务器申请令牌，不用配对码
$('connect').onclick = async () => {
  $('openLogin').hidden = true;
  const rawOrigin = normalizeServer($('server').value);
  if (!rawOrigin) return fail('请填服务器地址，例如 https://bot.example.com');
  if (isIgnoredServerHost(new URL(rawOrigin).hostname)) return fail('这个地址是应用商店或第三方页面，不是你的 Niuma Bot 服务器地址。');
  const origin = resolveApiOrigin(rawOrigin);
  if (!(await serverAccess(origin))) return;
  let res;
  try {
    res = await fetch(`${origin}/api/nodes/extension-token`, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Chrome 扩展' }) });
  } catch { return fail('连不上这个服务器。请检查地址对不对，服务器有没有在运行。'); }
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) { $('openLogin').hidden = false; return fail('这个 Chrome 里还没有登录 Niuma Bot。请先登录，再回来点「连接」。'); }
  if (res.status === 403) return fail('只有团队管理员能连接扩展，请换管理员账号登录。');
  if (res.status === 404) return fail('这个服务器还不支持免配对码连接。请更新服务器，或展开下面的「改用配对码」。');
  if (!res.ok || !body.token) return fail(body.error ?? `连接没成功（服务器返回 ${res.status}）。`);
  await done(origin, body.token);
};
$('openLogin').onclick = () => { const origin = normalizeServer($('server').value); if (origin) chrome.tabs.create({ url: loginOriginFor(origin) }); };

// 备用：这个浏览器登录不了（比如 cookie 被禁用）时，用网页上生成的一次性配对码（带地址时可不填服务器地址）
$('connectCode').onclick = async () => {
  const parsed = parsePairingInput($('code').value);
  const code = parsed.code;
  const rawOrigin = parsed.origin ?? normalizeServer($('server').value);
  if (!code) return fail('请填配对码（在网页「云电脑与设备 → Chrome 扩展」里生成）。');
  if (!rawOrigin) return fail('请先在上面填服务器地址，或点网页上的复制按钮粘贴完整配对码。');
  if (isIgnoredServerHost(new URL(rawOrigin).hostname)) return fail('服务器地址填成了应用商店或第三方页面，请改成你的 Niuma Bot 网页地址，或粘贴完整配对码。');
  const origin = resolveApiOrigin(rawOrigin);
  if (parsed.origin) $('server').value = origin;
  if (!(await serverAccess(origin))) return;
  try {
    const res = await fetch(`${origin}/api/nodes/pair/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Chrome 扩展' }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return fail(body.error ?? `配对没成功（服务器返回 ${res.status}），请确认服务器地址和配对码。`);
    $('code').value = '';
    await done(origin, body.token);
  } catch { fail('连不上这个服务器。请检查地址对不对，服务器有没有在运行。'); }
};

let manualServerEdit = false;
function showDetectedServer(origin) {
  $('server').value = origin;
  if (!manualServerEdit && origin) {
    $('detectedUrl').textContent = origin;
    $('detectedBox').hidden = false;
    $('server').hidden = true;
    $('connect').textContent = '一键连接';
  } else {
    $('detectedBox').hidden = true;
    $('server').hidden = false;
    $('connect').textContent = '连接';
  }
}
$('editServer').onclick = () => {
  manualServerEdit = true;
  $('detectedBox').hidden = true;
  $('server').hidden = false;
  $('connect').textContent = '连接';
  $('server').focus();
  $('server').select();
};

// 预填服务器地址：上次用过的；没有的话，扫描所有打开的标签页，自动找到 Niuma Bot 网页（排除应用商店等第三方页）
async function suggestServer() {
  if ($('server').value) return;
  const { server } = await store.get({ server: '' });
  if (server) {
    try {
      if (!isIgnoredServerHost(new URL(server).hostname)) return showDetectedServer(server);
    } catch { /* ignore invalid stored server */ }
  }
  try {
    const [curTabs, allTabs] = await Promise.all([
      chrome.tabs.query({ currentWindow: true }).catch(() => []),
      chrome.tabs.query({}).catch(() => []),
    ]);
    const curIds = new Set(curTabs.map((t) => t.id));
    const candidates = allTabs
      .filter((t) => t.url && /^https?:/.test(t.url) && /Niuma Bot/i.test(t.title ?? ''))
      .map((t) => {
        try {
          const u = new URL(t.url);
          if (isIgnoredServerHost(u.hostname)) return null;
          const exact = (t.title ?? '').trim().toLowerCase() === 'niuma bot';
          const score = (curIds.has(t.id) ? 8 : 0) + (t.active ? 4 : 0) + (exact ? 2 : 0);
          return { origin: u.origin, score, lastAccessed: t.lastAccessed ?? 0 };
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => (b.score - a.score) || (b.lastAccessed - a.lastAccessed));
    if (candidates[0]?.origin) showDetectedServer(candidates[0].origin);
    else showDetectedServer('');
  } catch { /* 预填只是方便，失败不影响 */ }
}
$('shot').onchange = async () => {
  // 必须在点击事件里直接调用
  if ($('shot').checked) await chrome.permissions.request({ permissions: ['debugger'] });
  else await chrome.permissions.remove({ permissions: ['debugger'] });
  render();
};
// 「自动允许所有网站」：申请 http / https 的通配权限，Chrome 会弹出自己的确认框（必须由点击触发）。
// 后台的检查用的是 permissions.contains，通配权限一授予，所有网站都算已允许，不需要改别的逻辑。
const ALL_SITES = ['http://*/*', 'https://*/*'];
const allSitesGranted = () => chrome.permissions.contains({ origins: ALL_SITES });
$('auto').onchange = async () => {
  if ($('auto').checked) {
    if (await chrome.permissions.request({ origins: ALL_SITES })) await store.set({ pending: [] });
  } else await chrome.permissions.remove({ origins: ALL_SITES });
  render();
};
$('openApp').onclick = async () => {
  const { server } = await store.get({ server: '' });
  if (server) chrome.tabs.create({ url: loginOriginFor(server) });
};
$('pause').onclick = async () => { const { paused } = await store.get({ paused: false }); await store.set({ paused: !paused }); setTimeout(render, 300); };
$('unpair').onclick = async () => {
  await store.set({ token: '', pending: [] });
  const { origins = [] } = await chrome.permissions.getAll();
  const sites = origins.filter((o) => /^https?:\/\//.test(o));
  if (sites.length) await chrome.permissions.remove({ origins: sites }).catch(() => {});
  setTimeout(render, 300);
};

chrome.storage.onChanged.addListener(render);
render();
