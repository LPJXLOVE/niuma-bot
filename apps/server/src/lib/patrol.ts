/**
 * 巡视：定时任务打开「巡视」后，那次运行只看不改。
 *
 * - 只读由系统强制，不靠提示词：智能模式本来要问用户的操作（提交、发送、删除、付款、连接器写入……）直接拒绝，
 *   不弹审批、不打扰；用户的「始终允许」、允许规则、任务授权在巡视里都不算数（见 guard.ts、approval.ts）；
 *   本机 Agent（Claude Code / Codex）以只读模式启动（见 external.ts）。
 * - Bot 用 report_findings 把发现的问题写成建议：每条写清楚问题、依据、建议怎么做。
 * - 运行结束：有新发现就发一条汇总通知（IM 里每条带「去做」按钮）；没有发现什么都不发。
 * - 用户点「去做」：新开一个对话、按平常的流程执行（该问的照样问，批量修改走改动单）。
 */
import { createHash } from 'node:crypto';
import { tool } from 'ai';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import type { RunContext } from '../agent/approval.js';
import { newId } from './id.js';

export const PATROL_TOOL = 'report_findings';
export const MAX_FINDINGS = 20;
/** 汇总通知里带「去做」按钮的条数（IM 卡片放不下太多按钮） */
export const MAX_FINDING_BUTTONS = 5;
/** 忽略过的同一件事多久之内不再报 */
const DISMISS_QUIET_MS = 7 * 86_400_000;
/** 点过「去做」的同一件事多久之内不再报（给执行留出时间） */
const ACCEPT_QUIET_MS = 86_400_000;

type Suggestion = typeof schema.suggestions.$inferSelect;
interface Actor { type: string; id?: string | null; name?: string }

/** 这次运行是不是巡视（按运行所属的定时任务判断；运行开始后改开关不影响正在跑的这次） */
const cache = new Map<string, boolean>();
export async function isPatrolRun(runId: string): Promise<boolean> {
  const hit = cache.get(runId);
  if (hit !== undefined) return hit;
  const [row] = await db
    .select({ patrol: schema.routines.patrol })
    .from(schema.runs)
    .innerJoin(schema.routines, eq(schema.routines.id, schema.runs.routineId))
    .where(eq(schema.runs.id, runId));
  const v = !!row?.patrol;
  if (cache.size > 5000) cache.clear();
  cache.set(runId, v);
  return v;
}

/** 巡视时按「智能」模式判断，且不认用户放宽过的规则：只读的边界不能被「始终允许」打开 */
export function patrolBot<T extends { approvalMode: string; alwaysAllow: string[]; approvalRules?: unknown; allowInstructions?: unknown }>(bot: T): T {
  return { ...bot, approvalMode: 'smart', alwaysAllow: [], approvalRules: [], allowInstructions: '' };
}

export const patrolRefusal = (reason: string) => ({
  denied: true,
  message: `巡视只读：这一步没有执行（${reason}）。巡视时不能改任何东西，也不会去问用户。如果这件事值得做，把它写进 ${PATROL_TOOL} 的建议里，由用户决定要不要做。`,
});

/** 交给巡视运行的说明（接在定时任务说明后面） */
export const PATROL_INSTRUCTION =
  '【这是一次巡视：只看不改】\n' +
  '- 只读：可以打开页面、翻页、搜索、查看数据；提交、发送、修改、删除、付款这类操作会被系统直接拒绝，不要尝试，也不要去问用户。\n' +
  `- 发现需要处理的问题，用 ${PATROL_TOOL} 写成建议：每条写清楚是什么问题、依据（看到的数据、链接、截图路径）、建议怎么做。用户点「去做」后，「建议怎么做」会原样交给你执行，所以要写得具体、能直接照着做。\n` +
  '- 同一类问题合并成一条（例如「3 条差评没回复」），不要一条一条报。\n' +
  '- 没发现需要处理的就不用调用，简短说一句「一切正常」即可。';

const signatureOf = (routineId: string, key: string) => createHash('sha1').update(`${routineId}\n${key.trim().toLowerCase().replace(/\s+/g, ' ')}`).digest('hex').slice(0, 32);

