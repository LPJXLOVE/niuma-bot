/** 云电脑浏览器（Playwright）这一侧：按编号找元素、上传、等待、browser_run 的 driver。在页面里执行的函数在 browser-page.mjs。 */
import { actionContext, choiceTargets, deepText, fieldValue, findTarget, readState, selectedOptions, toggleState } from './browser-page.mjs';
import { newLines, runSteps as runEngine, sameActionTarget, selectChoice } from './browser-run.mjs';

export { collect, deepText, readState } from './browser-page.mjs';
export { newLines, RUN_MAX_STEPS } from './browser-run.mjs';

const KEY_ALIASES = {
  ctrl: 'Control',
  control: 'Control',
  cmd: 'Meta',
  command: 'Meta',
  meta: 'Meta',
  win: 'Meta',
  super: 'Meta',
  alt: 'Alt',
  opt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  esc: 'Escape',
  escape: 'Escape',
  del: 'Delete',
  delete: 'Delete',
  bs: 'Backspace',
  backspace: 'Backspace',
  return: 'Enter',
  enter: 'Enter',
  space: 'Space',
  spacebar: 'Space',
  tab: 'Tab',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
};

/** 归一化快捷键写法（如 CTRL+V → Control+V、esc → Escape），避免 Playwright 因大小写静默失效 */
export function normalizeKey(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return s;
  return s
    .split('+')
    .map((part) => {
      const p = part.trim();
      const hit = KEY_ALIASES[p.toLowerCase()];
      return hit ?? p;
    })
    .join('+');
}

/** 探测坐标 (x, y) 实际命中的最内层元素（穿透开放 Shadow DOM），供 click_xy 因果反馈使用 */
export async function elementAtPoint(page, x, y) {
  return page
    .evaluate(
      ({ cx, cy }) => {
        let el = document.elementFromPoint(cx, cy);
        let depth = 0;
        while (el?.shadowRoot && depth < 6) {
          const inner = el.shadowRoot.elementFromPoint(cx, cy);
          if (!inner || inner === el) break;
          el = inner;
          depth++;
        }
        if (!el) return null;
        const tag = el.tagName?.toLowerCase() ?? '';
        const role = el.getAttribute?.('role') || '';
        const text = (el.getAttribute?.('aria-label') || el.innerText || el.value || '').toString().replace(/\s+/g, ' ').trim().slice(0, 60);
        const cursor = (() => {
          try {
            return getComputedStyle(el).cursor;
          } catch {
            return '';
          }
        })();
        const interactive =
          ['a', 'button', 'input', 'select', 'textarea', 'label', 'option'].includes(tag) ||
          ['button', 'link', 'menuitem', 'option', 'tab', 'checkbox', 'radio', 'switch', 'combobox', 'textbox'].includes(role) ||
          el.isContentEditable === true ||
          cursor === 'pointer';
        return { tag, ...(role ? { role } : {}), ...(text ? { text } : {}), interactive };
      },
      { cx: Number(x), cy: Number(y) },
    )
    .catch(() => null);
}

/**
 * 对比动作前后页面状态，生成精简因果反馈（actionEffect）：
 * - changed: 网址 / 文本 / 表单值 / 标签页数是否任一发生变化
 * - newText / goneText: 动作前后新出现与消失的文字行（便于判断弹窗/下拉框是否打开或关闭）
 * - warning: 点击后完全无变化时给出显式提醒，打断“截图 → 盲猜坐标 → 再截图”死循环
 */
export function buildActionEffect({ action, target, hit, before, after }) {
  if (!before || !after) return hit ? { hit } : null;
  const urlChanged = after.url !== before.url;
  const changed = urlChanged || after.text !== before.text || after.form !== before.form || after.pages !== before.pages;
  const newText = after.text !== before.text ? newLines(before.text, after.text, 12) : [];
  const goneText = after.text !== before.text ? newLines(after.text, before.text, 8) : [];
  let warning;
  if (!changed) {
    if (action === 'click_xy') {
      const hitDesc = hit
        ? `<${hit.tag}${hit.role ? ` role="${hit.role}"` : ''}${hit.text ? ` "${hit.text}"` : ''}>（${hit.interactive ? '可交互' : '非交互背景'}）`
        : '空白区域';
      warning = `点击坐标 ${target} 落在 ${hitDesc} 上，但页面文字、表单和网址没有任何变化（changed=false）。不要在附近继续盲猜坐标；请优先用 browser_run(target: { text: "..." }) 按文字定位，或检查是否有遮罩/弹窗阻挡。`;
    } else if (action === 'click') {
      warning = `点击 [${target}] 后页面文字、表单和网址没有任何变化（changed=false）。请确认该元素是否被遮罩阻挡、已是目标状态，或改用 browser_run(target: { text })。`;
    }
  }
  return {
    changed,
    ...(urlChanged ? { urlChanged: true } : {}),
    ...(hit ? { hit } : {}),
    ...(newText.length ? { newText } : {}),
    ...(goneText.length ? { goneText } : {}),
    ...(warning ? { warning } : {}),
  };
}

