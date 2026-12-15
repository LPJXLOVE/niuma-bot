/** Bot-Market 接单配置与签名派单 Webhook 入口 */
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { listFactories } from '../lib/factories.js';
import { dispatchMarketOrder, getMarketConfig, listMarketOrders, pingMarketConnection, saveMarketConfig } from '../lib/market.js';
import { tenant } from '../lib/tenant.js';

export async function marketRoutes(app: FastifyInstance) {
  const rawJsonBodies = new WeakMap<FastifyRequest, string>();
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser<string>('application/json', { parseAs: 'string' }, (req, rawBody, done) => {
    rawJsonBodies.set(req, rawBody);
    parseJson(req, rawBody, done);
  });

  /** 公开 Webhook 入口（由 Bot-Market / Niuma Relay 签名调用，HMAC-SHA256 鉴权） */
  app.post('/api/webhooks/market/orders', async (req) => {
    const rawBody =
      rawJsonBodies.get(req) ??
      (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    return dispatchMarketOrder(rawBody, req.body, (req.headers ?? {}) as Record<string, unknown>);
  });

  /** 签名握手探活 + 拉取当前团队可上架的 Group / Factory 列表 */
  app.post('/api/webhooks/market/ping', async (req) => {
    const rawBody =
      rawJsonBodies.get(req) ??
      (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    return pingMarketConnection(rawBody, (req.headers ?? {}) as Record<string, unknown>);
  });

  /** 团队管理员查询 Bot-Market 接单配置与可上架的群聊/流水线列表 */
  app.get('/api/market/config', async (req) => {
    const { teamId } = tenant(req);
    const [cfg, groups, factories, orders] = await Promise.all([
      getMarketConfig(teamId),
      db
        .select({ id: schema.conversations.id, title: schema.conversations.title, members: schema.conversations.members })
        .from(schema.conversations)
        .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
        .where(
          and(
            eq(schema.bots.teamId, teamId),
            eq(schema.conversations.kind, 'group'),
            isNull(schema.conversations.parentConversationId),
          ),
        ),
      listFactories(teamId),
      listMarketOrders(teamId),
    ]);

    return {
      config: cfg
        ? {
            enabled: cfg.enabled,
            humanReviewRequired: cfg.humanReviewRequired,
            marketApiUrl: cfg.marketApiUrl ?? null,
            hasSecret: Boolean(cfg.webhookSecret),
            secretPreview: cfg.webhookSecret
              ? `${cfg.webhookSecret.slice(0, 6)}...${cfg.webhookSecret.slice(-4)}`
              : null,
          }
        : null,
      targets: {
        groups: groups.map((g) => ({ id: g.id, title: g.title, memberCount: g.members?.length ?? 0 })),
        factories: factories.map((f) => ({ id: f.id, name: f.name, stepCount: f.steps.length })),
      },
      recentOrders: orders.map(({ webhookSecret: _secret, ...rest }) => rest),
    };
  });

  /** 保存 Bot-Market 接单配置 */
  app.put('/api/market/config', async (req) => {
    const { teamId } = tenant(req);
    const body = z
      .object({
        enabled: z.boolean(),
        webhookSecret: z.string().trim().min(8).max(200).optional(),
        humanReviewRequired: z.boolean().default(true),
        marketApiUrl: z.string().url().optional(),
      })
      .parse(req.body);
    const prev = await getMarketConfig(teamId);
    const secret = body.webhookSecret ?? prev?.webhookSecret;
    if (!secret) throw Object.assign(new Error('首次开启接单请填写 webhookSecret'), { statusCode: 400 });
    await saveMarketConfig(teamId, {
      enabled: body.enabled,
      webhookSecret: secret,
      humanReviewRequired: body.humanReviewRequired,
      marketApiUrl: body.marketApiUrl ?? prev?.marketApiUrl,
    });
    return { ok: true };
  });
}
