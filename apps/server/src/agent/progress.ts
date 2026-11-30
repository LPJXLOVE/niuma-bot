/**
 * 进展检测：发现 Bot 在原地打转，分级提醒，最后让它停下来向用户说明卡点。
 *
 * 不关心卡住的原因（界面状态读不到、按钮点了没反应、弹窗关了又出来、命令反复失败……），
 * 只看一个现象：连续很多次工具调用，都没有出现这次运行里从没见过的新结果。
 * - 观察类结果（手机 / 浏览器界面）按界面内容记指纹：同一个页面来回进出（A→B→A→B）也会被认出来
 * - 其他工具按「工具名 + 参数 + 结果」记指纹，去掉数字（坐标、时间戳、耗时）之后比较
 * 出现新指纹算有进展，但只抵掉一部分计数（NEW_RESULT_CREDIT）：偶尔冒出一个新结果的打转也能认出来。
 */
import { createHash } from 'node:crypto';
import { latestScreenImage, withInspection, type ScreenImage } from './visual-check.js';

/** 这些工具只是记账，调用了也不代表任务有进展：既不算新结果，也不打断计数 */
const BOOKKEEPING = new Set(['update_plan']);

/** 连续多少次工具调用没有新结果时：提醒 / 要求说清楚 / 停下来 */
export const STALL_LEVELS = { nudge: 12, insist: 24, stop: 36 } as const;

/**
 * 出现一个新结果，抵掉多少次「没有新结果」。衡量的是新信息出现的频率，而不是有没有出现过一次。
 * 用 evals/replay-progress.ts 校准（2026-11-30）：真实的小红书打转（夹着截图、列文件、点别处）里，
 * 清零要到第 12 分钟才叫停（用户已经手动停了），抵掉 4 在第 7.5 分钟叫停；35 段正常运行都不受影响。
 */
export const NEW_RESULT_CREDIT = 4;

export type StallLevel = 0 | 1 | 2 | 3;

export interface ToolEvent {
  toolName: string;
  input: unknown;
  output: unknown;
}

const hash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 16);

/** 界面文字里每次都会变、但不代表界面变了的部分：元素编号、坐标、时钟 */
function normalizeScreen(text: string): string {
  return text
    .replace(/^\s*\[\d+\]\s*/gm, '')
    .replace(/@\(\s*\d+\s*,\s*\d+\s*\)/g, '')
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, '')
    .replace(/[ \t]+$/gm, '');
}

/** 界面指纹：坐标、元素编号、时钟变化不算新界面（读数说明「回到见过的界面」时也用它） */
export const screenKey = (text: string) => hash(normalizeScreen(text));

/** 从工具结果里取出「当前界面」的文字；不是观察类结果就返回 null */
function screenText(output: any): string | null {
  if (!output || typeof output !== 'object') return null;
  // 手机：mobile_snapshot 的原始结果
  if (typeof output.textTree === 'string') return `${output.currentPackage ?? ''}\n${output.textTree}`;
  // 浏览器：browser_snapshot 及执行完顺带返回页面的浏览器动作。
  // 元素列表不含输入框里已填的值，页面文字能反映表单填到了哪里，所以一起算
  if (typeof output.interactiveElements === 'string') return `${output.url ?? ''}\n${output.interactiveElements}\n${output.text ?? ''}`;
  return null;
}

/** 截图、图片这类每次都不一样的大字段，以及模型自己写的说明（label），不参与比较 */
const DROP_KEY = /base64|screenshot|image|^data$|mobileLabels|^label$/i;

function stableJson(v: unknown): string {
  return JSON.stringify(v ?? null, (k, val) => (k && DROP_KEY.test(k) ? undefined : val)) ?? 'null';
}

/** 做了什么：工具名 + 参数。数字去掉（坐标差一两个像素、等待毫秒数不同，都算同一个动作） */
const actionOf = (e: ToolEvent) => `${e.toolName}:${stableJson(e.input).replace(/\d+/g, '#')}`;

/**
 * 一次工具调用的指纹；记账类工具返回 null。
 * 进展 = 出现新的界面，或者在某个界面上做了新的动作；打转 = 在同样的界面上重复同样的动作。
 */
