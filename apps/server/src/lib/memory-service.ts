/**
 * 统一记忆写入与检索管线（Single Source of Truth）。
 *
 * 所有入口（remember / update_memory / forget / recall 工具、MCP 桥接、复盘、外部引擎标签）
 * 都经过这里的同一套校验、归一化去重、群聊边界、污点判定、TTL 与回收站备份，消除多通道语义漂移。
 */
import { ownedBy, memoryOwner } from './memory-owner.js';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { taintedBy } from './auto-review.js';
import { intentOf } from './auto-review-rules.js';
import { newId } from './id.js';
import {
  cleanMemory,
  defaultExpiresAt,
  isActive,
  isKind,
  looksSensitive,
  MEMORY_CONTENT_ERROR,
  normMemory,
  searchMemories,
  titleOf,
  trustFor,
  type MemoryKind,
} from './memory.js';
import { computeEmbedding } from './memory-embed.js';
import { trashMemory } from './memory-trash.js';
import { isGroundedInUserUtterances } from './reflect-ground.js';

export interface MemoryActor {
  botId: string;
  teamId: string;
  ownerUserId?: string | null;
  conversationId?: string | null;
  runId?: string | null;
  source?: 'user' | 'bot' | 'reflection';
  /** 显式覆盖污点来源（例如复盘时已做过 groundedInUser 核验） */
  taintedOverride?: string | null;
  trashReason?: 'consolidate' | 'reflect' | 'sync' | 'forget';
  pendingNote?: string | null;
}

export interface UpsertMemoryInput {
  content: string;
  title?: string | null;
  type?: string | null;
  ttlDays?: number | null;
  /** user：写入跨 Bot 共享的用户画像；bot（默认）：写入当前 Bot 长期记忆 */
  scope?: 'bot' | 'user';
}

export type MemoryOpResult =
  | { ok: true; id: string; scope: 'bot' | 'user'; pending?: boolean; note?: string; updated?: boolean }
  | { ok: false; error: string };

function extractUserText(c: any): string {
  const inner = c?.content ?? c;
  if (typeof inner === 'string') return inner;
  if (!Array.isArray(inner)) return '';
  return inner.filter((p: any) => p?.type === 'text').map((p: any) => String(p.text ?? '')).join('\n');
}

async function resolveTaint(actor: MemoryActor, content?: string): Promise<string | null> {
  if (actor.taintedOverride !== undefined) return actor.taintedOverride;
  if (!actor.runId) return null;
  const taint = await taintedBy(actor.runId).catch(() => null);
  if (!taint) return null;
  // 读过外部内容时，核对记忆正文是否出自本对话中用户本人的原话；出自用户原话则免审放行，避免误报打扰
  if (content && actor.conversationId) {
    const recentUsers = await db
      .select({ content: schema.messages.content })
      .from(schema.messages)
      .where(and(eq(schema.messages.conversationId, actor.conversationId), eq(schema.messages.role, 'user')))
      .orderBy(desc(schema.messages.seq))
      .limit(10)
      .catch(() => []);
    const userTexts = recentUsers.map((m) => intentOf(extractUserText(m.content))).filter((x): x is string => !!x);
    if (isGroundedInUserUtterances(content, userTexts)) return null;
  }
  return taint;
}

/** 异步计算并回填 embedding（不阻塞主流程） */
function backfillEmbedding(table: 'memories' | 'user_profiles' | 'team_memories', id: string, teamId: string, text: string, expectedVersion: number) {
  void computeEmbedding(teamId, text)
    .then(async (vec) => {
      if (!vec) return;
      if (table === 'memories') await db.update(schema.memories).set({ embedding: vec }).where(and(eq(schema.memories.id, id), eq(schema.memories.version, expectedVersion)));
      else if (table === 'user_profiles') await db.update(schema.userProfiles).set({ embedding: vec }).where(eq(schema.userProfiles.id, id));
      else await db.update(schema.teamMemories).set({ embedding: vec }).where(eq(schema.teamMemories.id, id));
    })
    .catch(() => {});
}

