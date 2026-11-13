import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { auditReq } from '../lib/audit.js';
import { deleteSetting, getSetting } from '../lib/settings.js';
import { TelegramError, tg } from '../lib/telegram/api.js';
import { createLinkCode, getTgConfig, saveTgConfig, TG_KEY, TG_STATE, type TgConfig } from '../lib/telegram/service.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';

export async function telegramRoutes(app: FastifyInstance) {
  app.get('/api/telegram', async (req) => {
    const { teamId, userId } = tenant(req);
    const cfg = await getSetting<TgConfig>(TG_KEY(teamId));
    const links = await db
      .select({ id: schema.telegramLinks.id, chatId: schema.telegramLinks.chatId, username: schema.telegramLinks.username, userId: schema.telegramLinks.userId, email: schema.users.email, notify: schema.telegramLinks.notify, activeBotId: schema.telegramLinks.activeBotId })
      .from(schema.telegramLinks)
      .innerJoin(schema.users, eq(schema.users.id, schema.telegramLinks.userId))
      .where(eq(schema.telegramLinks.teamId, teamId));
    return {
      configured: !!cfg,
      botUsername: cfg?.botUsername ?? null,
      defaultBotId: cfg?.defaultBotId ?? null,
      notify: cfg?.notify ?? true,
      lastError: cfg?.lastError ?? null,
      links: links.map((l) => ({ ...l, mine: l.userId === userId })),
    };
  });

  /** 管理员配置机器人：先用 getMe 验证 token */
  app.put('/api/telegram', async (req, reply) => {
    const { teamId } = requireTeamAdmin(req);
    const b = z.object({ token: z.string().trim().optional(), defaultBotId: z.string().nullish(), notify: z.boolean().optional() }).parse(req.body);
    const old = await getTgConfig(teamId);
    const token = b.token || old?.token;
    if (!token) return reply.code(400).send({ error: '请填写机器人 token（在 Telegram 里找 @BotFather 创建）' });
    if (b.defaultBotId) {
      const [bot] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, b.defaultBotId), eq(schema.bots.teamId, teamId)));
      if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    }
    let username: string;
    try {
      username = (await tg<{ username: string }>(token, 'getMe', {}, 15_000)).username;
      // 长轮询要求没有设置 webhook
      await tg(token, 'deleteWebhook', {}, 15_000);
      await tg(token, 'setMyCommands', { commands: [{ command: 'bots', description: '切换 Bot' }, { command: 'new', description: '开始新对话' }, { command: 'stop', description: '停止当前任务' }, { command: 'help', description: '帮助' }] }, 15_000).catch(() => {});
    } catch (e: any) {
      return reply.code(400).send({ error: e instanceof TelegramError && e.code === 401 ? 'token 无效，请检查是否复制完整' : `连接 Telegram 失败：${e.message}` });
    }
    if (old && old.token !== token) {
      // 换了机器人：旧的绑定和进度作废
      await db.delete(schema.telegramLinks).where(eq(schema.telegramLinks.teamId, teamId));
      await deleteSetting(TG_STATE(teamId));
    }
    await saveTgConfig(teamId, { token, botUsername: username, defaultBotId: b.defaultBotId !== undefined ? (b.defaultBotId ?? null) : (old?.defaultBotId ?? null), notify: b.notify ?? old?.notify ?? true, lastError: null });
    await auditReq(req, { action: 'settings.telegram', summary: `${old ? '修改' : '连接'} Telegram 机器人 @${username}` });
    return { ok: true, botUsername: username };
  });

  app.delete('/api/telegram', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    await deleteSetting(TG_KEY(teamId));
    await deleteSetting(TG_STATE(teamId));
    await db.delete(schema.telegramLinks).where(eq(schema.telegramLinks.teamId, teamId));
    await auditReq(req, { action: 'settings.telegram', summary: '断开 Telegram 机器人' });
    return { ok: true };
  });

  /** 任何成员：获取一次性连接链接，在 Telegram 里打开即可绑定自己的聊天 */
  app.post('/api/telegram/link-code', async (req, reply) => {
    const { teamId, userId } = tenant(req);
    if (!userId) return reply.code(400).send({ error: '请用账号登录后再连接' });
    const cfg = await getSetting<TgConfig>(TG_KEY(teamId));
    if (!cfg) return reply.code(400).send({ error: '团队还没有配置 Telegram 机器人' });
    const code = await createLinkCode(teamId, userId);
    return { code, url: `https://t.me/${cfg.botUsername}?start=${code}`, command: `/start ${code}`, expiresIn: 600 };
  });

  /** 解除绑定：自己的，或管理员解除任意成员的 */
  app.delete<{ Params: { id: string } }>('/api/telegram/links/:id', async (req, reply) => {
    const t = tenant(req);
    const [l] = await db.select().from(schema.telegramLinks).where(and(eq(schema.telegramLinks.id, req.params.id), eq(schema.telegramLinks.teamId, t.teamId)));
    if (!l) return reply.code(404).send({ error: '绑定不存在' });
    if (l.userId !== t.userId && t.teamRole === 'member') return reply.code(403).send({ error: '只能解除自己的绑定' });
    await db.delete(schema.telegramLinks).where(eq(schema.telegramLinks.id, l.id));
    return { ok: true };
  });

  app.patch<{ Params: { id: string } }>('/api/telegram/links/:id', async (req, reply) => {
    const t = tenant(req);
    const { notify } = z.object({ notify: z.boolean() }).parse(req.body);
    const [l] = await db.select().from(schema.telegramLinks).where(and(eq(schema.telegramLinks.id, req.params.id), eq(schema.telegramLinks.teamId, t.teamId)));
    if (!l || l.userId !== t.userId) return reply.code(404).send({ error: '绑定不存在' });
    await db.update(schema.telegramLinks).set({ notify }).where(eq(schema.telegramLinks.id, l.id));
    return { ok: true };
  });
}
