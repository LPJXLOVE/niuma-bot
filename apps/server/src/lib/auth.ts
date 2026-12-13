import { createHash, randomBytes, scrypt as _scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { and, asc, eq, gt } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { redis } from './redis.js';

const scrypt = promisify(_scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const SESSION_COOKIE = 'ob_session';
export const SESSION_DAYS = 30;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [algo, salt, key] = stored.split('$');
  if (algo !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), expected.length);
  return timingSafeEqual(expected, got);
}

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

export async function createSession(userId: string, teamId?: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.insert(schema.sessions).values({ id: hashToken(token), userId, teamId: teamId ?? null, expiresAt: new Date(Date.now() + SESSION_DAYS * 86400_000) });
  return token;
}

import type { TeamRole } from '@openbot/contracts';
export type { TeamRole } from '@openbot/contracts';
export interface SessionUser { id: string; email: string; role: 'owner' | 'member'; teamId: string; teamRole: TeamRole; sessionId: string }

/** 会话 → 用户 + 当前团队。当前团队无效时自动切到用户加入的第一个团队 */
export async function userFromSession(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const sid = hashToken(token);
  const [row] = await db
    .select({ id: schema.users.id, email: schema.users.email, role: schema.users.role, teamId: schema.sessions.teamId })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(and(eq(schema.sessions.id, sid), gt(schema.sessions.expiresAt, new Date())));
  if (!row) return null;
  const mems = await db.select().from(schema.memberships).where(eq(schema.memberships.userId, row.id)).orderBy(asc(schema.memberships.createdAt));
  if (!mems.length) return null;
  let m = mems.find((x) => x.teamId === row.teamId);
  if (!m) {
    m = mems[0];
    await db.update(schema.sessions).set({ teamId: m.teamId }).where(eq(schema.sessions.id, sid));
  }
  return { id: row.id, email: row.email, role: row.role, teamId: m.teamId, teamRole: m.role, sessionId: sid };
}

export const switchSessionTeam = (sessionId: string, teamId: string) => db.update(schema.sessions).set({ teamId }).where(eq(schema.sessions.id, sessionId));

export const deleteSession = (token: string) => db.delete(schema.sessions).where(eq(schema.sessions.id, hashToken(token)));

/** 从 Cookie 头里取会话 token（WebSocket 升级请求没有经过 cookie 插件） */
export function tokenFromCookieHeader(header: string | undefined): string | undefined {
  return header?.split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
}

/** 常量时间校验 Authorization: Bearer <ADMIN_TOKEN>（不接受 URL query 传参，避免泄露进代理日志） */
export function adminTokenMatches(authHeader: string | undefined, expected: string): boolean {
  if (!expected || !authHeader || !authHeader.startsWith('Bearer ')) return false;
  const got = Buffer.from(authHeader.slice(7));
  const exp = Buffer.from(expected);
  return got.length === exp.length && timingSafeEqual(got, exp);
}

/** 登录限速（Redis 共享）：同一 IP 15 分钟内最多 10 次失败，支持多副本且自动过期 */
const LOGIN_FAIL_PREFIX = 'auth:login-fail:';
const LOGIN_FAIL_MAX = 10;
const LOGIN_FAIL_TTL_SEC = 15 * 60;
const loginFailKey = (ip: string) => `${LOGIN_FAIL_PREFIX}${ip}`;

export async function loginBlocked(ip: string): Promise<boolean> {
  const n = Number((await redis.get(loginFailKey(ip))) ?? 0);
  return n >= LOGIN_FAIL_MAX;
}

export async function recordLoginFailure(ip: string): Promise<void> {
  const key = loginFailKey(ip);
  await redis.multi().incr(key).expire(key, LOGIN_FAIL_TTL_SEC).exec();
}

export async function clearLoginFailures(ip: string): Promise<void> {
  await redis.del(loginFailKey(ip));
}

/** 仅测试环境使用：清空登录限流 */
export async function resetLoginFailures(): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${LOGIN_FAIL_PREFIX}*`, 'COUNT', 200);
    cursor = next;
    if (keys.length) await redis.del(...keys);
  } while (cursor !== '0');
}
