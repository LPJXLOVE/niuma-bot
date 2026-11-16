/**
 * Bot 正在工作时你又发的消息（追加消息）。
 *
 * - 模型 API 的 Bot：下一步开始前交给它（steering），它会带着这条继续做。
 * - 本机 Codex / Claude Code、带附件的消息、来不及交给它的：这一轮结束后合并成一条，马上接着处理。
 *
 * 存在 Redis 里（哈希：id → 内容），交给 Bot 后由那次运行按实际位置写进对话记录。
 */
import { publish } from './events.js';
import { redis } from './redis.js';
import { newId } from './id.js';
import type { Attachment } from './media.js';

export interface Followup {
  id: string;
  text: string;
  attachments: Attachment[];
  authorUserId: string | null;
  createdAt: string;
  /** queued：在等；sending：正在交给 Bot；delivered：已经交给 Bot（第 step 步） */
  status: 'queued' | 'sending' | 'delivered';
  runId?: string;
  step?: number;
}

const KEY = (conversationId: string) => `followups:${conversationId}`;
export const followupChannel = (conversationId: string) => `followups:new:${conversationId}`;

export async function listFollowups(conversationId: string): Promise<Followup[]> {
  const all = await redis.hvals(KEY(conversationId));
  return all.map((x) => JSON.parse(x) as Followup).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function changed(conversationId: string) {
  await publish(conversationId, { type: 'followups', items: (await listFollowups(conversationId)).map(view) });
}

/** 给前端看的（附件只要名字） */
export const view = (f: Followup) => ({ id: f.id, text: f.text, attachments: f.attachments.map((a) => ({ id: a.id, name: a.name, mediaType: a.mediaType, size: a.size })), status: f.status, step: f.step ?? null, createdAt: f.createdAt });

export async function addFollowup(conversationId: string, f: { text: string; attachments: Attachment[]; authorUserId: string | null }) {
  const item: Followup = { id: newId('fu'), ...f, createdAt: new Date().toISOString(), status: 'queued' };
  await redis.multi().hset(KEY(conversationId), item.id, JSON.stringify(item)).expire(KEY(conversationId), 7 * 86_400).exec();
  await redis.publish(followupChannel(conversationId), item.id);
  await changed(conversationId);
  return item;
}

export async function updateFollowup(conversationId: string, id: string, patch: Partial<Followup>) {
  const raw = await redis.hget(KEY(conversationId), id);
  if (!raw) return null;
  const next = { ...(JSON.parse(raw) as Followup), ...patch };
  await redis.hset(KEY(conversationId), id, JSON.stringify(next));
  await changed(conversationId);
  return next;
}

export async function removeFollowups(conversationId: string, ids: string[], notify = true) {
  if (!ids.length) return;
  await redis.hdel(KEY(conversationId), ...ids);
  if (notify) await changed(conversationId);
}

/** 撤回还没交给 Bot 的消息 */
export async function cancelFollowup(conversationId: string, id: string) {
  const raw = await redis.hget(KEY(conversationId), id);
  if (!raw) return 'missing' as const;
  if ((JSON.parse(raw) as Followup).status !== 'queued') return 'sending' as const;
  await removeFollowups(conversationId, [id]);
  return 'ok' as const;
}

/**
 * 这一轮结束了：还没交给 Bot 的追加消息合并成一条，接着处理。
 * 对话被别的任务（比如委派结果）占用时留着，等那一轮结束再来。
 */
export async function drainFollowups(conversationId: string) {
  const items = await listFollowups(conversationId);
  // 已经交给 Bot 的应该已由那次运行写进记录；万一残留，丢掉
  const stale = items.filter((f) => f.status === 'delivered').map((f) => f.id);
  const rest = items.filter((f) => f.status !== 'delivered');
  if (stale.length) await removeFollowups(conversationId, stale, !rest.length);
  if (!rest.length) return null;
  const { db, schema } = await import('../db/index.js');
  const { eq } = await import('drizzle-orm');
  const [conv] = await db.select({ botId: schema.conversations.botId, kind: schema.conversations.kind }).from(schema.conversations).where(eq(schema.conversations.id, conversationId));
  if (!conv || conv.kind === 'group') return null;
  // 先拿走（避免新一轮开始时又被当成追加消息），开不了再放回去
  await removeFollowups(conversationId, rest.map((f) => f.id), false);
  const { startRun } = await import('../queue/index.js');
  try {
    const r = await startRun({
      botId: conv.botId, conversationId, trigger: 'user',
      text: rest.map((f) => f.text).filter(Boolean).join('\n\n'),
      attachments: rest.flatMap((f) => f.attachments).slice(0, 10),
      authorUserId: rest[0].authorUserId,
    });
    await changed(conversationId);
    return r;
  } catch (e: any) {
    await redis.hset(KEY(conversationId), Object.fromEntries(rest.map((f) => [f.id, JSON.stringify({ ...f, status: 'queued', runId: undefined })])));
    await changed(conversationId);
    if (e?.statusCode === 409) return null;
    throw e;
  }
}
