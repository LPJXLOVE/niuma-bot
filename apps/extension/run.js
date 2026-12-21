// 自动生成，不要手改：来自 sandbox/browser-run.mjs，用 `npm run sync -w @openbot/extension` 更新
/**
 * browser_run 的执行引擎：一串「动作 + 期望」，逐步执行并核对，遇到第一个不符合期望的步骤才交还给模型。
 * 轮数取决于「意外」有多少，而不是动作有多少；每一步是否做成由工具机械核对，不靠模型自己留意（B站标题字数那次模型把矛盾解释掉了）。
 *
 * 云电脑（sandbox/browser-dom.mjs，Playwright）和 Chrome 扩展（apps/extension/run.js，由 `npm run sync -w @openbot/extension` 原样复制）共用这一份，
 * 两边各自提供一个 driver，说明怎么找元素、怎么操作、怎么读页面。这个文件不能 import 任何东西。
 *
 * driver（h 是 resolve 返回的元素句柄）：
 *   read() → { url, text, form, pages }：读之前自己切到动作打开的新标签页
 *   resolve(target, { loose }) → h：找不到、不唯一时抛错
 *   inspect(h | null) → 当前控件与页面的身份和状态，null 表示检查焦点
 *   toggle(h) → { kind, checked } | null；value(h) → 输入框当前的值 | null
 *   choices(h, values) → select 的目标是原生下拉框、单个选项还是一组选项（见 selectChoice），一组时给出每个值对应选项的句柄
 *   click(h) / hover(h) / type(h, text, submit) / press(key) / select(h, values) → 选中项的 label 和 value / upload(h, paths) / navigate(url) / scroll(direction)
 *   mark() 每个动作之前；settle({ enter }) 动作后等页面稳定；dialog() 这次运行里新弹出的对话框内容或 null；cancelled()（可以是异步）；sleep(ms)
 */

export const RUN_MAX_STEPS = 20;
const CHECK_POLL_STEPS = [20, 40, 80, 150, 250];
const TOGGLE_POLL_STEPS = [15, 30, 60, 125];
// 与服务端智能审批的风险词保持一致；这里判断实际控件，而非模型写的描述。
const RISKY_CONTROL = /(支付|付款|购买|下单|结算|提交订单|删除|移除|注销|转账|发送|发布|提交|确认|授权|同意|订阅|退订|pay|buy|purchase|checkout|order|delete|remove|send|publish|submit|confirm|authorize|transfer|subscribe)/i;
const ENTER = /(^|\+)\s*(Enter|Return)\s*$/i;
const ACTIVATION_KEY = /(^|\+)\s*(Enter|Return|Space)\s*$/i;

export const acceptsBrowserDialog = (type) => type === 'alert';

/** 填字会改变表单版本。发出回车前仍要核对原控件和提交目的地。 */
export function sameActionTarget(before, after) {
  if (!after) return false;
  const { revision: oldRevision, ...oldTarget } = before;
  const { revision: newRevision, ...newTarget } = after;
  return JSON.stringify(oldTarget) === JSON.stringify(newTarget);
}

