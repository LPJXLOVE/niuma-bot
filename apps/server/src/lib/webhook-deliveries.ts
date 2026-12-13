/** Webhook 最近投递日志（Redis 环形队列，每个任务保留最近 20 条，支持排障与一键重放） + 401 防爆破限频 */
import { newId } from './id.js';
import { redis } from './redis.js';

export type WebhookDeliveryOutcome = 'triggered' | 'queued' | 'duplicate' | 'ignored' | 'rejected' | 'error';

export interface WebhookDeliveryRecord {
  id: string;
  at: string;
  status: number;
  outcome: WebhookDeliveryOutcome;
  runId?: string;
  conversationId?: string;
  reason?: string;
  headers: Record<string, string>;
  bodyPreview: string;
  bodyLength: number;
  /** 保留至多 16KB 原始内容用于一键重放 */
  replayBody?: string;
}

const MAX_DELIVERIES = 20;
const DELIVERY_LOG_TTL = 7 * 86_400;
const logKey = (routineId: string) => `webhook-deliveries:${routineId}`;
const authFailKey = (ip: string) => `webhook-auth-fail:${ip}`;

export async function recordWebhookDelivery(
  routineId: string,
  entry: Omit<WebhookDeliveryRecord, 'id' | 'at' | 'bodyPreview' | 'bodyLength' | 'replayBody'> & { rawBody?: string },
): Promise<WebhookDeliveryRecord> {
  const raw = entry.rawBody ?? '';
  const record: WebhookDeliveryRecord = {
    id: newId('whd'),
    at: new Date().toISOString(),
    status: entry.status,
    outcome: entry.outcome,
    ...(entry.runId ? { runId: entry.runId } : {}),
    ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
    ...(entry.reason ? { reason: entry.reason.slice(0, 240) } : {}),
    headers: entry.headers,
    bodyPreview: raw.slice(0, 2000),
    bodyLength: raw.length,
    ...(raw && entry.outcome !== 'rejected' ? { replayBody: raw.slice(0, 16_000) } : {}),
  };
  try {
    const key = logKey(routineId);
    await redis.lpush(key, JSON.stringify(record));
    await redis.ltrim(key, 0, MAX_DELIVERIES - 1);
    await redis.expire(key, DELIVERY_LOG_TTL);
  } catch {
    // 日志写入失败不影响主流程
  }
  return record;
}

export async function listWebhookDeliveries(routineId: string): Promise<Omit<WebhookDeliveryRecord, 'replayBody'>[]> {
  try {
    const rows = await redis.lrange(logKey(routineId), 0, MAX_DELIVERIES - 1);
    return rows.map((s) => {
      const r = JSON.parse(s) as WebhookDeliveryRecord;
      const { replayBody: _ignored, ...view } = r;
      return view;
    });
  } catch {
    return [];
  }
}

export async function getWebhookDelivery(routineId: string, deliveryId: string): Promise<WebhookDeliveryRecord | null> {
  try {
    const rows = await redis.lrange(logKey(routineId), 0, MAX_DELIVERIES - 1);
    for (const s of rows) {
      const r = JSON.parse(s) as WebhookDeliveryRecord;
      if (r.id === deliveryId) return r;
    }
  } catch {}
  return null;
}

export async function getWebhookDeliveryByRunId(routineId: string, runId: string): Promise<WebhookDeliveryRecord | null> {
  try {
    const rows = await redis.lrange(logKey(routineId), 0, MAX_DELIVERIES - 1);
    for (const s of rows) {
      const r = JSON.parse(s) as WebhookDeliveryRecord;
      if (r.runId === runId) return r;
    }
  } catch {}
  return null;
}

export async function clearWebhookDeliveries(routineId: string) {
  await redis.del(logKey(routineId)).catch(() => {});
}

/** 连续 401 鉴权失败的轻度 IP 限频：5 分钟内最多 30 次失败，防扫键爆破 */
export async function checkWebhookAuthRateLimit(ip: string): Promise<boolean> {
  try {
    const n = Number((await redis.get(authFailKey(ip))) ?? 0);
    return n < 30;
  } catch {
    return true;
  }
}

export async function noteWebhookAuthFailure(ip: string): Promise<void> {
  try {
    const key = authFailKey(ip);
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 300);
  } catch {}
}
