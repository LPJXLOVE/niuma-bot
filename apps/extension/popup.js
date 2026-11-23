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
  $('pause').textContent = paused ? '继续' : '暂停（Bot 暂时不能用我的浏览器）';
  if (!$('server').value) $('server').value = server;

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
  $('shot').checked = await chrome.permissions.contains({ permissions: ['debugger'] });
  $('sites').replaceChildren(...(sites.length ? sites.map((o) => el('div', { className: 'row' },
    el('span', { textContent: o.replace(/\/\*$/, ''), title: o }),
    el('button', { textContent: '撤销', onclick: async () => { await chrome.permissions.remove({ origins: [o] }); render(); } })))
    : [el('div', { className: 'muted', textContent: '还没有。Bot 要访问某个网站时，会在这里请你允许。' })]));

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

$('connect').onclick = async () => {
  const code = $('code').value.trim();
  let origin;
  try { origin = new URL($('server').value.trim()).origin; } catch { $('err').hidden = false; $('err').textContent = '服务器地址不对'; return; }
  if (!code) { $('err').hidden = false; $('err').textContent = '请填写配对码'; return; }
  // 弹窗里 fetch 跨域需要服务器的访问权限；这是用户自己填的服务器，授权一次即可
  if (!(await chrome.permissions.request({ origins: [`${origin}/*`] }))) { $('err').hidden = false; $('err').textContent = '需要允许访问你的服务器才能连接'; return; }
  try {
    const res = await fetch(`${origin}/api/nodes/pair/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Chrome 扩展' }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `配对失败（${res.status}）`);
    await store.set({ server: origin, token: body.token, paused: false });
    $('code').value = '';
  } catch (e) { $('err').hidden = false; $('err').textContent = String(e.message ?? e); return; }
  setTimeout(render, 600);
};
$('shot').onchange = async () => {
  // 必须在点击事件里直接调用
  if ($('shot').checked) await chrome.permissions.request({ permissions: ['debugger'] });
  else await chrome.permissions.remove({ permissions: ['debugger'] });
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
