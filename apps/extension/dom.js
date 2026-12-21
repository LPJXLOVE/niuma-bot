// 自动生成，不要手改：来自 sandbox/browser-page.mjs，用 `npm run sync -w @openbot/extension` 更新
/**
 * 在页面里执行的函数：给元素编号（collect），以及 browser_run 核对用的读取、按描述找元素。
 * 云电脑（sandbox/browser-dom.mjs，Playwright）和 Chrome 扩展（apps/extension/dom.js，由 `npm run sync -w @openbot/extension` 原样复制）共用这一份。
 * 这个文件不能 import 任何东西：扩展里没有 Node，每个函数还会被单独序列化后注入页面。
 */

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
  const sel = 'a,button,input,textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=textbox],[contenteditable]:not([contenteditable=false]),[onclick]';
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
  // 一次收集开放的 Shadow DOM 根节点（Web Components、微前端），避免多次全量扫描 querySelectorAll('*')
  const roots = [document];
  const collectRoots = (root, depth) => {
    if (depth >= 6) return;
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) {
        roots.push(host.shadowRoot);
        collectRoots(host.shadowRoot, depth + 1);
      }
    }
  };
  collectRoots(document, 0);
  const deep = (query) => {
    const acc = [];
    for (const r of roots) for (const el of r.querySelectorAll(query)) acc.push(el);
    return acc;
  };
  // 每个 frame 只清理、编号自己那一段：主页面是纯数字，iframe 是“序号.”开头。
  // 微前端的 iframe 里读到的其实是主页面的元素，主页面已经编过号的，iframe 不再重复列出
  const mine = (v) => (prefix ? v.startsWith(prefix) : /^\d+$/.test(v));
  if (!stable) for (const el of deep('[data-ob-ref]')) if (mine(el.getAttribute('data-ob-ref') ?? '')) el.removeAttribute('data-ob-ref');
  // 读写分离：先完成所有布局读取（getBoundingClientRect / getComputedStyle / innerText），最后统一写 data-ob-ref，消除 300+ 次强制同步回流
  const pendingRefs = [];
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
      pendingRefs.push([el, ref]);
    }
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type');
    // 密码框、一次性验证码、银行卡号这类敏感输入永远不读取内容（含用 CSS 把文字遮成圆点的伪密码框）
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const masked = style.webkitTextSecurity && style.webkitTextSecurity !== 'none';
    const sensitive = el.type === 'password' || masked || /current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp/.test(ac);
    const value = sensitive ? (el.value ? '••••••' : '') : el.value;
    const isCheckable = type === 'checkbox' || type === 'radio';
    const fromLabels = el.labels?.length
      ? [...el.labels].map((l) => {
          if (typeof l.cloneNode !== 'function') return l.innerText || l.textContent || '';
          const c = l.cloneNode(true);
          for (const child of c.querySelectorAll('input,select,textarea,button,option')) child.remove();
          return c.textContent || '';
        }).join(' ').trim()
      : '';
    const label = (
      el.getAttribute('aria-label') ||
      el.innerText ||
      (isCheckable ? '' : value) ||
      fromLabels ||
      el.getAttribute('placeholder') ||
      el.getAttribute('title') ||
      el.getAttribute('name') ||
      (isCheckable ? value : '') ||
      (fileInput ? el.parentElement?.innerText || el.id || '文件' : '')
    )
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 80);
    let extra = '';
    const lowerType = (type || '').toLowerCase();
    if (tag === 'a' && el.href) extra = ` -> ${el.href.slice(0, 120)}`;
    if (tag === 'select') {
      const opts = [...el.options];
      const shown = opts.slice(0, 50).map((o) => {
        const text = String(o.label ?? o.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return `${o.selected ? '*' : ''}${text}${o.disabled ? '(不可选)' : ''}`;
      });
      const more = opts.length > 50 ? ` …(共${opts.length}项)` : '';
      extra = `${el.multiple ? ' [多选]' : ''} 选项: ${shown.join(' | ')}${more}`;
    }
    if (lowerType === 'checkbox' || lowerType === 'radio') extra = el.checked ? ' [已选中]' : ' [未选中]';
    if (tag === 'input') {
      const DATE_FORMATS = {
        date: 'YYYY-MM-DD',
        time: 'HH:MM',
        'datetime-local': 'YYYY-MM-DDTHH:MM',
        month: 'YYYY-MM',
        week: 'YYYY-W##',
      };
      if (DATE_FORMATS[lowerType]) {
        const parts = [`格式: ${DATE_FORMATS[lowerType]}`];
        if (el.min) parts.push(`最小: ${el.min}`);
        if (el.max) parts.push(`最大: ${el.max}`);
        if (el.step && el.step !== '1') parts.push(`步长: ${el.step}`);
        extra += ` [${parts.join(', ')}]`;
      } else if (lowerType === 'number' || lowerType === 'range') {
        const parts = [];
        if (el.min !== '') parts.push(`最小: ${el.min}`);
        if (el.max !== '') parts.push(`最大: ${el.max}`);
        if (el.step && el.step !== '1') parts.push(`步长: ${el.step}`);
        if (parts.length) extra += ` [${parts.join(', ')}]`;
      }
    }
    if ((tag === 'textarea' || (tag === 'input' && !['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'hidden'].includes(lowerType))) && el.maxLength > 0 && el.maxLength < 10000) {
      extra += ` [最多${el.maxLength}字]`;
    }
    if (fileInput) {
      let containerHidden = false;
      let fileCtx = '';
      for (let p = el.parentElement, d = 0; p && p !== document.body && p !== document.documentElement; p = p.parentElement, d++) {
        const ps = getComputedStyle(p);
        if (ps.display === 'none' || ps.visibility === 'hidden') containerHidden = true;
        if (!fileCtx && d < 4) {
          const firstLine = String(p.innerText || '').split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
          if (firstLine && firstLine !== label && !label.includes(firstLine)) fileCtx = firstLine.slice(0, 40);
        }
      }
      const picked = el.files?.length ? [...el.files].slice(0, 2).map((f) => f.name).filter(Boolean).join(', ').slice(0, 40) : '';
      extra = ` [文件上传]${hidden ? ' [隐藏上传框]' : ''}${containerHidden ? ' [所在区域不可见]' : ''}${fileCtx ? ` 位置: ${fileCtx}` : ''}${picked ? ` [已选: ${picked}]` : ''}${el.accept ? ` 接受: ${el.accept}` : ''}${el.multiple ? ' [多选]' : ''}`;
    }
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
  const text = document.body?.innerText?.replace(/\n{3,}/g, '\n\n').slice(0, 12000) ?? '';
  for (let i = 0; i < pendingRefs.length; i++) pendingRefs[i][0].setAttribute('data-ob-ref', pendingRefs[i][1]);
  return { elements: out, canvases, text, ...(stable ? { epoch: reg.epoch, fresh } : {}) };
}

// ---------------- 下面的函数都在页面里执行（Playwright 的 evaluate、扩展的 chrome.scripting.executeScript）：必须自包含，不能引用外面的变量 ----------------
// 参数 x 可以是元素（Playwright 传入）或稳定编号（扩展传入，用 collect stable 建的 window.__obResolve 找回元素）。

/** 元素（默认整页）里看得见的文字，含开放的 Shadow DOM（微前端后台的界面在里面，innerText 读不到）。 */
export function deepText(x) {
  const start = typeof x === 'string' ? window.__obResolve?.(x) : x ?? document.body;
  if (!start) return typeof x === 'string' ? null : '';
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

/** 一次 IPC + 一次 Shadow DOM 遍历同时读取页面可见文字和表单状态指纹（替代 deepText + pageState 两次调用） */
export function readState() {
  const parts = [document.body?.innerText ?? ''];
  const form = [];
  const walk = (root, depth, isShadow) => {
    if (isShadow) {
      for (const child of root.children) if (child.tagName !== 'STYLE' && child.tagName !== 'SCRIPT') parts.push(child.innerText ?? '');
    }
    for (const el of root.querySelectorAll('input,textarea,select,[contenteditable]:not([contenteditable=false]),[aria-checked],[aria-selected],[aria-expanded],[aria-pressed]')) {
      const val = el.isContentEditable ? (el.textContent ?? '').slice(0, 200) : (el.value ?? '');
      form.push(`${el.tagName}|${el.type ?? ''}|${val}|${el.checked ?? ''}|${el.getAttribute('aria-checked') ?? ''}|${el.getAttribute('aria-selected') ?? ''}|${el.getAttribute('aria-expanded') ?? ''}|${el.getAttribute('aria-pressed') ?? ''}`);
    }
    if (depth < 6) for (const host of root.querySelectorAll('*')) if (host.shadowRoot) walk(host.shadowRoot, depth + 1, true);
  };
  walk(document, 0, false);
  return { text: parts.join('\n'), form: form.join('\n') };
}

/** 勾选框、单选框、开关（包括包着它的 label、用 ARIA 写的）当前的选中状态；不是这类元素返回 null */
export function toggleState(x) {
  const el = typeof x === 'string' ? window.__obResolve?.(x) : x;
  if (!el) return null;
  const input = el instanceof HTMLLabelElement ? el.control : el instanceof HTMLInputElement ? el : null;
  if (input instanceof HTMLInputElement && (input.type === 'checkbox' || input.type === 'radio')) return { kind: input.type, checked: input.checked };
  const role = el.getAttribute?.('role');
  if (['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role) && el.hasAttribute('aria-checked')) return { kind: role.endsWith('radio') ? 'radio' : 'checkbox', checked: el.getAttribute('aria-checked') === 'true' };
  return null;
}

/** 输入框当前的值（不是输入框就是元素里的文字）；元素不在了返回 null */
export function fieldValue(x) {
  const el = typeof x === 'string' ? window.__obResolve?.(x) : x;
  if (!el) return null;
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement ? el.value : el.innerText ?? el.textContent ?? '';
}

/**
 * 「选择」的目标是哪一种（select 动作用）：
 * - 原生下拉框（或包着它的 label）→ { kind: 'select' }，按下拉框选；
 * - 本身就是单选框、勾选框、开关 → { kind: 'toggle' }，要的值写了就必须是它自己的名字；
 * - 一组选项的标题或容器（fieldset、radiogroup、写着「尺寸」的那段字）→ 从它往外一层层找，在最近一层里按名字找每个值对应的单选框、勾选框、开关，
 *   找到多个同名的不猜；返回 { kind: 'group', count }（mark：选中的打上 data-ob-choice="mark-序号"）或 { kind: 'group', refs }（扩展：登记编号）；
 * - 自定义下拉框（combobox、listbox、带弹出层的）→ 报错，告诉模型先点开再点选项：选项常挂在页面别处，猜不准。
 */
export function choiceTargets(x, { values = [], mark } = {}) {
  const el0 = typeof x === 'string' ? window.__obResolve?.(x) : x;
  if (!el0) return { __error: '要选择的元素已经不在页面上了，请重新获取页面快照' };
  const el = el0 instanceof HTMLLabelElement && el0.control ? el0.control : el0;
  if (el instanceof HTMLSelectElement) return { kind: 'select' };
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const labelText = (l) => {
    const c = l.cloneNode(true);
    for (const n of c.querySelectorAll('input,select,textarea,button,option')) n.remove();
    return c.textContent;
  };
  const TOGGLE_ROLES = ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'];
  const isToggle = (e) => (e instanceof HTMLInputElement && (e.type === 'checkbox' || e.type === 'radio'))
    || (TOGGLE_ROLES.includes(e.getAttribute?.('role')) && e.hasAttribute('aria-checked'));
  // 选项的名字：aria-label、aria-labelledby、label 文字、ARIA 控件自己的文字，以及原生的 value（「m」也认）
  const namesOf = (e) => {
    const byIds = (e.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map((id) => e.getRootNode().getElementById?.(id)?.innerText ?? '').join(' ');
    const own = e instanceof HTMLInputElement ? [...(e.labels ?? [])].map(labelText) : [e.innerText];
    return [e.getAttribute('aria-label'), byIds, ...own, e instanceof HTMLInputElement ? e.value : null].map(norm).filter(Boolean);
  };
  const want = values.map(norm).filter(Boolean);
  if (isToggle(el)) {
    const own = namesOf(el);
    const other = want.filter((v) => !own.includes(v));
    if (other.length) return { __error: `目标本身是选项「${own[0] ?? ''}」，要选的却是「${other.join('、')}」：目标写这组选项的标题，或者直接写要选的那一项` };
    return { kind: 'toggle' };
  }
  const role = el.getAttribute?.('role');
  if (role === 'combobox' || role === 'listbox' || role === 'option' || el.hasAttribute?.('aria-haspopup')) {
    return { __error: '这是网页自己做的下拉框，不是原生下拉框：先 click 打开它，等选项出现后再 click 要选的那一项' };
  }
  if (!want.length) return { __error: '没有写要选的值' };
  const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const picked = [];
  for (const v of want) {
    let found = null;
    // 从目标往外最多 6 层，停在第一层有这个名字的选项的地方：不跨到远处另一组同名的「是 / 否」
    for (let scope = el, depth = 0; scope && depth < 6 && !found; scope = scope.parentElement, depth++) {
      const hits = [...scope.querySelectorAll('input[type=radio],input[type=checkbox],[role=radio],[role=checkbox],[role=switch],[role=menuitemradio],[role=menuitemcheckbox]')]
        .filter((e) => isToggle(e) && namesOf(e).includes(v));
      if (hits.length > 1) return { __error: `这组里不止一个「${v}」，分不清是哪一个：改用快照里的 ref 直接点那一项` };
      if (hits.length === 1) found = hits[0];
    }
    if (!found) return { __error: `在这里找不到选项「${v}」。原生下拉框之外，选择只认单选框、勾选框和开关；网页自己做的下拉框请先 click 打开，再 click 选项` };
    // 美化过的单选框常把原生 input 藏起来（宽高为 0、display:none），点它的 label
    const label = found instanceof HTMLInputElement && !visible(found) ? found.labels?.[0] : null;
    picked.push(label ?? found);
  }
  if (mark) {
    for (const old of document.querySelectorAll('[data-ob-choice]')) old.removeAttribute('data-ob-choice');
    picked.forEach((e, i) => e.setAttribute('data-ob-choice', `${mark}-${i}`));
    return { kind: 'group', count: picked.length };
  }
  const reg = window.__obRegistry;
  if (!reg) return { __error: '页面编号还没建立，请先 browser_snapshot' };
  const refs = picked.map((e) => {
    let id = reg.byEl.get(e);
    if (!id) { id = String(++reg.next); reg.byEl.set(e, id); reg.byId.set(id, new WeakRef(e)); }
    return id;
  });
  return { kind: 'group', refs };
}

/** 下拉框现在选中的选项：每项的 label 和 value */
export function selectedOptions(x) {
  const el = typeof x === 'string' ? window.__obResolve?.(x) : x;
  return [...(el?.selectedOptions ?? [])].flatMap((o) => [o.label, o.value]);
}

/** 读取即将激活的控件和表单。表单值只在页面内比较，对外只返回不透明的版本号。 */
export function actionContext(x) {
  const selector = 'button,a[href],input,select,textarea,label,summary,[role=textbox],[contenteditable]:not([contenteditable=false]),[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch],[onclick]';
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  const el = x === null ? focused : typeof x === 'string' ? window.__obResolve?.(x) : x;
  if (!el?.isConnected) return null;
  let control = el;
  while (control && !control.matches(selector)) control = control.parentElement ?? control.getRootNode().host;
  const c = (control?.localName === 'label' ? control.control : null) ?? control ?? el;
  const form = c.form ?? c.closest('form');
  const submitter = c.type === 'submit' || c.type === 'image' ? c : null;
  const defaultSubmit = form && Array.from(form.elements).find((field) => field.type === 'submit' || field.type === 'image');
  const destination = submitter ?? defaultSubmit;
  const method = form ? (destination?.hasAttribute('formmethod') ? destination.formMethod : form.method) : '';
  const formAction = form ? (destination?.hasAttribute('formaction') ? destination.formAction : form.action) : '';
  const formTarget = form ? (destination?.hasAttribute('formtarget') ? destination.formTarget : form.target) : '';
  const names = [...new Set([
    c.getAttribute('aria-label'),
    c.getAttribute('aria-labelledby')?.split(/\s+/).map((id) => c.getRootNode().getElementById?.(id)?.textContent).join(' '),
    c === document.body || c === document.documentElement ? '' : c.innerText,
    ['button', 'submit', 'reset'].includes(c.type) ? c.value : '',
    ...Array.from(c.labels ?? [], (label) => label.innerText),
    c.getAttribute('title'),
    c.getAttribute('placeholder'),
  ].map((s) => s?.replace(/\s+/g, ' ').trim()).filter(Boolean))];
  const state = window.__obActionIdentity ??= { document: Math.random().toString(36).slice(2), next: 0, elements: new WeakMap(), forms: new WeakMap() };
  if (!state.elements.has(c)) state.elements.set(c, ++state.next);
  const root = form ?? c.getRootNode();
  const fields = form?.elements ?? root.querySelectorAll('input,select,textarea,[contenteditable]:not([contenteditable=false])');
  const values = JSON.stringify(Array.from(fields, (field) => [
    field.name, field.type, field.matches(':disabled'), field.checked, field.value,
    field.isContentEditable ? field.textContent : '',
    field.getAttribute('formaction'), field.getAttribute('formmethod'), field.getAttribute('formtarget'),
    Array.from(field.selectedOptions ?? [], (option) => option.value),
    Array.from(field.files ?? [], (file) => [file.name, file.size, file.lastModified]),
  ]));
  let previous = state.forms.get(root);
  if (previous?.values !== values) {
    previous = { values, revision: ++state.next };
    state.forms.set(root, previous);
  }
  const masked = getComputedStyle(c).webkitTextSecurity;
  const sensitive = c.type === 'password' || !!(masked && masked !== 'none')
    || /current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp/i.test(c.autocomplete ?? '');
  return {
    document: state.document, control: state.elements.get(c), frameUrl: location.href,
    names, tag: c.localName, type: c.type ?? '', href: c.localName === 'a' ? c.href : '',
    formAction, formTarget, method, baseMethod: form?.method ?? '', revision: previous.revision, sensitive,
  };
}

/**
 * 按文字、标签、占位文字找元素（Chrome 扩展用；云电脑用 Playwright 的 getByRole / getByLabel，见 browser-dom.mjs 的 resolveTarget）。
 * 规则和云电脑一致，因为审批看的是模型写的这段文字（policy.ts 的 decideBrowserRun：text ?? label ?? placeholder）：
 * - 只按其中一种找，优先级和审批一致；
 * - 默认完全一致，loose（只填字不提交、上传）才允许标签、占位文字按包含找；
 * - 找到多个时要 nth，不猜；
 * - 用文字找到的如果只是某个按钮里的一段字，按钮全名不一致就报错，不点。
 * 扩展：找到后登记进稳定编号表（要先跑过 collect stable），返回 { ref }，之后的动作按编号做。
 * 云电脑（给了 mark）：在元素上写 data-ob-find=mark，返回 { marked: true }，由 Playwright 按属性找回（每个 frame 各跑一次）。
 * 找不到返回 { __error, missing: true }；不唯一等其他问题只有 __error。
 */
export function findTarget({ target, loose, mark }) {
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const kind = target?.text ? 'text' : target?.label ? 'label' : target?.placeholder ? 'placeholder' : null;
  if (!kind) return { __error: '缺少要操作的元素（ref、text、label 或 placeholder）' };
  const what = String(target[kind]);
  const want = norm(what);
  const reg = window.__obRegistry;
  if (!mark && !reg) return { __error: '页面编号还没建立，请先 browser_snapshot' };
  const roots = [document];
  const collectRoots = (root, depth) => {
    if (depth >= 6) return;
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) {
        roots.push(host.shadowRoot);
        collectRoots(host.shadowRoot, depth + 1);
      }
    }
  };
  collectRoots(document, 0);
  const deep = (query) => {
    const acc = [];
    for (const r of roots) for (const el of r.querySelectorAll(query)) acc.push(el);
    return acc;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const byIds = (el) => norm((el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map((id) => el.getRootNode().getElementById?.(id)?.innerText ?? '').join(' '));
  // 标签文字不算里面嵌着的输入框、下拉框（<label>分区 <select>…</select></label> 的标签是「分区」，不是「分区 甲 乙」）
  const labelText = (l) => {
    const c = l.cloneNode(true);
    for (const n of c.querySelectorAll('input,select,textarea,button,option')) n.remove();
    return c.textContent;
  };
  const labelsOf = (el) => [el.getAttribute('aria-label'), byIds(el), ...[...(el.labels ?? [])].map(labelText)].map(norm).filter(Boolean);
  const nameOf = (el) => {
    const own = norm(el.getAttribute('aria-label')) || byIds(el);
    if (own) return own;
    if (el.labels?.length) return norm([...el.labels].map(labelText).join(' '));
    if (el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type)) return norm(el.value);
    return norm(el.innerText) || norm(el.getAttribute('title'));
  };
  // 惰性分层匹配：第一层命中就不再扫描 body *；body * 先用无回流的 textContent 粗筛，再校验 innerText
  const tierFns = [];
  if (kind === 'text') {
    tierFns.push(() => {
      const controls = deep('a[href],button,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],input[type=button],input[type=submit],input[type=reset],input[type=checkbox],input[type=radio]');
      return controls.filter((el) => nameOf(el) === want);
    });
    tierFns.push(() => {
      const wantLower = want.toLowerCase();
      const candidates = [];
      for (const el of deep('body *')) {
        if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'NOSCRIPT') continue;
        const tc = el.textContent;
        if (!tc || !norm(tc).toLowerCase().includes(wantLower)) continue;
        if (norm(el.innerText) === want && ![...el.children].some((c) => norm(c.innerText) === want)) candidates.push(el);
      }
      return candidates;
    });
  } else {
    let fieldsCache = null;
    const getFields = () => fieldsCache ?? (fieldsCache = deep('input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox],[role=checkbox],[role=radio],[role=switch],[role=spinbutton],[role=slider]'));
    const texts = (el) => (kind === 'label' ? labelsOf(el) : [norm(el.getAttribute('placeholder'))].filter(Boolean));
    tierFns.push(() => getFields().filter((el) => texts(el).some((t) => t === want)));
    if (loose) tierFns.push(() => getFields().filter((el) => texts(el).some((t) => t.includes(want))));
    // 一组单选框、勾选框的标题（fieldset 的 legend、radiogroup 的 aria-label）：输入控件里没有这个标签时才用，给「选择」按组找选项
    if (kind === 'label') {
      tierFns.push(() => {
        const legend = (el) => el.tagName === 'FIELDSET' ? norm(el.querySelector(':scope > legend')?.innerText) : '';
        return deep('fieldset,[role=radiogroup],[role=group]').filter((el) => [norm(el.getAttribute('aria-label')), byIds(el), legend(el)].includes(want));
      });
    }
  }
  for (const getTier of tierFns) {
    const found = getTier().filter(visible);
    if (!found.length) continue;
    let el = found[0];
    if (found.length > 1) {
      if (Number.isInteger(target.nth) && target.nth >= 0 && target.nth < found.length) el = found[target.nth];
      else return { __error: `页面上有 ${found.length} 个「${what}」，分不清是哪一个：改用快照里的 ref，或加 nth（从 0 数）` };
    }
    if (kind === 'text') {
      const c = el.closest('button,a[href],summary,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch]');
      const name = c ? nameOf(c) : null;
      if (name && name !== want) return { __error: `「${what}」是「${name.slice(0, 60)}」的一部分，点它就是点「${name.slice(0, 60)}」：改用快照里的 ref，或写完整的文字` };
    }
    if (mark) {
      for (const old of deep('[data-ob-find]')) if (old.getAttribute('data-ob-find') !== mark) old.removeAttribute('data-ob-find');
      el.setAttribute('data-ob-find', mark);
      return { marked: true };
    }
    let id = reg.byEl.get(el);
    if (!id) { id = String(++reg.next); reg.byEl.set(el, id); reg.byId.set(id, new WeakRef(el)); }
    return { ref: id };
  }
  return { __error: `页面上找不到「${what}」${kind !== 'text' && !loose ? '（点击、选择、回车提交时要和标签完全一致，或改用快照里的 ref）' : ''}`, missing: true };
}
