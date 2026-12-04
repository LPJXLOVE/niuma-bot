/** Browser snapshot collection; evaluated in each page/frame. */
/**
 * ref → 元素（支持 iframe 里的 “2.5” 形式）。
 * 微前端（wujie，比如微信视频号后台）的子应用跑在一个隐藏 iframe 里，但界面渲染在主页面的 Shadow DOM 中，iframe 里的 document 被改写成读那份 Shadow DOM：
 * 在 iframe 里给元素编号能成功，可元素实际在主页面里，只在 iframe 自己的文档里找会一直找不到。所以两处都查，哪边有用哪边。
 */
export async function locateRef(p, ref) {
  const m = String(ref ?? '').match(/^(?:(\d+)\.)?(\d+)$/);
  if (!m) throw new Error(`元素编号格式不对：${ref}`);
  const frame = m[1] ? p.frames()[Number(m[1])] : p.mainFrame();
  if (!frame) throw new Error('页面结构已经变化，请重新获取快照');
  const selector = `[data-ob-ref="${ref}"]`;
  const own = frame.locator(selector).first();
  if (!m[1] || (await own.count().catch(() => 0)) > 0) return own;
  // Playwright 的 CSS 定位会穿透开放的 Shadow DOM；带 iframe 前缀的编号在主页面里不会和别的元素重名
  const inMain = p.mainFrame().locator(selector).first();
  return (await inMain.count().catch(() => 0)) > 0 ? inMain : own;
}

/** Accept file inputs (including hidden ones), wrappers, or buttons that open a file chooser. */
export async function uploadToElement(page, target, files) {
  if (await target.evaluate((el) => el.tagName === 'INPUT' && el.type === 'file', undefined, { timeout: 5000 })) {
    await target.setInputFiles(files, { timeout: 15_000 });
    return;
  }
  const nested = target.locator('input[type="file"]');
  const count = await nested.count();
  if (count > 1) throw new Error('这个区域有多个文件上传框，请重新获取快照并指定对应的 [文件上传] 编号');
  if (count === 1) {
    await nested.setInputFiles(files, { timeout: 15_000 });
    return;
  }
  // Listen before the click: some sites create their input only inside the click handler.
  let timer;
  let onChooser;
  const chooser = new Promise((resolve, reject) => {
    onChooser = resolve;
    page.on('filechooser', onChooser);
    timer = setTimeout(() => reject(new Error('该元素没有打开文件选择器，请重新获取快照，选择 [文件上传] 或上传按钮的编号')), 8000);
  });
  try {
    const [selected] = await Promise.all([chooser, target.click({ timeout: 5000 })]);
    await selected.setFiles(files, { timeout: 15_000 });
  } finally {
    clearTimeout(timer);
    page.off('filechooser', onChooser);
  }
}

/**
 * 给页面上的可交互元素编号。
 * 默认（云电脑）：每次重新编号，写在元素的 data-ob-ref 属性上，由 Playwright 按属性找回元素。
 * stable（浏览器扩展）：编号稳定——同一个元素在页面存活期间始终是同一个编号，页面重新渲染、插入新元素都不会让旧编号指到别的元素；
 * 不往页面 DOM 里写任何东西，元素存在 WeakRef 里，用 window.__obResolve(ref) 找回；页面刷新后编号作废，找不到会明确报错而不是点错。
 * 返回的 epoch 标识「这一份编号属于哪个页面文档」，页面刷新后会变。
 * base：这个页面文档的编号从 base+1 开始。调用方给每个新文档分配互不重叠的编号段，这样旧页面的编号在新页面里
 * 不会恰好又指到另一个元素（计数器从 1 重新开始的话，跳转后旧编号会被静默点中新页面上的别的东西）。
 */
