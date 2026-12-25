// Niuma Bot 扩展的后台：连上服务端的「节点」通道，执行 Bot 发来的浏览器操作。
//
// 安全边界（和云电脑的出口白名单是同一个思路，只是落在浏览器自己的权限系统上）：
// - 扩展本身没有任何网站的访问权限（manifest 里只有 optional_host_permissions）。
//   用户在弹窗里逐个网站点「允许」，浏览器才会真正放行；没授权的网站，脚本注入会被浏览器直接拒绝。
// - Bot 只在自己的标签页里操作（归入「Niuma Bot」标签组），不碰你正在看的其他标签页。
// - 操作记录只保存「做了什么、哪个网站」，不保存输入的文字、页面内容。
import { actionContext, choiceTargets, collect, deepText, fieldValue, findTarget, readState, selectedOptions, toggleState } from './dom.js';
import { acceptsBrowserDialog, newLines, runSteps, sameActionTarget, selectChoice } from './run.js';

const HEARTBEAT_MS = 20_000;
const MAX_LOG = 40;

let ws = null;
let state = 'idle'; // idle | connecting | connected | error | paused
let lastError = '';
let backoff = 1000;
let reconnectTimer = null;
let heartbeat = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = chrome.storage.local;
const session = chrome.storage.session;

// ---------------- 连接 ----------------
async function config() {
  return store.get({ server: '', token: '', paused: false });
}

function setState(s, err = '') {
  state = s;
  lastError = err;
  chrome.action.setBadgeBackgroundColor({ color: s === 'connected' ? '#16a34a' : '#9ca3af' }).catch(() => {});
  refreshBadge();
}

async function refreshBadge() {
  const { pending = [] } = await store.get('pending');
  if (pending.length) {
    chrome.action.setBadgeBackgroundColor({ color: '#dc2626' }).catch(() => {});
    chrome.action.setBadgeText({ text: String(pending.length) }).catch(() => {});
  } else chrome.action.setBadgeText({ text: '' }).catch(() => {});
}

const LOCAL_WEB_TO_API = { '38930': '38940', '3000': '4000' };
function resolveApiOrigin(server) {
  try {
    const u = new URL(server);
    if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && LOCAL_WEB_TO_API[u.port]) {
      return `${u.protocol}//${u.hostname}:${LOCAL_WEB_TO_API[u.port]}`;
    }
  } catch {}
  return server;
}

function wsUrl(server, token) {
  const u = new URL('/api/nodes/ws', resolveApiOrigin(server));
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.searchParams.set('ext', token);
  return u.toString();
}

async function connect() {
  clearTimeout(reconnectTimer);
  const { server, token, paused } = await config();
  if (ws) { try { ws.onclose = null; ws.close(); } catch {} ws = null; }
  clearInterval(heartbeat);
  if (paused) return setState('paused');
  if (!server || !token) return setState('idle');
  setState('connecting');
  let sock;
  try {
    sock = new WebSocket(wsUrl(server, token));
  } catch (e) {
    return fail(String(e.message ?? e));
  }
  ws = sock;
  sock.onopen = () => {
    sock.send(JSON.stringify({ type: 'hello', name: 'Chrome 扩展', platform: 'chrome', hostname: '' }));
    heartbeat = setInterval(() => sock.readyState === 1 && sock.send(JSON.stringify({ type: 'heartbeat' })), HEARTBEAT_MS);
  };
  sock.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'welcome') { backoff = 1000; setState('connected'); }
    else if (msg.type === 'req') await serve(sock, msg.payload);
  };
  sock.onerror = () => {};
  sock.onclose = (ev) => {
    clearInterval(heartbeat);
    // 令牌被撤销时服务端在握手阶段就拒绝了（没有 close 码），一直重连没意义但也无害，退避到 1 分钟
    fail(ev.code === 1006 ? '连不上服务器，或配对已被撤销' : `连接已断开（${ev.code}）`);
  };
}

function fail(err) {
  setState('error', err);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 60_000);
}

async function serve(sock, { callId, method, params }) {
  const reply = (m) => sock.readyState === 1 && sock.send(JSON.stringify({ type: 'res', callId, ...m }));
  if (method !== 'browser') return reply({ ok: false, error: `Chrome 扩展只处理浏览器操作，不支持「${method}」。` });
  const t0 = Date.now();
  try {
    const result = await runAction(params ?? {});
    await logAction(params, true, Date.now() - t0);
    reply({ ok: true, result });
  } catch (e) {
    await logAction(params, false, Date.now() - t0, String(e.message ?? e));
    reply({ ok: false, error: String(e.message ?? e) });
  }
}

async function logAction(p, ok, ms, error) {
  const { log = [] } = await store.get('log');
  let site = '';
  try { site = p?.url ? new URL(p.url).hostname : ''; } catch {}
  log.unshift({ ts: Date.now(), action: String(p?.action ?? ''), site, ok, ms, ...(error ? { error: error.slice(0, 120) } : {}) });
  await store.set({ log: log.slice(0, MAX_LOG) });
}

// ---------------- 授权 ----------------
const originOf = (u) => {
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.origin : null; } catch { return null; }
};

async function ensureGranted(origin) {
  if (await chrome.permissions.contains({ origins: [`${origin}/*`] })) return;
  const { pending = [] } = await store.get('pending');
  if (!pending.includes(origin)) await store.set({ pending: [...pending, origin] });
  refreshBadge();
  chrome.notifications.create(`need-${origin}`, { type: 'basic', iconUrl: 'icon.png', title: 'Bot 想访问一个新网站', message: `${origin}\n点工具栏里的 Niuma Bot 图标，选择「允许」。` }, () => void chrome.runtime.lastError);
  throw new Error(`还没有获得 ${origin} 的访问授权。请告诉用户：点浏览器工具栏里的 Niuma Bot 图标，在「Bot 想访问这些网站」里点「允许」。用户允许后你再重试。`);
}

// ---------------- 标签页（每个 Bot 自己的）----------------
async function owners() { return (await session.get({ owners: {} })).owners; }
async function saveOwners(o) { await session.set({ owners: o }); }

async function groupTab(tabId) {
  const { groupId } = await session.get('groupId');
  try {
    if (groupId != null) { await chrome.tabs.group({ tabIds: [tabId], groupId }); return; }
  } catch {}
  const gid = await chrome.tabs.group({ tabIds: [tabId] });
  await chrome.tabGroups.update(gid, { title: 'Niuma Bot', color: 'purple' });
  await session.set({ groupId: gid });
}

async function ownerState(owner, create) {
  const all = await owners();
  const o = all[owner] ?? { tabs: [], cur: 0 };
  const alive = [];
  for (const id of o.tabs) { try { await chrome.tabs.get(id); alive.push(id); } catch {} }
  if (!alive.length && create) {
    const t = await chrome.tabs.create({ url: 'about:blank', active: false });
    await groupTab(t.id);
    alive.push(t.id);
  }
  o.tabs = alive;
  o.cur = Math.max(0, Math.min(o.cur, alive.length - 1));
  all[owner] = o;
  await saveOwners(all);
  return o;
}

async function currentTab(owner) {
  const o = await ownerState(owner, true);
  return o.tabs[o.cur];
}

