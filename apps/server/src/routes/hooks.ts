import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { db, schema } from '../db/index.js';
import {
  checkWebhookKey,
  claimDelivery,
  finishDelivery,
  fireRoutine,
  getRoutineWebhookFilter,
  releaseDelivery,
  webhookKeyOf,
} from '../lib/routines.js';
import { deliveryKey } from '../lib/webhook-dedup-rules.js';
import { alertRoutine } from '../lib/routine-alerts.js';
import { enqueueWebhook } from '../lib/webhook-queue.js';
import {
  extractWebhookKey,
  formatWebhookPayload,
  matchesWebhookFilter,
  pickEventHeaders,
  verifyWebhookHmac,
} from '../lib/webhook-rules.js';
import {
  checkWebhookAuthRateLimit,
  noteWebhookAuthFailure,
  recordWebhookDelivery,
} from '../lib/webhook-deliveries.js';

/** 去重记录里的值：这次投递已经排进队列（还没有 runId） */
const QUEUED = 'queued';

/**
 * 定时任务的 Webhook 触发：外部系统 POST 到 /api/webhooks/routines/<id>（兼容旧路径 /api/hooks/routines/<id>）。
 * 鉴权支持：Authorization: Bearer <key>、X-Webhook-Secret / X-API-Key、URL ?key=<key>、或 HMAC-SHA256 签名头。
 * 200 表示任务已开始（或 duplicate: true / ignored: true）；202 表示上一次运行未结束已排队；其他状态码表示拒绝或失败。
 */
export async function hookRoutes(app: FastifyInstance) {
  const rawJsonBodies = new WeakMap<FastifyRequest, string>();
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser<string>('application/json', { parseAs: 'string' }, (req, rawBody, done) => {
    // GitHub signs the original JSON, including whitespace and escape sequences.
    rawJsonBodies.set(req, rawBody);
    parseJson(req, rawBody, done);
  });

  const handleRoutineWebhook = async (req: any, reply: any) => {
    const ip = String(req.ip ?? 'unknown');
    if (!(await checkWebhookAuthRateLimit(ip))) {
      return reply.code(429).send({ error: '鉴权失败次数过多，请稍后再试' });
    }

    const headers = (req.headers ?? {}) as Record<string, unknown>;
    const query = (req.query ?? {}) as Record<string, unknown>;
    const body = req.body === undefined || req.body === null
      ? ''
      : typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body, null, 2);
    const rawForHmac = rawJsonBodies.get(req) ?? body;
    const safeHeaders = pickEventHeaders(headers);

    const [r] = await db.select().from(schema.routines).where(eq(schema.routines.id, req.params.id));
    const given = extractWebhookKey(headers, query);
    const key = r && r.triggerType === 'webhook' ? webhookKeyOf(r) : null;
    const authed = !!r && r.triggerType === 'webhook' && (
      checkWebhookKey(r, given) ||
      (!!key && verifyWebhookHmac(key, headers, rawForHmac))
    );

    // 不存在和密钥错误返回一样的结果，不暴露哪些 id 存在
    if (!authed) {
      await noteWebhookAuthFailure(ip);
      if (r && r.triggerType === 'webhook') {
        await recordWebhookDelivery(r.id, { status: 401, outcome: 'rejected', reason: '密钥或签名不正确', headers: safeHeaders, rawBody: body });
      }
      return reply.code(401).send({ error: '地址或密钥不对' });
    }
    if (!r.enabled) {
      await recordWebhookDelivery(r.id, { status: 409, outcome: 'rejected', reason: '定时任务已暂停', headers: safeHeaders, rawBody: body });
      return reply.code(409).send({ error: '这个定时任务已暂停' });
    }

    // 前置事件过滤：不命中直接返回 200 ignored，不唤醒 LLM
    const filter = await getRoutineWebhookFilter(r.id);
    const match = matchesWebhookFilter(filter, headers, body);
    if (!match.matched) {
      await recordWebhookDelivery(r.id, { status: 200, outcome: 'ignored', reason: match.reason, headers: safeHeaders, rawBody: body });
      return { ok: true, ignored: true, reason: match.reason };
    }

    const extra = formatWebhookPayload(headers, body);
    // 对方重试同一次投递时不重复执行（对方只要看到 200 就不会再试）
    const dk = deliveryKey(r.id, headers, body);
    if (dk) {
      const prev = await claimDelivery(dk);
      if (prev !== null) {
        const queued = prev === QUEUED;
        await recordWebhookDelivery(r.id, {
          status: 200,
          outcome: 'duplicate',
          ...(prev && !queued ? { runId: prev } : {}),
          reason: queued ? '重复投递（原事件排队中）' : '重复投递，已去重跳过',
          headers: safeHeaders,
          rawBody: body,
        });
        return { ok: true, duplicate: true, ...(queued ? { queued: true } : prev ? { runId: prev } : {}) };
      }
    }
    try {
      const res = await fireRoutine(r, { source: 'webhook', extra });
      if (dk) await finishDelivery(dk, res.runId);
      await recordWebhookDelivery(r.id, { status: 200, outcome: 'triggered', runId: res.runId, conversationId: res.conversationId, headers: safeHeaders, rawBody: body });
      return { ok: true, runId: res.runId };
    } catch (e: any) {
      // 上一次运行还没结束（对话是忙的）：收下来排队，稍后处理。GitHub 这类发送方不会重试，直接回 409 这个事件就丢了
      if (e.statusCode === 409 && (await enqueueWebhook(r.id, extra, dk?.key).catch(() => false))) {
        if (dk) await finishDelivery(dk, QUEUED);
        await recordWebhookDelivery(r.id, { status: 202, outcome: 'queued', reason: '对话忙，已进入排队等待执行', headers: safeHeaders, rawBody: body });
        return reply.code(202).send({ ok: true, queued: true });
      }
      if (dk) await releaseDelivery(dk).catch(() => {});
      const status = e.statusCode ?? 500;
      await recordWebhookDelivery(r.id, { status, outcome: 'error', reason: e.message ?? '触发失败', headers: safeHeaders, rawBody: body });
      // 每小时次数已满：发送方会收到 429，但用户自己不知道有 Webhook 被挡掉了
      if (e.statusCode === 429) await alertRoutine(r, 'webhook-limit', `Webhook 被拒绝：${e.message}`);
      return reply.code(status).send({ error: e.message });
    }
  };

  app.post<{ Params: { id: string } }>('/api/webhooks/routines/:id', handleRoutineWebhook);
  app.post<{ Params: { id: string } }>('/api/hooks/routines/:id', handleRoutineWebhook);
}
