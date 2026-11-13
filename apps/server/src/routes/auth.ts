import { count, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { clearLoginFailures, createSession, deleteSession, hashPassword, loginBlocked, recordLoginFailure, SESSION_COOKIE, SESSION_DAYS, userFromSession, verifyPassword } from '../lib/auth.js';
import { newId } from '../lib/id.js';

const creds = z.object({
  email: z.string().trim().toLowerCase().email('邮箱格式不正确'),
  password: z.string().min(8, '密码至少 8 位').max(200),
});

function setCookie(req: FastifyRequest, reply: FastifyReply, token: string) {
  const secure = config.cookieSecure || req.headers['x-forwarded-proto'] === 'https';
  reply.setCookie(SESSION_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: SESSION_DAYS * 86400 });
}

export async function authRoutes(app: FastifyInstance) {
  /** 页面启动时调用：是否需要初始化管理员、当前是谁 */
  app.get('/api/auth/state', async (req) => {
    const [{ n }] = await db.select({ n: count() }).from(schema.users);
    const user = await userFromSession(req.cookies[SESSION_COOKIE]);
    return { needsSetup: n === 0, user };
  });

  /** 首次初始化：创建管理员账号（只在还没有任何账号时可用） */
  app.post('/api/auth/setup', async (req, reply) => {
    const b = creds.parse(req.body);
    const [{ n }] = await db.select({ n: count() }).from(schema.users);
    if (n > 0) return reply.code(409).send({ error: '已经初始化过了，请直接登录' });
    const id = newId('usr');
    await db.insert(schema.users).values({ id, email: b.email, passwordHash: await hashPassword(b.password), role: 'owner' });
    setCookie(req, reply, await createSession(id));
    return { ok: true };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const ip = req.ip;
    if (loginBlocked(ip)) return reply.code(429).send({ error: '尝试次数过多，请 15 分钟后再试' });
    const b = creds.pick({ email: true }).extend({ password: z.string().min(1).max(200) }).parse(req.body);
    const [u] = await db.select().from(schema.users).where(eq(schema.users.email, b.email));
    if (!u || !(await verifyPassword(b.password, u.passwordHash))) {
      recordLoginFailure(ip);
      return reply.code(401).send({ error: '邮箱或密码错误' });
    }
    clearLoginFailures(ip);
    setCookie(req, reply, await createSession(u.id));
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const t = req.cookies[SESSION_COOKIE];
    if (t) await deleteSession(t);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  /** 管理员添加成员 */
  app.post('/api/users', async (req, reply) => {
    if ((req as any).user?.role !== 'owner') return reply.code(403).send({ error: '只有管理员可以添加成员' });
    const b = creds.parse(req.body);
    const [exists] = await db.select().from(schema.users).where(eq(schema.users.email, b.email));
    if (exists) return reply.code(409).send({ error: '这个邮箱已经存在' });
    await db.insert(schema.users).values({ id: newId('usr'), email: b.email, passwordHash: await hashPassword(b.password), role: 'member' });
    return { ok: true };
  });

  app.post('/api/auth/password', async (req, reply) => {
    const user = (req as any).user;
    if (!user) return reply.code(401).send({ error: '请先登录' });
    const b = z.object({ current: z.string(), next: z.string().min(8, '新密码至少 8 位') }).parse(req.body);
    const [u] = await db.select().from(schema.users).where(eq(schema.users.id, user.id));
    if (!u || !(await verifyPassword(b.current, u.passwordHash))) return reply.code(400).send({ error: '当前密码不正确' });
    await db.update(schema.users).set({ passwordHash: await hashPassword(b.next) }).where(eq(schema.users.id, u.id));
    return { ok: true };
  });
}