// 点击后页面可能用 target=_blank 打开新标签：归给同一个 Bot 并切过去。
// 不用 tabs.onCreated 的 openerTabId：发起的标签页在后台时，它会指向用户正在看的前台标签页。
chrome.webNavigation.onCreatedNavigationTarget.addListener(async ({ sourceTabId, tabId }) => {
  const all = await owners();
  for (const o of Object.values(all)) {
    if (!o.tabs.includes(sourceTabId)) continue;
    if (!o.tabs.includes(tabId)) o.tabs.push(tabId);
    o.cur = o.tabs.indexOf(tabId);
    await saveOwners(all);
    await groupTab(tabId).catch(() => {});
    return;
  }
});

// ---------------- 在页面里执行 ----------------
const REF = /^(?:(\d+)\.)?(\d+)$/;
function parseRef(ref) {
  const m = REF.exec(String(ref ?? ''));
  if (!m) throw new Error(`编号「${ref}」不对。请用快照里方括号中的编号（如 10001 或 12.20001）。`);
  return { frameId: m[1] ? Number(m[1]) : 0, localRef: m[2] };
}

async function frameOriginAllowed(tabId, frameId) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => []);
  const f = frames?.find((x) => x.frameId === frameId);
  if (!f) throw new Error(`找不到 iframe（frameId=${frameId}），页面可能已刷新，请先 browser_snapshot 重新获取。`);
  const fOrigin = originOf(f.url ?? '');
  if (!fOrigin) return true; // about:blank / about:srcdoc 继承主页面权限
  return chrome.permissions.contains({ origins: [`${fOrigin}/*`] });
}

async function inPage(tabId, func, args = [], frameId = 0) {
  const tab = await chrome.tabs.get(tabId);
  const origin = originOf(tab.url ?? tab.pendingUrl ?? '');
  if (!origin) throw new Error('当前标签页还没有打开网页，请先用 browser_navigate 打开一个网址。');
  await ensureGranted(origin);
  if (frameId) {
    const allowed = await frameOriginAllowed(tabId, frameId);
    if (!allowed) throw new Error('这个 iframe 来自未授权的跨域网站，Chrome 扩展无法访问它。');
  }
  let res;
  try {
    [res] = await chrome.scripting.executeScript({ target: frameId ? { tabId, frameIds: [frameId] } : { tabId }, func, args });
  } catch (e) {
    // 点击后跳到了没授权的网站：浏览器会拒绝注入
    const now = originOf((await chrome.tabs.get(tabId)).url ?? '');
    if (now) await ensureGranted(now);
    throw new Error(`没法在这个页面上操作（${String(e.message ?? e).slice(0, 120)}）。可能是浏览器内置页面或应用商店页面，换一个普通网页试试。`);
  }
  const r = res?.result;
  if (r && typeof r === 'object' && r.__error) throw new Error(r.__error);
  return r;
}

/** select 的目标分类（dom.js 的 choiceTargets）；一组选项时，每个值对应的选项登记成编号 */
async function choicesIn(h, values) {
  const { frameId, localRef } = h.localRef ? h : parseRef(h.ref);
  const r = await inPage(h.tabId, choiceTargets, [localRef, { values }], frameId);
  const prefix = frameId ? `${frameId}.` : '';
  return r.kind === 'group' ? { kind: 'group', options: r.refs.map((id) => ({ tabId: h.tabId, ref: prefix + id, localRef: id, frameId })) } : r;
}

// 下面这些函数会被序列化后注入页面，必须自包含，不能引用外面的变量
const pClick = (ref) => {
  const el = window.__obResolve?.(ref);
  if (!el) return { __error: `找不到编号 ${ref} 的元素。页面刷新、跳转后旧编号会失效，请先 browser_snapshot 重新获取。` };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  const o = { bubbles: true, cancelable: true, view: window, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 };
  el.focus?.();
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) el.dispatchEvent(new MouseEvent(t, o));
  el.click();
  return { ok: true };
};
const pClickXY = (x, y, double) => {
  const el = document.elementFromPoint(x, y);
  if (!el) return { __error: `坐标 (${x}, ${y}) 在页面之外或没有元素。请先 browser_snapshot 确认页面当前的样子。` };
  const o = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) el.dispatchEvent(new MouseEvent(t, o));
  el.click();
  if (double) el.dispatchEvent(new MouseEvent('dblclick', o));
  return { ok: true };
};
const pHover = (ref) => {
  const el = window.__obResolve?.(ref);
  if (!el) return { __error: `找不到编号 ${ref} 的元素。页面刷新、跳转后旧编号会失效，请先 browser_snapshot 重新获取。` };
  const o = { bubbles: true, view: window };
  for (const t of ['pointerover', 'mouseover', 'mouseenter', 'mousemove']) el.dispatchEvent(new MouseEvent(t, o));
  return { ok: true };
};
const pType = (ref, text) => {
  const el = window.__obResolve?.(ref);
  if (!el) return { __error: `找不到编号 ${ref} 的元素。页面刷新、跳转后旧编号会失效，请先 browser_snapshot 重新获取。` };
  el.scrollIntoView({ block: 'center' });
  el.focus();
  if (el.isContentEditable) {
    el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else return { __error: '这个元素不能输入文字。请换成输入框或文本区（快照里标着 input、textarea 的元素）。' };
  return { ok: true };
};
const pSubmit = (ref) => {
  const el = window.__obResolve?.(ref);
  if (!el) return { __error: '输入框已变化，未提交。' };
  const k = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
  const go = el.dispatchEvent(new KeyboardEvent('keydown', k));
  el.dispatchEvent(new KeyboardEvent('keypress', k));
  el.dispatchEvent(new KeyboardEvent('keyup', k));
  if (go && el.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
  return { ok: true };
};
const pSelect = (ref, values) => {
  const el = window.__obResolve?.(ref);
  if (!el || el.tagName !== 'SELECT') return { __error: '这个元素不是下拉框，请改用 browser_click。' };
  const want = new Set(values);
  let hit = 0;
  for (const o of el.options) {
    o.selected = want.has(o.label) || want.has(o.value) || want.has(o.text.trim());
    if (o.selected) hit++;
  }
  if (!hit) return { __error: `下拉框里没有这些选项：${values.join('、')}。可选项在快照里该元素的「选项」后面。` };
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
};
const pScroll = (dy) => { window.scrollBy({ top: dy, behavior: 'instant' }); return { ok: true }; };
const pPress = (key) => {
  const el = document.activeElement || document.body;
  const k = { key, bubbles: true, cancelable: true };
  el.dispatchEvent(new KeyboardEvent('keydown', k));
  el.dispatchEvent(new KeyboardEvent('keyup', k));
  if (key === 'Enter' && el.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
  return { ok: true };
};
const pPaint = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))));
const waitForPaint = (tabId) => inPage(tabId, pPaint).catch(() => sleep(30));
const WAIT_POLL_STEPS = [25, 50, 100, 200, 500];
const pExtract = (ref) => {
  const root = ref ? window.__obResolve?.(ref) : document;
  if (!root) return { __error: `找不到编号 ${ref} 的元素。页面刷新、跳转后旧编号会失效，请先 browser_snapshot 重新获取。` };
  const list = [...(root.matches?.('table') ? [root] : []), ...root.querySelectorAll('table')].slice(0, 10);
  const tables = list.map((t) => [...t.rows].slice(0, 200).map((r) => `| ${[...r.cells].map((c) => c.innerText.trim().replace(/\s+/g, ' ').replace(/\|/g, '/')).join(' | ')} |`).join('\n'));
  return { url: location.href, ...(ref ? { text: root.innerText.slice(0, 20000) } : {}), tables };
};

