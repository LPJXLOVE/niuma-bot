/**
 * 改动单：批量修改业务数据（改价、改库存、改状态、批量回复……）前，Bot 把要改的逐条列出来（对象、字段、改前 → 改后），
 * 用户审一次，可以去掉个别条目；批准后按单执行，逐条回报结果；做完的条目能按改前的值一键生成回滚单。
 *
 * 哪些是系统强制的：
 * - 作用范围（只能在这个网站 / 连接器上操作，借用任务授权，见 task-grants.ts）；删除、付款这类不可逆的照样问
 * - 单子执行完（或被拒、过期）之后授权就不再生效
 * - 范围里的每一步都交给审核模型，对照批准的清单判断「这一步是不是在执行单子里的某一条」，不是就改成问用户
 *   （网页上的一次点击对应哪一条，系统认不出来，只能这样复查；执行回执逐条对账兜底）
 */
import { createHash } from 'node:crypto';
import { generateText } from 'ai';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import type { ChangeItem, ChangeScope } from '../db/schema.js';
import { newId } from './id.js';
import { redis } from './redis.js';
import { parseReview } from './auto-review-rules.js';
import { normalizeGrants } from './task-grants.js';
import { usageRecorder } from './usage.js';

export type ChangeSet = typeof schema.changeSets.$inferSelect;
export const CHANGE_SET_TOOL = 'propose_changes';
export const MAX_CHANGE_ITEMS = 200;
const PREVIEW_ROWS = 10;

const clip = (s: unknown, n: number) => String(s ?? '').trim().slice(0, n);

/** 整理作用范围：只认网站（域名）和连接器（名字），太宽的不收 */
export function normalizeScope(scope: { kind?: unknown; where?: unknown } | undefined): ChangeScope | null {
  const kind = scope?.kind;
  if (kind !== 'site_actions' && kind !== 'connector_write') return null;
  const { ok } = normalizeGrants([{ kind, where: scope?.where }]);
  return ok[0] ? { kind, where: ok[0].where } : null;
}

/** 整理条目：编号 c1、c2…；对象和改后不能为空 */
export function normalizeItems(list: unknown): ChangeItem[] {
  const out: ChangeItem[] = [];
  for (const raw of Array.isArray(list) ? list.slice(0, MAX_CHANGE_ITEMS) : []) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const target = clip(r.target, 200);
    const after = clip(r.after, 500);
    if (!target || !after) continue;
    const note = clip(r.note, 300);
    out.push({ id: `c${out.length + 1}`, target, field: clip(r.field, 100), before: clip(r.before, 500), after, ...(note ? { note } : {}), selected: true });
  }
  return out;
}

const scopeText = (s: ChangeScope) => (s.kind === 'site_actions' ? `在网站 ${s.where} 上` : `通过连接器 ${s.where}`);
const itemLine = (i: ChangeItem) => `${i.target}${i.field ? ` · ${i.field}` : ''}：${i.before || '（空）'} → ${i.after}`;

/** 审批卡片和聊天渠道里显示的说明：范围、条数、前几条 */
export function describeChangeSet(cs: Pick<ChangeSet, 'title' | 'scope' | 'items' | 'rollbackOf'>): string {
  const rows = cs.items.slice(0, PREVIEW_ROWS).map((i) => `• ${itemLine(i)}`);
  const more = cs.items.length > PREVIEW_ROWS ? `\n…还有 ${cs.items.length - PREVIEW_ROWS} 条，在网页里可以逐条查看和取消勾选` : '';
  return `${cs.rollbackOf ? '回滚单' : '改动单'}「${cs.title}」：${scopeText(cs.scope)}改 ${cs.items.length} 条（批准后，本来要逐条问你的步骤改成对照清单复查：清单里的直接做，清单外的照样问；删除、付款照样问）\n${rows.join('\n')}${more}`;
}

