import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { schema } from '../db/index.js';
import { defaultAgentCwd } from './paths.js';

/** 这个路径在云电脑上：模型 Bot 的所有文件；本机 Agent 通过云电脑工具产出的 /workspace/… 文件 */
export const onCloud = (bot: typeof schema.bots.$inferSelect, p: string) =>
  bot.engine === 'model' || (bot.agentConfig?.cloudComputer !== false && p.startsWith('/workspace/'));

/** 读取 Bot 产出的文件（云电脑或本机 Agent 工作目录），用于发图片 */
export async function readBotFile(bot: typeof schema.bots.$inferSelect, p: string): Promise<Buffer | null> {
  try {
    if (onCloud(bot, p)) {
      const norm = path.posix.normalize(p.startsWith('/') ? p : `/workspace/${p}`);
      if (!norm.startsWith('/workspace/')) return null;
      const { getSandbox } = await import('../sandbox/index.js');
      const res = await (await getSandbox(bot.teamId)).raw(norm);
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
