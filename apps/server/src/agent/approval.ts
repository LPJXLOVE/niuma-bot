import { eq } from 'drizzle-orm';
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
}

export { decide } from '../lib/policy.js';

/**
 * 发起审批并阻塞等待结果。
 * 结果由 API 写入 Redis（approval:<id> 列表），worker 用 BLPOP 等待，超时视为过期。
 */
export async function requestApproval(ctx: RunContext, toolName: string, input: unknown, reason?: string, proposal?: { rule: string; replaces?: string }): Promise<'approved' | 'denied' | 'expired'> {
  // 巡视只读：任何要用户批准的事都不做、也不打扰用户（兜底：所有发起审批的路径都经过这里）
  const { isPatrolRun } = await import('../lib/patrol.js');
  if (ctx.patrol || (await isPatrolRun(ctx.runId))) return 'denied';
  const approvalId = newId('apr');
  await db.insert(schema.approvals).values({
    id: approvalId,
    runId: ctx.runId,
    conversationId: ctx.conversationId,
    botId: ctx.bot.id,
    toolName,
    input: input as any,
    reason: reason ?? null,
    proposedRule: proposal?.rule ?? null,
    proposedReplaces: proposal?.replaces ?? null,
  });
  await db.update(schema.runs).set({ status: 'waiting_approval' }).where(eq(schema.runs.id, ctx.runId));
  await publishTeam(ctx.bot.teamId, { type: 'bots-changed' });
  await publish(ctx.conversationId, { type: 'approval-request', runId: ctx.runId, approvalId, toolName, input, reason, ...(proposal ? { proposedRule: proposal.rule, proposedReplaces: proposal.replaces } : {}) });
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
    body: toolName === 'request_human_takeover' ? String((input as any)?.reason ?? '') : toolName === 'propose_changes' ? `${reason ?? ''}\n\n「允许」会批准全部条目；要去掉个别条目，请在 Niuma Bot 网页上打开这条审批。` : `${reason ? `${reason}\n` : ''}${JSON.stringify(input).slice(0, 300)}`,
    approvalId,
    noAlways: toolName === 'propose_changes' || toolName === 'request_task_permissions',
  }).catch((e) => console.error('[notify]', e));

  const r = createRedis();
  let status: 'approved' | 'denied' | 'expired' = 'expired';
  await markWaiting(ctx.runId, true);
  try {
    const res = await r.blpop(approvalChannel(approvalId), Math.ceil(config.approvalTimeoutMs / 1000));
    if (res) status = res[1] === 'approved' ? 'approved' : 'denied';
  } finally {
    r.disconnect();
    await markWaiting(ctx.runId, false);
  }
  if (status === 'expired') {
    await db.update(schema.approvals).set({ status: 'expired', decidedAt: new Date() }).where(eq(schema.approvals.id, approvalId));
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
  return status;
}
