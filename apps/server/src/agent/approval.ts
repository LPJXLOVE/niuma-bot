import { and, eq } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { approvalChannel, publish } from '../lib/events.js';
import { newId } from '../lib/id.js';
import { createRedis } from '../lib/redis.js';
import { markWaiting } from '../lib/slots.js';
import { notify, publishTeam } from '../lib/notify.js';
import { toolTitle } from './tool-names.js';

export interface RunContext {
  runId: string;
  conversationId: string;
  bot: typeof schema.bots.$inferSelect;
  userId: string;
  /** Personal memory identity; userId above is the sandbox/team namespace. */
  memoryOwnerUserId?: string | null;
  delegationDepth?: number;
  /** 这次运行是怎么触发的（exchange：在回答别的 Bot 的问题，不能再去问别人或派活） */
  trigger?: string;
  abortSignal?: AbortSignal;
  /** 立即中止本次运行 */
  abort?: () => void;
  /** 模型接口能在工具结果里接收图片（截图、视觉快照）；不能时只给文字，避免图片被当成一大串文字发过去 */
  imagesInToolResults?: boolean;
  /** 巡视（只读，见 lib/patrol.ts） */
  patrol?: boolean;
  /** 浏览器标签页隔离标识（临时子任务使用 `${bot.id}:sub:${subId}`，避免并发子任务互相抢页） */
  browserOwner?: string;
  /** 开始 / 结束等用户审批（临时子任务用它把等待时间从自己的执行时限里扣掉） */
  onApprovalWait?: (waiting: boolean) => void;
  /** 审批卡片上说明是谁发起的（临时子任务填「子任务（档位）：目标」，并行时用户分得清在批准哪一个） */
  approvalLabel?: string;
}

export { decide } from '../lib/policy.js';

/**
 * 发起审批并阻塞等待结果。
 * 结果由 API 写入 Redis（approval:<id> 列表），worker 用 BLPOP 等待，超时视为过期。
 */
export async function requestApproval(ctx: RunContext, toolName: string, input: unknown, reason?: string, proposal?: { rule: string; replaces?: string }): Promise<'approved' | 'denied' | 'expired'> {
  return (await requestApprovalWithNote(ctx, toolName, input, reason, proposal)).status;
}