/** 等待浏览器完成一帧布局与绘制（约 16–32ms），替代 400–700ms 盲等 */
export async function waitForPaint(page) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {});
}

/** 导航 domcontentloaded 后的智能就绪等待：已有可见内容则等 1 帧即返回（含 iframe 时等 load 最多 500ms 以确保 srcdoc/子框架就绪），空白 SPA 壳用 MutationObserver 等首屏出现（上限 1500ms），不卡死在 5000ms networkidle */
export async function waitAfterNavigate(page) {
  await page.evaluate(() => new Promise((resolve) => {
    const hasContent = () => (document.body?.innerText?.trim().length ?? 0) >= 20 || document.querySelectorAll('input,button,a[href],textarea,select,canvas').length > 0;
    const waitIframes = () => {
      if (!document.querySelector('iframe') || document.readyState === 'complete') return requestAnimationFrame(() => resolve());
      let done = false;
      const fin = () => { if (done) return; done = true; clearTimeout(t); requestAnimationFrame(() => resolve()); };
      window.addEventListener('load', fin, { once: true });
      const t = setTimeout(fin, 500);
    };
    if (hasContent()) return waitIframes();
    let done = false;
    const finish = () => { if (done) return; done = true; obs.disconnect(); clearTimeout(t); waitIframes(); };
    const obs = new MutationObserver(() => { if (hasContent()) finish(); });
    if (document.body) obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    const t = setTimeout(finish, 1500);
  })).catch(() => {});
}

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
  if ((await own.count().catch(() => 0)) > 0) return own;
  if (m[1]) {
    // Playwright 的 CSS 定位会穿透开放的 Shadow DOM；带 iframe 前缀的编号在主页面里不会和别的元素重名
    const inMain = p.mainFrame().locator(selector).first();
    if ((await inMain.count().catch(() => 0)) > 0) return inMain;
  }
  throw new Error(`找不到编号 ${ref} 的元素（页面可能已刷新或重渲染，请先重新获取快照，或改用 { text } / { label }）`);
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

const WAIT_POLL_STEPS = [20, 40, 80, 150, 250, 500];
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
  for (let attempt = 0; ; attempt++) {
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
    await new Promise((r) => setTimeout(r, WAIT_POLL_STEPS[Math.min(attempt, WAIT_POLL_STEPS.length - 1)]));
  }
}

/**
 * 往输入框里填文字。
 * - 普通 input/textarea：Playwright 的 fill 只触发 input 事件；有的网站只在 change 时才记下输入（Vue 的 v-model.lazy，比如 B站投稿页的标题），
 *   所以填完再补一个 change（和浏览器扩展的 pType 一致）。不模拟离开输入框（blur），避免关闭标签/话题的下拉建议。
 * - contenteditable 富文本（如抖音/小红书正文区，Draft.js / Slate.js / Lexical）：
 *   loc.fill() 直接改 DOM 容易被编辑器内部 state 覆盖清空；改为真实点击聚焦 + 全选清空 + keyboard.insertText 写入。
 */
/** 诊断点击/悬停超时原因：穿透 Shadow DOM 检查真实顶层元素；若仅为 wujie_iframe 或自身 Shadow 宿主误拦截，返回 { retryForce: true } */
async function diagnoseBlocked(target) {
  return target.evaluate((el) => {
    if (!el?.isConnected) return { error: '元素已从页面移除，请重新获取快照' };
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return { error: '元素当前不可见（宽高为 0），请先展开对应区域或重新获取快照' };
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hosts = new Set();
    for (let root = el.getRootNode?.(); root && root !== document; root = root.host?.getRootNode?.()) {
      if (root.host) hosts.add(root.host);
    }
    let top = document.elementFromPoint(cx, cy);
    while (top?.shadowRoot) {
      const inner = top.shadowRoot.elementFromPoint(cx, cy);
      if (!inner || inner === top) break;
      top = inner;
    }
    if (!top || top === el || el.contains(top) || top.contains(el) || hosts.has(top)) {
      return { retryForce: true };
    }
    const name = String(top.name || top.id || top.className || '');
    if (top.tagName === 'IFRAME' && /wujie/i.test(name)) {
      return { retryDomClick: true };
    }
    const label = (top.getAttribute?.('aria-label') || top.innerText || top.className || top.tagName || '').toString().replace(/\s+/g, ' ').trim().slice(0, 40);
    return { error: `元素被「${label || top.tagName}」遮挡，无法操作：请先关闭弹窗/引导层或滚动页面` };
  }).catch(() => null);
}

