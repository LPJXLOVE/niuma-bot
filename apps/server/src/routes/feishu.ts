import { timingSafeEqual } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { botChatLink, botInfo, decryptEvent, FeishuError, signature, tenantToken } from '../lib/feishu/api.js';
import { createFsLinkCode, FS_KEY, FS_STATE, getFsConfig, handleFeishuCardAction, handleFeishuMessage, saveFsConfig, type FsConfig } from '../lib/feishu/service.js';
import { deleteSetting, getSetting } from '../lib/settings.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function friendly(e: any) {
  if (e instanceof FeishuError) {
    if ([10003, 10014, 99991663, 99991664].includes(e.code)) return 'App ID 或 App Secret 不对，请在飞书开放平台「凭证与基础信息」里复制';
    if (/bot/i.test(e.message) || e.code === 99991672) return `应用还没有开启机器人能力或缺少权限：${e.message}`;
    return `飞书返回错误 ${e.code}：${e.message}`;
  }
  return `连接飞书失败：${e?.message ?? e}`;
}

export async function feishuRoutes(app: FastifyInstance) {
  // 事件回调的签名要用原始请求体计算：这个插件里的 JSON 自己解析并保留原文
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch (e: any) {
      e.statusCode = 400;
      done(e, undefined);
    }
  });

  app.get('/api/feishu', async (req) => {
    const { teamId, userId } = tenant(req);
    const cfg = await getSetting<FsConfig>(FS_KEY(teamId));
    const state = await getSetting<{ connected: boolean; at: string; error?: string | null }>(FS_STATE(teamId));
    const links = await db
      .select({ id: schema.feishuLinks.id, userId: schema.feishuLinks.userId, email: schema.users.email, notify: schema.feishuLinks.notify, createdAt: schema.feishuLinks.createdAt })
      .from(schema.feishuLinks)
      .innerJoin(schema.users, eq(schema.users.id, schema.feishuLinks.userId))
      .where(eq(schema.feishuLinks.teamId, teamId));
    return {
      configured: !!cfg,
      appId: cfg?.appId ?? null,
      domain: cfg?.domain ?? 'feishu',
      mode: cfg?.mode ?? 'ws',
      botName: cfg?.botName ?? null,
      defaultBotId: cfg?.defaultBotId ?? null,
      notify: cfg?.notify ?? true,
      hasEncryptKey: !!cfg?.encryptKeyEnc,
      eventPath: `/api/webhooks/feishu/${teamId}`,
      chatLink: cfg ? botChatLink(cfg.domain, cfg.appId) : null,
      lastError: cfg?.lastError ?? null,
      connection: cfg?.mode === 'ws' ? (state ?? null) : null,
      links: links.map((l) => ({ ...l, mine: l.userId === userId })),
    };
  });

  /** 管理员配置应用：先用凭证换 token、读机器人信息，确认能用再保存 */
  app.put('/api/feishu', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z
      .object({
        appId: z.string().trim().optional(),
        appSecret: z.string().trim().optional(),
        domain: z.enum(['feishu', 'lark']).optional(),
        mode: z.enum(['ws', 'webhook']).optional(),
        verificationToken: z.string().trim().optional(),
        encryptKey: z.string().trim().optional(),
        defaultBotId: z.string().nullish(),
        notify: z.boolean().optional(),
      })
      .parse(req.body);
    const old = await getFsConfig(teamId);
    const appId = b.appId || old?.appId;
    const appSecret = b.appSecret || old?.creds.appSecret;
    if (!appId || !appSecret) return reply.code(400).send({ error: '请填写 App ID 和 App Secret（飞书开放平台 → 你的应用 → 凭证与基础信息）' });
    const domain = b.domain ?? old?.domain ?? 'feishu';
    const mode = b.mode ?? old?.mode ?? 'ws';
    const verificationToken = b.verificationToken ?? old?.verificationToken ?? '';
    const encryptKey = b.encryptKey ?? old?.encryptKey ?? '';
    if (mode === 'webhook' && !verificationToken) return reply.code(400).send({ error: '事件回调方式需要填写 Verification Token（开发者后台 → 事件与回调 → 加密策略）' });
    if (b.defaultBotId) {
      const [bot] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, b.defaultBotId), eq(schema.bots.teamId, teamId)));
      if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    }
    let info: { app_name: string; open_id: string };
    try {
      await tenantToken({ appId, appSecret, domain });
      info = await botInfo({ appId, appSecret, domain });
    } catch (e: any) {
      return reply.code(400).send({ error: friendly(e) });
    }
    if (old && old.appId !== appId) {
      // 换了应用：open_id 按应用区分，旧的绑定和聊天作废
      await db.delete(schema.feishuLinks).where(eq(schema.feishuLinks.teamId, teamId));
      await db.delete(schema.feishuChats).where(eq(schema.feishuChats.teamId, teamId));
    }
    await saveFsConfig(teamId, {
      appId,
      appSecret,
      domain,
      mode,
      verificationToken,
      encryptKey,
      botName: info.app_name,
      botOpenId: info.open_id ?? '',
      defaultBotId: b.defaultBotId !== undefined ? (b.defaultBotId ?? null) : (old?.defaultBotId ?? null),
      notify: b.notify ?? old?.notify ?? true,
      lastError: null,
    });
    await deleteSetting(FS_STATE(teamId));
    await auditReq(req, { action: 'settings.feishu', summary: `${old ? '修改' : '连接'}飞书应用「${info.app_name}」` });
    return { ok: true, botName: info.app_name };
  });

  app.delete('/api/feishu', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    await deleteSetting(FS_KEY(teamId));
    await deleteSetting(FS_STATE(teamId));
    await db.delete(schema.feishuLinks).where(eq(schema.feishuLinks.teamId, teamId));
    await db.delete(schema.feishuChats).where(eq(schema.feishuChats.teamId, teamId));
    await auditReq(req, { action: 'settings.feishu', summary: '断开飞书应用' });
    return { ok: true };
  });

  /** 任何成员：获取一次性绑定码，在飞书里发给机器人 */
  app.post('/api/feishu/link-code', async (req, reply) => {
    const { teamId, userId } = tenant(req);
    if (!userId) return reply.code(400).send({ error: '请用账号登录后再绑定' });
    const cfg = await getSetting<FsConfig>(FS_KEY(teamId));
    if (!cfg) return reply.code(400).send({ error: '团队还没有配置飞书应用' });
    const code = await createFsLinkCode(teamId, userId);
    return { code, message: `绑定 ${code}`, chatLink: botChatLink(cfg.domain, cfg.appId), expiresIn: 600 };
  });

  app.delete<{ Params: { id: string } }>('/api/feishu/links/:id', async (req, reply) => {
    const t = tenant(req);
    const [l] = await db.select().from(schema.feishuLinks).where(and(eq(schema.feishuLinks.id, req.params.id), eq(schema.feishuLinks.teamId, t.teamId)));
    if (!l) return reply.code(404).send({ error: '绑定不存在' });
    if (l.userId !== t.userId && t.teamRole === 'member') return reply.code(403).send({ error: '只能解除自己的绑定' });
    await db.delete(schema.feishuLinks).where(eq(schema.feishuLinks.id, l.id));
    return { ok: true };
  });

  app.patch<{ Params: { id: string } }>('/api/feishu/links/:id', async (req, reply) => {
    const t = tenant(req);
    const { notify } = z.object({ notify: z.boolean() }).parse(req.body);
    const [l] = await db.select().from(schema.feishuLinks).where(and(eq(schema.feishuLinks.id, req.params.id), eq(schema.feishuLinks.teamId, t.teamId)));
    if (!l || l.userId !== t.userId) return reply.code(404).send({ error: '绑定不存在' });
    await db.update(schema.feishuLinks).set({ notify }).where(eq(schema.feishuLinks.id, l.id));
    return { ok: true };
  });

  /**
   * 事件回调地址（公开，不需要登录）：飞书开发者后台「事件与回调」里填这个地址。
   * 规范路径：/api/webhooks/feishu/:teamId（兼容旧路径 /api/feishu/events/:teamId）
   * 校验 Verification Token；设置了 Encrypt Key 时校验签名并解密。
   */
  const handleFeishuEvents = async (req: any, reply: any) => {
    const cfg = await getFsConfig(req.params.teamId).catch(() => null);
    if (!cfg || cfg.mode !== 'webhook') return reply.code(404).send({ error: 'not found' });
    let body: any = req.body ?? {};
    if (body.encrypt) {
      if (!cfg.encryptKey) return reply.code(400).send({ error: '收到加密事件，但没有配置 Encrypt Key' });
      const ts = String(req.headers['x-lark-request-timestamp'] ?? '');
      const nonce = String(req.headers['x-lark-request-nonce'] ?? '');
      const sig = String(req.headers['x-lark-signature'] ?? '');
      // 网址校验请求不带签名；其他请求带签名时必须对得上
      if (sig && !same(sig, signature(ts, nonce, cfg.encryptKey, (req as any).rawBody ?? ''))) return reply.code(401).send({ error: 'bad signature' });
      try {
        body = decryptEvent(cfg.encryptKey, body.encrypt);
      } catch {
        return reply.code(400).send({ error: '解密失败，请检查 Encrypt Key' });
      }
    }
    const token = body.type === 'url_verification' ? body.token : body.header?.token;
    if (!cfg.verificationToken || !same(String(token ?? ''), cfg.verificationToken)) return reply.code(401).send({ error: 'bad token' });
    if (body.type === 'url_verification') return { challenge: body.challenge };

    const type = body.header?.event_type;
    const teamId = req.params.teamId;
    if (type === 'card.action.trigger') return handleFeishuCardAction(teamId, cfg, body.event);
    if (type === 'im.message.receive_v1') {
      // 飞书要求 3 秒内响应：先返回，再慢慢处理（下载附件等）
      void handleFeishuMessage(teamId, cfg, body.event).catch((e) => console.error('[feishu] handle message failed', e?.message ?? e));
    }
    return {};
  };
  app.post<{ Params: { teamId: string } }>('/api/webhooks/feishu/:teamId', handleFeishuEvents);
  app.post<{ Params: { teamId: string } }>('/api/feishu/events/:teamId', handleFeishuEvents);
}