// ---------------- 真实输入（CDP）----------------
// 参考 Claude in Chrome 的做法：用 chrome.debugger 发送浏览器层面的鼠标键盘事件，页面看到的是 isTrusted=true 的真实输入，
// 这样严格的网站（只认真实点击）、拖拽、悬停菜单都能工作。没授权调试权限时退回到页面内模拟事件（见下面的 p* 函数）。
// 调试期间浏览器会在窗口顶部显示「正在调试此浏览器」提示条：用户点「取消」就是急停，我们把整个扩展暂停。
const attached = new Map(); // tabId -> 空闲后自动断开的计时器
const dialogNotes = new Map(); // tabId -> 最近一次页面弹窗的处理结果
const networkLogs = new Map(); // tabId -> 最近捕获的 XHR/Fetch 列表（最多 100 条）
const networkWaiters = new Map(); // tabId -> Set<fn> 等待指定 XHR 完成的回调
const MAX_NET_LOGS = 100;
const IDLE_DETACH_MS = 20_000;
const CDP_COMMAND_TIMEOUT_MS = 30_000;
const CDP_QUICK_TIMEOUT_MS = 5_000;

function pushNetworkEntry(tabId, entry) {
  let list = networkLogs.get(tabId);
  if (!list) { list = []; networkLogs.set(tabId, list); }
  list.push(entry);
  if (list.length > MAX_NET_LOGS) list.splice(0, list.length - MAX_NET_LOGS);
  return entry;
}
function notifyNetworkWaiters(tabId, entry) {
  const set = networkWaiters.get(tabId);
  if (!set) return;
  for (const fn of [...set]) fn(entry);
}

const hasDebugger = async () => {
  if (!(await chrome.permissions.contains({ permissions: ['debugger'] }).catch(() => false))) return false;
  const { fullControl = true } = await store.get({ fullControl: true });
  return !!fullControl;
};

/**
 * chrome.debugger.sendCommand 本身没有超时：页面卡死或弹出未被拦截的原生阻塞框（如 print / beforeunload）
 * 会让指令永久挂起，堵死这个标签页后续所有操作。这里包一层硬超时，并在超时后吞掉原 promise 的迟到 reject，
 * 避免 Service Worker 产生 unhandled rejection。
 */
async function sendDebuggerCommand(target, method, params, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
  let timer;
  const cmd = params === undefined
    ? chrome.debugger.sendCommand(target, method)
    : chrome.debugger.sendCommand(target, method, params);
  cmd.catch(() => {});
  try {
    return await Promise.race([
      cmd,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`调试指令 ${method} 超时（${Math.round(timeoutMs / 1000)}s），页面可能卡死或被原生弹窗阻塞`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function cdp(tabId, method, params = {}) {
  const origin = originOf((await chrome.tabs.get(tabId)).url ?? '');
  if (!origin) throw new Error('当前标签页还没有打开网页。');
  await ensureGranted(origin); // 调试权限不能绕过网站授权
  listenDebugger();
  const fresh = !attached.has(tabId);
  if (fresh) {
    try { await chrome.debugger.attach({ tabId }, '1.3'); } catch (e) {
      throw new Error(`没法控制这个标签页（${String(e.message ?? e).slice(0, 100)}）。如果这个页面开着开发者工具，请让用户先关掉再重试。`);
    }
  } else clearTimeout(attached.get(tabId));
  attached.set(tabId, setTimeout(() => detach(tabId), IDLE_DETACH_MS));
  if (fresh) {
    // 参考 Claude in Chrome：让不在前台的标签页也认为自己有焦点，否则页面会被节流、暂停渲染，截图和悬停都可能失效；
    // Page.enable 用来收到弹窗事件，否则 confirm() 会让整个标签页卡住；Network.enable 捕获 XHR/Fetch 供排查和 wait xhr
    await sendDebuggerCommand({ tabId }, 'Page.enable', undefined, CDP_QUICK_TIMEOUT_MS).catch(() => {});
    await sendDebuggerCommand({ tabId }, 'Network.enable', {}, CDP_QUICK_TIMEOUT_MS).catch(() => {});
    await sendDebuggerCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }, CDP_QUICK_TIMEOUT_MS).catch(() => {});
  }
  return sendDebuggerCommand({ tabId }, method, params);
}
async function detach(tabId) {
  if (!attached.has(tabId)) return;
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
  await sendDebuggerCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: false }, CDP_QUICK_TIMEOUT_MS).catch(() => {});
  await chrome.debugger.detach({ tabId }).catch(() => {});
}
// chrome.debugger 是可选权限：没授权时这个对象不存在，授权后才出现。所以监听器要在能用时再注册（后台重启后也会重新注册）
let debuggerListening = false;
function listenDebugger() {
  if (debuggerListening || !chrome.debugger) return;
  debuggerListening = true;
  // 页面弹窗：alert 只是通知，点掉；confirm / prompt / beforeunload 是在问用户要不要做某件事，一律取消，
  // 不能替用户点「确定」。把发生了什么记下来，下次快照告诉模型。
  chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
    if (method === 'Page.javascriptDialogOpening') {
      const accept = acceptsBrowserDialog(params.type);
      sendDebuggerCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept }, CDP_QUICK_TIMEOUT_MS).catch(() => {});
      const what = params.type === 'beforeunload' ? '页面提示有未保存的内容，已留在原页面' : `${params.type}「${String(params.message ?? '').slice(0, 80)}」${accept ? '已关闭' : '已取消（没有替用户点确定）'}`;
      dialogNotes.set(tabId, what);
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      const type = params.type || '';
      if (type !== 'XHR' && type !== 'Fetch') return;
      pushNetworkEntry(tabId, {
        id: params.requestId,
        method: params.request?.method || 'GET',
        url: String(params.request?.url || '').slice(0, 500),
        resourceType: type.toLowerCase(),
        status: null,
        contentType: '',
        ts: Date.now(),
        finished: false,
      });
      return;
    }
    if (method === 'Network.responseReceived') {
      const list = networkLogs.get(tabId);
      const entry = list?.findLast((e) => e.id === params.requestId);
      if (!entry) return;
      entry.status = params.response?.status ?? null;
      entry.contentType = String(params.response?.mimeType || params.response?.headers?.['content-type'] || '').slice(0, 120);
      return;
    }
    if (method === 'Network.loadingFinished') {
      const list = networkLogs.get(tabId);
      const entry = list?.findLast((e) => e.id === params.requestId);
      if (!entry) return;
      entry.finished = true;
      notifyNetworkWaiters(tabId, entry);
      return;
    }
    if (method === 'Network.loadingFailed') {
      const list = networkLogs.get(tabId);
      const entry = list?.findLast((e) => e.id === params.requestId);
      if (!entry) return;
      entry.finished = true;
      entry.error = String(params.errorText || 'failed').slice(0, 120);
      notifyNetworkWaiters(tabId, entry);
    }
  });
  chrome.debugger.onDetach.addListener(async ({ tabId }, reason) => {
    const mine = attached.has(tabId);
    attached.delete(tabId);
    // 用户点了提示条上的「取消」：这是明确的叫停，整个扩展暂停，要在弹窗里手动继续
    if (mine && reason === 'canceled_by_user') {
      await store.set({ paused: true });
      chrome.notifications.create('stopped', { type: 'basic', iconUrl: 'icon.png', title: 'Bot 已停止操作你的浏览器', message: '因为你关闭了顶部的「正在调试」提示条。要让 Bot 继续，请打开 Niuma Bot 扩展，点「继续」。' }, () => void chrome.runtime.lastError);
    }
  });
}
listenDebugger();
chrome.tabs.onRemoved.addListener((tabId) => {
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
  networkLogs.delete(tabId);
  networkWaiters.delete(tabId);
});

