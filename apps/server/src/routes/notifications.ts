import { getPrefs, updatePrefs } from '../lib/sidebar-prefs.js';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { startSse } from '../lib/sse.js';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { publishTeam, teamChannel } from '../lib/notify.js';
import { tenant } from '../lib/tenant.js';
import { createRedis } from '../lib/redis.js';

export async function notificationRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { unread?: string } }>('/api/notifications', async (req) => {
    const rows = await db
      .select({ n: schema.notifications, botName: schema.bots.name, botAvatar: schema.bots.avatar })
      .from(schema.notifications)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.notifications.botId))
      .where(and(eq(schema.notifications.teamId, tenant(req).teamId), req.query.unread ? eq(schema.notifications.read, false) : undefined))
      .orderBy(desc(schema.notifications.createdAt))
      .limit(60);
    return rows.map((r) => ({ ...r.n, botName: r.botName, botAvatar: r.botAvatar }));
  });

  // ---------- 侧栏偏好：置顶、免打扰、归档（按人保存） ----------
  app.get('/api/sidebar-prefs', async (req) => {
    const { teamId, userId } = tenant(req);
    return userId ? getPrefs(userId, teamId) : { pinned: [], muted: [], archived: [] };
  });
  app.post('/api/sidebar-prefs', async (req, reply) => {
    const { teamId, userId } = tenant(req);
    if (!userId) return reply.code(400).send({ error: '请用账号登录' });
    const b = z.object({ id: z.string().min(1), pinned: z.boolean().optional(), muted: z.boolean().optional(), archived: z.boolean().optional() }).parse(req.body);
    // 只能操作本团队的 Bot 或群聊
    const [bot] = await db.select({ id: schema.bots.id }).from(schema.bots).where(and(eq(schema.bots.id, b.id), eq(schema.bots.teamId, teamId)));
    const [conv] = bot
      ? [null]
      : await db
          .select({ id: schema.conversations.id })
          .from(schema.conversations)
          .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
          .where(and(eq(schema.conversations.id, b.id), eq(schema.bots.teamId, teamId)));
    if (!bot && !conv) return reply.code(404).send({ error: '不存在' });
    return updatePrefs(userId, teamId, b.id, b);
  });

  /** 标记已读：指定 id / 某个对话 / 某个 Bot / 全部 */
  app.post('/api/notifications/read', async (req) => {
    const b = z.object({ ids: z.array(z.string()).optional(), conversationId: z.string().optional(), botId: z.string().optional(), all: z.boolean().optional() }).parse(req.body ?? {});
    const mine = eq(schema.notifications.teamId, tenant(req).teamId);
    const scoped = b.all
      ? eq(schema.notifications.read, false)
      : b.conversationId
        ? and(eq(schema.notifications.conversationId, b.conversationId), eq(schema.notifications.read, false))
        : b.botId
          ? and(eq(schema.notifications.botId, b.botId), eq(schema.notifications.read, false))
        : b.ids?.length
          ? inArray(schema.notifications.id, b.ids)
          : undefined;
    if (!scoped) return { ok: true, count: 0 };
    const where = and(mine, scoped);
    const rows = await db.update(schema.notifications).set({ read: true }).where(where).returning({ id: schema.notifications.id });
    // 让每个打开的页面（其他标签页、其他设备）都刷新红点
    if (rows.length) await publishTeam(tenant(req).teamId, { type: 'notifications-read' }).catch(() => {});
    return { ok: true, count: rows.length };
  });

  /** 全局 SSE：通知 + Bot 状态变化（侧栏实时刷新） */
  app.get('/api/events', (req, reply) => {
    const { teamId } = tenant(req);
    const res = startSse(req, reply);
    const sub = createRedis();
    sub.on('error', () => {});
    sub.subscribe(teamChannel(teamId)).catch(() => {});
    sub.on('message', (_c, msg) => res.write(`data: ${msg}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      sub.disconnect();
    });
  });
}
