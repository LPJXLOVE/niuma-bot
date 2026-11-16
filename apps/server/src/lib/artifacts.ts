import { realpath, stat } from 'node:fs/promises';
import nodePath from 'node:path';
import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { agentRoot, onCloud } from './bot-files.js';
import { mimeOf } from './media.js';

export const MAX_PAGE_BYTES = 5 * 1024 * 1024;
type Bot = typeof schema.bots.$inferSelect;

/** 发布（或更新）网页报告 */
export async function publishPage(opts: { bot: Bot; conversationId: string | null; title: string; html: string; description?: string; pageId?: string }) {
  if (Buffer.byteLength(opts.html) > MAX_PAGE_BYTES) throw new Error('网页太大（上限 5MB），请精简内容或把大图片放到文件里');
  if (opts.pageId) {
    const [p] = await db
      .select()
      .from(schema.artifacts)
      .where(and(eq(schema.artifacts.id, opts.pageId), eq(schema.artifacts.teamId, opts.bot.teamId), eq(schema.artifacts.kind, 'page')));
    if (!p) throw new Error('要更新的页面不存在');
    const [u] = await db
      .update(schema.artifacts)
      .set({ html: opts.html, title: opts.title, description: opts.description ?? p.description, version: p.version + 1, updatedAt: new Date() })
      .where(eq(schema.artifacts.id, p.id))
      .returning();
    return u;
  }
  const [row] = await db
    .insert(schema.artifacts)
    .values({
      id: newId('art'),
      teamId: opts.bot.teamId,
      botId: opts.bot.id,
      conversationId: opts.conversationId,
      kind: 'page',
      title: opts.title,
      description: opts.description ?? '',
      html: opts.html,
      mediaType: 'text/html',
      size: Buffer.byteLength(opts.html),
    })
    .returning();
  return row;
}

/** 登记 Bot 产出的文件（同一路径重复写入只更新时间） */
export async function registerFile(bot: Bot, conversationId: string | null, path: string, size?: number, onlyNew = false) {
  if (!path || path.includes('/.browser-profile/')) return;
  const title = path.split('/').pop() || path;
  const insert = db.insert(schema.artifacts).values({
    id: newId('art'), teamId: bot.teamId, botId: bot.id, conversationId, kind: 'file', title, path, mediaType: mimeOf(path), size: size ?? null,
  });
  const target = [schema.artifacts.teamId, schema.artifacts.botId, schema.artifacts.path];
  const [file] = await (onlyNew
    ? insert.onConflictDoNothing({ target })
    : insert.onConflictDoUpdate({
      target,
      set: { updatedAt: new Date(), conversationId, size: size ?? sql`${schema.artifacts.size}`, version: sql`${schema.artifacts.version} + 1` },
    })).returning();
  return file;
}

/** 显式交付前确认文件在该 Bot 可读的工作目录、确实存在且可读取。 */
export async function verifyDeliverable(bot: Bot, input: string): Promise<{ path: string; size?: number } | null> {
  if (!input || input.includes('\0') || input.includes('://') || input.split('/').some((part) => part.startsWith('.') && !['.', '..'].includes(part))) return null;
  const path = nodePath.posix.normalize(input.startsWith('/') || !onCloud(bot, input) ? input : `/workspace/${input}`);
  try {
    if (onCloud(bot, input)) {
      if (!path.startsWith('/workspace/')) return null;
      const { getSandbox } = await import('../sandbox/index.js');
      const response = await (await getSandbox(bot.teamId)).raw(path);
      const length = response.headers.get('content-length');
      await response.body?.cancel().catch(() => {});
      if (!response.ok) return null;
      return { path, size: length === null ? undefined : Number(length) };
    }
    const root = await realpath(agentRoot(bot));
    const absolute = await realpath(nodePath.resolve(root, path));
    if (!absolute.startsWith(root + nodePath.sep) || nodePath.relative(root, absolute).split(nodePath.sep).some((part) => part.startsWith('.'))) return null;
    const file = await stat(absolute);
    return file.isFile() ? { path: absolute, size: file.size } : null;
  } catch {
    return null;
  }
}

/** 补登旧对话时只取明确给出的文件路径，目录、压缩包成员名称和外链不会入库。 */
export function historicalFilePaths(text: string) {
  const paths = new Set<string>();
  for (const match of text.matchAll(/`(\/[^`\n]+)`|(?<![\w:/])((?:\/workspace\/)[^\s`'"()<>|（）【】，。；、:：]+(?:\.[a-z0-9]{1,10}))(?=[\s`'"()<>|（）【】，。；、:：]|$)/gi)) {
    const path = match[1] ?? match[2];
    if (nodePath.extname(path)) paths.add(path);
  }
  return [...paths];
}

export const newShareToken = () => randomBytes(18).toString('base64url');

/**
 * Bot 生成的 HTML 一律放进沙箱：不同源、拿不到 Cookie、不能调用 OpenBot 接口。
 * 允许脚本（图表、交互）和外链资源。
 */
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'private, no-store',
};
