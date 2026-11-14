import { eq } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { approvalChannel, publish } from '../lib/events.js';
import { newId } from '../lib/id.js';
import { createRedis } from '../lib/redis.js';
import { markWaiting } from '../lib/slots.js';
import { notify } from '../lib/notify.js';
import { toolTitle } from './tool-names.js';

export interface RunContext {
  runId: string;
  conversationId: string;
  bot: typeof schema.bots.$inferSelect;
  userId: string;
  abortSignal?: AbortSignal;
  /** 立即中止本次运行 */
  abort?: () => void;
}

/** 不需要审批的只读工具 */
const SAFE_TOOLS = new Set([
  'list_files', 'read_file', 'browser_snapshot', 'browser_screenshot', 'browser_navigate', 'browser_scroll', 'browser_back',
  'browser_wait', 'browser_tabs', 'browser_extract', 'browser_hover', 'publish_page',
  'remember', 'forget', 'use_skill', 'list_bots', 'get_current_time', 'delegate_task', 'list_secrets', 'handoff', 'ask_members', 'board_update',
]);

export function needsApproval(ctx: RunContext, toolName: string): boolean {
  // 接管一定要用户本人参与
  if (toolName === 'request_human_takeover') return true;
  if (ctx.bot.approvalMode === 'auto') return false;
  if (SAFE_TOOLS.has(toolName)) return false;
  return !ctx.bot.alwaysAllow.includes(toolName);
}

/**
 * 发起审批并阻塞等待结果。
 * 结果由 API 写入 Redis（approval:<id> 列表），worker 用 BLPOP 等待，超时视为过期。
 */
export async function requestApproval(ctx: RunContext, toolName: string, input: unknown): Promise<'approved' | 'denied' | 'expired'> {
  const approvalId = newId('apr');
  await db.insert(schema.approvals).values({
    id: approvalId,
    runId: ctx.runId,
    conversationId: ctx.conversationId,
    botId: ctx.bot.id,
    toolName,
    input: input as any,
  });
  await db.update(schema.runs).set({ status: 'waiting_approval' }).where(eq(schema.runs.id, ctx.runId));
  await publish(ctx.conversationId, { type: 'approval-request', runId: ctx.runId, approvalId, toolName, input });
  await notify({
    botId: ctx.bot.id,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    kind: toolName === 'request_human_takeover' ? 'takeover' : 'approval',
    title: toolName === 'request_human_takeover' ? '需要你接管云电脑' : `等待你批准：${toolTitle(toolName)}`,
    body: toolName === 'request_human_takeover' ? String((input as any)?.reason ?? '') : JSON.stringify(input).slice(0, 300),
    approvalId,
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
  await publish(ctx.conversationId, { type: 'approval-resolved', runId: ctx.runId, approvalId, status });
  const { telegramApprovalResolved } = await import('../lib/telegram/service.js');
  await telegramApprovalResolved(ctx.bot.teamId, approvalId, status).catch(() => {});
  return status;
}