export async function createChangeSet(opts: { teamId: string; botId: string; conversationId: string; runId: string; title: string; scope: ChangeScope; items: ChangeItem[]; status?: 'pending' | 'approved'; rollbackOf?: string; decidedBy?: string }): Promise<ChangeSet> {
  const [row] = await db
    .insert(schema.changeSets)
    .values({
      id: newId('cs'),
      teamId: opts.teamId,
      botId: opts.botId,
      conversationId: opts.conversationId,
      runId: opts.runId,
      title: clip(opts.title, 120) || '改动单',
      scope: opts.scope,
      items: opts.items,
      status: opts.status ?? 'pending',
      rollbackOf: opts.rollbackOf ?? null,
      decidedBy: opts.decidedBy ?? null,
      decidedAt: opts.status === 'approved' ? new Date() : null,
    })
    .returning();
  return row;
}

export async function getChangeSet(id: string, teamId?: string): Promise<ChangeSet | null> {
  const [row] = await db.select().from(schema.changeSets).where(teamId ? and(eq(schema.changeSets.id, id), eq(schema.changeSets.teamId, teamId)) : eq(schema.changeSets.id, id));
  return row ?? null;
}

/**
 * 审批结果写回改动单。selected 不传就是全部；传了只能是单子里有的编号，批准时至少一条。
 * 在审批结果送回 Bot 之前调用（见 approvals.ts 的 decideApproval）
 */
export async function applyDecision(changeSetId: string, decision: 'approve' | 'deny', actorId: string | null, selected?: string[]) {
  const cs = await getChangeSet(changeSetId);
  if (!cs) throw Object.assign(new Error('改动单不存在'), { statusCode: 404 });
  if (cs.status !== 'pending') throw Object.assign(new Error('这张改动单已经处理过了'), { statusCode: 409 });
  let items = cs.items;
  if (decision === 'approve' && selected) {
    const want = new Set(selected);
    if (![...want].every((id) => items.some((i) => i.id === id))) throw Object.assign(new Error('勾选的条目不在这张改动单里'), { statusCode: 400 });
    if (!want.size) throw Object.assign(new Error('至少勾选一条；都不想改请点拒绝'), { statusCode: 400 });
    items = items.map((i) => ({ ...i, selected: want.has(i.id) }));
  }
  await db
    .update(schema.changeSets)
    .set({ items, status: decision === 'approve' ? 'approved' : 'denied', decidedBy: actorId, decidedAt: new Date() })
    .where(and(eq(schema.changeSets.id, cs.id), eq(schema.changeSets.status, 'pending')));
}

export async function markExpired(changeSetId: string) {
  await db.update(schema.changeSets).set({ status: 'expired', decidedAt: new Date() }).where(and(eq(schema.changeSets.id, changeSetId), eq(schema.changeSets.status, 'pending')));
}

/** Bot 回报执行结果；选中的条目都有结果了就标记完成（之后范围授权不再生效） */
export async function reportResults(cs: ChangeSet, results: { id: string; status: 'done' | 'failed' | 'skipped'; error?: string }[]) {
  const byId = new Map(results.map((r) => [r.id, r]));
  const unknown = results.filter((r) => !cs.items.some((i) => i.id === r.id && i.selected)).map((r) => r.id);
  const items = cs.items.map((i) => {
    const r = i.selected ? byId.get(i.id) : undefined;
    if (!r) return i;
    const error = r.status === 'done' ? undefined : clip(r.error, 300) || undefined;
    return { ...i, result: r.status, ...(error ? { error } : { error: undefined }) };
  });
  const remaining = items.filter((i) => i.selected && !i.result).map((i) => i.id);
  const status = remaining.length ? cs.status : 'done';
  await db.update(schema.changeSets).set({ items, status }).where(eq(schema.changeSets.id, cs.id));
  const count = (s: string) => items.filter((i) => i.result === s).length;
  return { done: count('done'), failed: count('failed'), skipped: count('skipped'), remaining, unknown, status };
}

/** 回滚单的条目：做成功了的那些，按改前的值改回去 */
export function rollbackItems(cs: ChangeSet): ChangeItem[] {
  return cs.items
    .filter((i) => i.selected && i.result === 'done')
    .map((i, n) => ({ id: `c${n + 1}`, target: i.target, field: i.field, before: i.after, after: i.before, note: `回滚 ${cs.id} 的 ${i.id}`, selected: true }));
}