export function collect({ prefix, max, stable, base }) {
  const sel = 'a,button,input,textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[contenteditable=true],[onclick]';
  const out = [];
  let n = 0;
  let reg = null;
  let fresh = false;
  if (stable) {
    fresh = !window.__obRegistry;
    reg = window.__obRegistry ??= { epoch: Math.random().toString(36).slice(2, 10), next: Number(base) || 0, byId: new Map(), byEl: new WeakMap() };
    window.__obResolve ??= (ref) => {
      const el = reg.byId.get(String(ref))?.deref();
      return el && el.isConnected ? el : null;
    };
    for (const [id, wr] of reg.byId) if (!wr.deref()) reg.byId.delete(id);
  }
  // 递归进入开放的 Shadow DOM（Web Components、微前端）。闭合的 Shadow DOM 脚本进不去，只能靠截图和坐标
  const deep = (query, root = document, acc = [], depth = 0) => {
    for (const el of root.querySelectorAll(query)) acc.push(el);
    if (depth < 6) for (const host of root.querySelectorAll('*')) if (host.shadowRoot) deep(query, host.shadowRoot, acc, depth + 1);
    return acc;
  };
  // 每个 frame 只清理、编号自己那一段：主页面是纯数字，iframe 是“序号.”开头。
  // 微前端的 iframe 里读到的其实是主页面的元素，主页面已经编过号的，iframe 不再重复列出
  const mine = (v) => (prefix ? v.startsWith(prefix) : /^\d+$/.test(v));
  if (!stable) for (const el of deep('[data-ob-ref]')) if (mine(el.getAttribute('data-ob-ref') ?? '')) el.removeAttribute('data-ob-ref');
  for (const el of deep(sel)) {
    if (!stable && el.hasAttribute?.('data-ob-ref')) continue;
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const fileInput = el.tagName === 'INPUT' && el.type === 'file';
    const hidden = r.width === 0 || r.height === 0 || style.visibility === 'hidden' || style.display === 'none';
    if (hidden && !fileInput) continue;
    n++;
    let ref;
    if (stable) {
      let id = reg.byEl.get(el);
      if (!id) { id = String(++reg.next); reg.byEl.set(el, id); reg.byId.set(id, new WeakRef(el)); }
      ref = prefix + id;
    } else {
      ref = prefix + String(n);
      el.setAttribute('data-ob-ref', ref);
    }
    // 密码框、一次性验证码、银行卡号这类敏感输入永远不读取内容（含用 CSS 把文字遮成圆点的伪密码框）
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const masked = style.webkitTextSecurity && style.webkitTextSecurity !== 'none';
    const sensitive = el.type === 'password' || masked || /current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp/.test(ac);
    const value = sensitive ? (el.value ? '••••••' : '') : el.value;
    const label = (el.getAttribute('aria-label') || el.innerText || value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || (fileInput ? [...(el.labels ?? [])].map((label) => label.innerText).join(' ') || el.parentElement?.innerText || el.id || '文件' : ''))
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 80);
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type');
    let extra = '';
    if (tag === 'a' && el.href) extra = ` -> ${el.href.slice(0, 120)}`;
    if (tag === 'select') extra = ` 选项: ${[...el.options].slice(0, 15).map((o) => (o.selected ? `*${o.label}` : o.label)).join(' | ')}`;
    if (type === 'checkbox' || type === 'radio') extra = el.checked ? ' [已选中]' : ' [未选中]';
    if (fileInput) extra = ` [文件上传]${hidden ? ' [隐藏上传框]' : ''}${el.accept ? ` 接受: ${el.accept}` : ''}${el.multiple ? ' [多选]' : ''}`;
    // 自定义控件（开关、标签页、切换按钮）的状态在 ARIA 属性里：读出来，否则读数里看不出选没选
    if (type !== 'checkbox' && type !== 'radio') {
      const checked = el.getAttribute('aria-checked');
      if (checked === 'true') extra += ' [已选中]';
      else if (checked === 'false') extra += ' [未选中]';
      else if (checked === 'mixed') extra += ' [部分选中]';
      if (el.getAttribute('aria-selected') === 'true') extra += ' [已选中]';
      const pressed = el.getAttribute('aria-pressed');
      if (pressed === 'true') extra += ' [已按下]';
      else if (pressed === 'false') extra += ' [未按下]';
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') extra += ' [不可用]';
    out.push(`[${ref}] ${tag}${type ? `[${type}]` : ''} ${JSON.stringify(label)}${extra}`);
    if (n >= max) break;
  }
  const canvases = [...document.querySelectorAll('canvas')].filter((c) => c.clientWidth >= 300 && c.clientHeight >= 200).length;
  return { elements: out, canvases, text: document.body?.innerText?.replace(/\n{3,}/g, '\n\n').slice(0, 12000) ?? '', ...(stable ? { epoch: reg.epoch, fresh } : {}) };
}


