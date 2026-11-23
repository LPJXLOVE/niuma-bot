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