const mouse = (tabId, p) => cdp(tabId, 'Input.dispatchMouseEvent', p);
async function mouseClick(tabId, x, y, { double = false, button = 'left', move = true } = {}) {
  if (move) await mouse(tabId, { type: 'mouseMoved', x, y });
  for (let i = 1; i <= (double ? 2 : 1); i++) {
    await mouse(tabId, { type: 'mousePressed', x, y, button, clickCount: i });
    await mouse(tabId, { type: 'mouseReleased', x, y, button, clickCount: i });
  }
}
async function mouseDrag(tabId, a, b) {
  await mouse(tabId, { type: 'mouseMoved', x: a.x, y: a.y });
  await mouse(tabId, { type: 'mousePressed', x: a.x, y: a.y, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 8; i++) await mouse(tabId, { type: 'mouseMoved', x: a.x + ((b.x - a.x) * i) / 8, y: a.y + ((b.y - a.y) * i) / 8, button: 'left', buttons: 1 });
  await mouse(tabId, { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 });
}

const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'], Delete: [46, 'Delete'],
  ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'], Space: [32, 'Space', ' '],
};
const MOD = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Shift: 8 };
/** 「Enter」「Control+a」「Shift+Tab」这类按键 */
async function pressKey(tabId, spec) {
  const parts = String(spec).split('+').map((x) => x.trim()).filter(Boolean);
  const name = parts.pop() ?? '';
  const modifiers = parts.reduce((m, p) => m | (MOD[p] ?? 0), 0);
  const norm = name === ' ' ? 'Space' : name;
  const k = KEYS[norm];
  const ch = name.length === 1 ? name : '';
  const vk = k ? k[0] : ch ? ch.toUpperCase().charCodeAt(0) : 0;
  if (!vk) throw new Error(`不认识的按键「${spec}」。可用：单个字符、Enter、Tab、Escape、Backspace、方向键等，组合键写成 Control+a。`);
  const code = k ? k[1] : /[a-z]/i.test(ch) ? `Key${ch.toUpperCase()}` : /\d/.test(ch) ? `Digit${ch}` : '';
  const text = modifiers & ~8 ? undefined : k ? k[2] : ch || undefined; // 带 Ctrl/Alt/Meta 的组合不产生文字
  const base = { key: k ? (norm === 'Space' ? ' ' : norm) : ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

// 取元素中心（视口坐标），顺便滚到可见处；注入页面执行，必须自包含
// 在同源 iframe 里会自动叠加祖先 frameElement 的偏移量，返回顶层视口坐标；跨域 iframe 无法读 frameElement 时返回 { crossOrigin: true }
const pCenter = (ref, checkHit) => {
  const el = window.__obResolve?.(ref);
  if (!el) return { __error: `找不到编号 ${ref} 的元素。页面刷新、跳转后旧编号会失效，请先 browser_snapshot 重新获取。` };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  let x = Math.round(r.x + r.width / 2);
  let y = Math.round(r.y + r.height / 2);
  if (checkHit) {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    while (hit && hit !== el) hit = hit.parentElement ?? hit.getRootNode().host;
    if (hit !== el) return { __error: '实际控件被遮挡或已经移动，未点击。' };
  }
  let win = window;
  while (win !== win.top) {
    let fe;
    try { fe = win.frameElement; } catch { return { crossOrigin: true }; }
    if (!fe) return { crossOrigin: true };
    const fr = fe.getBoundingClientRect();
    const cs = win.parent.getComputedStyle(fe);
    x += Math.round(fr.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0));
    y += Math.round(fr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0));
    win = win.parent;
  }
  return { x, y };
};
// 聚焦并选中已有内容，接下来输入会替换它
const pFocusSelect = (ref) => {
  const el = window.__obResolve?.(ref);
  if (!el) return { __error: `找不到编号 ${ref} 的元素。页面刷新、跳转后旧编号会失效，请先 browser_snapshot 重新获取。` };
  el.scrollIntoView({ block: 'center' });
  el.focus();
  if (el.isContentEditable) { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
  else if (typeof el.select === 'function') el.select();
  else return { __error: '这个元素不能输入文字。请换成输入框或文本区（快照里标着 input、textarea 的元素）。' };
  return { ok: true };
};

// 页内指示器（参考 Claude in Chrome 的 agent-visual-indicator）：操作期间页面右下角显示「Niuma Bot 正在操作」，
// 带「停止」按钮，用户一眼就知道这个页面正被 Bot 控制，也能立刻叫停。每次操作重新注入，25 秒没有新操作就自己消失。
const pIndicator = () => {
  const id = '__niuma_indicator';
  document.getElementById(id)?.remove();
  const box = document.createElement('div');
  box.id = id;
  box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;gap:8px;padding:6px 8px 6px 12px;border-radius:999px;background:#6d28d9;color:#fff;font:13px system-ui,sans-serif;box-shadow:0 0 0 2px rgba(255,255,255,.7),0 4px 14px rgba(0,0,0,.3)';
  const label = document.createElement('span');
  label.textContent = 'Niuma Bot 正在操作此页';
  const stop = document.createElement('button');
  stop.textContent = '停止';
  stop.style.cssText = 'all:unset;cursor:pointer;padding:2px 10px;border-radius:999px;background:#fff;color:#6d28d9;font-weight:600';
  stop.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'stop' }));
  box.append(label, stop);
  (document.body || document.documentElement).append(box);
  setTimeout(() => box.remove(), 25_000);
  return true;
};
async function showIndicator(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const origin = originOf(tab.url ?? '');
    if (origin && (await chrome.permissions.contains({ origins: [`${origin}/*`] }))) await chrome.scripting.executeScript({ target: { tabId }, func: pIndicator });
  } catch { /* 指示器只是提示，失败不影响操作 */ }
}

