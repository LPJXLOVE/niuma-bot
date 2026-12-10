/** Webhook 去重里不依赖数据库的判断（单元测试可以直接用） */
import { createHash } from 'node:crypto';

/**
 * 对方给了投递编号时按编号去重（对方重试时编号不变）；没给编号时只对「同一份非空内容」短时间内去重。
 * x-relay-delivery-id 是外网回调中转（Niuma Relay）加的：电脑离线时中转先存下、上线后补发，确认丢了会再补发一次。
 * 它必须排在最后：对方重试时中转会给新编号，对方自己带了编号就得按对方的去重。
 */
const DELIVERY_ID_HEADERS = ['idempotency-key', 'x-github-delivery', 'x-delivery-id', 'x-event-id', 'x-request-id', 'x-webhook-id', 'x-relay-delivery-id'];
export const DELIVERY_TTL_ID = 24 * 3600;
export const DELIVERY_TTL_BODY = 30;

export function deliveryKey(routineId: string, headers: Record<string, unknown>, body: string): { key: string; ttl: number } | null {
  for (const h of DELIVERY_ID_HEADERS) {
    const v = String(headers[h] ?? '').trim();
    if (v) return { key: `hook-dedup:${routineId}:id:${v.slice(0, 200)}`, ttl: DELIVERY_TTL_ID };
  }
  if (!body.trim()) return null;
  return { key: `hook-dedup:${routineId}:body:${createHash('sha256').update(body).digest('hex')}`, ttl: DELIVERY_TTL_BODY };
}

