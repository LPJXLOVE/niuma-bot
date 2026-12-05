import { and, desc, eq, sql, type AnyColumn } from 'drizzle-orm';
import { db, schema } from '../db/index.js';

/** Never substitute teamId for a person's identity. No identity means no personal recall. */
export const ownedBy = (column: AnyColumn, ownerUserId?: string | null) =>
  ownerUserId ? eq(column, ownerUserId) : sql`false`;

export async function soleTeamUser(teamId: string): Promise<string | null> {
  const members = await db.select({ id: schema.memberships.userId }).from(schema.memberships)
    .where(eq(schema.memberships.teamId, teamId)).limit(2);
  return members.length === 1 ? members[0].id : null;
}

export async function memoryOwner(actor: { teamId: string; ownerUserId?: string | null; conversationId?: string | null; runId?: string | null }): Promise<string | null> {
  if (actor.ownerUserId !== undefined) return actor.ownerUserId;
  if (actor.conversationId) {
    const [msg] = await db.select({ id: schema.messages.authorUserId }).from(schema.messages)
      .where(and(eq(schema.messages.conversationId, actor.conversationId), eq(schema.messages.role, 'user'),
        ...(actor.runId ? [eq(schema.messages.runId, actor.runId)] : [])))
      .orderBy(desc(schema.messages.seq)).limit(1);
    if (msg?.id) return msg.id;
  }
  return soleTeamUser(actor.teamId);
}

/** A mixed-author transcript cannot be attributed to any one person. */
export function soleTranscriptUser(messages: { role: string; authorUserId?: string | null }[]): string | null {
  const users = messages.filter(m => m.role === 'user');
  const ids = new Set(users.map(m => m.authorUserId));
  return ids.size === 1 && users[0]?.authorUserId ? users[0].authorUserId : null;
}