/** 写入一条记忆（支持 bot 私有记忆与跨 Bot 共享的 user 画像） */
export async function rememberMemory(actor: MemoryActor, input: UpsertMemoryInput): Promise<MemoryOpResult> {
  const ownerUserId = await memoryOwner(actor);
  if (!ownerUserId) return { ok: false, error: '无法确认记忆归属，请在登录成员的对话中保存。' };
  const m = cleanMemory({ content: input.content, title: input.title, kind: input.type });
  if (!m) return { ok: false, error: MEMORY_CONTENT_ERROR };
  if (looksSensitive(`${m.title ?? ''}\n${m.content}`)) {
    return { ok: false, error: '看起来包含密码或密钥，不能写进长期记忆。需要的话让用户把它存进保险箱。' };
  }

  // 用户画像层（跨所有 Bot 共享）
  if (input.scope === 'user') {
    const { saveUserProfileItem } = await import('./user-profile.js');
    const taint = await resolveTaint(actor, m.content);
    const res = await saveUserProfileItem(actor.teamId, {
      ownerUserId,
      content: m.content,
      title: m.title,
      source: actor.source ?? 'bot',
      taintedBy: taint,
    });
    if (!res.ok) return res;
    return { ok: true, id: res.id, scope: 'user', pending: res.pending, note: res.note };
  }

  // 群聊边界：项目目录/SOP 走群看板，不污染个人记忆
  if (m.kind === 'project' && actor.conversationId) {
    const [conv] = await db.select({ kind: schema.conversations.kind }).from(schema.conversations).where(eq(schema.conversations.id, actor.conversationId));
    if (conv?.kind === 'group') {
      return {
        ok: false,
        error: '当前在群聊中：共享目录、SOP 与期次项目进展请用 board_update（project / notes）维护，不要写进个人长期记忆（以免污染单聊和其他群）。仅跨群通用的用户偏好（type=user / feedback）才用 remember。',
      };
    }
  }

  // 归一化去重（所有通道一致）
  const existing = await db.select({ id: schema.memories.id, content: schema.memories.content }).from(schema.memories).where(and(eq(schema.memories.botId, actor.botId), ownedBy(schema.memories.ownerUserId, ownerUserId)));
  const key = normMemory(m.content);
  const dup = existing.find((x) => normMemory(x.content) === key);
  if (dup) return { ok: true, id: dup.id, scope: 'bot', note: '已经记过了' };

  const id = newId('mem');
  const taint = await resolveTaint(actor, m.content);
  const t = trustFor(taint);
  if (t.trust === 'pending' && actor.pendingNote) t.trustNote = actor.pendingNote;
  const expiresAt = defaultExpiresAt(m.kind, input.ttlDays);
  await db.insert(schema.memories).values({
    id,
    botId: actor.botId,
    ownerUserId,
    content: m.content,
    title: m.title,
    kind: m.kind,
    source: actor.source ?? 'bot',
    conversationId: actor.conversationId ?? null,
    expiresAt,
    ...t,
  });
  if (t.trust === 'trusted') backfillEmbedding('memories', id, actor.teamId, `${m.title ?? ''}\n${m.content}`, 1);
  return {
    ok: true,
    id,
    scope: 'bot',
    pending: t.trust === 'pending',
    ...(t.trust === 'pending' ? { note: '这次读过外部内容，这条记忆要用户在设置页确认后才会生效。' } : {}),
  };
}

