import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { schema } from '../db/index.js';
import { defaultAgentCwd } from './paths.js';

const isCloudPath = (p: string) => p === '/workspace' || p.startsWith('/workspace/');
const isHostAbsolute = (p: string) => path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p);

/**
 * 这个路径在云电脑上：模型 Bot 的 /workspace/… 和相对路径（相对 /workspace）；本机 Agent 通过云电脑工具产出的 /workspace/… 文件。
 * 模型 Bot 的本机绝对路径是没有云电脑时存在本机工作区里的（见 lib/workspace.ts），按本机文件处理。
 */
export const onCloud = (bot: typeof schema.bots.$inferSelect, p: string) =>
  bot.engine === 'model' ? isCloudPath(p) || !isHostAbsolute(p) : bot.agentConfig?.cloudComputer !== false && isCloudPath(p);

/** 读取 Bot 产出的文件（云电脑或本机 Agent 工作目录），用于发图片 */
export async function readBotFile(bot: typeof schema.bots.$inferSelect, p: string): Promise<Buffer | null> {
  try {
    if (onCloud(bot, p)) {
      // 没有云电脑时，模型 Bot 的 /workspace/… 和相对路径都落在本机工作区
      const ws = await import('./workspace.js');
      if (bot.engine === 'model' && (await ws.teamIsLocal(bot.teamId))) return ws.localReadBytes(agentRoot(bot), p);
      const norm = path.posix.normalize(p.startsWith('/') ? p : `/workspace/${p}`);
      if (!norm.startsWith('/workspace/')) return null;
      const { getSandbox } = await import('../sandbox/index.js');
      const res = await (await getSandbox(bot.teamId)).raw(norm, undefined, bot.id);
      return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
    }
    const root = await realpath(bot.agentConfig?.cwd || defaultAgentCwd(bot.id));
    const abs = await realpath(path.resolve(root, p));
    return abs.startsWith(root + path.sep) ? await readFile(abs) : null;
  } catch {
    return null;
  }
}

const IMG = /(?:`([^`\n]+?\.(?:png|jpe?g|gif|webp))`)|(\/[^\s`'"()<>（）【】，。；、]+?\.(?:png|jpe?g|gif|webp))(?=[\s`'"()<>（）【】，。；、:：]|$)|!?\[[^\]]*\]\(([^)\s]+\.(?:png|jpe?g|gif|webp))\)/gi;


/** 回复里提到的本地图片路径（最多 5 张），用于在聊天工具里直接发图 */
export const replyImages = (reply: string) =>
  [...new Set([...reply.matchAll(IMG)].map((m) => m[1] ?? m[2] ?? m[3]).filter((x) => x && !/^https?:/i.test(x)))].slice(0, 5);

/** 本机 Agent（Codex / Claude Code）的工作目录 */
export const agentRoot = (bot: typeof schema.bots.$inferSelect) => bot.agentConfig?.cwd || defaultAgentCwd(bot.id);

/**
 * 同一团队里所有 Bot 的本机工作目录（含曾经用过本机 Agent、后来切回模型引擎的 Bot）。
 * 委派或切换引擎后，对话里仍会引用这些本机目录中的历史文件；团队成员本来就能看每个 Bot 的文件，
 * 所以在任何一个 Bot 的对话里都可以打开。
 */
export async function teamAgentRoots(teamId: string) {
  const { db, schema: s } = await import('../db/index.js');
  const { eq } = await import('drizzle-orm');
  const bots = await db.select().from(s.bots).where(eq(s.bots.teamId, teamId));
  return bots.map((b) => ({ botId: b.id, root: agentRoot(b) }));
}

/**
 * 和这个对话有委派关系的本机 Agent 的工作目录：派任务给它的 Bot、它在这个对话里派出去的 Bot。
 * Claude Code 默认只能读自己的工作目录，把这些加进来（只读文件用，写还是在自己目录里）。
 */
export async function relatedAgentRoots(bot: typeof schema.bots.$inferSelect, conversationId: string, parentBotId?: string | null) {
  const { db, schema: s } = await import('../db/index.js');
  const { and, eq, inArray, ne } = await import('drizzle-orm');
  const children = await db.selectDistinct({ botId: s.runs.botId }).from(s.runs)
    .where(and(eq(s.runs.parentConversationId, conversationId), eq(s.runs.trigger, 'delegate')));
  const ids = [...new Set([...children.map((c) => c.botId), ...(parentBotId ? [parentBotId] : [])])].filter((id) => id !== bot.id);
  if (!ids.length) return [];
  const bots = await db.select().from(s.bots).where(and(inArray(s.bots.id, ids), eq(s.bots.teamId, bot.teamId), ne(s.bots.engine, 'model')));
  return [...new Set(bots.map(agentRoot))].filter((r) => r !== agentRoot(bot));
}
