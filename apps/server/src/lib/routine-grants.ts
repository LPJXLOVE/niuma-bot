/**
 * 定时任务的常驻授权。
 *
 * 任务级授权（task-grants.ts）按对话存、24 小时有效，适合人在场的一次任务。
 * 定时任务、Webhook 这类没人在场的运行，遇到要问的操作只能等审批卡片过期。
 * 这里让用户事先给「这个定时任务」批准一份范围，每次运行都生效，规则和任务级授权完全一样：
 * 不可逆的操作不在范围内、读过外部内容后照样自动复查、用户写的禁止规则优先。
 *
 * 安全约束：
 * - 只能由团队管理员通过专门的接口设置；Bot 的 create_routine / update_routine 碰不到这一列
 * - 改了任务说明或触发方式就清空（防止把一份已批准的授权挪去做别的事），见 routines.ts 的 updateRoutine
 */
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { conversationGrants, normalizeGrants, type TaskGrant } from './task-grants.js';

type Routine = typeof schema.routines.$inferSelect;

/** 申请的授权整理成可存的样子；有不合格的整个拒绝，不悄悄丢掉（用户要知道哪些没批） */
export function parseGrantsInput(list: unknown): TaskGrant[] {
  if (!Array.isArray(list)) throw Object.assign(new Error('grants 必须是数组'), { statusCode: 400 });
  const { ok, bad } = normalizeGrants(list);
  if (bad.length || ok.length !== list.length) throw Object.assign(new Error(`这些授权范围不合格（太宽或写法不对）：${bad.join('、') || '有重复或无法识别的项'}`), { statusCode: 400 });
  return ok;
}

export async function setRoutineGrants(r: Routine, list: unknown): Promise<TaskGrant[]> {
  const grants = parseGrantsInput(list);
  await db.update(schema.routines).set({ grants: grants.length ? grants : null }).where(eq(schema.routines.id, r.id));
  return grants;
}

/** 这次运行能用的授权：对话里批准的 + 它所属定时任务的常驻授权 */
export async function effectiveGrants(runId: string, conversationId: string): Promise<TaskGrant[]> {
  const merged = [...(await conversationGrants(conversationId))];
  const [run] = await db.select({ routineId: schema.runs.routineId }).from(schema.runs).where(eq(schema.runs.id, runId));
  if (!run?.routineId) return merged;
  const [r] = await db.select({ grants: schema.routines.grants }).from(schema.routines).where(eq(schema.routines.id, run.routineId));
  for (const g of r?.grants ?? []) if (!merged.some((m) => m.kind === g.kind && m.where === g.where)) merged.push(g);
  return merged;
}

/** 运行所属的定时任务（不是定时任务触发的返回 null） */
export async function routineOfRun(runId: string): Promise<Routine | null> {
  const [run] = await db.select({ routineId: schema.runs.routineId }).from(schema.runs).where(eq(schema.runs.id, runId));
  if (!run?.routineId) return null;
  const [r] = await db.select().from(schema.routines).where(eq(schema.routines.id, run.routineId));
  return r ?? null;
}

/**
 * 审批卡片上的「以后这个定时任务都允许」：把这一步所在的网站加进定时任务的常驻授权。
 * 只认网站操作（范围按网站算，不能把整个工具放开）；网址认不出或范围太宽（公共后缀）就报错，不悄悄放宽。
 */
export async function addRoutineSiteGrant(r: Routine, url: string): Promise<TaskGrant> {
  let host = '';
  try { host = new URL(url).hostname; } catch { /* 下面报错 */ }
  const { ok } = normalizeGrants([{ kind: 'site_actions', where: host }]);
  if (!ok.length) throw Object.assign(new Error(`认不出这一步所在的网站（${url || '没有网址'}），不能按网站放行；请在定时任务设置里手动添加`), { statusCode: 400 });
  const grant = ok[0];
  const existing = r.grants ?? [];
  if (!existing.some((g) => g.kind === grant.kind && g.where === grant.where)) await setRoutineGrants(r, [...existing, grant]);
  return grant;
}

/**
 * 网页连续操作（browser_run）里要确认的一步：在不在这次运行能用的授权范围里。
 * 和逐步操作走同一套规则（见 guard.ts 的任务级授权）：
 * - 只看普通授权（改动单的授权要对照清单复查，这里不处理，照旧问）
 * - 读过外部内容的这一轮：让自动审核确认这一步是用户本人要的事
 * - 用户写的禁止规则优先
 * 在范围里返回放行理由，否则返回 null（照旧问用户）。
 */
export async function siteStepCoveredByGrant(ctx: { runId: string; conversationId: string; bot: any }, url: string, input: Record<string, unknown>): Promise<string | null> {
  const { grantFor, describeGrant } = await import('./task-grants.js');
  const grants = (await effectiveGrants(ctx.runId, ctx.conversationId)).filter((g) => !g.changeSetId);
  const g = grantFor(grants, 'browser_click', input, url);
  if (!g) return null;
  const { cleanInstructions, classifyAction } = await import('./rule-classifier.js');
  if (cleanInstructions(ctx.bot.blockInstructions).length) {
    const cls = await classifyAction({ bot: ctx.bot, runId: ctx.runId, conversationId: ctx.conversationId, tool: 'browser_run_confirm', input, baseline: 'allow', baselineReason: describeGrant(g), blockOnly: true }).catch(() => null);
    if (!cls || cls.decision === 'block') return null;
  }
  const { autoReview, taintedBy } = await import('./auto-review.js');
  const source = await taintedBy(ctx.runId);
  if (source) {
    const review = await autoReview({ bot: ctx.bot, runId: ctx.runId, conversationId: ctx.conversationId, tool: 'browser_run_confirm', input, source });
    if (review.action !== 'allow') return null;
  }
  return `在你批准的范围内（${describeGrant(g)}）${source ? '；自动审核通过' : ''}`;
}