/** 同 requestApproval，另外带回用户拒绝时写的「改成…」（没写就是 undefined） */
export async function requestApprovalWithNote(ctx: RunContext, toolName: string, input: unknown, reason?: string, proposal?: { rule: string; replaces?: string }): Promise<{ status: 'approved' | 'denied' | 'expired'; note?: string }> {
  // 谁发起的（子任务）写在说明最前面：网页卡片、各渠道通知都显示
  const why = ctx.approvalLabel ? (reason ? `${ctx.approvalLabel}\n${reason}` : ctx.approvalLabel) : reason;
  // 巡视只读：任何要用户批准的事都不做、也不打扰用户（兜底：所有发起审批的路径都经过这里）
  const { isPatrolRun } = await import('../lib/patrol.js');
  if (ctx.patrol || (await isPatrolRun(ctx.runId))) return { status: 'denied' };
  const approvalId = newId('apr');
  // 依据：Bot 动手前说的话 + 网页 / 手机操作时的画面（取不到就不附）。接管、改动单本身就是给人看的说明，不再附
  const { collectEvidence } = await import('../lib/approval-evidence.js');
  const evidence = toolName === 'request_human_takeover' || toolName === 'propose_changes' ? null : await collectEvidence(ctx, toolName, input).catch(() => null);
  await db.insert(schema.approvals).values({
    id: approvalId,
    runId: ctx.runId,
    conversationId: ctx.conversationId,
    botId: ctx.bot.id,
    toolName,
    input: input as any,
    reason: why ?? null,
    proposedRule: proposal?.rule ?? null,
    proposedReplaces: proposal?.replaces ?? null,
    evidence,
  });
  await db.update(schema.runs).set({ status: 'waiting_approval' }).where(eq(schema.runs.id, ctx.runId));
  await publishTeam(ctx.bot.teamId, { type: 'bots-changed' });
  await publish(ctx.conversationId, { type: 'approval-request', runId: ctx.runId, approvalId, toolName, input, reason: why, ...(evidence ? { evidence } : {}), ...(proposal ? { proposedRule: proposal.rule, proposedReplaces: proposal.replaces } : {}) });
  await notify({
    botId: ctx.bot.id,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    kind: toolName === 'request_human_takeover' ? 'takeover' : 'approval',
    title:
      toolName === 'request_human_takeover'
        ? (input as any)?.target === 'mobile'
          ? '需要你接管手机'
          : '需要你接管云电脑'
        : `等待你批准：${toolTitle(toolName)}`,
    // 改动单的说明里已经有逐条预览，不再附上原始参数
    body: toolName === 'request_human_takeover' ? String((input as any)?.reason ?? '') : toolName === 'propose_changes' ? `${why ?? ''}\n\n「允许」会批准全部条目；要去掉个别条目，请在 Niuma Bot 网页上打开这条审批。` : `${evidence?.intent ? `${ctx.bot.name}：${evidence.intent}\n\n` : ''}${why ? `${why}\n` : ''}${JSON.stringify(input).slice(0, 300)}${evidence?.screenshot ? '\n\n（附有当时的画面截图，可在 Niuma Bot 网页上查看）' : ''}`,
    approvalId,
    noAlways: toolName === 'propose_changes' || toolName === 'request_task_permissions' || toolName === 'browser_run_confirm',
  }).catch((e) => console.error('[notify]', e));

  const r = createRedis();
  let status: 'approved' | 'denied' | 'expired' = 'expired';
  await markWaiting(ctx.runId, true);
  ctx.onApprovalWait?.(true);
  // 任务（含临时子任务超时）中止时不再等：断开连接让 BLPOP 立刻返回，这条审批按过期收起，之后再点「允许」也不会生效
  const onAbort = () => r.disconnect();
  ctx.abortSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (!ctx.abortSignal?.aborted) {
      const res = await r.blpop(approvalChannel(approvalId), Math.ceil(config.approvalTimeoutMs / 1000)).catch((e) => {
        if (ctx.abortSignal?.aborted) return null;
        throw e;
      });
      if (res) status = res[1] === 'approved' ? 'approved' : 'denied';
    }
  } finally {
    ctx.abortSignal?.removeEventListener('abort', onAbort);
    r.disconnect();
    ctx.onApprovalWait?.(false);
    await markWaiting(ctx.runId, false);
  }
  if (status === 'expired') {
    // 只收起还在等的：中止和用户点击同时发生时，以已经写进库里的决定为准
    await db.update(schema.approvals).set({ status: 'expired', decidedAt: new Date() }).where(and(eq(schema.approvals.id, approvalId), eq(schema.approvals.status, 'pending')));
  }
  await db.update(schema.runs).set({ status: 'running' }).where(eq(schema.runs.id, ctx.runId));
  await publishTeam(ctx.bot.teamId, { type: 'bots-changed' });
  await publish(ctx.conversationId, { type: 'approval-resolved', runId: ctx.runId, approvalId, status });
  const { telegramApprovalResolved } = await import('../lib/telegram/service.js');
  await telegramApprovalResolved(ctx.bot.teamId, approvalId, status).catch(() => {});
  const { feishuApprovalResolved } = await import('../lib/feishu/service.js');
  await feishuApprovalResolved(ctx.bot.teamId, approvalId, status).catch(() => {});
  const { wecomApprovalResolved } = await import('../lib/wecom/service.js');
  await wecomApprovalResolved(ctx.bot.teamId, approvalId, status).catch(() => {});
  const { slackApprovalResolved } = await import('../lib/slack/service.js');
  await slackApprovalResolved(ctx.bot.teamId, approvalId, status).catch(() => {});
  let note: string | undefined;
  if (status === 'denied') {
    const [row] = await db.select({ note: schema.approvals.note }).from(schema.approvals).where(eq(schema.approvals.id, approvalId));
    note = row?.note?.trim() || undefined;
  }
  return { status, note };
}
