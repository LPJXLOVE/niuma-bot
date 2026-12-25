import { and, asc, count, eq } from 'drizzle-orm';
import { removeDigest } from '../lib/digest.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { audit, auditReq } from '../lib/audit.js';
import {
  adminTokenMatches,
  clearLoginFailures,
  createSession,
  deleteSession,
  hashPassword,
  loginBlocked,
  recordLoginFailure,
  SESSION_COOKIE,
  SESSION_DAYS,
  switchSessionTeam,
  userFromSession,
  verifyPassword,
  type SessionUser,
} from '../lib/auth.js';
import { newId } from '../lib/id.js';
import { requireTeamAdmin, tenant } from '../lib/tenant.js';
import { destroySandbox } from '../sandbox/index.js';

const email = z.string().trim().toLowerCase().email('邮箱格式不正确');
const password = z.string().min(8, '密码至少 8 位').max(200);
const creds = z.object({ email, password });
const teamName = z.string().trim().min(1, '请填写团队名称').max(60);

function setCookie(req: FastifyRequest, reply: FastifyReply, token: string) {
  const secure = config.cookieSecure || req.headers['x-forwarded-proto'] === 'https';
  reply.setCookie(SESSION_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: SESSION_DAYS * 86400 });
}

const me = (req: FastifyRequest) => {
  const u = (req as any).user as SessionUser | undefined;
  if (!u) throw Object.assign(new Error('请先登录'), { statusCode: 401 });
  return u;
};

async function myTeams(userId: string) {
  return db
    .select({ id: schema.teams.id, name: schema.teams.name, role: schema.memberships.role })
    .from(schema.memberships)
    .innerJoin(schema.teams, eq(schema.teams.id, schema.memberships.teamId))
    .where(eq(schema.memberships.userId, userId))
    .orderBy(asc(schema.memberships.createdAt));
}

async function ownerCount(teamId: string) {
  const [{ n }] = await db.select({ n: count() }).from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.role, 'owner')));
  return n;
}