/** 原地更新一条已有记忆（替代先 forget 再 remember；受只读保护、污点保护、回收站备份） */
export async function updateMemory(
  actor: MemoryActor,
  input: { id: string; content: string; title?: string | null; type?: string | null; ttlDays?: number | null; expectedVersion?: number },
): Promise<MemoryOpResult> {
  const ownerUserId = await memoryOwner(actor);
  const m = cleanMemory({ content: input.content, title: input.title, kind: input.type });
  if (!m) return { ok: false, error: MEMORY_CONTENT_ERROR };
  if (looksSensitive(`${m.title ?? ''}\n${m.content}`)) {
    return { ok: false, error: '看起来包含密码或密钥，不能写进长期记忆。需要的话让用户把它存进保险箱。' };
  }

  const [old] = await db.select().from(schema.memories).where(and(eq(schema.memories.id, input.id), eq(schema.memories.botId, actor.botId), ownedBy(schema.memories.ownerUserId, ownerUserId))).limit(1);
  if (!old) return { ok: false, error: '要更新的记忆不存在，请先用 recall 确认 ID。' };
  if (input.expectedVersion !== undefined && old.version !== input.expectedVersion) return { ok: false, error: '记忆版本冲突，请重新读取后再修改。' };
  if (old.trust === 'pending' && actor.source !== 'user') return { ok: false, error: '这条记忆还在等用户确认，不能自动修改。' };
  if (old.source === 'user' && actor.source !== 'user') {
    return { ok: false, error: '这是用户手动添加的记忆，只读，不能自动修改；如需变更请让用户在设置页操作。' };
  }

  const taint = await resolveTaint(actor, m.content);
  const nextKind: MemoryKind | null = m.kind ?? (isKind(old.kind) ? old.kind : null);
  const nextTitle = m.title ?? old.title;
  const expiresAt = input.ttlDays !== undefined ? defaultExpiresAt(nextKind, input.ttlDays) : old.expiresAt;

  if (taint) {
    // 读过外部内容后的改写：不动原记忆，作为待确认的新条目供用户审阅
    const id = newId('mem');
    await db.insert(schema.memories).values({
      id,
      botId: actor.botId,
      ownerUserId,
      content: m.content,
      title: nextTitle,
      kind: nextKind,
      source: actor.source ?? 'bot',
      conversationId: actor.conversationId ?? null,
      expiresAt,
      trust: 'pending',
      trustNote: `读过「${taint}」的内容之后想把「${titleOf(old)}」改写成这样`,
    });
    return { ok: true, id, scope: 'bot', pending: true, note: '这次读过外部内容，改写结果已放入待确认列表，原记忆保持不变。' };
  }

  await trashMemory(actor.botId, {
    id: old.id,
    ownerUserId,
    content: old.content,
    title: old.title ?? null,
    kind: old.kind ?? null,
    reason: actor.trashReason ?? (actor.source === 'reflection' ? 'reflect' : 'sync'),
    how: 'rewrite',
  }).catch(() => {});

  const changed = await db
    .update(schema.memories)
    .set({
      content: m.content,
      title: nextTitle,
      kind: nextKind,
      expiresAt,
      embedding: null,
      source: actor.source ?? old.source,
      ...(actor.conversationId ? { conversationId: actor.conversationId } : {}),
      updatedAt: new Date(),
      version: sql`${schema.memories.version} + 1`,
    })
    .where(and(eq(schema.memories.id, old.id), eq(schema.memories.botId, actor.botId), eq(schema.memories.version, old.version)))
    .returning({ id: schema.memories.id });
  if (!changed.length) return { ok: false, error: '记忆版本冲突，请重新读取后再修改。' };

  backfillEmbedding('memories', old.id, actor.teamId, `${nextTitle ?? ''}\n${m.content}`, old.version + 1);
  return { ok: true, id: old.id, scope: 'bot', updated: true };
}

/** 删除一条记忆（保护用户手动记忆，原文进回收站 7 天） */
export async function forgetMemory(actor: MemoryActor, id: string, expectedVersion?: number): Promise<{ ok: true; note?: string } | { ok: false; error: string }> {
  // 支持删除用户画像条目（uprof_ 前缀）
  const ownerUserId = await memoryOwner(actor);
  if (id.startsWith('uprof_')) {
    const { deleteUserProfileItem } = await import('./user-profile.js');
    return deleteUserProfileItem(actor.teamId, id, actor.source === 'user', ownerUserId);
  }
  const [row] = await db.select().from(schema.memories).where(and(eq(schema.memories.id, id), eq(schema.memories.botId, actor.botId), ownedBy(schema.memories.ownerUserId, ownerUserId))).limit(1);
  if (!row) return { ok: true, note: '记忆不存在或已删除' };
  if (expectedVersion !== undefined && row.version !== expectedVersion) return { ok: false, error: '记忆版本冲突，请重新读取后再删除。' };
  if (row.source === 'user' && actor.source !== 'user') {
    return { ok: false, error: '这是用户手动添加的记忆，不能自动删除；如需移除请让用户在设置页操作。' };
  }
  await trashMemory(actor.botId, {
    id: row.id,
    ownerUserId,
    content: row.content,
    title: row.title,
    kind: row.kind,
    reason: actor.trashReason ?? (actor.source === 'reflection' ? 'reflect' : 'forget'),
    how: 'delete',
  }).catch(() => {});
  const removed = await db.delete(schema.memories).where(and(eq(schema.memories.id, id), eq(schema.memories.botId, actor.botId), eq(schema.memories.version, row.version))).returning({ id: schema.memories.id });
  if (!removed.length) return { ok: false, error: '记忆版本冲突，请重新读取后再删除。' };
  await (await import('./memory-context-store.js')).purgeMemoryContextReferences(id);
  return { ok: true };
}

