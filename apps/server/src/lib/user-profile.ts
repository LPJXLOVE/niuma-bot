/**
 * 用户画像与跨 Bot 通用偏好（User-Scoped Memory）。
 *
 * 解决实体归属错位：关于用户本人的身份、岗位、称呼、通用表达风格与工具习惯，
 * 归属于真实成员（ownerUserId），供同一成员的所有 Bot 使用，避免换一个 Bot 就重新自我介绍。
 */
import { ownedBy, memoryOwner } from './memory-owner.js';
import { and, desc, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { cleanMemory, looksSensitive, normMemory, trustFor, MEMORY_CONTENT_ERROR } from './memory.js';
import { computeEmbedding } from './memory-embed.js';

export const MAX_USER_PROFILES = 60;
export const USER_PROFILE_KINDS = ['identity', 'preference', 'style', 'workflow'] as const;
export type UserProfileKind = (typeof USER_PROFILE_KINDS)[number];

const isProfileKind = (x: unknown): x is UserProfileKind =>
  typeof x === 'string' && (USER_PROFILE_KINDS as readonly string[]).includes(x);

export async function listUserProfile(teamId: string, ownerUserId?: string | null) {
  ownerUserId = await memoryOwner({ teamId, ownerUserId });
  return db
    .select()
    .from(schema.userProfiles)
    .where(and(eq(schema.userProfiles.teamId, teamId), eq(schema.userProfiles.trust, 'trusted'), ownedBy(schema.userProfiles.ownerUserId, ownerUserId)))
    .orderBy(desc(schema.userProfiles.updatedAt))
    .limit(MAX_USER_PROFILES);
}

export async function saveUserProfileItem(
  teamId: string,
  input: {
    ownerUserId?: string | null;
    content: string;
    title?: string | null;
    kind?: string | null;
    source?: 'user' | 'bot' | 'reflection';
    taintedBy?: string | null;
  },
): Promise<{ ok: true; id: string; pending?: boolean; note?: string } | { ok: false; error: string }> {
  const ownerUserId = await memoryOwner({ teamId, ownerUserId: input.ownerUserId });
  if (!ownerUserId) return { ok: false, error: '无法确认用户画像归属' };
  const c = cleanMemory({ content: input.content, title: input.title });
  if (!c) return { ok: false, error: MEMORY_CONTENT_ERROR };
  if (looksSensitive(c.content)) {
    return { ok: false, error: '看起来包含密码或密钥，不能写进用户画像。' };
  }

  const existing = await db.select().from(schema.userProfiles).where(and(eq(schema.userProfiles.teamId, teamId), ownedBy(schema.userProfiles.ownerUserId, ownerUserId)));
  const key = normMemory(c.content);
  const dup = existing.find((x) => normMemory(x.content) === key);
  if (dup) return { ok: true, id: dup.id, note: '用户画像里已经记过了' };

  if (existing.length >= MAX_USER_PROFILES) {
    return { ok: false, error: `用户画像已达上限（${MAX_USER_PROFILES} 条），请先用 forget 删除过时条目。` };
  }

  const id = newId('uprof');
  const t = trustFor(input.taintedBy ?? null);
  const kind: UserProfileKind = isProfileKind(input.kind) ? input.kind : 'preference';
  await db.insert(schema.userProfiles).values({
    id,
    teamId,
    ownerUserId,
    content: c.content,
    title: c.title,
    kind,
    source: input.source ?? 'bot',
    ...t,
  });

  void computeEmbedding(teamId, `${c.title ?? ''}\n${c.content}`)
    .then(async (vec) => {
      if (vec) await db.update(schema.userProfiles).set({ embedding: vec }).where(eq(schema.userProfiles.id, id));
    })
    .catch(() => {});

  return {
    ok: true,
    id,
    pending: t.trust === 'pending',
    ...(t.trust === 'pending' ? { note: '这次读过外部内容，这条用户画像要用户在设置页确认后才会生效。' } : {}),
  };
}

export async function deleteUserProfileItem(
  teamId: string,
  id: string,
  allowUserOwned = false,
  ownerUserId?: string | null,
): Promise<{ ok: true; note?: string } | { ok: false; error: string }> {
  ownerUserId = await memoryOwner({ teamId, ownerUserId });
  const [row] = await db
    .select()
    .from(schema.userProfiles)
    .where(and(eq(schema.userProfiles.id, id), eq(schema.userProfiles.teamId, teamId), ownedBy(schema.userProfiles.ownerUserId, ownerUserId)))
    .limit(1);
  if (!row) return { ok: true, note: '该用户画像条目不存在或已删除' };
  if (row.source === 'user' && !allowUserOwned) {
    return { ok: false, error: '这是用户手动添加的用户画像，不能自动删除；如需移除请让用户在设置页操作。' };
  }
  await db.delete(schema.userProfiles).where(and(eq(schema.userProfiles.id, id), eq(schema.userProfiles.teamId, teamId), ownedBy(schema.userProfiles.ownerUserId, ownerUserId)));
  await (await import('./memory-context-store.js')).purgeMemoryContextReferences(id);
  return { ok: true };
}