export function fingerprint(e: ToolEvent): string | null {
  if (BOOKKEEPING.has(e.toolName)) return null;
  const screen = screenText(e.output);
  if (screen !== null) return `screen:${hash(`${normalizeScreen(screen)}\n${actionOf(e)}`)}`;
  return `call:${e.toolName}:${hash(`${actionOf(e)}=>${normalizeResult(e.output)}`)}`;
}

/**
 * 结果里的数字大多是信息（进度 37% → 60%、查到的时间），要保留；只去掉明显的噪声：
 * 耗时、10 位以上的时间戳 / 编号（截图文件名等）、点击结果里回显的坐标
 */
function normalizeResult(output: unknown): string {
  const s = JSON.stringify(output ?? null, (k, val) => (k && (DROP_KEY.test(k) || k === 'x' || k === 'y') ? undefined : val)) ?? 'null';
  return s.replace(/\d{10,}/g, '#').replace(/\d+(\.\d+)?\s*(ms|毫秒|秒|s)\b/g, '#ms');
}

/** 把 SDK 的步骤结果展开成按顺序的工具事件（含失败的调用：反复失败也是打转） */
export function toolEventsOf(steps: Array<{ content?: any[] }>): ToolEvent[] {
  const out: ToolEvent[] = [];
  for (const st of steps) {
    for (const p of st.content ?? []) {
      if (p?.type === 'tool-result') out.push({ toolName: p.toolName, input: p.input, output: p.output });
      else if (p?.type === 'tool-error') out.push({ toolName: p.toolName, input: p.input, output: { error: String(p.error?.message ?? p.error) } });
    }
  }
  return out;
}

export function levelFor(sinceNew: number): StallLevel {
  if (sinceNew >= STALL_LEVELS.stop) return 3;
  if (sinceNew >= STALL_LEVELS.insist) return 2;
  if (sinceNew >= STALL_LEVELS.nudge) return 1;
  return 0;
}

export function stallMessage(level: StallLevel, sinceNew: number): string {
  const head = `【系统提示 · 进展检测】最近 ${sinceNew} 次工具调用都没有出现新的界面或新的结果，你在重复已经做过的操作。同样的观察不会给出新信息。`;
  if (level === 1) {
    return `${head}\n先停下来想清楚：你想确认的到底是什么？\n- 文字读数里看不到的状态（勾选、开关、颜色、图标），以截图为准，看图确认后就继续下一步，不要再回去核对。\n- 是在等某件事完成（上传、加载），就拉长间隔再看，不要连续查看。\n- 换一种做法；如果确实无法确认，按技能规则停下来，向用户说明卡在哪一步。`;
  }
  if (level === 2) {
    return `${head}\n这是第二次提醒。下一次调用工具之前，先用一两句话写明：要确认的是什么、什么证据能确认它、之前为什么没确认。写不出新的做法，就不要再调用工具，直接向用户报告：卡在哪一步、已经试过什么、需要用户做什么。`;
  }
  return `${head}\n已经多次提醒仍没有进展，这次不能再调用工具。请直接回复用户：\n1. 任务做到了哪一步，哪些已经完成；\n2. 卡在哪里、反复做了什么、为什么没能推进；\n3. 需要用户做什么（例如人工确认某个状态、在手机上完成某一步），或者建议怎么继续。\n不要声称已经完成没有完成的事。`;
}

export interface StallCheck {
  level: StallLevel;
  sinceNew: number;
  /** 本步要追加给模型的提示（只在升级的那一步给一次；提示会随消息延续到后面的步骤） */
  message?: string;
  /** 本步禁止再调用工具 */
  stop: boolean;
  /** 上次有进展之后，反复调用的工具（按次数从多到少） */
  repeating: string[];
  /** 计划里一项太久没推进的提醒（每一项只给一次；跟进展检测的提醒互相独立） */
  planMessage?: string;
}

/** 每次运行一个：在 prepareStep 里把到目前为止的步骤交给它 */
/** 提醒之后接连出现这么多个新结果，算恢复了进展 */
export const RECOVERY_NEW_RESULTS = 3;

