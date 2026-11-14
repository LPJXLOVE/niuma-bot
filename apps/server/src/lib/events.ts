import { createRedis, redis } from './redis.js';

/** 推送给前端的实时事件（通过 Redis pub/sub 从 worker 送到 API 的 SSE 连接） */
export type RunEvent =
  | { type: 'run-start'; runId: string; botId?: string }
  | { type: 'text-delta'; runId: string; text: string }
  | { type: 'reasoning-delta'; runId: string; text: string }
  | { type: 'tool-call'; runId: string; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool-result'; runId: string; toolCallId: string; toolName: string; output: unknown; isError?: boolean }
  | { type: 'approval-request'; runId: string; approvalId: string; toolName: string; input: unknown; reason?: string }
  | { type: 'approval-resolved'; runId: string; approvalId: string; status: string }
  | { type: 'run-end'; runId: string; status: string; error?: string }
  | { type: 'conversation-updated'; conversationId: string };

const chan = (conversationId: string) => `events:conv:${conversationId}`;

export function publish(conversationId: string, event: RunEvent) {
  return redis.publish(chan(conversationId), JSON.stringify(event));
}

/** 订阅一个对话的事件，返回取消订阅函数 */
export function subscribe(conversationId: string, onEvent: (e: RunEvent) => void): () => void {
  const sub = createRedis();
  // 客户端可能在订阅完成前就断开：吞掉这类错误，避免拖垮进程
  sub.on('error', () => {});
  sub.subscribe(chan(conversationId)).catch(() => {});
  sub.on('message', (_c, msg) => onEvent(JSON.parse(msg)));
  return () => sub.disconnect();
}

/** 审批结果通道：API 写入，worker 等待 */
export const approvalChannel = (approvalId: string) => `approval:${approvalId}`;
