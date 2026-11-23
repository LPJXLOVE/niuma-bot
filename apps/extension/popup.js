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
  $('ctl').hidden = !paired;
  $('pause').textContent = paused ? '继续' : '暂停 Bot 使用我的浏览器';
  if (!paired) await suggestServer();

  $('pendingBox').hidden = !pending.length;
  $('pending').replaceChildren(...pending.map((origin) => el('div', { className: 'row' },
    el('span', { textContent: origin, title: origin }),
    el('span', {}, el('button', { className: 'primary', textContent: '允许', onclick: () => allow(origin) }), ' ',
      el('button', { textContent: '忽略', onclick: async () => { await store.set({ pending: pending.filter((o) => o !== origin) }); render(); } })))));

  const { origins = [] } = await chrome.permissions.getAll();
  const mine = await serverOrigin();
  const sites = origins.filter((o) => o !== `${mine}/*` && !/^\*:\/\/|^https?:\/\/\*\/\*$/.test(o));
  $('sitesBox').hidden = !paired;
  $('shotBox').hidden = !paired;
  $('autoBox').hidden = !paired;
  const all = await allSitesGranted();
  $('auto').checked = all;
  $('shot').checked = await chrome.permissions.contains({ permissions: ['debugger'] });
  $('sites').replaceChildren(...(all ? [el('div', { className: 'muted', textContent: '已自动允许所有网站。' })] : sites.length ? sites.map((o) => el('div', { className: 'row' },
    el('span', { textContent: o.replace(/\/\*$/, ''), title: o }),
    el('button', { textContent: '撤销', onclick: async () => { await chrome.permissions.remove({ origins: [o] }); render(); } })))
    : [el('div', { className: 'muted', textContent: '还没有允许任何网站。Bot 要访问新网站时，会在上面请你确认。' })]));

  $('logBox').hidden = !paired || !log.length;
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
/** 地址可以不写 https://，也可以带路径；只取源（协议 + 主机 + 端口） */
function normalizeServer(raw) {
  let v = raw.trim();
  if (!v) return null;
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  try { return new URL(v).origin; } catch { return null; }
}
/** 弹窗里 fetch 服务器需要它的主机权限；没有这个权限，浏览器既不带登录状态，也会拦掉跨域请求。必须在点击事件里直接申请 */
async function serverAccess(origin) {
  if (await chrome.permissions.request({ origins: [`${origin}/*`] })) return true;
  fail('需要允许扩展访问你的服务器，才能完成连接。');
  return false;
}
const done = async (origin, token) => { await store.set({ server: origin, token, paused: false }); $('err').hidden = true; setTimeout(render, 600); };

// 主路径：带着用户在这个 Chrome 里的登录状态，直接向服务器申请令牌，不用配对码
$('connect').onclick = async () => {
  $('openLogin').hidden = true;
  const origin = normalizeServer($('server').value);
  if (!origin) return fail('请填服务器地址，例如 https://bot.example.com');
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
$('openLogin').onclick = () => { const origin = normalizeServer($('server').value); if (origin) chrome.tabs.create({ url: origin }); };

// 备用：这个浏览器登录不了（比如 cookie 被禁用）时，用网页上生成的一次性配对码
$('connectCode').onclick = async () => {
  const origin = normalizeServer($('server').value);
  const code = $('code').value.trim();
  if (!origin) return fail('请先在上面填服务器地址。');
  if (!code) return fail('请填配对码（在网页「团队 → 浏览器扩展」里点「生成配对码」）。');
  if (!(await serverAccess(origin))) return;
  try {
    const res = await fetch(`${origin}/api/nodes/pair/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Chrome 扩展' }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return fail(body.error ?? `配对没成功（服务器返回 ${res.status}），请确认服务器地址和配对码。`);
    $('code').value = '';
    await done(origin, body.token);
  } catch { fail('连不上这个服务器。请检查地址对不对，服务器有没有在运行。'); }
};

// 预填服务器地址：上次用过的；没有的话，如果当前标签页就是 Niuma Bot 网页，用它的地址
async function suggestServer() {
  if ($('server').value) return;
  const { server } = await store.get({ server: '' });
  if (server) return void ($('server').value = server);
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url && /^https?:/.test(tab.url) && /Niuma Bot/i.test(tab.title ?? '')) $('server').value = new URL(tab.url).origin;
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
