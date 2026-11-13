import type { FastifyRequest } from 'fastify';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';

export type Actor = { type: 'user' | 'bot' | 'system'; id?: string | null; name: string };

export interface AuditEntry {
  teamId: string;
  actor: Actor;
  action: string;
  target?: { type: string; id: string };
  summary: string;
  detail?: unknown;
  status?: 'ok' | 'error' | 'denied';
}

/** 截短过长的值，避免审计表膨胀 */
function compact(v: unknown, max = 2000): unknown {
  const s = JSON.stringify(v ?? null);
  if (s.length <= max) return v;
  return { truncated: true, preview: s.slice(0, max) };
}

/** 记录一条审计日志。永远不抛错：审计失败不能影响业务 */
export async function audit(e: AuditEntry) {
  try {
    await db.insert(schema.auditLogs).values({
      id: newId('aud'),
      teamId: e.teamId,
      actorType: e.actor.type,
      actorId: e.actor.id ?? null,
      actorName: e.actor.name,
      action: e.action,
      targetType: e.target?.type ?? null,
      targetId: e.target?.id ?? null,
      summary: e.summary.slice(0, 500),
      detail: e.detail === undefined ? null : (compact(e.detail) as any),
      status: e.status ?? 'ok',
    });
  } catch (err) {
    console.error('[audit] failed', err);
  }
}

/** 请求的操作者：登录用户，或 ADMIN_TOKEN 脚本 */
export function actorOf(req: FastifyRequest): Actor {
  const u = (req as any).user;
  return u ? { type: 'user', id: u.id, name: u.email } : { type: 'system', name: 'ADMIN_TOKEN' };
}

export const auditReq = (req: FastifyRequest, e: Omit<AuditEntry, 'teamId' | 'actor'>) =>
  audit({ ...e, teamId: (req as any).tenant.teamId, actor: actorOf(req) });