export interface StallRecovery {
  /** 恢复前到过的最高级别 */
  level: StallLevel;
  /** 从第一次提醒到恢复，用了多少次工具调用 */
  calls: number;
  /** 这次卡住时有没有附上独立看图结果 */
  inspected: boolean;
}

export function createProgressGuard(
  opts: {
    onEscalate?: (c: StallCheck) => void;
    /** 提醒之后恢复了进展：记下来，衡量各种提醒到底有没有用 */
    onRecover?: (r: StallRecovery) => void;
    /** 计划里一项太久没推进（影子模式：只记录，默认不发给 Bot，见 stallStep 的 planNudge） */
    onPlanStall?: (p: { title: string | null; calls: number }) => void;
  } = {},
) {
  const seen = new Set<string>();
  let processed = 0;
  let sinceNew = 0;
  let announced: StallLevel = 0;
  // 上次有进展之后调用过的工具：告诉用户 Bot 在重复什么
  let window: string[] = [];
  const plan = createPlanTracker();
  const planWarned = new Set<string>();
  // 一次「卡住」的经过：从第一次提醒开始，到恢复（或运行结束）
  let episode: { level: StallLevel; calls: number; fresh: number; inspected: boolean; reported: boolean } | null = null;
  const repeating = () => {
    const n = new Map<string, number>();
    for (const t of window) n.set(t, (n.get(t) ?? 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  };
  return {
    /** 这次卡住时附上了独立看图结果（stallStep 调用） */
    noteInspection(ok: boolean) {
      if (episode && !episode.reported) episode.inspected = ok;
    },
    check(steps: Array<{ content?: any[] }>): StallCheck {
      const events = toolEventsOf(steps);
      for (const e of events.slice(processed)) {
        plan.push(e);
        const fp = fingerprint(e);
        if (fp === null) continue;
        if (episode && !episode.reported) episode.calls++;
        if (seen.has(fp)) {
          sinceNew++;
          window.push(e.toolName);
        } else {
          if (episode && !episode.reported && ++episode.fresh >= RECOVERY_NEW_RESULTS) {
            episode.reported = true;
            opts.onRecover?.({ level: episode.level, calls: episode.calls, inspected: episode.inspected });
          }
          seen.add(fp);
          // 一个新结果只抵掉一部分计数：真实的打转里总夹着零星的新动作（截个图、点一下别处），
          // 清零的话前面的证据全部作废（见 NEW_RESULT_CREDIT）
          sinceNew = Math.max(0, sinceNew - NEW_RESULT_CREDIT);
          if (sinceNew === 0) window = [];
        }
      }
      processed = events.length;
      // 计划进度：当前这一项太久没推进，提醒一次
      let planMsg: string | undefined;
      const planKey = plan.current ?? '';
      if (plan.sinceAdvance >= PLAN_STALL_CALLS && !planWarned.has(planKey)) {
        planWarned.add(planKey);
        planMsg = planMessage(plan.current, plan.sinceAdvance);
        opts.onPlanStall?.({ title: plan.current, calls: plan.sinceAdvance });
      }
      const level = levelFor(sinceNew);
      // 恢复了进展：下次再卡住时重新从第一级提醒
      if (level === 0) {
        announced = 0;
        if (episode?.reported) episode = null;
      }
      if (level > announced) {
        announced = level;
        if (!episode || episode.reported) episode = { level, calls: 0, fresh: 0, inspected: false, reported: false };
        else episode.level = level;
        const c: StallCheck = { level, sinceNew, message: stallMessage(level, sinceNew), stop: level === 3, repeating: repeating(), ...(planMsg ? { planMessage: planMsg } : {}) };
        opts.onEscalate?.(c);
        return c;
      }
      return { level, sinceNew, stop: level === 3, repeating: repeating(), ...(planMsg ? { planMessage: planMsg } : {}) };
    },
  };
}

/**
 * prepareStep 里用：检查进展；第一次卡住时如果最近有界面截图，请一个独立观察者看图（inspect 由调用方提供），
 * 把看图结果拼进提醒。messages 是本步原始消息，pruned 是裁剪后的；返回可以直接并进 prepareStep 的结果。
 */
export async function stallStep<M>(
  guard: ReturnType<typeof createProgressGuard>,
  steps: Array<{ content?: any[] }>,
  messages: M[],
  pruned: M[],
  opts: {
    inspect?: (img: ScreenImage) => Promise<string | null>;
    /** 把「计划太久没推进」的提醒发给 Bot。默认关：效果没测量过之前只记录（影子模式） */
    planNudge?: boolean;
  } = {},
) {
  const stall = guard.check(steps);
  let message = stall.message;
  if (message && stall.level === 1 && opts.inspect) {
    const img = latestScreenImage(steps);
    const seen = img ? await opts.inspect(img) : null;
    guard.noteInspection(!!seen);
    if (seen) message = withInspection(message, seen);
  }
  if (stall.planMessage && opts.planNudge) message = message ? `${message}\n\n${stall.planMessage}` : stall.planMessage;
  const next = message ? [...pruned, { role: 'user', content: message } as M] : pruned;
  return {
    stall,
    ...(stall.stop ? { toolChoice: 'none' as const } : {}),
    ...(next !== messages ? { messages: next } : {}),
  };
}

// ---------------- 辅助信号：计划多久没推进 ----------------

/**
 * 计划里一项做了这么多次工具调用还没推进，就记一次（影子模式：默认只记审计，不发给 Bot）。
 * 阈值用 evals/replay-progress.ts 在真实记录上校准（2026-11-30：两次推进之间中位数 13 次、P90 58 次；
 * 超过的多是计划写得太粗的正常大活，所以只提醒拆细，不升级、不叫停）。
 */
export const PLAN_STALL_CALLS = 80;

export function planMessage(title: string | null, calls: number): string {
  return `【系统提示 · 计划进度】计划里${title ? `「${title}」` : '当前这一项'}已经做了 ${calls} 次工具调用，还没有推进。\n- 如果在正常推进：把这一项拆成几个更小的步骤，用 update_plan 更新计划，做完一步标一步。\n- 如果一直在试同一件事没有结果：换一种做法，或者停下来向用户说明卡在哪里。`;
}

interface PlanState {
  completed: number;
  current: string | null;
  done: boolean;
}

function planOf(input: any): PlanState | null {
  const items = Array.isArray(input?.items) ? input.items : null;
  if (!items?.length) return null;
  const completed = items.filter((i: any) => i?.status === 'completed').length;
  const current = items.find((i: any) => i?.status === 'in_progress')?.title ?? null;
  return { completed, current, done: completed === items.length };
}

/**
 * 计划推进 = 完成的项变多，或者换到了另一项。
 * 跟踪「上次推进之后又做了多少次工具调用」（update_plan 本身不算）。计划全部完成后不再计数。
 */
export function createPlanTracker() {
  let plan: PlanState | null = null;
  let sinceAdvance = 0;
  return {
    /** 喂一次工具调用；返回这次是否让计划推进了（推进时 gap 是推进之前积累的调用数） */
    push(e: ToolEvent): { advanced: boolean; gap: number } {
      if (e.toolName === 'update_plan') {
        const next = planOf(e.input);
        if (!next) return { advanced: false, gap: 0 };
        const advanced = !plan || next.completed > plan.completed || next.current !== plan.current;
        plan = next;
        if (!advanced) return { advanced: false, gap: 0 };
        const gap = sinceAdvance;
        sinceAdvance = 0;
        return { advanced: true, gap };
      }
      if (plan && !plan.done) sinceAdvance++;
      return { advanced: false, gap: 0 };
    },
    get sinceAdvance() {
      return plan && !plan.done ? sinceAdvance : 0;
    },
    get current() {
      return plan?.current ?? null;
    },
  };
}

/** 一段运行里每次计划推进之间的工具调用数（最后一段没推进完的也算） */
export function planGapsOf(events: ToolEvent[]): number[] {
  const t = createPlanTracker();
  const gaps: number[] = [];
  let seenPlan = false;
  for (const e of events) {
    const r = t.push(e);
    if (e.toolName === 'update_plan') {
      if (r.advanced && seenPlan) gaps.push(r.gap);
      seenPlan = true;
    }
  }
  if (t.sinceAdvance > 0) gaps.push(t.sinceAdvance);
  return gaps;
}