export function patrolTools(ctx: RunContext) {
  return {
    [PATROL_TOOL]: tool({
      description:
        '巡视时报告发现的问题，写成给用户的建议（只在巡视里可用）。用户会在收件箱和通知里看到，点「去做」后才会真正执行。' +
        '同一件事下次巡视还在的话，用同一个 key 报，不会重复打扰用户。',
      inputSchema: z.object({
        findings: z
          .array(z.object({
            title: z.string().min(1).max(80).describe('一句话说清问题，例如「3 条差评超过 24 小时没回复」'),
            detail: z.string().max(600).optional().describe('依据：看到的数据、链接、截图路径'),
            action: z.string().min(1).max(800).describe('建议怎么做：用户点「去做」后原样交给你执行，要具体'),
            key: z.string().max(120).optional().describe('这件事的稳定标识（例如订单号、评价编号），用来去重；不写就按标题去重'),
          }))
          .min(1)
          .max(MAX_FINDINGS),
      }),
      execute: async ({ findings }) => {
        const [run] = await db.select({ routineId: schema.runs.routineId }).from(schema.runs).where(eq(schema.runs.id, ctx.runId));
        if (!run?.routineId || !(await isPatrolRun(ctx.runId))) return { error: '只有巡视任务里能报告发现' };
        const [routine] = await db.select({ name: schema.routines.name }).from(schema.routines).where(eq(schema.routines.id, run.routineId));
        const recorded: string[] = [];
        const skipped: string[] = [];
        for (const f of findings) {
          const signature = signatureOf(run.routineId, f.key || f.title);
          const recent = await db
            .select({ status: schema.suggestions.status, decidedAt: schema.suggestions.decidedAt })
            .from(schema.suggestions)
            .where(and(eq(schema.suggestions.botId, ctx.bot.id), eq(schema.suggestions.signature, signature)))
            .orderBy(desc(schema.suggestions.createdAt))
            .limit(1);
          const last = recent[0];
          const quiet = last && (
            last.status === 'pending' ||
            (last.status === 'dismissed' && Date.now() - (last.decidedAt?.getTime() ?? 0) < DISMISS_QUIET_MS) ||
            (last.status === 'accepted' && Date.now() - (last.decidedAt?.getTime() ?? 0) < ACCEPT_QUIET_MS)
          );
          if (quiet) { skipped.push(f.title); continue; }
          await db.insert(schema.suggestions).values({
            id: newId('sug'),
            teamId: ctx.bot.teamId,
            botId: ctx.bot.id,
            kind: 'patrol',
            title: f.title.slice(0, 100),
            reason: (f.detail ?? '').slice(0, 600),
            payload: { action: f.action, routineId: run.routineId, routineName: routine?.name ?? '', runId: ctx.runId, conversationId: ctx.conversationId },
            signature,
          });
          recorded.push(f.title);
        }
        return {
          recorded: recorded.length,
          ...(skipped.length ? { alreadyReported: skipped, note: '这些之前已经报过（还在等用户处理，或者用户刚处理过），没有重复提醒' } : {}),
          message: recorded.length ? '已记下，巡视结束后会汇总通知用户。' : '都已经报过了，不会重复打扰用户。',
        };
      },
    }),
  };
}

/** 这次巡视新记下的发现 */
export async function findingsOfRun(runId: string) {
  return db
    .select()
    .from(schema.suggestions)
    .where(and(eq(schema.suggestions.kind, 'patrol'), sql`${schema.suggestions.payload}->>'runId' = ${runId}`))
    .orderBy(schema.suggestions.createdAt);
}

/** 巡视结束：有新发现就汇总通知一次，没有什么都不发 */
export async function notifyPatrolFindings(botId: string, runId: string, conversationId: string) {
  const rows = await findingsOfRun(runId);
  if (!rows.length) return 0;
  const name = rows[0].payload.routineName || '巡视';
  const body = rows.map((r, i) => `${i + 1}. ${r.title}${r.reason ? `\n   ${r.reason.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`).join('\n');
  const { notify } = await import('./notify.js');
  await notify({
    botId,
    conversationId,
    runId,
    kind: 'suggestion',
    title: `巡视「${name}」发现 ${rows.length} 件事`,
    body: `${body}\n\n点「去做」才会开始处理；也可以在收件箱里逐条查看或忽略。`,
    findings: rows.slice(0, MAX_FINDING_BUTTONS).map((r) => ({ id: r.id, title: r.title })),
  });
  return rows.length;
}

/** 给模型的执行说明（用户点了「去做」） */
export const findingInstruction = (s: Pick<Suggestion, 'title' | 'reason' | 'payload'>) =>
  `【巡视建议：去做】${s.title}\n` +
  (s.reason ? `依据：${s.reason}\n` : '') +
  `要做的事：${s.payload.action}\n\n` +
  '这是巡视时发现的问题，用户点了「去做」。先确认情况还在（可能已经有人处理了），再按平常的流程做：该问用户的照样问，批量修改先用 propose_changes 提改动单。';

/**
 * 用户点「去做」：新开一个对话执行。网页、IM 按钮都走这里。
 * 并发点两次只会开一个任务（按状态原子地改成 accepted）
 */
export async function acceptFinding(s: Suggestion, actor: Actor) {
  if (s.kind !== 'patrol') throw Object.assign(new Error('不是巡视建议'), { statusCode: 400 });
  const [claimed] = await db
    .update(schema.suggestions)
    .set({ status: 'accepted', decidedAt: new Date() })
    .where(and(eq(schema.suggestions.id, s.id), eq(schema.suggestions.status, 'pending')))
    .returning({ id: schema.suggestions.id });
  if (!claimed) throw Object.assign(new Error('这条建议已经处理过了'), { statusCode: 409 });
  const { startRun } = await import('../queue/index.js');
  try {
    const r = await startRun({ botId: s.botId, conversationId: null, text: findingInstruction(s), trigger: 'user', authorUserId: actor.type === 'user' ? actor.id ?? null : null, title: `💡 ${s.title}`.slice(0, 40) });
    await db.update(schema.suggestions).set({ payload: { ...s.payload, acceptedRunId: r.runId, acceptedConversationId: r.conversationId } }).where(eq(schema.suggestions.id, s.id));
    return { runId: r.runId, conversationId: r.conversationId };
  } catch (e) {
    // 没开成：退回待处理，用户可以再点
    await db.update(schema.suggestions).set({ status: 'pending', decidedAt: null }).where(eq(schema.suggestions.id, s.id));
    throw e;
  }
}

/** IM 按钮：按团队找到建议再执行（返回给用户看的一句话） */
export async function acceptFindingFromIm(teamId: string, id: string, actor: Actor): Promise<string> {
  const [s] = await db.select().from(schema.suggestions).where(and(eq(schema.suggestions.id, id), eq(schema.suggestions.teamId, teamId)));
  if (!s || s.kind !== 'patrol') return '建议不存在';
  if (s.status !== 'pending') return '这条建议已经处理过了';
  try {
    await acceptFinding(s, actor);
    return `已开始处理：${s.title}`;
  } catch (e: any) {
    if (e?.statusCode) return e.message;
    throw e;
  }
}
