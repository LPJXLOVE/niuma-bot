import { timingSafeEqual } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import {
  decryptMessage,
  getAccessToken,
  getAgentInfo,
  msgSignature,
  parseXml,
  WecomError,
} from '../lib/wecom/api.js';
import {
  createWecomLinkCode,
  getWecomConfig,
  handleWecomXml,
  saveWecomConfig,
  WECOM_KEY,
  type WecomConfig,
} from '../lib/wecom/service.js';
import { deleteSetting, getSetting } from '../lib/settings.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function friendly(e: any) {
  if (e instanceof WecomError) {
    if ([40013, 40001, 41002, 41004].includes(e.code)) {
      return 'CorpID 或应用 Secret 不对，请在企业微信管理后台「应用管理 → 自建应用」里核对';
    }
    if (e.code === 301002 || e.code === 60011) {
      return `AgentId 无效或无权访问该应用：${e.message}`;
    }
    if (e.code === 60020) {
      return '当前服务器 IP 不在企业微信应用「企业可信 IP」白名单中，请在企微后台配置后重试';
    }
    return `企业微信返回错误 ${e.code}：${e.message}`;
  }
  return `连接企业微信失败：${e?.message ?? e}`;
}

export async function wecomRoutes(app: FastifyInstance) {
  // 企业微信消息回调请求体为 XML，在当前插件内注册文本解析器
  app.addContentTypeParser(['text/xml', 'application/xml'], { parseAs: 'string' }, (_req, body, done) => {
    done(null, body);
  });

  app.get('/api/wecom', async (req) => {
    const { teamId, userId } = tenant(req);
    const cfg = await getSetting<WecomConfig>(WECOM_KEY(teamId));
    const links = await db
      .select({
        id: schema.wecomLinks.id,
        userId: schema.wecomLinks.userId,
        wecomUserId: schema.wecomLinks.wecomUserId,
        email: schema.users.email,
        notify: schema.wecomLinks.notify,
        createdAt: schema.wecomLinks.createdAt,
      })
      .from(schema.wecomLinks)
      .innerJoin(schema.users, eq(schema.users.id, schema.wecomLinks.userId))
      .where(eq(schema.wecomLinks.teamId, teamId));
    return {
      configured: !!cfg,
      corpId: cfg?.corpId ?? null,
      agentId: cfg?.agentId ?? null,
      appName: cfg?.appName ?? null,
      defaultBotId: cfg?.defaultBotId ?? null,
      notify: cfg?.notify ?? true,
      hasToken: !!cfg?.tokenEnc,
      hasEncodingAesKey: !!cfg?.encodingAesKeyEnc,
      callbackPath: `/api/webhooks/wecom/${teamId}`,
      lastError: cfg?.lastError ?? null,
      links: links.map((l) => ({ ...l, mine: l.userId === userId })),
    };
  });

  /** 管理员配置企业微信自建应用：验证 CorpID / AgentId / Secret 后保存 */
  app.put('/api/wecom', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z
      .object({
        corpId: z.string().trim().optional(),
        agentId: z.coerce.number().int().positive().optional(),
        corpSecret: z.string().trim().optional(),
        token: z.string().trim().optional(),
        encodingAesKey: z.string().trim().optional(),
        defaultBotId: z.string().nullish(),
        notify: z.boolean().optional(),
      })
      .parse(req.body);

    const old = await getWecomConfig(teamId);
    const corpId = b.corpId || old?.corpId;
    const agentId = b.agentId ?? old?.agentId;
    const corpSecret = b.corpSecret || old?.creds.corpSecret;
    const token = b.token || old?.token;
    const encodingAesKey = b.encodingAesKey || old?.encodingAesKey;

    if (!corpId || !agentId || !corpSecret) {
      return reply.code(400).send({ error: '请填写 CorpID、AgentId 和应用 Secret' });
    }
    if (!token || !encodingAesKey) {
      return reply.code(400).send({ error: '请填写接收消息服务器的 Token 和 EncodingAESKey（43 位）' });
    }
    if (!/^[A-Za-z0-9+/]{43}$/.test(encodingAesKey)) {
      return reply.code(400).send({ error: 'EncodingAESKey 格式不对，应为企业微信生成的 43 位字母数字串' });
    }
    if (b.defaultBotId) {
      const [bot] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, b.defaultBotId), eq(schema.bots.teamId, teamId)));
      if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    }

    let info: { name: string; agentid: number };
    try {
      await getAccessToken({ corpId, agentId, corpSecret });
      info = await getAgentInfo({ corpId, agentId, corpSecret });
    } catch (e: any) {
      return reply.code(400).send({ error: friendly(e) });
    }

    if (old && old.corpId !== corpId) {
      // 换了企业：UserID 作用域不同，清理旧绑定
      await db.delete(schema.wecomLinks).where(eq(schema.wecomLinks.teamId, teamId));
    }

    const appName = info.name || `企业微信应用 #${agentId}`;
    await saveWecomConfig(teamId, {
      corpId,
      agentId,
      corpSecret,
      token,
      encodingAesKey,
      appName,
      defaultBotId: b.defaultBotId !== undefined ? (b.defaultBotId ?? null) : (old?.defaultBotId ?? null),
      notify: b.notify ?? old?.notify ?? true,
      lastError: null,
    });
    await auditReq(req, { action: 'settings.wecom', summary: `${old ? '修改' : '连接'}企业微信应用「${appName}」` });
    return { ok: true, appName };
  });

  app.delete('/api/wecom', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    await deleteSetting(WECOM_KEY(teamId));
    await db.delete(schema.wecomLinks).where(eq(schema.wecomLinks.teamId, teamId));
    await auditReq(req, { action: 'settings.wecom', summary: '断开企业微信应用' });
    return { ok: true };
  });

  /** 任何成员：获取一次性绑定码，在企业微信自建应用内发送 */
  app.post('/api/wecom/link-code', async (req, reply) => {
    const { teamId, userId } = tenant(req);
    if (!userId) return reply.code(400).send({ error: '请用账号登录后再绑定' });
    const cfg = await getSetting<WecomConfig>(WECOM_KEY(teamId));
    if (!cfg) return reply.code(400).send({ error: '团队还没有配置企业微信应用' });
    const code = await createWecomLinkCode(teamId, userId);
    return { code, message: `绑定 ${code}`, appName: cfg.appName, expiresIn: 600 };
  });

  app.delete<{ Params: { id: string } }>('/api/wecom/links/:id', async (req, reply) => {
    const t = tenant(req);
    const [l] = await db
      .select()
      .from(schema.wecomLinks)
      .where(and(eq(schema.wecomLinks.id, req.params.id), eq(schema.wecomLinks.teamId, t.teamId)));
    if (!l) return reply.code(404).send({ error: '绑定不存在' });
    if (l.userId !== t.userId && t.teamRole === 'member') return reply.code(403).send({ error: '只能解除自己的绑定' });
    await db.delete(schema.wecomLinks).where(eq(schema.wecomLinks.id, l.id));
    return { ok: true };
  });

  app.patch<{ Params: { id: string } }>('/api/wecom/links/:id', async (req, reply) => {
    const t = tenant(req);
    const { notify } = z.object({ notify: z.boolean() }).parse(req.body);
    const [l] = await db
      .select()
      .from(schema.wecomLinks)
      .where(and(eq(schema.wecomLinks.id, req.params.id), eq(schema.wecomLinks.teamId, t.teamId)));
    if (!l || l.userId !== t.userId) return reply.code(404).send({ error: '绑定不存在' });
    await db.update(schema.wecomLinks).set({ notify }).where(eq(schema.wecomLinks.id, l.id));
    return { ok: true };
  });

  /**
   * 企业微信回调 URL 验证（GET，公开）：
   * 校验 msg_signature，解密 echostr，原样返回明文。
   * 规范路径：/api/webhooks/wecom/:teamId（兼容旧路径 /api/wecom/callback/:teamId）
   */
  const handleWecomVerify = async (req: any, reply: any) => {
    const cfg = await getWecomConfig(req.params.teamId).catch(() => null);
    if (!cfg) return reply.code(404).send('not found');
    const sig = String(req.query.msg_signature ?? '');
    const ts = String(req.query.timestamp ?? '');
    const nonce = String(req.query.nonce ?? '');
    const echostr = String(req.query.echostr ?? '');
    if (!sig || !ts || !nonce || !echostr) return reply.code(400).send('missing params');
    const expected = msgSignature(cfg.token, ts, nonce, echostr);
    if (!same(sig, expected)) return reply.code(401).send('bad signature');
    try {
      const { message } = decryptMessage(cfg.encodingAesKey, echostr, cfg.corpId);
      return reply.type('text/plain; charset=utf-8').send(message);
    } catch (e: any) {
      return reply.code(400).send(`decrypt failed: ${e?.message ?? e}`);
    }
  };
  app.get<{ Params: { teamId: string }; Querystring: { msg_signature?: string; timestamp?: string; nonce?: string; echostr?: string } }>(
    '/api/webhooks/wecom/:teamId',
    handleWecomVerify,
  );
  app.get<{ Params: { teamId: string }; Querystring: { msg_signature?: string; timestamp?: string; nonce?: string; echostr?: string } }>(
    '/api/wecom/callback/:teamId',
    handleWecomVerify,
  );

  /**
   * 企业微信接收消息与事件回调（POST，公开）：
   * 解析外层加密 XML → 校验签名 → AES-256-CBC 解密 → 异步处理并立即返回 success。
   * 规范路径：/api/webhooks/wecom/:teamId（兼容旧路径 /api/wecom/callback/:teamId）
   */
  const handleWecomEvent = async (req: any, reply: any) => {
    const cfg = await getWecomConfig(req.params.teamId).catch(() => null);
    if (!cfg) return reply.code(404).send('not found');
    const sig = String(req.query.msg_signature ?? '');
    const ts = String(req.query.timestamp ?? '');
    const nonce = String(req.query.nonce ?? '');
    const rawXml = typeof req.body === 'string' ? req.body : '';
    const outer = parseXml(rawXml);
    const encrypt = outer.Encrypt;
    if (!sig || !ts || !nonce || !encrypt) return reply.code(400).send('missing encrypt');
    const expected = msgSignature(cfg.token, ts, nonce, encrypt);
    if (!same(sig, expected)) return reply.code(401).send('bad signature');
    let plainXml: string;
    try {
      plainXml = decryptMessage(cfg.encodingAesKey, encrypt, cfg.corpId).message;
    } catch (e: any) {
      return reply.code(400).send(`decrypt failed: ${e?.message ?? e}`);
    }
    // 企业微信要求 5 秒内响应：立即返回 success，后台异步执行
    void handleWecomXml(req.params.teamId, cfg, plainXml).catch((e) => console.error('[wecom] handle message failed', e?.message ?? e));
    return reply.type('text/plain; charset=utf-8').send('success');
  };
  app.post<{ Params: { teamId: string }; Querystring: { msg_signature?: string; timestamp?: string; nonce?: string } }>(
    '/api/webhooks/wecom/:teamId',
    handleWecomEvent,
  );
  app.post<{ Params: { teamId: string }; Querystring: { msg_signature?: string; timestamp?: string; nonce?: string } }>(
    '/api/wecom/callback/:teamId',
    handleWecomEvent,
  );
}