export async function authRoutes(app: FastifyInstance) {
  /** 页面启动时调用：是否需要初始化、当前是谁、在哪个团队 */
  app.get('/api/auth/state', async (req) => {
    const [{ n }] = await db.select({ n: count() }).from(schema.users);
    const u = await userFromSession(req.cookies[SESSION_COOKIE]);
    if (!u) return { needsSetup: n === 0, user: null };
    const teams = await myTeams(u.id);
    return {
      needsSetup: false,
      user: { id: u.id, email: u.email, role: u.role, teamRole: u.teamRole },
      team: teams.find((t) => t.id === u.teamId) ?? null,
      teams,
    };
  });

  /** 首次初始化：创建管理员账号和第一个团队 */
  app.post('/api/auth/setup', async (req, reply) => {
    const b = creds.extend({ teamName: teamName.optional() }).parse(req.body);
    const [{ n }] = await db.select({ n: count() }).from(schema.users);
    if (n > 0) return reply.code(409).send({ error: '已经初始化过了，请直接登录' });
    const userId = newId('usr');
    // 第一个团队沿用 default 作为 ID（对应已有的云电脑数据卷）
    const [existing] = await db.select().from(schema.teams).where(eq(schema.teams.id, 'default'));
    const teamId = existing ? 'default' : (await db.insert(schema.teams).values({ id: 'default', name: b.teamName || '我的团队' }).returning())[0].id;
    await db.insert(schema.users).values({ id: userId, email: b.email, passwordHash: await hashPassword(b.password), role: 'owner' });
    await db.insert(schema.memberships).values({ teamId, userId, role: 'owner' });
    setCookie(req, reply, await createSession(userId, teamId));
    return { ok: true };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const ip = req.ip;
    if (await loginBlocked(ip)) return reply.code(429).send({ error: '尝试次数过多，请 15 分钟后再试' });
    const b = z.object({ email, password: z.string().min(1).max(200) }).parse(req.body);
    const [u] = await db.select().from(schema.users).where(eq(schema.users.email, b.email));
    if (!u || !(await verifyPassword(b.password, u.passwordHash))) {
      await recordLoginFailure(ip);
      return reply.code(401).send({ error: '邮箱或密码错误' });
    }
    const teams = await myTeams(u.id);
    if (!teams.length) return reply.code(403).send({ error: '这个账号还没有加入任何团队，请联系团队管理员' });
    await clearLoginFailures(ip);
    setCookie(req, reply, await createSession(u.id, teams[0].id));
    await audit({ teamId: teams[0].id, actor: { type: 'user', id: u.id, name: u.email }, action: 'auth.login', summary: '登录', detail: { ip, userAgent: req.headers['user-agent'] } });
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const t = req.cookies[SESSION_COOKIE];
    if (t) await deleteSession(t);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.post('/api/auth/password', async (req, reply) => {
    const user = me(req);
    const b = z.object({ current: z.string(), next: password }).parse(req.body);
    const [u] = await db.select().from(schema.users).where(eq(schema.users.id, user.id));
    if (!u || !(await verifyPassword(b.current, u.passwordHash))) return reply.code(400).send({ error: '当前密码不正确' });
    await db.update(schema.users).set({ passwordHash: await hashPassword(b.next) }).where(eq(schema.users.id, u.id));
    return { ok: true };
  });

  /** 纯本地桌面端忘记密码重置：仅允许本机回环直连 + ADMIN_TOKEN 鉴权，保留所有数据 */
  app.post('/api/auth/local-reset-password', async (req, reply) => {
    const addr = req.socket?.remoteAddress ?? '';
    const isLoopback = !req.headers['x-forwarded-for'] && !req.headers['x-forwarded-host']
      && (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1');
    if (!isLoopback || !adminTokenMatches(req.headers.authorization, config.adminToken)) {
      return reply.code(403).send({ error: '仅允许本机桌面端重置密码' });
    }
    const b = z.object({ email: email.optional(), next: password }).parse(req.body);
    const [u] = b.email
      ? await db.select().from(schema.users).where(eq(schema.users.email, b.email)).limit(1)
      : await db.select().from(schema.users).where(eq(schema.users.role, 'owner')).limit(1);
    if (!u) return reply.code(404).send({ error: '未找到本机账号' });
    await db.update(schema.users).set({ passwordHash: await hashPassword(b.next) }).where(eq(schema.users.id, u.id));
    await db.delete(schema.sessions).where(eq(schema.sessions.userId, u.id));
    await clearLoginFailures(req.ip);
    const teams = await myTeams(u.id);
    if (teams[0]) {
      await audit({ teamId: teams[0].id, actor: { type: 'system', name: '本机桌面端' }, action: 'auth.local_reset_password', summary: `本机重置了 ${u.email} 的登录密码` });
    }
    return { ok: true, email: u.email };
  });

  // ---------------- 团队 ----------------
  app.get('/api/teams', async (req) => myTeams(me(req).id));

  /** 新建团队：创建者成为所有者，并切换过去 */
  app.post('/api/teams', async (req) => {
    const u = me(req);
    const { name } = z.object({ name: teamName }).parse(req.body);
    const id = newId('team');
    await db.insert(schema.teams).values({ id, name });
    await db.insert(schema.memberships).values({ teamId: id, userId: u.id, role: 'owner' });
    await switchSessionTeam(u.sessionId, id);
    return { id, name };
  });

  app.post('/api/teams/switch', async (req, reply) => {
    const u = me(req);
    const { teamId } = z.object({ teamId: z.string() }).parse(req.body);
    const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, u.id)));
    if (!m) return reply.code(404).send({ error: '团队不存在' });
    await switchSessionTeam(u.sessionId, teamId);
    return { ok: true };
  });

  app.patch('/api/teams/current', async (req) => {
    const { teamId } = requireTeamAdmin(req);
    const { name } = z.object({ name: teamName }).parse(req.body);
    await db.update(schema.teams).set({ name }).where(eq(schema.teams.id, teamId));
    await auditReq(req, { action: 'team.update', summary: `团队改名为「${name}」` });
    return { ok: true };
  });

  /** 删除团队：所有 Bot、对话、凭据、设置一起删除（不可恢复） */
  app.delete('/api/teams/current', async (req, reply) => {
    const u = me(req);
    const { teamId, teamRole } = tenant(req);
    if (teamRole !== 'owner') return reply.code(403).send({ error: '只有团队所有者可以删除团队' });
    if ((await myTeams(u.id)).length <= 1) return reply.code(400).send({ error: '这是你唯一的团队，不能删除' });
    await db.delete(schema.settings).where(eq(schema.settings.key, `mailbox:${teamId}`));
    await db.delete(schema.settings).where(eq(schema.settings.key, `mailbox_state:${teamId}`));
    await db.delete(schema.settings).where(eq(schema.settings.key, `telegram:${teamId}`));
    await db.delete(schema.settings).where(eq(schema.settings.key, `telegram_state:${teamId}`));
    await db.delete(schema.settings).where(eq(schema.settings.key, `limits:${teamId}`));
    await db.delete(schema.settings).where(eq(schema.settings.key, `digest:${teamId}`));
    await removeDigest(teamId).catch(() => {});
    await db.delete(schema.teams).where(eq(schema.teams.id, teamId));
    await destroySandbox(teamId).catch((e) => console.error('[team] sandbox cleanup failed', e));
    return { ok: true };
  });

  // ---------------- 成员 ----------------
  app.get('/api/teams/current/members', async (req) => {
    const { teamId } = tenant(req);
    return db
      .select({ userId: schema.users.id, email: schema.users.email, role: schema.memberships.role, joinedAt: schema.memberships.createdAt })
      .from(schema.memberships)
      .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
      .where(eq(schema.memberships.teamId, teamId))
      .orderBy(asc(schema.memberships.createdAt));
  });

  /** 添加成员：已有账号直接加入；新账号需要设置初始密码 */
  app.post('/api/teams/current/members', async (req, reply) => {
    const { teamId, teamRole } = requireTeamAdmin(req);
    const b = z.object({ email, password: password.optional(), role: z.enum(['admin', 'member']).default('member') }).parse(req.body);
    if (b.role === 'admin' && teamRole !== 'owner') return reply.code(403).send({ error: '只有所有者可以添加管理员' });
    let [u] = await db.select().from(schema.users).where(eq(schema.users.email, b.email));
    if (!u) {
      if (!b.password) return reply.code(400).send({ error: '这是新账号，请设置初始密码（至少 8 位）' });
      [u] = await db.insert(schema.users).values({ id: newId('usr'), email: b.email, passwordHash: await hashPassword(b.password), role: 'member' }).returning();
    }
    const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, u.id)));
    if (m) return reply.code(409).send({ error: '这个账号已经在团队里了' });
    await db.insert(schema.memberships).values({ teamId, userId: u.id, role: b.role });
    await auditReq(req, { action: 'member.add', target: { type: 'user', id: u.id }, summary: `添加成员 ${u.email}（${b.role === 'admin' ? '管理员' : '成员'}）${b.password ? '，新建账号' : ''}` });
    return { ok: true, created: !!b.password };
  });

  app.patch<{ Params: { userId: string } }>('/api/teams/current/members/:userId', async (req, reply) => {
    const { teamId, teamRole } = tenant(req);
    if (teamRole !== 'owner') return reply.code(403).send({ error: '只有所有者可以调整角色' });
    const { role } = z.object({ role: z.enum(['owner', 'admin', 'member']) }).parse(req.body);
    const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, req.params.userId)));
    if (!m) return reply.code(404).send({ error: '成员不存在' });
    if (m.role === 'owner' && role !== 'owner' && (await ownerCount(teamId)) <= 1) return reply.code(400).send({ error: '团队至少要有一个所有者' });
    await db.update(schema.memberships).set({ role }).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, m.userId)));
    await auditReq(req, { action: 'member.role', target: { type: 'user', id: m.userId }, summary: `角色 ${m.role} → ${role}` });
    return { ok: true };
  });

  /** 移除成员（也用于自己退出团队） */
  app.delete<{ Params: { userId: string } }>('/api/teams/current/members/:userId', async (req, reply) => {
    const u = me(req);
    const { teamId, teamRole } = tenant(req);
    const self = req.params.userId === u.id;
    if (!self && teamRole !== 'owner' && teamRole !== 'admin') return reply.code(403).send({ error: '只有团队管理员可以移除成员' });
    const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, req.params.userId)));
    if (!m) return reply.code(404).send({ error: '成员不存在' });
    if (m.role === 'owner' && teamRole !== 'owner') return reply.code(403).send({ error: '管理员不能移除所有者' });
    if (m.role === 'owner' && (await ownerCount(teamId)) <= 1) return reply.code(400).send({ error: '团队至少要有一个所有者，请先把所有权交给别人' });
    if (self && (await myTeams(u.id)).length <= 1) return reply.code(400).send({ error: '这是你唯一的团队，不能退出' });
    await auditReq(req, { action: self ? 'member.leave' : 'member.remove', target: { type: 'user', id: m.userId }, summary: self ? '退出团队' : '移除成员' });
    await db.delete(schema.memberships).where(and(eq(schema.memberships.teamId, teamId), eq(schema.memberships.userId, m.userId)));
    // 被移除的人在这个团队的登录会话失效（会自动切到他的其他团队）
    await db.update(schema.sessions).set({ teamId: null }).where(and(eq(schema.sessions.userId, m.userId), eq(schema.sessions.teamId, teamId)));
    return { ok: true };
  });
}