/** 闭环遥测：记录被命中/召回的记忆（异步 fire-and-forget，不阻塞主路径） */
export function touchMemories(ids: { bot?: string[]; team?: string[]; user?: string[] }) {
  const now = new Date();
  if (ids.bot?.length) {
    void db
      .update(schema.memories)
      .set({ hitCount: sql`${schema.memories.hitCount} + 1`, lastRecalledAt: now })
      .where(inArray(schema.memories.id, ids.bot))
      .catch(() => {});
  }
  if (ids.team?.length) {
    void db
      .update(schema.teamMemories)
      .set({ hitCount: sql`${schema.teamMemories.hitCount} + 1`, lastRecalledAt: now })
      .where(inArray(schema.teamMemories.id, ids.team))
      .catch(() => {});
  }
  if (ids.user?.length) {
    void db
      .update(schema.userProfiles)
      .set({ hitCount: sql`${schema.userProfiles.hitCount} + 1`, lastRecalledAt: now })
      .where(inArray(schema.userProfiles.id, ids.user))
      .catch(() => {});
  }
}

/** 统一跨层召回：同时检索 user 画像 + team 共识 + bot 长期记忆，支持混合检索并自动累加命中遥测 */
export async function recallMemories(
  botId: string,
  teamId: string,
  opts: { ids?: string[]; query?: string; limit?: number; ownerUserId?: string | null; conversationId?: string; runId?: string },
) {
  const ownerUserId = await memoryOwner({ teamId, ...opts });
  const [botRows, teamRows, userRows, queryEmbedding] = await Promise.all([
    db.select().from(schema.memories).where(and(eq(schema.memories.botId, botId), eq(schema.memories.trust, 'trusted'), ownedBy(schema.memories.ownerUserId, ownerUserId))).orderBy(desc(schema.memories.updatedAt)),
    db.select().from(schema.teamMemories).where(eq(schema.teamMemories.teamId, teamId)).orderBy(desc(schema.teamMemories.updatedAt)),
    db.select().from(schema.userProfiles).where(and(eq(schema.userProfiles.teamId, teamId), eq(schema.userProfiles.trust, 'trusted'), ownedBy(schema.userProfiles.ownerUserId, ownerUserId))).orderBy(desc(schema.userProfiles.updatedAt)),
    opts.query?.trim() ? computeEmbedding(teamId, opts.query) : Promise.resolve(null),
  ]);

  const now = Date.now();
  const all = [
    ...userRows.filter((m) => isActive(m, now)).map((m) => ({ ...m, scope: 'user' as const })),
    ...teamRows.filter((m) => isActive(m, now)).map((m) => ({ ...m, scope: 'team' as const })),
    ...botRows.filter((m) => isActive(m, now)).map((m) => ({ ...m, scope: 'bot' as const })),
  ];
  const limit = opts.limit ?? 12;
  const picked = [
    ...(opts.ids?.length ? all.filter((m) => opts.ids!.includes(m.id)) : []),
    ...(opts.query ? searchMemories(all, opts.query, limit, queryEmbedding) : []),
  ];
  const seen = new Set<string>();
  const list = picked.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true))).slice(0, limit);

  // 闭环遥测：记录命中的记忆
  if (list.length) {
    touchMemories({
      bot: list.filter((m) => m.scope === 'bot').map((m) => m.id),
      team: list.filter((m) => m.scope === 'team').map((m) => m.id),
      user: list.filter((m) => m.scope === 'user').map((m) => m.id),
    });
  }

  return {
    memories: list.map((m) => ({
      id: m.id,
      scope: m.scope,
      type: m.kind,
      title: titleOf(m),
      content: m.content,
      hitCount: m.hitCount,
      updatedAt: m.updatedAt,
    })),
    ...(list.length ? {} : { note: '没有找到匹配的记忆' }),
  };
}