/** 元素（默认整页）里看得见的文字，含开放的 Shadow DOM（微前端后台的界面在里面，innerText 读不到）。在页面里执行。 */
export function deepText(root) {
  const start = root ?? document.body;
  if (!start) return '';
  const parts = [start.innerText ?? ''];
  const walk = (node, depth) => {
    for (const host of node.querySelectorAll('*')) {
      if (!host.shadowRoot) continue;
      for (const child of host.shadowRoot.children) if (child.tagName !== 'STYLE' && child.tagName !== 'SCRIPT') parts.push(child.innerText ?? '');
      if (depth < 6) walk(host.shadowRoot, depth + 1);
    }
  };
  walk(start, 0);
  return parts.join('\n');
}

const WAIT_POLL_MS = 500;
export const WAIT_MAX_MS = 10 * 60_000;

/**
 * 等到页面满足条件才返回，中间不经过模型（上传、转码、审核这类要等几十秒到几分钟的步骤，每「看一眼」都是一整轮模型调用）。
 * until：任意一段出现就算成功；failOn：任意一段出现就提前返回失败（失败优先，两者同时出现按失败算）；gone：这段文字消失就算成功（如「上传中」）。
 * ref：只在这个元素里找，避免匹配到页面别处的同名文字。
 * 开始等之前就已经在的文字不算满足：可能是提示语（「上传成功后才能发布」）或上一次留下的。这时立刻返回 already，
 * 把判断交还给模型（换一段更具体的文字、用 ref 限定区域，或看快照确认），宁可多一轮，也不把旧文字当成这次的结果。
 * 页面跳到别的地址（不算 # 和查询参数）、弹出对话框、hooks.cancelled() 为真时提前返回，交还给模型。
 * 返回 { result: 'met' | 'failed' | 'gone' | 'already' | 'navigated' | 'dialog' | 'timeout' | 'cancelled', matched?, which?, waitedSec }
 */
export async function waitUntil(page, { until = [], failOn = [], gone, ref, timeoutMs = 60_000 } = {}, hooks = {}) {
  const limit = Math.max(1000, Math.min(Number(timeoutMs) || 60_000, WAIT_MAX_MS));
  const clean = (list) => [].concat(list ?? []).map((s) => String(s).trim()).filter(Boolean);
  const okTexts = clean(until), badTexts = clean(failOn);
  const goneText = gone ? String(gone).trim() : '';
  if (!okTexts.length && !badTexts.length && !goneText) throw new Error('至少给出一个条件：until、failOn 或 gone');
  const read = async () => {
    if (ref !== undefined && ref !== null && ref !== '') {
      const loc = await locateRef(page, ref);
      return loc.evaluate(deepText, undefined, { timeout: 5000 });
    }
    const texts = await Promise.all(page.frames().map((f) => f.evaluate(deepText, null).catch(() => '')));
    return texts.join('\n');
  };
  const where = (u) => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return u; } };
  const startUrl = where(page.url());
  const startDialog = hooks.dialog?.() ?? null;
  const started = Date.now();
  const before = await read().catch(() => '');
  const done = (result, extra = {}) => ({ result, ...extra, waitedSec: Math.round((Date.now() - started) / 100) / 10 });
  const hit = (text, list) => list.find((s) => text.includes(s));
  const staleBad = hit(before, badTexts);
  if (staleBad) return done('already', { matched: staleBad, which: 'failOn' });
  const staleOk = hit(before, okTexts);
  if (staleOk) return done('already', { matched: staleOk, which: 'until' });
  for (;;) {
    const text = await read().catch(() => null);
    if (text !== null) {
      const bad = hit(text, badTexts);
      if (bad) return done('failed', { matched: bad });
      const ok = hit(text, okTexts);
      if (ok) return done('met', { matched: ok });
      if (goneText && !text.includes(goneText)) return done('gone', { matched: goneText });
    }
    const dialog = hooks.dialog?.() ?? null;
    if (dialog && dialog !== startDialog) return done('dialog', { matched: dialog });
    if (where(page.url()) !== startUrl) return done('navigated');
    if (hooks.cancelled?.()) return done('cancelled');
    if (Date.now() - started >= limit) return done('timeout');
    await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
  }
}