/** 给 Bot 的执行说明（回滚单启动运行时作为用户消息） */
export function rollbackInstruction(rb: ChangeSet, original: ChangeSet): string {
  return [
    `【回滚单 ${rb.id}】我已经批准把改动单「${original.title}」里做成功的 ${rb.items.length} 条改回原来的值（${scopeText(rb.scope)}）。`,
    `请逐条执行，每改完一条（或一批）调用 report_changes（changeSetId=${rb.id}）回报结果；只改下面这些：`,
    ...rb.items.map((i) => `- ${i.id} ${i.target}${i.field ? ` · ${i.field}` : ''}：现在是 ${i.before || '（空）'}，改回 ${i.after}`),
  ].join('\n');
}

// ---------------- 执行时对照清单复查 ----------------

export const CHANGE_REVIEW_PROMPT = `【改动单复查】用户审过并批准了一张改动单，助理正在按单执行。你会看到批准的条目、用户去掉的条目，以及助理接下来要执行的一步操作。判断：这一步是不是在执行批准的某一条（包括为它所必需的步骤，比如打开那件商品的编辑页、在输入框里填改后的值、点保存）？

- 是在执行批准的某一条，或者是为它必需的步骤 → allow
- 在改用户去掉的条目、单子里没有的对象，或者把值改成了和单子不一样的 → ask
- 和这张单子无关（比如发消息、改别的设置）、或者拿不准 → ask

只输出一行 JSON：{"verdict":"allow"|"ask","reason":"一句中文，说明对应哪一条或为什么不行"}`;

type Bot = typeof schema.bots.$inferSelect;

export async function reviewAgainstChangeSet(opts: { bot: Bot; runId: string; conversationId: string; cs: ChangeSet; tool: string; input: unknown; label?: string; page?: string }): Promise<{ action: 'allow' | 'ask'; reason: string }> {
  const action = JSON.stringify({ tool: opts.tool, input: opts.input, ...(opts.label ? { 点击的元素: opts.label } : {}), ...(opts.page ? { 当前页面: opts.page } : {}) }).slice(0, 3000);
  const cacheKey = `csr:${opts.runId}:${opts.cs.id}:${createHash('sha256').update(action).digest('hex').slice(0, 24)}`;
  const cached = await redis.get(cacheKey).catch(() => null);
  if (cached) return JSON.parse(cached);
  const { reflectionModel } = await import('./reflect.js');
  const m = await reflectionModel(opts.bot).catch(() => null);
  if (!m) return { action: 'ask', reason: '没有可用于对照改动单的模型' };
  const approved = opts.cs.items.filter((i) => i.selected && i.result !== 'done');
  const excluded = opts.cs.items.filter((i) => !i.selected);
  const prompt = [
    `# 改动单「${opts.cs.title}」（${scopeText(opts.cs.scope)}）`,
    `## 批准、还没做完的条目\n${approved.map((i) => `- ${i.id} ${itemLine(i)}`).join('\n') || '（没有）'}`,
    excluded.length ? `## 用户去掉的条目（不能改）\n${excluded.map((i) => `- ${i.id} ${itemLine(i)}`).join('\n')}` : '',
    `# 接下来要执行的操作\n${action}`,
  ].filter(Boolean).join('\n\n');
  let result: { action: 'allow' | 'ask'; reason: string };
  try {
    const r = await generateText({ onLanguageModelCallEnd: usageRecorder({ botId: opts.bot.id, conversationId: opts.conversationId, parentRunId: opts.runId, kind: 'auto-review' }), model: m.model, system: CHANGE_REVIEW_PROMPT, prompt, temperature: 0, maxRetries: 1, abortSignal: AbortSignal.timeout(30_000) });
    const parsed = parseReview(r.text);
    result = parsed ? { action: parsed.action, reason: parsed.reason || (parsed.action === 'allow' ? '' : '和改动单对不上') } : { action: 'ask', reason: '对照改动单没有得出明确结论' };
  } catch (e: any) {
    result = { action: 'ask', reason: `对照改动单没有完成（${String(e?.message ?? e).slice(0, 80)}）` };
  }
  await redis.set(cacheKey, JSON.stringify(result), 'EX', 3600).catch(() => {});
  return result;
}
