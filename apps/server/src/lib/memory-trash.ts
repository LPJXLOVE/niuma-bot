/**
 * 记忆回收站：被自动整理、复盘、文件回写改写或删除的记忆，原文在这里放 7 天，方便找回。
 *
 * 为什么不放在审计日志里：审计日志是长期保留的，用户删除一条记忆之后原文还留在里面，「忘记」就不算真的忘记。
 * 这里放在 Redis、7 天自动过期；用户自己删除一条记忆时，它的回收站副本也一起清掉（purgeTrash）。
 * 审计日志只记「改了几条、哪些 id、多长」，不记内容。
 */
import { createHash } from 'node:crypto';
import { redis } from './redis.js';

export const TRASH_TTL_SECONDS = 7 * 86_400;
const key = (botId: string) => `memtrash:${botId}`;

export interface TrashedMemory {
  id: string;
  ownerUserId?: string | null;
  content: string;
  title: string | null;
  kind: string | null;
  /** 为什么进回收站：consolidate（整理）、reflect（复盘）、sync（文件回写）、forget（Bot 主动删除） */
  reason: 'consolidate' | 'reflect' | 'sync' | 'forget';
  /** delete：被删除；rewrite：被改写（这是改写前的内容） */
  how: 'delete' | 'rewrite';
  at: string;
}

export async function trashMemory(botId: string, m: Omit<TrashedMemory, 'at'>) {
  const at = new Date().toISOString();
  await redis.hset(key(botId), `${m.id}:${Date.now()}`, JSON.stringify({ ...m, at }));
  await redis.expire(key(botId), TRASH_TTL_SECONDS);
}

export async function listTrash(botId: string, ownerUserId?: string | null): Promise<TrashedMemory[]> {
  const all = await redis.hvals(key(botId));
  return all
    .map((x) => JSON.parse(x) as TrashedMemory)
    .filter(m => ownerUserId === undefined || (!!ownerUserId && m.ownerUserId === ownerUserId))
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** 用户自己删除一条记忆：它在回收站里的所有副本一并清掉 */
export async function purgeTrash(botId: string, memoryId: string) {
  const fields = (await redis.hkeys(key(botId))).filter((f) => f.startsWith(`${memoryId}:`));
  if (fields.length) await redis.hdel(key(botId), ...fields);
}

/** 审计日志里代替原文：长度和一个短指纹（同一段文字指纹相同，但看不出内容） */
export const fingerprint = (text: string) => ({ chars: text.length, sha: createHash('sha256').update(text).digest('hex').slice(0, 10) });