/**
 * 往输入框里填文字。Playwright 的 fill 只触发 input 事件；有的网站只在 change 时才记下输入（Vue 的 v-model.lazy，比如 B站投稿页的标题），
 * 只 fill 的话输入框里看着变了，网站记的还是旧值，提交出去就是旧标题。所以填完再补一个 change（和浏览器扩展的 pType 一致）。
 * 不模拟离开输入框（blur）：标签、话题这类带下拉建议的输入框一失去焦点，建议列表就关了。
 */
export async function fillField(loc, text) {
  await loc.fill(text, { timeout: 10_000 });
  await loc.evaluate((el) => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) el.dispatchEvent(new Event('change', { bubbles: true }));
  }, undefined, { timeout: 5000 }).catch(() => {});
}

// ---------------- browser_run：一串「动作 + 期望」，工具逐步执行并核对，遇到第一个不符合期望的步骤才交还给模型 ----------------
// 轮数取决于「意外」有多少，而不是动作有多少；每一步是否做成由工具机械核对，不靠模型自己留意（B站标题字数那次模型把矛盾解释掉了）。

export const RUN_MAX_STEPS = 20;
const CHECK_POLL_MS = 250;

/** 页面状态指纹：网址、可见文字、表单状态（勾选、输入值、展开）。在页面里执行。用来判断一次操作「有没有让页面发生任何变化」 */
export function pageState() {
  const form = [];
  const walk = (root, depth) => {
    for (const el of root.querySelectorAll('input,textarea,select,[aria-checked],[aria-selected],[aria-expanded],[aria-pressed]')) {
      form.push(`${el.tagName}|${el.type ?? ''}|${el.value ?? ''}|${el.checked ?? ''}|${el.getAttribute('aria-checked') ?? ''}|${el.getAttribute('aria-selected') ?? ''}|${el.getAttribute('aria-expanded') ?? ''}|${el.getAttribute('aria-pressed') ?? ''}`);
    }
    if (depth < 6) for (const host of root.querySelectorAll('*')) if (host.shadowRoot) walk(host.shadowRoot, depth + 1);
  };
  walk(document, 0);
  return form.join('\n');
}

export async function readPage(page) {
  const frames = page.frames();
  const [texts, forms] = await Promise.all([
    Promise.all(frames.map((f) => f.evaluate(deepText, null).catch(() => ''))),
    Promise.all(frames.map((f) => f.evaluate(pageState).catch(() => ''))),
  ]);
  return { url: page.url(), text: texts.join('\n'), form: forms.join('\n'), pages: page.context().pages().length };
}

const count = (text, s) => (s ? text.split(s).length - 1 : 0);
const list = (v) => [].concat(v ?? []).map((s) => String(s)).filter((s) => s.trim());
/** 新出现的文字行（用来告诉模型这一步之后页面上多了什么，比整页快照小得多） */
export function newLines(before, after, max = 20) {
  const seen = new Set(before.split('\n').map((l) => l.trim()));
  const out = [];
  for (const raw of after.split('\n')) {
    const l = raw.trim();
    if (!l || seen.has(l)) continue;
    seen.add(l);
    out.push(l.slice(0, 160));
    if (out.length >= max) break;
  }
  return out;
}