// ---------------- 动作 ----------------
// 每个页面文档分到一段互不重叠的编号（每段 10000 个）：页面跳转或刷新后，旧页面的编号在新页面里不存在，
// 用它会明确报错，而不是恰好点到新页面上编号相同的另一个元素。串行执行，免得两个新文档同时拿到同一段。
const BLOCK = 10_000;
let refLock = Promise.resolve();
function collectStable(tabId, frameId = 0) {
  const run = refLock.then(async () => {
    const { docSeq = 0 } = await session.get('docSeq');
    const prefix = frameId ? `${frameId}.` : '';
    const r = await inPage(tabId, collect, [{ prefix, max: frameId ? 100 : 300, stable: true, base: (docSeq + 1) * BLOCK }], frameId);
    if (r.fresh) await session.set({ docSeq: docSeq + 1 });
    return r;
  });
  refLock = run.catch(() => {});
  return run;
}

async function snapshot(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const note = dialogNotes.get(tabId);
  dialogNotes.delete(tabId);
  const base = { url: tab.url ?? '', title: tab.title ?? '', ...(note ? { dialog: `页面弹窗：${note}` } : {}) };
  if (!originOf(tab.url ?? '')) return { ...base, interactiveElements: '', text: '' };
  const d = await collectStable(tabId, 0);
  const elements = [...d.elements];
  const texts = [d.text];
  // 顺带扫已授权的同源 / 跨域 iframe（最多 8 个），编号形如 "frameId.localRef"
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => []);
  const subframes = (frames ?? []).filter((f) => f.frameId !== 0 && !f.errorOccurred).slice(0, 8);
  for (const f of subframes) {
    try {
      const fOrigin = originOf(f.url ?? '');
      if (fOrigin && !(await chrome.permissions.contains({ origins: [`${fOrigin}/*`] }))) continue;
      const fd = await collectStable(tabId, f.frameId);
      if (fd?.elements?.length) elements.push(...fd.elements);
      if (fd?.text?.trim()) texts.push(fd.text);
    } catch { /* sandboxed 或瞬时销毁的 iframe 跳过 */ }
  }
  const o = await ownerState(await ownerOfTab(tabId), false);
  const tabs = o.tabs.length > 1 ? await Promise.all(o.tabs.map(async (id, i) => { const t = await chrome.tabs.get(id); return `${i === o.cur ? '▶' : ' '} [${i}] ${(t.title ?? '').slice(0, 40)} ${(t.url ?? '').slice(0, 80)}`; })) : undefined;
  return { ...base, ...(tabs ? { tabs } : {}), interactiveElements: elements.join('\n'), text: texts.join('\n\n').slice(0, 15000), refEpoch: d.epoch };
}
async function ownerOfTab(tabId) {
  for (const [name, o] of Object.entries(await owners())) if (o.tabs.includes(tabId)) return name;
  return '';
}

function waitLoaded(tabId, ms) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(on); resolve(); };
    const timer = setTimeout(done, ms);
    const on = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    chrome.tabs.onUpdated.addListener(on);
  });
}
// 操作之后：等页面绘制稳定，返回现在该看的标签页（点开 target=_blank 的链接后，是新开的那个）
async function settle(owner) {
  await sleep(40);
  const tabId = await currentTab(owner);
  const t = await chrome.tabs.get(tabId);
  if (t.status === 'loading') await waitLoaded(tabId, 15_000);
  await waitForPaint(tabId);
  return tabId;
}

async function screenshot(tabId) {
  // chrome.tabs.captureVisibleTab 只认 <all_urls> 或 activeTab，按网站授权不够用，所以走调试接口；
  // 好处是不用把标签页切到前台，也就不会打断用户。
  if (!(await hasDebugger())) throw new Error('截图需要用户先在 Niuma Bot 扩展里打开「完整操作」。请告诉用户；在那之前可以用 browser_snapshot 读页面文字。');
  const r = await cdp(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 80 });
  return { url: (await chrome.tabs.get(tabId)).url, base64: r.data, mediaType: 'image/jpeg' };
}

// ---------------- 单步操作（单独调用和 browser_run 共用）----------------
async function doNavigate(tabId, url) {
  const origin = originOf(url);
  if (!origin) throw new Error('只能打开 http 或 https 开头的网址（不支持 file://、chrome:// 等）。');
  await ensureGranted(origin);
  const loaded = waitLoaded(tabId, 45_000);
  await chrome.tabs.update(tabId, { url });
  await loaded;
  await waitForPaint(tabId);
}
async function doClick(tabId, ref, { double = false, button, verifyClick } = {}) {
  const { frameId, localRef } = parseRef(ref);
  if (await hasDebugger()) {
    let c = await inPage(tabId, pCenter, [localRef], frameId);
    if (c?.crossOrigin) {
      await verifyClick?.();
      await inPage(tabId, pClick, [localRef], frameId);
      return;
    }
    if (verifyClick) {
      await mouse(tabId, { type: 'mouseMoved', x: c.x, y: c.y });
      c = await inPage(tabId, pCenter, [localRef, true], frameId);
      await verifyClick();
    }
    await mouseClick(tabId, c.x, c.y, { double, button: button === 'right' ? 'right' : 'left', move: !verifyClick });
  } else {
    await verifyClick?.();
    await inPage(tabId, pClick, [localRef], frameId);
  }
}
async function doHover(tabId, ref) {
  const { frameId, localRef } = parseRef(ref);
  if (await hasDebugger()) {
    const c = await inPage(tabId, pCenter, [localRef], frameId);
    if (c?.crossOrigin) await inPage(tabId, pHover, [localRef], frameId);
    else await mouse(tabId, { type: 'mouseMoved', x: c.x, y: c.y });
  } else await inPage(tabId, pHover, [localRef], frameId);
}
async function doType(tabId, ref, text, submit, verifySubmit) {
  const { frameId, localRef } = parseRef(ref);
  const debug = await hasDebugger();
  if (debug) {
    await inPage(tabId, pFocusSelect, [localRef], frameId);
    if (text) await cdp(tabId, 'Input.insertText', { text });
    else await pressKey(tabId, 'Backspace');
  } else await inPage(tabId, pType, [localRef, text], frameId);
  if (submit) {
    await verifySubmit?.();
    if (debug) await pressKey(tabId, 'Enter');
    else await inPage(tabId, pSubmit, [localRef], frameId);
  }
}
async function doSelect(tabId, ref, values) {
  const { frameId, localRef } = parseRef(ref);
  await inPage(tabId, pSelect, [localRef, values], frameId);
}
async function doPress(tabId, key) {
  if (await hasDebugger()) await pressKey(tabId, key);
  else await inPage(tabId, pPress, [key]);
}

