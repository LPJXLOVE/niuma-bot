/** 云电脑浏览器（Playwright）这一侧：按编号找元素、上传、等待、browser_run 的 driver。在页面里执行的函数在 browser-page.mjs。 */
import { actionContext, choiceTargets, controlName, deepText, fieldValue, findTarget, pageState, selectedOptions, toggleState } from './browser-page.mjs';
import { runSteps as runEngine, sameActionTarget, selectChoice } from './browser-run.mjs';

export { collect, deepText, pageState } from './browser-page.mjs';
export { newLines, RUN_MAX_STEPS } from './browser-run.mjs';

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
 * 往输入框里填文字。
 * - 普通 input/textarea：Playwright 的 fill 只触发 input 事件；有的网站只在 change 时才记下输入（Vue 的 v-model.lazy，比如 B站投稿页的标题），
 *   所以填完再补一个 change（和浏览器扩展的 pType 一致）。不模拟离开输入框（blur），避免关闭标签/话题的下拉建议。
 * - contenteditable 富文本（如抖音/小红书正文区，Draft.js / Slate.js / Lexical）：
 *   loc.fill() 直接改 DOM 容易被编辑器内部 state 覆盖清空；改为真实点击聚焦 + 全选清空 + keyboard.insertText 写入。
 */
export async function fillField(loc, text) {
  const isEditable = await loc.evaluate((el) => !!el.isContentEditable, undefined, { timeout: 5000 }).catch(() => false);
  if (isEditable) {
    const page = loc.page();
    await loc.click({ timeout: 10_000 });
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
    }
    return;
  }
  await loc.fill(text, { timeout: 10_000 });
  await loc.evaluate((el) => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) el.dispatchEvent(new Event('change', { bubbles: true }));
  }, undefined, { timeout: 5000 }).catch(() => {});
}

// ---------------- browser_run：引擎在 browser-run.mjs（和扩展共用），这里是 Playwright 的 driver ----------------

export async function readPage(page) {
  const frames = page.frames();
  const [texts, forms] = await Promise.all([
    Promise.all(frames.map((f) => f.evaluate(deepText, null).catch(() => ''))),
    Promise.all(frames.map((f) => f.evaluate(pageState).catch(() => ''))),
  ]);
  return { url: page.url(), text: texts.join('\n'), form: forms.join('\n'), pages: page.context().pages().length };
}

/**
 * 按描述找元素：ref（快照编号）/ text（按钮、链接上的文字，完全一致）/ label / placeholder。找到 0 个或多个都报错，不猜。
 * 审批看的是模型写的这段文字（policy.ts 的 decideBrowserRun：text ?? label ?? placeholder），所以：
 * - 只按其中一种找，优先级和审批一致：不能 text 找不到就悄悄换成 label，点到审批没看过的元素；
 * - 默认只认完全一致；loose（只给不提交的输入、上传用：落到哪个框都不会触发提交或点击）才允许按包含找；
 * - 用 text 找到的如果只是某个按钮里的一段字，按钮全名和 text 不一致就报错，不点。
 */
export async function resolveTarget(page, target, { loose = false } = {}) {
  if (!target || typeof target !== 'object') throw new Error('缺少要操作的元素（ref、text、label 或 placeholder）');
  if (target.ref !== undefined && target.ref !== null && target.ref !== '') return locateRef(page, String(target.ref));
  const kind = target.text ? 'text' : target.label ? 'label' : target.placeholder ? 'placeholder' : null;
  if (!kind) throw new Error('缺少要操作的元素（ref、text、label 或 placeholder）');
  const what = String(target[kind]);
  // 标签、占位文字：和 Chrome 扩展用同一个匹配函数（browser-page.mjs 的 findTarget），规则完全一致。
  // 不用 Playwright 的 getByLabel 完全一致：它算的标签名带着里面嵌着的下拉框当前选项（「分区 甲」），写「分区」反而找不到。
  // 输入框的标签常带着星号、字数，只填字时找不到完全一致的再按包含找；点击、选择、回车提交不放宽（「作品」可能找到「发布作品」，而审批只看到了「作品」）
  if (kind !== 'text') {
    const mark = Math.random().toString(36).slice(2, 10);
    const hits = [];
    let missing = `页面上找不到「${what}」`;
    for (const f of page.frames()) {
      const r = await f.evaluate(findTarget, { target, loose, mark }).catch(() => null);
      if (!r) continue;
      if (r.marked) hits.push(f);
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
  const tries = [];
  for (const role of ['button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch']) tries.push(page.getByRole(role, { name: what, exact: true }));
  tries.push(page.getByText(what, { exact: true }));
  const norm = what.replace(/\s+/g, ' ').trim();
  for (const loc of tries) {
    const visible = loc.filter({ visible: true });
    const n = await visible.count().catch(() => 0);
    let found = null;
    if (n === 1) found = visible.first();
    else if (n > 1) {
      if (Number.isInteger(target.nth) && target.nth >= 0 && target.nth < n) found = visible.nth(target.nth);
      else throw new Error(`页面上有 ${n} 个「${what}」，分不清是哪一个：改用快照里的 ref，或加 nth（从 0 数）`);
    }
    if (!found) continue;
    const name = await found.evaluate(controlName).catch(() => null);
    if (name && name !== norm) throw new Error(`「${what}」是「${name.slice(0, 60)}」的一部分，点它就是点「${name.slice(0, 60)}」：改用快照里的 ref，或写完整的文字`);
    return found;
  }
  throw new Error(`页面上找不到「${what}」`);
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
    click: (h) => h.click({ timeout: 10_000 }),
    select: async (h, v) => {
      await h.selectOption(v.map((label) => ({ label })), { timeout: 10_000 }).catch(() => h.selectOption(v, { timeout: 10_000 }));
      return h.evaluate(selectedOptions);
    },
    settle: () => page.waitForTimeout(300),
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
      const element = h ? await h.elementHandle({ timeout: 5000 }) : null;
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
    click: (h) => (inspected.get(h)?.element ?? h).click({ timeout: 10_000 }),
    hover: (h) => h.hover({ timeout: 10_000 }),
    type: async (h, text, submit) => {
      const check = inspected.get(h);
      const element = check?.element ?? h;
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
      await pg.keyboard.press(key);
    },
    choices: (h, values) => choicesOn(inspected.get(h)?.element ?? h, values),
    select: async (h, values) => {
      const element = inspected.get(h)?.element ?? h;
      await element.selectOption(values.map((label) => ({ label })), { timeout: 10_000 }).catch(() => element.selectOption(values, { timeout: 10_000 }));
      return element.evaluate(selectedOptions);
    },
    upload: async (h, paths) => uploadToElement(cur, h, (await hooks.files?.(paths)) ?? paths),
    navigate: async (url) => {
      await hooks.checkUrl?.(url);
      await cur.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await cur.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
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
