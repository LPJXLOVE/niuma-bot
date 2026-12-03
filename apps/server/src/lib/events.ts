import { redis } from './redis.js';

/** 通过 Redis Stream 将进度从 worker 送到 API，离开对话后也可以回放。 */
export type RunEvent =
  | { type: 'run-start' | 'run-queued'; runId: string; botId?: string; createdAt?: string; /** 排队的原因（比如 Bot 正在做另一件事） */ reason?: string }
  /** 运行中的临时状态提示（如模型网络重试、自动切换备用模型），收到新进展后自动清除 */
  | { type: 'run-status'; runId: string; status?: string | null }
  | { type: 'text-delta'; runId: string; text: string }
  | { type: 'reasoning-delta'; runId: string; text: string }
  | { type: 'tool-call'; runId: string; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool-result'; runId: string; toolCallId: string; toolName: string; output: unknown; isError?: boolean }
  | { type: 'approval-request'; runId: string; approvalId: string; toolName: string; input: unknown; reason?: string }
  | { type: 'approval-resolved'; runId: string; approvalId: string; status: string }
  | { type: 'run-end'; runId: string; status: string; error?: string }
  | { type: 'conversation-updated'; conversationId: string }
  /** 改动单有变化（审批、回报结果、生成回滚单）：界面上的改动单卡片重新取一次 */
  | { type: 'change-set-updated'; changeSetId: string }
  /** 追加消息有变化（新增、交给 Bot、撤回） */
  | { type: 'followups'; items: unknown[] };

export const conversationStream = (id: string) => `events:stream:${id}`;

export async function publish(conversationId: string, event: RunEvent) {
  const stream = conversationStream(conversationId);
  const [added] = (await redis.multi()
    .xadd(stream, 'MAXLEN', '~', 4096, '*', 'event', JSON.stringify(event))
    .expire(stream, 86_400)
    .exec()) ?? [];
  if (added?.[0]) throw added[0];
}

export function streamEvent(fields: string[]): RunEvent {
  return JSON.parse(fields[1]);
}

/** 审批结果通道：API 写入，worker 等待 */
export const approvalChannel = (approvalId: string) => `approval:${approvalId}`;
