// 自动生成，不要手改：来自 sandbox/browser-dom.mjs，用 `npm run sync -w @openbot/extension` 更新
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
  } else document.querySelectorAll('[data-ob-ref]').forEach((el) => el.removeAttribute('data-ob-ref'));
  for (const el of document.querySelectorAll(sel)) {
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
    if (el.disabled) extra += ' [不可用]';
    out.push(`[${ref}] ${tag}${type ? `[${type}]` : ''} ${JSON.stringify(label)}${extra}`);
    if (n >= max) break;
  }
  return { elements: out, text: document.body?.innerText?.replace(/\n{3,}/g, '\n\n').slice(0, 12000) ?? '', ...(stable ? { epoch: reg.epoch, fresh } : {}) };
}