function approvalReason(step, live) {
  if (live.names.some((name) => RISKY_CONTROL.test(name))) return '实际控件可能发布、提交或修改外部数据';
  const enter = step.action === 'type' || (step.action === 'press' && ENTER.test(step.key));
  if (live.formAction && (live.type === 'submit' || live.type === 'image' || enter) && [live.method, live.baseMethod].includes('post')) {
    return '这一步会提交网页表单';
  }
  return null;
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

/**
 * 核对期望，最多等 timeoutMs。before 是这一步动作之前的页面状态。
 * text：任意一段「新出现」（见下面 fresh）；gone：全部消失；failOn：任意一段新出现就立刻判失败；
 * url：网址包含这段；changed：true 页面必须有变化。value 由 type 步骤自动核对。
 */
async function checkExpect(driver, before, expect, { timeoutMs, target, value }) {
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
  for (let attempt = 0; ; attempt++) {
    const dialog = await driver.dialog?.();
    if (dialog) return { ok: false, reason: `弹出了对话框：${dialog}`, now: last };
    const now = await driver.read().catch(() => null);
    if (now) {
      last = now;
      if (!changedSeen && (now.url !== before.url || now.text !== before.text || now.form !== before.form || now.pages !== before.pages)) changedSeen = true;
      const bad = fails.find((s) => fresh(now.text, s));
      if (bad) return { ok: false, reason: `出现了「${bad}」`, now };
      const appeared = texts.length ? texts.map((s) => fresh(now.text, s)).some(Boolean) : true;
      const problems = [];
      if (!appeared) problems.push(`没有新出现${texts.map((s) => `「${s}」`).join('或')}`);
      for (const s of gone) if (now.text.includes(s)) problems.push(`「${s}」还在`);
      if (wantUrl && !now.url.includes(wantUrl)) problems.push(`网址里没有「${wantUrl}」`);
      if (wantChange && !changedSeen) problems.push('页面没有任何变化');
      if (value !== undefined && target !== undefined) {
        const actual = await driver.value(target).catch(() => null);
        // 富文本编辑器（如抖音/小红书）把 #话题 转成实体标签时会插入零宽字符(\u200b)和不换行空格(\u00a0)
        const normVal = (s) => String(s).replace(/[\u200b\ufeff]/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
        if (actual !== null && actual !== undefined && actual !== value && normVal(actual) !== normVal(value)) {
          problems.push(`输入框里是「${String(actual).slice(0, 60)}」，不是要填的内容`);
        }
      }
      if (!problems.length) return { ok: true, now };
      if (Date.now() - started >= timeoutMs) return { ok: false, reason: problems.join('；'), now };
    } else if (Date.now() - started >= timeoutMs) return { ok: false, reason: '读不到页面（可能还在跳转）', now: last };
    await driver.sleep(CHECK_POLL_STEPS[Math.min(attempt, CHECK_POLL_STEPS.length - 1)]);
  }
}

/** 确保这一项是选中的：已经选中就不点（勾选框再点一次会取消），没选中才点，点完核对确实选中了 */
async function ensureChecked(driver, h) {
  const was = await driver.toggle(h).catch(() => null);
  if (!was) throw new Error('要选的不是单选框、勾选框或开关');
  if (was.checked) return;
  await driver.click(h);
  await driver.settle({});
  let now = null;
  for (let k = 0; k < 10 && !now?.checked; k++) {
    if (k) await driver.sleep(TOGGLE_POLL_STEPS[Math.min(k - 1, TOGGLE_POLL_STEPS.length - 1)]);
    now = await driver.toggle(h).catch(() => null);
  }
  if (!now) throw new Error('点击后找不到这个选项了');
  if (!now.checked) throw new Error('点击后这个选项没有被选中');
}

/**
 * select：「让这些值处于选中状态」。原生下拉框按下拉框选；目标本身是单选框、勾选框、开关，或者是一组这样的选项（标题、fieldset），
 * 就确保对应的选项被选中（不取消别的勾选）。网页自己做的下拉框不猜，报错让模型先点开再点选项。
 * driver.choices(h, values) → { kind: 'select' | 'toggle' } 或 { kind: 'group', options: [句柄] }；没有这个方法的 driver 只认原生下拉框。
 * step 给了（browser_run 里）：组里找到的选项点之前也按实际控件核对一遍，像「同意并提交」这种不在选择里顺手点掉。
 * 返回 true 表示按单选框、勾选框处理的（已核对选中状态）。
 */
export async function selectChoice(driver, target, values, { step } = {}) {
  const choice = driver.choices ? await driver.choices(target, values) : { kind: 'select' };
  if (choice.kind === 'select') {
    // 核对选中的是不是要的（本来就选着也算成功，不要求页面变化）
    const picked = await driver.select(target, values);
    const miss = values.filter((v) => !picked.includes(v));
    if (miss.length) throw new Error(`选择后选中的不是${miss.map((v) => `「${v}」`).join('、')}`);
    return false;
  }
  const options = choice.kind === 'toggle' ? [target] : choice.options;
  for (const [i, h] of options.entries()) {
    if (h !== target && step && driver.inspect) {
      const live = await driver.inspect(h);
      if (!live) throw new Error('无法核对要选的选项，请重新获取页面快照');
      const reason = approvalReason(step, live);
      if (reason) throw new Error(`选项「${values[i]}」${reason}：请单独用 click 操作它`);
    }
    try {
      await ensureChecked(driver, h);
    } catch (e) {
      throw new Error(options.length > 1 || choice.kind === 'group' ? `「${values[i]}」：${e.message}` : e.message);
    }
  }
  return true;
}

/**
 * 依次执行 steps，每步做完核对期望；不符合就停下，返回这一步的原因和页面上新出现的文字。
 * 点击默认要求页面有变化（点空了、没点上会立刻发现）；明知不会有变化时写 expect: { changed: false }。
 * 勾选框、单选框、开关的点击，输入，选择，不管写没写期望，都核对点完后的状态、框里的值、选中的选项。
 * 返回 { ok, completed, failed?, results, start }（start 是开始前的页面状态）。
 */
export async function runSteps(steps, driver, { confirmedAction, approvalSteps = [] } = {}) {
  if (!Array.isArray(steps) || !steps.length) throw new Error('steps 不能为空');
  if (steps.length > RUN_MAX_STEPS) throw new Error(`一次最多 ${RUN_MAX_STEPS} 步`);
  const results = [];
  const start = await driver.read();
  let lastRead = start;
  const stop = (i, s, reason, extra = {}) => {
    results.push({ step: i + 1, action: s.action, ok: false, ...(extra.waitedSec !== undefined ? { waitedSec: extra.waitedSec } : {}) });
    return { ok: false, completed: i, failed: { step: i + 1, action: s.action, reason, ...(extra.newText ? { newText: extra.newText } : {}) }, results, start, end: lastRead };
  };
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i] ?? {};
    const t0 = Date.now();
    if (await driver.cancelled?.()) return { ok: false, completed: i, failed: { step: i + 1, action: s.action, reason: '被新的操作打断' }, results, start, end: lastRead };
    // 复用上一步 checkExpect 已读到的最新页面状态（第 0 步复用 start），消除每步一次冗余的全页 DOM/IPC 读取
    const before = lastRead;
    const timeoutMs = Math.min(Math.max(Number(s.timeoutSec) || (s.action === 'wait' || s.action === 'upload' ? 60 : 8), 1), 600) * 1000;
    let target, value, toggled; // toggled：勾选框、单选框点完后的状态（已经核对过）
    try {
      await driver.mark?.();
      const needsTarget = ['click', 'type', 'select', 'upload', 'hover'].includes(s.action);
      // 只填字（不回车）、上传：落到哪个框都不会触发点击或提交，标签可以按包含找
      const loose = (s.action === 'type' && !s.submit) || s.action === 'upload';
      if (needsTarget) target = await driver.resolve(s.target ?? (s.ref !== undefined ? { ref: s.ref } : s.text && s.action !== 'type' ? { text: s.text } : null), { loose });
      const confirmed = i === 0 ? confirmedAction : undefined;
      const preapprovedPolicyCheck = approvalSteps.includes(i);
      const canActivate = preapprovedPolicyCheck || ['click', 'select'].includes(s.action) || (s.action === 'type' && s.submit)
        || (s.action === 'press' && ACTIVATION_KEY.test(String(s.key)));
      if (canActivate && driver.inspect) {
        const live = await driver.inspect(target ?? null);
        if (!live) return stop(i, s, '无法核对即将操作的控件，请重新获取页面快照');
        const { url, ...control } = live;
        const details = { action: s.action, url, ...control };
        const reason = approvalReason(s, live) ?? (preapprovedPolicyCheck ? '这一步需要确认，请核对实际控件' : null);
        if (confirmed) {
          if (JSON.stringify(confirmed) !== JSON.stringify(details)) {
            return stop(i, s, '页面、控件或表单内容已变化，这一步未执行');
          }
        } else if (reason) {
          return { ...stop(i, s, reason), confirmation: details };
        }
        if (await driver.cancelled?.()) return stop(i, s, '被新的操作打断');
      } else if (confirmed || preapprovedPolicyCheck) {
        return stop(i, s, '无法核对已批准的操作，这一步未执行');
      }
      switch (s.action) {
        case 'click': {
          const was = await driver.toggle(target).catch(() => null);
          await driver.click(target);
          await driver.settle({});
          if (was) {
            const ok = (st) => st && (was.kind === 'radio' ? st.checked : st.checked !== was.checked);
            let now = null;
            for (let k = 0; k < 10 && !ok(now); k++) {
              if (k) await driver.sleep(TOGGLE_POLL_STEPS[Math.min(k - 1, TOGGLE_POLL_STEPS.length - 1)]);
              now = await driver.toggle(target).catch(() => null);
            }
            if (!now) throw new Error('点击后找不到这个选项了');
            if (!ok(now)) throw new Error(was.kind === 'radio' ? '点击后这个单选项没有被选中' : `点击后勾选状态没有变化（仍然是${now.checked ? '已选中' : '未选中'}）`);
            toggled = now.checked;
          }
          break;
        }
        case 'hover':
          await driver.hover(target);
          break;
        case 'type':
          if (typeof s.text !== 'string') throw new Error('type 需要 text');
          await driver.type(target, s.text, !!s.submit);
          if (s.submit) await driver.settle({ enter: true });
          else value = s.text;
          break;
        case 'press':
          await driver.press(String(s.key));
          if (ENTER.test(String(s.key))) await driver.settle({ enter: true });
          break;
        case 'select':
          if (await selectChoice(driver, target, list(s.values ?? s.value), { step: s })) toggled = true;
          break;
        case 'upload':
          await driver.upload(target, list(s.paths));
          break;
        case 'navigate':
          await driver.navigate(String(s.url));
          break;
        case 'scroll':
          await driver.scroll(s.direction === 'up' ? 'up' : 'down');
          break;
        case 'wait':
          if (!s.expect) await driver.sleep(Math.min(Math.max(Number(s.timeoutSec) || 1, 0.2), 10) * 1000);
          break;
        default:
          throw new Error(`不支持的动作「${s.action}」：可用 click、type、press、select、upload、navigate、scroll、hover、wait`);
      }
    } catch (e) {
      return stop(i, s, String(e?.message ?? e).split('\n')[0].slice(0, 300));
    }
    // 弹出了对话框：后面的步骤是按没有弹窗写的，停下交给模型
    const dialog = await driver.dialog?.();
    if (dialog) return stop(i, s, `弹出了对话框：${dialog}`);
    // 点击：默认要求页面有变化（勾选框、单选框、选择、输入另外核对了选中状态和输入框的值）
    const expect = { ...(s.expect ?? {}) };
    if (expect.changed === undefined && s.action === 'click' && toggled === undefined) expect.changed = true;
    // 写了期望：按 timeoutSec 等；只核对输入值（字数上限、格式化这类等多久都不会变）或只要求有变化：短一些
    const check = await checkExpect(driver, before, expect, { timeoutMs: s.expect ? timeoutMs : Math.min(timeoutMs, value !== undefined ? 2000 : 3000), target, value });
    if (check.now) lastRead = check.now;
    const waitedSec = Math.round((Date.now() - t0) / 100) / 10;
    if (!check.ok) return stop(i, s, check.reason, { waitedSec, newText: newLines(before.text, check.now?.text ?? '', 15) });
    results.push({ step: i + 1, action: s.action, ok: true, ...(waitedSec >= 0.5 ? { waitedSec } : {}) });
  }
  return { ok: true, completed: steps.length, results, start, end: lastRead };
}
