import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { GLOBAL_CHANNEL } from '../lib/notify.js';
import { createRedis } from '../lib/redis.js';

export async function notificationRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { unread?: string } }>('/api/notifications', async (req) => {
    const rows = await db
      .select({ n: schema.notifications, botName: schema.bots.name, botAvatar: schema.bots.avatar })
      .from(schema.notifications)
      .innerJoin(schema.bots, eq(schema.bots.id, schema.notifications.botId))
      .where(req.query.unread ? eq(schema.notifications.read, false) : undefined)
      .orderBy(desc(schema.notifications.createdAt))
      .limit(60);
    return rows.map((r) => ({ ...r.n, botName: r.botName, botAvatar: r.botAvatar }));
  });

  /** 标记已读：指定 id / 某个对话 / 全部 */
  app.post('/api/notifications/read', async (req) => {
    const b = z.object({ ids: z.array(z.string()).optional(), conversationId: z.string().optional(), all: z.boolean().optional() }).parse(req.body ?? {});
    const where = b.all
      ? eq(schema.notifications.read, false)
      : b.conversationId
        ? and(eq(schema.notifications.conversationId, b.conversationId), eq(schema.notifications.read, false))
        : b.ids?.length
          ? inArray(schema.notifications.id, b.ids)
          : undefined;
    if (!where) return { ok: true, count: 0 };
    const rows = await db.update(schema.notifications).set({ read: true }).where(where).returning({ id: schema.notifications.id });
    return { ok: true, count: rows.length };
  });

  /** 全局 SSE：通知 + Bot 状态变化（侧栏实时刷新） */
  app.get('/api/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': req.headers.origin ?? '*',
    });
    res.write(': connected\n\n');
    const sub = createRedis();
    sub.subscribe(GLOBAL_CHANNEL);
    sub.on('message', (_c, msg) => res.write(`data: ${msg}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      sub.disconnect();
    });
  });
}