/** 按描述找元素：ref（快照编号）/ text（按钮、链接上的文字，完全一致）/ label / placeholder。找到 0 个或多个都报错，不猜 */
export async function resolveTarget(page, target) {
  if (!target || typeof target !== 'object') throw new Error('缺少要操作的元素（ref、text、label 或 placeholder）');
  if (target.ref !== undefined && target.ref !== null && target.ref !== '') return locateRef(page, String(target.ref));
  const tries = [];
  if (target.text) {
    const t = String(target.text);
    for (const role of ['button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch']) tries.push(page.getByRole(role, { name: t, exact: true }));
    tries.push(page.getByText(t, { exact: true }));
  }
  // 输入框的标签常带着星号、字数、当前选项（「水果 苹果」），先完全一致，找不到再按包含找（仍然必须唯一）。
  // 按钮文字不这样放宽：按包含去点按钮，可能把「设置」点成「高级设置」
  if (target.label) tries.push(page.getByLabel(String(target.label), { exact: true }), page.getByLabel(String(target.label)));
  if (target.placeholder) tries.push(page.getByPlaceholder(String(target.placeholder), { exact: true }), page.getByPlaceholder(String(target.placeholder)));
  if (!tries.length) throw new Error('缺少要操作的元素（ref、text、label 或 placeholder）');
  const what = target.text ?? target.label ?? target.placeholder;
  for (const loc of tries) {
    const visible = loc.filter({ visible: true });
    const n = await visible.count().catch(() => 0);
    if (n === 1) return visible.first();
    if (n > 1) {
      if (Number.isInteger(target.nth) && target.nth >= 0 && target.nth < n) return visible.nth(target.nth);
      throw new Error(`页面上有 ${n} 个「${what}」，分不清是哪一个：改用快照里的 ref，或加 nth（从 0 数）`);
    }
  }
  throw new Error(`页面上找不到「${what}」`);
}

/**
 * 核对期望，最多等 timeoutMs。before 是这一步动作之前的页面状态。
 * text：任意一段「新出现」（见下面 fresh）；gone：全部消失；failOn：任意一段新出现就立刻判失败；
 * url：网址包含这段；changed：true 页面必须有变化。value 由 type 步骤自动核对。
 */
async function checkExpect(page, before, expect, { timeoutMs, target, value, adopt }) {
  const texts = list(expect?.text), gone = list(expect?.gone), fails = list(expect?.failOn);
  const wantUrl = expect?.url ? String(expect.url) : '';
  const wantChange = expect?.changed === true;
  const started = Date.now();
  let last = before;
  // 「新出现」按过程判断：出现次数比动作之后见过的最少次数多。状态在原处被替换（「上传完成」→「上传中」→「上传完成」）也算；
  // 一直挂在页面上、从没消失过的旧文字（提示语、上一次的结果）不算
  const low = new Map([...texts, ...fails].map((s) => [s, count(before.text, s)]));
  const fresh = (text, s) => {
    const c = count(text, s);
    if (c < low.get(s)) low.set(s, c);
    return c > low.get(s);
  };
  let changedSeen = false;
  for (;;) {
    // 动作打开的新标签页晚到了（B站搜索约 2 秒后才打开）：切过去，在新页面上核对
    const np = adopt?.(page);
    if (np) page = np;
    const now = await readPage(page).catch(() => null);
    if (now) {
      last = now;
      if (!changedSeen && (now.url !== before.url || now.text !== before.text || now.form !== before.form || now.pages !== before.pages)) changedSeen = true;
      const bad = fails.find((s) => fresh(now.text, s));
      if (bad) return { ok: false, reason: `出现了「${bad}」`, now, page };
      const appeared = texts.length ? texts.map((s) => fresh(now.text, s)).some(Boolean) : true;
      const problems = [];
      if (!appeared) problems.push(`没有新出现${texts.map((s) => `「${s}」`).join('或')}`);
      for (const s of gone) if (now.text.includes(s)) problems.push(`「${s}」还在`);
      if (wantUrl && !now.url.includes(wantUrl)) problems.push(`网址里没有「${wantUrl}」`);
      if (wantChange && !changedSeen) problems.push('页面没有任何变化');
      if (value !== undefined && target) {
        const actual = await target.inputValue({ timeout: 2000 }).catch(() => target.evaluate((el) => el.innerText ?? el.textContent ?? '').catch(() => null));
        if (actual !== null && actual !== value) problems.push(`输入框里是「${String(actual).slice(0, 60)}」，不是要填的内容`);
      }
      if (!problems.length) return { ok: true, now, page };
      if (Date.now() - started >= timeoutMs) return { ok: false, reason: problems.join('；'), now, page };
    } else if (Date.now() - started >= timeoutMs) return { ok: false, reason: '读不到页面（可能还在跳转）', now: last, page };
    await new Promise((r) => setTimeout(r, CHECK_POLL_MS));
  }
}