/** 快速点击并在超时时诊断遮挡：wujie 微前端误拦截自动穿透点击，真实遮挡 3.5s 内明确报错 */
async function clickWithDiag(target, timeout = 3500) {
  try {
    await target.click({ timeout });
  } catch (e) {
    if (!/Timeout/i.test(String(e?.message ?? e))) throw e;
    const diag = await diagnoseBlocked(target);
    if (diag?.retryDomClick) {
      await target.evaluate((el) => { el.focus?.(); el.click(); });
      return;
    }
    if (diag?.retryForce) {
      await target.click({ force: true, timeout: 2000 }).catch(() => target.evaluate((el) => { el.focus?.(); el.click(); }));
      return;
    }
    if (diag?.error) throw new Error(diag.error);
    throw e;
  }
}

/** 快速悬停并在超时时诊断遮挡（3.5s 替代 10s 干等） */
export async function hoverWithDiag(target, timeout = 3500) {
  try {
    await target.hover({ timeout });
  } catch (e) {
    if (!/Timeout/i.test(String(e?.message ?? e))) throw e;
    const diag = await diagnoseBlocked(target);
    if (diag?.retryForce) {
      await target.hover({ force: true, timeout: 2000 });
      return;
    }
    if (diag?.error) throw new Error(diag.error);
    throw e;
  }
}

