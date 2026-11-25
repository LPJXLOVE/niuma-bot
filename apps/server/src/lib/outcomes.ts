import { and, desc, eq, inArray, notInArray } from 'drizzle-orm';
import { db, schema } from '../db/index.js';

/** 上一次运行结束后多久内的跟进消息，才可能算对它的纠正 */
export const REWORK_WINDOW_MS = 30 * 60 * 1000;

/** 纠正 / 返工式的措辞：这是按文字判断的，会有误判，所以单独记成 correction，和确定的 regenerate 分开统计 */
const CORRECTION = /不对|不是这个|不是我要|不满意|不行|有问题|有误|错了|搞错|重做|重新(做|来|写|生成|改)|再(改|写|来|试)|改一下|改成|换一[个种版]|没做到|漏了|少了|还是不|并没有|没有按/;
const CORRECTION_EN = /\b(wrong|incorrect|redo|try again|not what i|that's not|doesn't work|didn't work|fix (it|this)|you missed)\b/i;

export function looksLikeCorrection(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 600) return false;
  return CORRECTION.test(t) || CORRECTION_EN.test(t);
}

/** 对话里最近一次已经结束的、由 Bot 干活的运行（不含后台复盘和云电脑子任务） */
async function previousRun(conversationId: string, reader: Pick<typeof db, 'select'> = db) {
  const [prev] = await reader
    .select({ id: schema.runs.id, finishedAt: schema.runs.finishedAt, status: schema.runs.status })
    .from(schema.runs)
    .where(and(eq(schema.runs.conversationId, conversationId), notInArray(schema.runs.trigger, ['reflect', 'cloud']), inArray(schema.runs.status, ['succeeded', 'failed', 'cancelled'])))
    .orderBy(desc(schema.runs.createdAt))
    .limit(1);
  return prev ?? null;
}

/**
 * 判断新建的这次用户运行是不是返工。
 * - regenerate：用户点了「重新生成」，一定是返工
 * - correction：上一次运行刚结束，用户马上发来纠正式的消息
 */
export async function detectRework(
  opts: { conversationId: string; trigger: string; text: string; regenerate?: boolean },
  reader: Pick<typeof db, 'select'> = db,
): Promise<{ reworkOfRunId: string; reworkKind: 'regenerate' | 'correction' } | null> {
  if (opts.trigger !== 'user') return null;
  const prev = await previousRun(opts.conversationId, reader);
  if (!prev) return null;
  if (opts.regenerate) return { reworkOfRunId: prev.id, reworkKind: 'regenerate' };
  if (prev.status !== 'succeeded' || !prev.finishedAt) return null;
  if (Date.now() - prev.finishedAt.getTime() > REWORK_WINDOW_MS) return null;
  return looksLikeCorrection(opts.text) ? { reworkOfRunId: prev.id, reworkKind: 'correction' } : null;
}

/** 记录用户给出的明确结果信号（👍/👎、看板任务完成 / 被重新打开） */
export async function recordOutcome(runId: string | null | undefined, outcome: 'achieved' | 'partial' | 'failed', source: 'feedback' | 'board') {
  if (!runId) return;
  await db.update(schema.runs).set({ outcome, outcomeSource: source, outcomeAt: new Date() }).where(eq(schema.runs.id, runId));
}

/** 用户撤销评价时清掉对应的结果信号（只清来自评价的，看板的保留） */
export async function clearFeedbackOutcome(runId: string | null | undefined) {
  if (!runId) return;
  await db.update(schema.runs).set({ outcome: null, outcomeSource: null, outcomeAt: null }).where(and(eq(schema.runs.id, runId), eq(schema.runs.outcomeSource, 'feedback')));
}

/** 看板任务 → 负责它的运行（并行分派时记录在 fanouts 里） */
export async function runsOfBoardTasks(conversationId: string): Promise<Map<string, string>> {
  const rows = await db.select({ tasks: schema.fanouts.tasks }).from(schema.fanouts).where(eq(schema.fanouts.conversationId, conversationId));
  const m = new Map<string, string>();
  for (const f of rows) for (const t of f.tasks ?? []) if (t.boardTaskId && t.runId) m.set(t.boardTaskId, t.runId);
  return m;
}