async function doDownload(tabId, { ref, url }) {
  if (!chrome.downloads) throw new Error('当前浏览器扩展没有下载权限，请重新加载扩展。');
  if (url) {
    const origin = originOf(url);
    if (!origin) throw new Error('只能下载 http 或 https 开头的网址。');
    await ensureGranted(origin);
  }
  const timeoutMs = 30_000;
  let targetId = null;
  let settled = false;
  return new Promise(async (resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      chrome.downloads.onCreated.removeListener(onCreated);
      chrome.downloads.onChanged.removeListener(onChanged);
    };
    const finish = async (id, state, err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const [item] = await chrome.downloads.search({ id }).catch(() => []);
      if (state === 'interrupted') {
        reject(new Error(`下载中断（${err || item?.error || 'unknown'}）`));
        return;
      }
      const fullPath = item?.filename || '';
      const base = fullPath.split(/[/\\]/).pop() || `download-${id}`;
      resolve({
        id,
        filename: base,
        path: fullPath,
        size: item?.fileSize ?? item?.totalBytes ?? 0,
        mime: item?.mime || '',
        state: item?.state || 'complete',
        url: String(item?.finalUrl || item?.url || url || '').slice(0, 200),
      });
    };
    const onCreated = (item) => {
      if (targetId === null) targetId = item.id;
      if (item.id === targetId && item.state === 'complete') finish(item.id, 'complete');
      else if (item.id === targetId && item.state === 'interrupted') finish(item.id, 'interrupted', item.error);
    };
    const onChanged = (delta) => {
      if (targetId === null) targetId = delta.id;
      if (delta.id !== targetId) return;
      if (delta.state?.current === 'complete') finish(delta.id, 'complete');
      else if (delta.state?.current === 'interrupted') finish(delta.id, 'interrupted', delta.error?.current);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('等了 30 秒没有检测到下载完成，请确认按钮是否会触发文件下载。'));
    }, timeoutMs);
    chrome.downloads.onCreated.addListener(onCreated);
    chrome.downloads.onChanged.addListener(onChanged);
    try {
      if (ref) await doClick(tabId, ref);
      else targetId = await chrome.downloads.download({ url });
    } catch (e) {
      if (!settled) { settled = true; cleanup(); reject(e); }
    }
  });
}

async function doNetwork(tabId, b) {
  if (!(await hasDebugger())) throw new Error('网络抓包需要用户先在 Niuma Bot 扩展里打开「完整操作」。请告诉用户。');
  await cdp(tabId, 'Network.enable', {});
  if (b.clear) {
    networkLogs.set(tabId, []);
    return { cleared: true, total: 0, entries: [] };
  }
  const all = networkLogs.get(tabId) ?? [];
  if (b.detail) {
    const entry = all.find((e) => e.id === String(b.detail));
    if (!entry) throw new Error(`找不到请求 ID「${b.detail}」，可能已被新请求覆盖或页面已关闭。`);
    let body = '';
    try {
      const res = await cdp(tabId, 'Network.getResponseBody', { requestId: entry.id });
      body = res.base64Encoded ? `[base64, ${res.body?.length ?? 0} chars]` : String(res.body ?? '').slice(0, 32_768);
    } catch (e) {
      body = `[无法读取响应体: ${String(e.message ?? e).slice(0, 80)}]`;
    }
    return { entry, body };
  }
  let filtered = all;
  if (b.url) filtered = filtered.filter((e) => e.url.includes(String(b.url)));
  if (b.method) filtered = filtered.filter((e) => e.method.toUpperCase() === String(b.method).toUpperCase());
  const limit = Math.min(Math.max(Number(b.limit) || 30, 1), MAX_NET_LOGS);
  return { total: filtered.length, entries: filtered.slice(-limit) };
}