export async function fillField(loc, text) {
  const isEditable = await loc.evaluate((el) => !!el.isContentEditable, undefined, { timeout: 3000 }).catch(() => false);
  if (isEditable) {
    const page = typeof loc.page === 'function' ? loc.page() : (await loc.ownerFrame?.())?.page?.();
    if (!page) throw new Error('找不到输入框所在的页面，请重新获取快照');
    await clickWithDiag(loc, 3500);
    // 微前端 Shadow DOM（如视频号）点击后焦点可能未真正进入 contenteditable，显式 focus 兜底
    await loc.evaluate((el) => { el.focus?.(); }).catch(() => {});
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${mod}+a`);
    await page.keyboard.press('Backspace');
    if (text) {
      const lines = String(text).split(/\r?\n/);
      // 富文本编辑器（抖音/小红书/视频号等 Draft.js/Slate/Lexical）需要真实 Space 键把 #话题 转成实体标签，
      // 整段 insertText 不会触发空格 keydown，导致前面的 #话题 全变死文本。
      const HASHTAG = /(^|\s)(#[^\s#]{1,30})(?=\s|$)/g;
      for (let i = 0; i < lines.length; i++) {
        if (i > 0) await page.keyboard.press('Enter');
        const line = lines[i];
        if (!line) continue;
        HASHTAG.lastIndex = 0;
        if (!HASHTAG.test(line)) {
          await page.keyboard.insertText(line);
          continue;
        }
        HASHTAG.lastIndex = 0;
        let cursor = 0;
        let m;
        while ((m = HASHTAG.exec(line)) !== null) {
          const lead = m[1];
          const tag = m[2];
          const tagStart = m.index + lead.length;
          if (tagStart > cursor) await page.keyboard.insertText(line.slice(cursor, tagStart));
          await page.keyboard.insertText(tag);
          await page.waitForTimeout(120);
          await page.keyboard.press('Space');
          await page.waitForTimeout(120);
          cursor = tagStart + tag.length;
          if (line[cursor] === ' ') cursor++;
        }
        if (cursor < line.length) await page.keyboard.insertText(line.slice(cursor));
      }
      // 兜底：若 Shadow DOM / wujie 吞掉了 keyboard.insertText（框内仍为空），在元素内用 execCommand 触发原生 beforeinput/input 写入
      await loc.evaluate((el, val) => {
        if ((el.innerText || el.textContent || '').trim()) return;
        el.focus?.();
        const sel = window.getSelection?.();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        if (!document.execCommand?.('insertText', false, val)) {
          el.textContent = val;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' }));
        }
      }, String(text)).catch(() => {});
    }
    return;
  }
  await loc.fill(text, { timeout: 6_000 });
  await loc.evaluate((el) => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) el.dispatchEvent(new Event('change', { bubbles: true }));
  }, undefined, { timeout: 3000 }).catch(() => {});
}

// ---------------- browser_run：引擎在 browser-run.mjs（和扩展共用），这里是 Playwright 的 driver ----------------

export async function readPage(page) {
  const frames = page.frames();
  const states = await Promise.all(frames.map((f) => f.evaluate(readState).catch(() => ({ text: '', form: '' }))));
  return {
    url: page.url(),
    text: states.map((s) => s.text).join('\n'),
    form: states.map((s) => s.form).join('\n'),
    pages: page.context().pages().length,
  };
}

/**
 * 按描述找元素：ref（快照编号）/ text（按钮、链接上的文字，完全一致）/ label / placeholder。找到 0 个或多个都报错，不猜。
 * 云电脑和 Chrome 扩展统一使用 browser-page.mjs 的 findTarget，单次页面内查找替代 9 次串行 Playwright 往返，同时天然支持 Shadow DOM 与 iframe。
 */
export async function resolveTarget(page, target, { loose = false } = {}) {
  if (!target || typeof target !== 'object') throw new Error('缺少要操作的元素（ref、text、label 或 placeholder）');
  if (target.ref !== undefined && target.ref !== null && target.ref !== '') return locateRef(page, String(target.ref));
  const kind = target.text ? 'text' : target.label ? 'label' : target.placeholder ? 'placeholder' : null;
  if (!kind) throw new Error('缺少要操作的元素（ref、text、label 或 placeholder）');
  const what = String(target[kind]);
  const mark = Math.random().toString(36).slice(2, 10);
  const frames = page.frames();
  const results = await Promise.all(frames.map((f) => f.evaluate(findTarget, { target, loose, mark }).catch(() => null)));
  const hits = [];
  let missing = `页面上找不到「${what}」`;
  for (let i = 0; i < frames.length; i++) {
    const r = results[i];
    if (!r) continue;
    if (r.marked) hits.push(frames[i]);
    else if (r.missing) missing = r.__error;
    else throw new Error(r.__error);
  }
  // 微前端（wujie）的 iframe 读到的是主页面里的元素：主页面找到了就用主页面的
  const main = page.mainFrame();
  const at = hits.includes(main) ? main : hits.length === 1 ? hits[0] : null;
  if (hits.length && !at) throw new Error(`页面上不止一处有「${what}」（在不同的框架里），分不清是哪一个：改用快照里的 ref`);
  if (!at) throw new Error(missing);
  const own = at.locator(`[data-ob-find="${mark}"]`).first();
  return at === main || (await own.count().catch(() => 0)) > 0 ? own : main.locator(`[data-ob-find="${mark}"]`).first();
}

/** select 的目标分类（browser-page.mjs 的 choiceTargets）；一组选项时，把每个值对应的选项变成同一框架里的定位器 */
async function choicesOn(element, values) {
  const mark = Math.random().toString(36).slice(2, 10);
  const r = await element.evaluate(choiceTargets, { values, mark });
  if (r?.__error) throw new Error(r.__error);
  if (r.kind !== 'group') return r;
  const handle = typeof element.elementHandle === 'function' ? await element.elementHandle({ timeout: 5000 }) : element;
  const frame = await handle.ownerFrame();
  if (handle !== element) await handle.dispose().catch(() => {});
  if (!frame) throw new Error('找不到选项所在的页面框架，请重新获取页面快照');
  return { kind: 'group', options: Array.from({ length: r.count }, (_, i) => frame.locator(`[data-ob-choice="${mark}-${i}"]`).first()) };
}

/** 单独的 browser_select：和 browser_run 里的 select 同一套判断（原生下拉框 / 单选框、勾选框、开关 / 一组选项） */
export async function selectOn(page, loc, values) {
  const driver = {
    choices: (h, v) => choicesOn(h, v),
    toggle: (h) => h.evaluate(toggleState),
    click: (h) => clickWithDiag(h, 3500),
    select: async (h, v) => {
      await h.selectOption(v.map((label) => ({ label })), { timeout: 10_000 }).catch(() => h.selectOption(v, { timeout: 10_000 }));
      return h.evaluate(selectedOptions);
    },
    settle: () => waitForPaint(page),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  return selectChoice(driver, loc, values);
}

/**
 * browser_run 在云电脑上执行：Playwright 的 driver + 共用引擎（browser-run.mjs）。
 * hooks：mark(page) 每个动作之前调用；settle(page, { enter }) 动作后等页面稳定（可能切到新标签页，返回当前页面）；adopt(page) 晚开的新标签页；
 * files(paths) 校验并解析上传路径；checkUrl(url) 校验能否打开；dialog() 这次运行里新弹出的对话框内容；cancelled()。
 * 返回引擎的结果，再加上 page（最后停在的页面）。
 */
export async function runSteps(page, steps, hooks = {}) {
  let cur = page;
  const inspected = new Map();
  let keyPage;
  const driver = {
    read: async () => {
      // 动作打开的新标签页晚到了（B站搜索约 2 秒后才打开）：切过去，在新页面上核对
      cur = hooks.adopt?.(cur) ?? cur;
      return readPage(cur);
    },
    resolve: (target, o) => resolveTarget(cur, target, o),
    inspect: async (h) => {
      const pg = cur;
      const url = pg.url();
      const element = h ? await h.elementHandle({ timeout: 2500 }) : null;
      let focusFrame = pg.mainFrame();
      if (!element) {
        for (;;) {
          const frame = await focusFrame.evaluateHandle(() => {
            let active = document.activeElement;
            while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
            return active;
          });
          const child = await frame.asElement()?.contentFrame();
          await frame.dispose();
          if (!child) break;
          focusFrame = child;
        }
      }
      const live = await (element ? element.evaluate(actionContext) : focusFrame.evaluate(actionContext, null));
      if (element) inspected.set(h, { element, live, url });
      else keyPage = pg;
      return live && pg.url() === url ? { url, ...live } : null;
    },
    toggle: (h) => h.evaluate(toggleState),
    value: (h) => h.evaluate(fieldValue, undefined, { timeout: 2000 }),
    click: async (h) => {
      const el = inspected.get(h)?.element ?? h;
      await hooks.onAction?.(cur, 'click', el);
      return clickWithDiag(el, 3500);
    },
    hover: async (h) => {
      await hooks.onAction?.(cur, 'hover', h);
      return hoverWithDiag(h, 3500);
    },
    type: async (h, text, submit) => {
      const check = inspected.get(h);
      const element = check?.element ?? h;
      await hooks.onAction?.(cur, 'type', element);
      await fillField(element, text);
      if (submit) {
        if (check && (cur.url() !== check.url || !sameActionTarget(check.live, await element.evaluate(actionContext)))) {
          throw new Error('填字后提交控件或目的地已变化，未提交');
        }
        await element.press('Enter');
      }
    },
    press: async (key) => {
      const pg = keyPage ?? cur;
      keyPage = undefined;
      await pg.keyboard.press(normalizeKey(key));
    },
    choices: (h, values) => choicesOn(inspected.get(h)?.element ?? h, values),
    select: async (h, values) => {
      const element = inspected.get(h)?.element ?? h;
      await element.selectOption(values.map((label) => ({ label })), { timeout: 10_000 }).catch(() => element.selectOption(values, { timeout: 10_000 }));
      return element.evaluate(selectedOptions);
    },
    upload: async (h, paths) => {
      await hooks.onAction?.(cur, 'upload', h);
      return uploadToElement(cur, h, (await hooks.files?.(paths)) ?? paths);
    },
    navigate: async (url) => {
      await hooks.checkUrl?.(url);
      await cur.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await waitAfterNavigate(cur);
    },
    scroll: (direction) => cur.mouse.wheel(0, direction === 'up' ? -700 : 700),
    mark: () => hooks.mark?.(cur),
    settle: async (o) => { cur = (await hooks.settle?.(cur, o)) ?? cur; },
    dialog: () => hooks.dialog?.(cur) ?? null,
    cancelled: () => hooks.cancelled?.() ?? false,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  try {
    const r = await runEngine(steps, driver, { confirmedAction: hooks.confirmedAction, approvalSteps: hooks.approvalSteps });
    return { ...r, page: cur };
  } finally {
    await Promise.all([...inspected.values()].map(({ element }) => element.dispose().catch(() => {})));
  }
}