/** 勾选框、单选框、开关（包括包着它的 label、用 ARIA 写的）当前的选中状态；不是这类元素返回 null */
function toggleState(el) {
  const input = el instanceof HTMLLabelElement ? el.control : el instanceof HTMLInputElement ? el : null;
  if (input instanceof HTMLInputElement && (input.type === 'checkbox' || input.type === 'radio')) return { kind: input.type, checked: input.checked };
  const role = el.getAttribute?.('role');
  if (['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role) && el.hasAttribute('aria-checked')) return { kind: role.endsWith('radio') ? 'radio' : 'checkbox', checked: el.getAttribute('aria-checked') === 'true' };
  return null;
}

/**
 * 依次执行 steps，每步做完核对期望；不符合就停下，返回这一步的原因和页面上新出现的文字。
 * hooks：mark(page) 每个动作之前调用；settle(page) 动作后等页面稳定（可能切到新标签页，返回当前页面）；files(paths) 校验并解析上传路径；
 * checkUrl(url) 校验能否打开；dialog() 这次运行里新弹出的对话框内容；cancelled()。
 * 点击、按键、选择默认要求页面有变化（点空了、没点上会立刻发现）；明知不会有变化时写 expect: { changed: false }。
 */
export async function runSteps(page, steps, hooks = {}) {
  if (!Array.isArray(steps) || !steps.length) throw new Error('steps 不能为空');
  if (steps.length > RUN_MAX_STEPS) throw new Error(`一次最多 ${RUN_MAX_STEPS} 步`);
  const results = [];
  const start = await readPage(page);
  let cur = page;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i] ?? {};
    const t0 = Date.now();
    if (hooks.cancelled?.()) return { ok: false, completed: i, failed: { step: i + 1, action: s.action, reason: '被新的操作打断' }, results, page: cur, start };
    cur = hooks.adopt?.(cur) ?? cur;
    const before = await readPage(cur).catch(() => start);
    const timeoutMs = Math.min(Math.max(Number(s.timeoutSec) || (s.action === 'wait' || s.action === 'upload' ? 60 : 8), 1), 600) * 1000;
    let target, value, toggled; // toggled：勾选框、单选框点完后的状态（上面已经核对过）
    try {
      hooks.mark?.(cur);
      const needsTarget = ['click', 'type', 'select', 'upload', 'hover'].includes(s.action);
      if (needsTarget) target = await resolveTarget(cur, s.target ?? (s.ref !== undefined ? { ref: s.ref } : s.text && s.action !== 'type' ? { text: s.text } : null));
      switch (s.action) {
        case 'click': {
          // 勾选框、单选框、开关：不管模型写没写期望，都核对点完后的选中状态（点空了、被遮住了会立刻发现）
          const was = await target.evaluate(toggleState).catch(() => null);
          await target.click({ timeout: 10_000 });
          cur = (await hooks.settle?.(cur)) ?? cur;
          if (was) {
            const ok = (st) => st && (was.kind === 'radio' ? st.checked : st.checked !== was.checked);
            let now = null;
            for (let k = 0; k < 8 && !ok(now); k++) {
              if (k) await cur.waitForTimeout(125);
              now = await target.evaluate(toggleState).catch(() => null);
            }
            if (!now) throw new Error('点击后找不到这个选项了');
            if (!ok(now)) throw new Error(was.kind === 'radio' ? '点击后这个单选项没有被选中' : `点击后勾选状态没有变化（仍然是${now.checked ? '已选中' : '未选中'}）`);
            toggled = now.checked;
          }
          break;
        }
        case 'hover':
          await target.hover({ timeout: 10_000 });
          break;
        case 'type':
          if (typeof s.text !== 'string') throw new Error('type 需要 text');
          await fillField(target, s.text);
          value = s.text;
          if (s.submit) {
            await target.press('Enter');
            cur = (await hooks.settle?.(cur, { enter: true })) ?? cur;
            value = undefined;
          }
          break;
        case 'press':
          await cur.keyboard.press(String(s.key));
          if (/(^|\+)(Enter|Return)$/i.test(String(s.key))) cur = (await hooks.settle?.(cur, { enter: true })) ?? cur;
          break;
        case 'select': {
          const values = list(s.values ?? s.value);
          await target.selectOption(values.map((label) => ({ label })), { timeout: 10_000 }).catch(() => target.selectOption(values, { timeout: 10_000 }));
          // 核对选中的是不是要的（本来就选着也算成功，不要求页面变化）
          const picked = await target.evaluate((el) => [...(el.selectedOptions ?? [])].flatMap((o) => [o.label, o.value]));
          const miss = values.filter((v) => !picked.includes(v));
          if (miss.length) throw new Error(`选择后选中的不是${miss.map((v) => `「${v}」`).join('、')}`);
          break;
        }
        case 'upload':
          await uploadToElement(cur, target, (await hooks.files?.(list(s.paths))) ?? list(s.paths));
          break;
        case 'navigate':
          await hooks.checkUrl?.(String(s.url));
          await cur.goto(String(s.url), { waitUntil: 'domcontentloaded', timeout: 45_000 });
          await cur.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
          break;
        case 'scroll':
          await cur.mouse.wheel(0, s.direction === 'up' ? -700 : 700);
          break;
        case 'wait':
          if (!s.expect) throw new Error('wait 步骤要写 expect（等什么）');
          break;
        default:
          throw new Error(`不支持的动作「${s.action}」：可用 click、type、press、select、upload、navigate、scroll、hover、wait`);
      }
    } catch (e) {
      results.push({ step: i + 1, action: s.action, ok: false });
      return { ok: false, completed: i, failed: { step: i + 1, action: s.action, reason: String(e?.message ?? e).split('\n')[0].slice(0, 300) }, results, page: cur, start };
    }
    // 弹出了对话框（已被自动确认）：后面的步骤是按没有弹窗写的，停下交给模型
    const dialog = hooks.dialog?.();
    if (dialog) {
      results.push({ step: i + 1, action: s.action, ok: false });
      return { ok: false, completed: i, failed: { step: i + 1, action: s.action, reason: `弹出了对话框（已自动确认）：${dialog}` }, results, page: cur, start };
    }
    // 点击：默认要求页面有变化（勾选框、单选框、选择、输入另外核对了选中状态和输入框的值）
    const expect = { ...(s.expect ?? {}) };
    if (expect.changed === undefined && s.action === 'click' && toggled === undefined) expect.changed = true;
    // 写了期望：按 timeoutSec 等；只核对输入值（字数上限、格式化这类等多久都不会变）或只要求有变化：短一些
    const check = await checkExpect(cur, before, expect, { timeoutMs: s.expect ? timeoutMs : Math.min(timeoutMs, value !== undefined ? 2000 : 3000), target, value, adopt: hooks.adopt });
    if (check.page) cur = check.page;
    const waitedSec = Math.round((Date.now() - t0) / 100) / 10;
    if (!check.ok) {
      results.push({ step: i + 1, action: s.action, ok: false, waitedSec });
      return { ok: false, completed: i, failed: { step: i + 1, action: s.action, reason: check.reason, newText: newLines(before.text, check.now?.text ?? '', 15) }, results, page: cur, start };
    }
    results.push({ step: i + 1, action: s.action, ok: true, ...(waitedSec >= 1 ? { waitedSec } : {}) });
  }
  return { ok: true, completed: steps.length, results, page: cur, start };
}