async function waitXhr(tabId, { xhr, xhrStatus, timeoutMs }) {
  if (!(await hasDebugger())) throw new Error('等待网络请求（xhr）需要用户先在 Niuma Bot 扩展里打开「完整操作」。请告诉用户。');
  await cdp(tabId, 'Network.enable', {});
  const started = Date.now();
  const needle = String(xhr);
  const wantStatus = xhrStatus !== undefined && xhrStatus !== null ? Number(xhrStatus) : null;
  const matched = await new Promise((resolve) => {
    let set = networkWaiters.get(tabId);
    if (!set) { set = new Set(); networkWaiters.set(tabId, set); }
    const done = (entry) => {
      clearTimeout(timer);
      set.delete(onEntry);
      resolve(entry);
    };
    const onEntry = (entry) => {
      if (!entry.url.includes(needle)) return;
      if (wantStatus !== null && entry.status !== wantStatus) return;
      done(entry);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    set.add(onEntry);
  });
  const waitedSec = Math.round((Date.now() - started) / 100) / 10;
  if (!matched) return { result: 'timeout', waitedSec };
  let bodyPreview = '';
  try {
    const res = await cdp(tabId, 'Network.getResponseBody', { requestId: matched.id });
    if (!res.base64Encoded) bodyPreview = String(res.body ?? '').slice(0, 4096);
  } catch { /* 非文本或已回收 */ }
  return {
    result: matched.error ? 'failed' : 'met',
    matched: matched.url,
    method: matched.method,
    status: matched.status,
    ...(matched.error ? { error: matched.error } : {}),
    ...(bodyPreview ? { bodyPreview } : {}),
    waitedSec,
  };
}

/**
 * browser_run：一串「动作 + 期望」，引擎和云电脑共用（run.js ← sandbox/browser-run.mjs），这里是扩展的 driver。
 * 元素句柄是 { ref, tabId }：按文字、标签找到的元素先登记成稳定编号（dom.js 的 findTarget，规则和云电脑一致），之后都按编号操作。
 * 不支持：上传（扩展本来就不支持）、iframe 里的元素（只读主页面）。
 */
async function runBatch(owner, b, seq) {
  let tabId = await currentTab(owner);
  let keyTab;
  dialogNotes.delete(tabId); // 以前留下的弹窗记录不算这一次的
  const cur = async () => (tabId = await currentTab(owner)); // 点开的新标签页由 onCreatedNavigationTarget 切成当前的
  const driver = {
    read: async () => {
      const id = await cur();
      const tab = await chrome.tabs.get(id);
      const st = originOf(tab.url ?? '') ? await inPage(id, readState).catch(() => ({ text: '', form: '' })) : { text: '', form: '' };
      return { url: tab.url ?? '', text: st?.text ?? '', form: st?.form ?? '', pages: (await ownerState(owner, false)).tabs.length };
    },
    resolve: async (target, { loose = false } = {}) => {
      const id = await cur();
      if (!target || typeof target !== 'object') throw new Error('缺少要操作的元素（ref、text、label 或 placeholder）');
      if (target.ref !== undefined && target.ref !== null && target.ref !== '') {
        const ref = String(target.ref);
        const { frameId, localRef } = parseRef(ref);
        if (!(await inPage(id, (r) => !!window.__obResolve?.(r), [localRef], frameId))) throw new Error(`找不到编号 ${ref} 的元素。页面刷新、跳转后旧编号会失效，请先 browser_snapshot 重新获取。`);
        return { ref, localRef, frameId, tabId: id };
      }
      await collectStable(id); // 编号表要先建好，找到的元素登记进去
      const r = await inPage(id, findTarget, [{ target, loose }]);
      return { ref: r.ref, localRef: r.ref, frameId: 0, tabId: id };
    },
    inspect: async (h) => {
      const id = h?.tabId ?? await cur();
      const frameId = h?.frameId ?? 0;
      const live = await inPage(id, actionContext, [h ? h.localRef : null], frameId);
      const url = (await chrome.tabs.get(id)).url;
      if (!h && live?.tag === 'iframe') throw new Error('焦点在 iframe 内，Chrome 扩展无法核对将要触发的控件，未发送按键。');
      if (!h) keyTab = id;
      else h.inspected = live;
      if (frameId) return live ? { url, ...live } : null;
      return live?.frameUrl === url ? { url, ...live } : null;
    },
    toggle: (h) => inPage(h.tabId, toggleState, [h.localRef], h.frameId),
    value: (h) => inPage(h.tabId, fieldValue, [h.localRef], h.frameId),
    click: (h) => doClick(h.tabId, h.ref, { verifyClick: async () => {
      const live = await inPage(h.tabId, actionContext, [h.localRef], h.frameId);
      if (JSON.stringify(live) !== JSON.stringify(h.inspected)) throw new Error('实际控件或表单内容已变化，未点击');
    } }),
    hover: (h) => doHover(h.tabId, h.ref),
    type: (h, text, submit) => doType(h.tabId, h.ref, text, submit, async () => {
      const [live, focus] = await Promise.all([
        inPage(h.tabId, actionContext, [h.localRef], h.frameId),
        inPage(h.tabId, actionContext, [null], h.frameId),
      ]);
      if (!h.inspected || !sameActionTarget(h.inspected, live) || !sameActionTarget(live, focus)) {
        throw new Error('填字后提交控件、焦点或目的地已变化，未提交');
      }
    }),
    press: async (key) => {
      const id = keyTab ?? await cur();
      keyTab = undefined;
      await doPress(id, key);
    },
    choices: (h, values) => choicesIn(h, values),
    select: async (h, values) => {
      await doSelect(h.tabId, h.ref, values);
      return inPage(h.tabId, selectedOptions, [h.localRef], h.frameId);
    },
    upload: async () => { throw new Error('用户的 Chrome 扩展不支持上传文件：请用户自己完成这一步，或者换用云电脑。'); },
    navigate: async (url) => doNavigate(await cur(), url),
    scroll: async (direction) => inPage(await cur(), pScroll, [direction === 'up' ? -700 : 700]),
    mark: () => showIndicator(tabId), // 指示器 25 秒后自己消失：每一步都续上
    settle: async () => { tabId = await settle(owner); },
    dialog: () => {
      const d = dialogNotes.get(tabId);
      if (!d) return null;
      dialogNotes.delete(tabId);
      return d;
    },
    // 同一个 Bot 又发来新的操作，或者用户点了「停止」：后面的步骤不再执行
    cancelled: async () => actionSeq.get(owner) !== seq || !!(await store.get('paused')).paused,
    sleep,
  };
  const r = await runSteps(b.steps, driver, b.action === 'run_checked'
    ? { confirmedAction: b.confirmedAction, approvalSteps: b.approvalSteps }
    : undefined);
  // 全部通过：默认只给元素列表（下一批要用编号）和新出现的文字；没通过：给完整快照，模型要看清现场
  const view = b.view ?? (r.ok ? 'elements' : 'full');
  const end = r.end ?? (await driver.read().catch(() => null));
  const run = { ok: r.ok, completed: r.completed, total: b.steps.length, results: r.results, ...(r.failed ? { failed: r.failed } : {}), ...(r.confirmation ? { confirmation: r.confirmation } : {}), ...(r.ok && end ? { newText: newLines(r.start.text, end.text, 20) } : {}) };
  if (view === 'none') { const t = await chrome.tabs.get(tabId); return { run, url: t.url ?? '', title: t.title ?? '' }; }
  const snap = await snapshot(tabId);
  if (view === 'elements') delete snap.text;
  return { run, ...snap };
}

/** 每个 Bot 的操作序号：browser_run 执行期间这个 Bot 又发来新的操作，旧的就停下 */
const actionSeq = new Map();

const UNSUPPORTED = {
  upload: '上传文件', record_start: '录制', record_stop: '录制', record_status: '录制',
};

async function runAction(b) {
  const owner = String(b.owner ?? 'default');
  const a = String(b.action ?? '');
  if (UNSUPPORTED[a]) throw new Error(`用户的 Chrome 扩展暂不支持「${UNSUPPORTED[a]}」。请用户自己完成这一步，或者换用云电脑。`);
  const seq = (actionSeq.get(owner) ?? 0) + 1;
  actionSeq.set(owner, seq);

  if (a === 'tabs') return tabsAction(owner, b);
  if (a === 'takeover_end') return { done: true };
  if (a === 'wake') {
    const id = await currentTab(owner);
    if (b.manualDialogs === true) await detach(id);
    const t = await chrome.tabs.update(id, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    return { url: t.url ?? '', title: t.title ?? '' };
  }

  const tabId = await currentTab(owner);
  if (a !== 'snapshot') await showIndicator(tabId);
  switch (a) {
    case 'navigate': await doNavigate(tabId, b.url); return snapshot(tabId);
    case 'run':
    case 'run_checked': return runBatch(owner, b, seq);
    case 'snapshot': return snapshot(tabId);
    case 'click': await doClick(tabId, b.ref, { double: !!b.double, button: b.button }); return snapshot(await settle(owner));
    case 'click_xy':
      if (await hasDebugger()) await mouseClick(tabId, Number(b.x), Number(b.y), { double: !!b.double, button: b.button === 'right' ? 'right' : 'left' });
      else await inPage(tabId, pClickXY, [Number(b.x), Number(b.y), !!b.double]);
      return snapshot(await settle(owner));
    case 'hover': await doHover(tabId, b.ref); await waitForPaint(tabId); return snapshot(tabId);
    case 'drag': {
      if (!(await hasDebugger())) throw new Error('拖拽需要用户先在 Niuma Bot 扩展里打开「完整操作」。请告诉用户，或者换一种不用拖拽的做法。');
      const f = parseRef(b.from), t = parseRef(b.to);
      const from = await inPage(tabId, pCenter, [f.localRef], f.frameId);
      const to = await inPage(tabId, pCenter, [t.localRef], t.frameId);
      if (from?.crossOrigin || to?.crossOrigin) throw new Error('暂不支持在跨域 iframe 里拖拽。');
      await mouseDrag(tabId, from, to);
      await waitForPaint(tabId);
      return snapshot(tabId);
    }
    case 'type': await doType(tabId, b.ref, String(b.text ?? ''), !!b.submit); return snapshot(b.submit ? await settle(owner) : (await waitForPaint(tabId), tabId));
    case 'select': {
      // 和 browser_run 的 select 同一套判断：原生下拉框按下拉框选；单选框、勾选框、开关确保选中
      const { frameId, localRef } = parseRef(b.ref);
      const h = { tabId, ref: String(b.ref), localRef, frameId };
      const toggled = await selectChoice({
        choices: choicesIn,
        toggle: (x) => inPage(x.tabId, toggleState, [x.localRef], x.frameId),
        click: (x) => doClick(x.tabId, x.ref),
        select: async (x, values) => { await doSelect(x.tabId, x.ref, values); return inPage(x.tabId, selectedOptions, [x.localRef], x.frameId); },
        settle: () => waitForPaint(tabId),
        sleep,
      }, h, [].concat(b.values ?? b.value ?? []).map(String));
      if (toggled) return snapshot(await settle(owner));
      await waitForPaint(tabId);
      return snapshot(tabId);
    }
    case 'download': return doDownload(tabId, { ref: b.ref, url: b.url });
    case 'network': return doNetwork(tabId, b);
    case 'scroll': await inPage(tabId, pScroll, [b.direction === 'up' ? -700 : 700]); await waitForPaint(tabId); return snapshot(tabId);
    case 'press': await doPress(tabId, String(b.key ?? '')); return snapshot(await settle(owner));
    case 'back': await chrome.tabs.goBack(tabId); return snapshot(await settle(owner));
    case 'wait': {
      if (b.xhr) {
        const limit = Math.min(Number(b.timeoutSec) * 1000 || 60_000, 10 * 60_000);
        const wait = await waitXhr(tabId, { xhr: b.xhr, xhrStatus: b.xhrStatus, timeoutMs: limit });
        return { wait, ...(await snapshot(tabId)) };
      }
      const until = [].concat(b.until ?? [], b.text ?? []).map(String).filter(Boolean);
      const failOn = [].concat(b.failOn ?? []).map(String).filter(Boolean);
      if (until.length || failOn.length || b.gone) {
        // 和云电脑一致（sandbox/browser-dom.mjs 的 waitUntil）：失败优先；开始前就在页面上的文字不算，立刻返回 already
        const limit = Math.min(Number(b.timeoutSec) * 1000 || Number(b.ms) || 60_000, 10 * 60_000);
        const started = Date.now();
        const refParts = b.ref !== undefined ? parseRef(b.ref) : null;
        const read = () => inPage(tabId, deepText, [refParts ? refParts.localRef : null], refParts ? refParts.frameId : 0).catch(() => null);
        const startUrl = (await chrome.tabs.get(tabId)).url?.split(/[?#]/)[0];
        const before = (await read()) ?? '';
        const done = (result, extra = {}) => ({ result, ...extra, waitedSec: Math.round((Date.now() - started) / 100) / 10 });
        const staleBad = failOn.find((s) => before.includes(s));
        const staleOk = until.find((s) => before.includes(s));
        let wait = staleBad ? done('already', { matched: staleBad, which: 'failOn' }) : staleOk ? done('already', { matched: staleOk, which: 'until' }) : null;
        for (let attempt = 0; !wait; attempt++) {
          const text = await read();
          if (text !== null) {
            const bad = failOn.find((s) => text.includes(s));
            if (bad) { wait = done('failed', { matched: bad }); break; }
            const ok = until.find((s) => text.includes(s));
            if (ok) { wait = done('met', { matched: ok }); break; }
            if (b.gone && !text.includes(String(b.gone))) { wait = done('gone', { matched: String(b.gone) }); break; }
          }
          if (dialogNotes.has(tabId)) { wait = done('dialog', { matched: dialogNotes.get(tabId) }); break; }
          if ((await chrome.tabs.get(tabId).catch(() => null))?.url?.split(/[?#]/)[0] !== startUrl) { wait = done('navigated'); break; }
          if (Date.now() - started >= limit) { wait = done('timeout'); break; }
          await sleep(WAIT_POLL_STEPS[Math.min(attempt, WAIT_POLL_STEPS.length - 1)]);
        }
        return { wait, ...(await snapshot(tabId)) };
      }
      await sleep(Math.min(Number(b.ms) || 15_000, 30_000));
      return snapshot(tabId);
    }
    case 'extract': {
      if (b.ref !== undefined) {
        const { frameId, localRef } = parseRef(b.ref);
        return inPage(tabId, pExtract, [localRef], frameId);
      }
      return inPage(tabId, pExtract, [null]);
    }
    case 'screenshot': return screenshot(tabId);
    default: throw new Error(`不支持的浏览器操作「${a}」。`);
  }
}

async function tabsAction(owner, b) {
  const all = await owners();
  let o = await ownerState(owner, true);
  if (b.op === 'new') {
    const t = await chrome.tabs.create({ url: 'about:blank', active: false });
    await groupTab(t.id);
    const fresh = await owners();
    fresh[owner].tabs.push(t.id);
    fresh[owner].cur = fresh[owner].tabs.length - 1;
    await saveOwners(fresh);
    if (b.url) await runAction({ action: 'navigate', url: b.url, owner });
  } else if (b.op === 'switch' || b.op === 'close') {
    const id = o.tabs[Number(b.index)];
    if (id == null) throw new Error(`没有第 ${b.index} 个标签页，可以先用 browser_tabs 查看现有的标签页。`);
    if (b.op === 'close') await chrome.tabs.remove(id);
    else { all[owner].cur = Number(b.index); await saveOwners(all); }
  }
  const tabId = await currentTab(owner);
  return snapshot(tabId);
}

// ---------------- 启动与弹窗通信 ----------------
chrome.runtime.onMessage.addListener((msg, _sender, send) => {
  if (msg?.type === 'status') {
    send({ state, error: lastError });
  } else if (msg?.type === 'stop' && _sender.id === chrome.runtime.id) {
    // 页面里的「停止」按钮：和点调试提示条的「取消」一样，整个扩展暂停
    store.set({ paused: true });
    for (const id of [...attached.keys()]) detach(id);
    chrome.notifications.create('stopped', { type: 'basic', iconUrl: 'icon.png', title: 'Bot 已停止操作你的浏览器', message: '因为你点了页面上的「停止」。要让 Bot 继续，请打开 Niuma Bot 扩展，点「继续」。' }, () => void chrome.runtime.lastError);
  } else if (msg?.type === 'reconnect') {
    backoff = 1000;
    connect().then(() => send({ ok: true }));
    return true;
  }
});
chrome.runtime.onMessageExternal.addListener((msg, sender, send) => {
  let origin = '';
  try {
    const u = new URL(sender.url ?? '');
    if (u.protocol === 'http:' || u.protocol === 'https:') origin = resolveApiOrigin(u.origin);
  } catch {}
  if (!origin) return send({ ok: false, error: '无效的来源页面' });
  if (msg?.type === 'ping') {
    config().then(({ server }) => {
      send({
        ok: true,
        state,
        connected: state === 'connected' && resolveApiOrigin(server) === origin,
        server,
        version: chrome.runtime.getManifest().version,
      });
    });
    return true;
  }
  if (msg?.type === 'pair') {
    const token = typeof msg.token === 'string' ? msg.token.trim() : '';
    if (!token) return send({ ok: false, error: '缺少连接令牌' });
    store.set({ server: origin, token, paused: false }).then(() => {
      send({ ok: true, server: origin });
    });
    return true;
  }
  return send({ ok: false, error: '不支持的指令' });
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.server || changes.token || changes.paused)) { backoff = 1000; connect(); }
  if (area === 'local' && changes.pending) refreshBadge();
});
// 授权后把它从待处理里去掉（在弹窗里点「允许」、或用户在 chrome://extensions 里手动授权都会走到这里）
chrome.permissions.onAdded.addListener(async () => {
  const { pending = [] } = await store.get('pending');
  const left = [];
  for (const o of pending) if (!(await chrome.permissions.contains({ origins: [`${o}/*`] }))) left.push(o);
  await store.set({ pending: left });
});
// 浏览器会让休眠的后台醒来；闹钟保证断线后一定会重连
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { if (!ws || ws.readyState > 1) connect(); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
