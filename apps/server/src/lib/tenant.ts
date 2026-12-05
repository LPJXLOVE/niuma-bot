import { ownedBy } from './memory-owner.js';
/**
 * 多团队隔离：每个请求都带着当前团队；按 ID 读取资源时校验它属于这个团队。
 * 不属于时一律返回 404（不暴露别的团队的资源是否存在）。
 */
import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { db, schema } from '../db/index.js';
import type { TeamRole } from './auth.js';

export interface Tenant { teamId: string; teamRole: TeamRole; userId: string | null }

export const tenant = (req: FastifyRequest): Tenant => {
  const t = (req as any).tenant as Tenant | undefined;
  if (!t) throw Object.assign(new Error('请先登录'), { statusCode: 401 });
  return t;
};

const notFound = (what: string) => Object.assign(new Error(`${what}不存在`), { statusCode: 404 });

export function requireTeamAdmin(req: FastifyRequest) {
  const t = tenant(req);
  if (t.teamRole !== 'owner' && t.teamRole !== 'admin') throw Object.assign(new Error('只有团队管理员可以这样做'), { statusCode: 403 });
  return t;
}

export async function botOf(req: FastifyRequest, botId: string) {
  const [b] = await db.select().from(schema.bots).where(and(eq(schema.bots.id, botId), eq(schema.bots.teamId, tenant(req).teamId)));
  if (!b) throw notFound('Bot ');
  return b;
}

export async function providerOf(req: FastifyRequest, id: string) {
  const [p] = await db.select().from(schema.providers).where(and(eq(schema.providers.id, id), eq(schema.providers.teamId, tenant(req).teamId)));
  if (!p) throw notFound('服务商');
  return p;
}

export async function conversationOf(req: FastifyRequest, id: string) {
  const [r] = await db
    .select({ c: schema.conversations })
    .from(schema.conversations)
    .innerJoin(schema.bots, eq(schema.bots.id, schema.conversations.botId))
    .where(and(eq(schema.conversations.id, id), eq(schema.bots.teamId, tenant(req).teamId)));
  if (!r) throw notFound('对话');
  return r.c;
}

export async function runOf(req: FastifyRequest, id: string) {
  const [r] = await db
    .select({ r: schema.runs })
    .from(schema.runs)
    .innerJoin(schema.bots, eq(schema.bots.id, schema.runs.botId))
    .where(and(eq(schema.runs.id, id), eq(schema.bots.teamId, tenant(req).teamId)));
  if (!r) throw notFound('任务');
  return r.r;
}

export async function approvalOf(req: FastifyRequest, id: string) {
  const [r] = await db
    .select({ a: schema.approvals })
    .from(schema.approvals)
    .innerJoin(schema.bots, eq(schema.bots.id, schema.approvals.botId))
    .where(and(eq(schema.approvals.id, id), eq(schema.bots.teamId, tenant(req).teamId)));
  if (!r) throw notFound('审批');
  return r.a;
}

/** 记忆 / 技能 / 定时任务：通过所属 Bot 校验团队 */
export async function childOf<T extends typeof schema.memories | typeof schema.skills | typeof schema.routines>(req: FastifyRequest, table: T, id: string, what: string) {
  const [r] = await db
    .select({ x: table as any })
    .from(table as any)
    .innerJoin(schema.bots, eq(schema.bots.id, (table as any).botId))
    .where(and(eq((table as any).id, id), eq(schema.bots.teamId, tenant(req).teamId), ...(table === schema.memories ? [ownedBy(schema.memories.ownerUserId, tenant(req).userId)] : [])));
  if (!r) throw notFound(what);
  return (r as any).x as T['$inferSelect'];
}

export async function secretOf(req: FastifyRequest, id: string) {
  const [s] = await db.select().from(schema.secrets).where(and(eq(schema.secrets.id, id), eq(schema.secrets.teamId, tenant(req).teamId)));
  if (!s) throw notFound('凭据');
  return s;
}
