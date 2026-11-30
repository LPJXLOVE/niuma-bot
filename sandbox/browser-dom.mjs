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

