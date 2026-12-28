import { realpath, stat } from 'node:fs/promises';
import nodePath from 'node:path';
import { randomBytes } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { agentRoot, onCloud } from './bot-files.js';
import { mimeOf } from './media.js';

export const MAX_PAGE_BYTES = 5 * 1024 * 1024;
type Bot = typeof schema.bots.$inferSelect;

const MACHINE_WORKING_FILE_RE =
  /^(?:payload|meta|state|snapshot|status|publish_status|run_manifest|local_inventory)\.json$|^(?:.+_(?:status|manifest|state)|status-[^/]+)\.json$|^.+_state\.(?:png|jpe?g|webp)$|^shot-\d+\.(?:png|jpe?g|webp)$/i;

/**
 * 识别面向机器的内部状态/清单/调试截图文件（如 payload.json、publish_status.json、run_manifest.json、shot-*.jpg）。
 * 这类文件默认归入 working（留资料库备查，不稀释成果页与聊天交付物区）。
 */
export function isMachineWorkingFile(filePath: string): boolean {
  const base = (filePath.split('/').pop() || '').trim();
  if (!base) return false;
  return MACHINE_WORKING_FILE_RE.test(base);
}

/** 发布（或更新）网页报告 / Canvas。source 有值时是 Canvas（React 源码），html 由它生成；每次发布都留一个历史版本 */
export async function publishPage(opts: { bot: Bot; conversationId: string | null; runId?: string | null; title: string; html?: string; source?: string; description?: string; pageId?: string; author?: 'bot' | 'user'; note?: string }) {
  const { renderCanvasHtml } = await import('./canvas.js');
  const source = opts.source ?? null;
  const html = source != null ? renderCanvasHtml(source, opts.title) : (opts.html ?? '');
  if (Buffer.byteLength(html) > MAX_PAGE_BYTES) throw new Error('网页太大（上限 5MB），请精简内容或把大图片放到文件里');
  const author = opts.author ?? 'bot';
  const note = opts.note ?? '';
  return db.transaction(async (tx) => {
    if (opts.pageId) {
      const [p] = await tx
        .select()
        .from(schema.artifacts)
        .where(and(eq(schema.artifacts.id, opts.pageId), eq(schema.artifacts.teamId, opts.bot.teamId), eq(schema.artifacts.kind, 'page')))
        .for('update');
      if (!p) throw new Error('要更新的页面不存在');
      // 老页面没有历史：先把当前版本补进去，之后才能回到它
      await tx.insert(schema.artifactVersions).values({ id: newId('artv'), artifactId: p.id, version: p.version, title: p.title, html: p.source == null ? p.html : null, source: p.source, author: 'bot' }).onConflictDoNothing();
      const [u] = await tx
        .update(schema.artifacts)
        .set({ html, source, title: opts.title, description: opts.description ?? p.description, version: p.version + 1, size: Buffer.byteLength(html), updatedAt: new Date() })
        .where(eq(schema.artifacts.id, p.id))
        .returning();
      await tx.insert(schema.artifactVersions).values({ id: newId('artv'), artifactId: u.id, version: u.version, title: u.title, html: source == null ? html : null, source, author, note });
      return u;
    }
    const [row] = await tx
      .insert(schema.artifacts)
      .values({
        id: newId('art'),
        teamId: opts.bot.teamId,
        botId: opts.bot.id,
        conversationId: opts.conversationId,
        runId: opts.runId ?? null,
        kind: 'page',
        title: opts.title,
        description: opts.description ?? '',
        html,
        source,
        mediaType: 'text/html',
        size: Buffer.byteLength(html),
      })
      .returning();
    await tx.insert(schema.artifactVersions).values({ id: newId('artv'), artifactId: row.id, version: 1, title: row.title, html: source == null ? html : null, source, author, note });
    return row;
  });
}

/** 恢复到某个历史版本：不删除任何版本，而是把它的内容作为新版本发布 */
export async function restoreVersion(teamId: string, artifactId: string, version: number, author: 'bot' | 'user') {
  const [v] = await db.select().from(schema.artifactVersions).where(and(eq(schema.artifactVersions.artifactId, artifactId), eq(schema.artifactVersions.version, version)));
  if (!v) throw Object.assign(new Error('版本不存在'), { statusCode: 404 });
  const [a] = await db.select().from(schema.artifacts).where(and(eq(schema.artifacts.id, artifactId), eq(schema.artifacts.teamId, teamId)));
  if (!a) throw Object.assign(new Error('成果不存在'), { statusCode: 404 });
  return publishPage({ bot: { teamId, id: a.botId } as Bot, conversationId: a.conversationId, title: v.title, html: v.html ?? undefined, source: v.source ?? undefined, pageId: artifactId, author, note: `恢复到第 ${version} 版` });
}

/** 登记 Bot 产出的文件（同一路径重复写入只更新时间；已有对应云端同步副本时不再双写本机记录） */
export async function registerFile(
  bot: Bot,
  conversationId: string | null,
  path: string,
  size?: number,
  onlyNew = false,
  sourcePath?: string,
  tier: 'deliverable' | 'working' = 'working',
  runId?: string | null,
) {
  if (!path || path.includes('/.browser-profile/')) return;
  if (!sourcePath && !path.startsWith('/workspace/') && conversationId) {
    const [synced] = await db
      .select()
      .from(schema.artifacts)
      .where(and(eq(schema.artifacts.teamId, bot.teamId), eq(schema.artifacts.botId, bot.id), eq(schema.artifacts.conversationId, conversationId), eq(schema.artifacts.sourcePath, path)))
      .limit(1);
    if (synced) {
      if ((tier === 'deliverable' && synced.tier !== 'deliverable') || (runId && synced.runId !== runId)) {
        await db
          .update(schema.artifacts)
          .set({
            ...(tier === 'deliverable' ? { tier: 'deliverable' as const } : {}),
            ...(runId ? { runId } : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.artifacts.id, synced.id));
      }
      return synced;
    }
  }
  const title = path.split('/').pop() || path;
  const insert = db.insert(schema.artifacts).values({
    id: newId('art'), teamId: bot.teamId, botId: bot.id, conversationId, runId: runId ?? null, kind: 'file', tier, title, path, sourcePath, mediaType: mimeOf(path), size: size ?? null,
  });
  const target = [schema.artifacts.teamId, schema.artifacts.botId, schema.artifacts.path];
  const [file] = await (onlyNew
    ? insert.onConflictDoNothing({ target })
    : insert.onConflictDoUpdate({
      target,
      set: {
        updatedAt: new Date(),
        conversationId,
        ...(runId ? { runId } : {}),
        size: size ?? sql`${schema.artifacts.size}`,
        version: sql`${schema.artifacts.version} + 1`,
        ...(tier === 'deliverable' ? { tier: 'deliverable' as const } : {}),
      },
    })).returning();
  return file;
}

/** 登记外部平台发布结果链接（抖音/小红书/视频号/GitHub PR/飞书文档等），按同团队同 Bot 同 URL 去重更新 */
export async function registerLink(opts: { bot: Bot; conversationId: string | null; runId?: string | null; title: string; url: string; description?: string }) {
  const cleanUrl = opts.url.trim();
  const cleanTitle = opts.title.trim().slice(0, 160);
  const cleanDesc = (opts.description ?? '').trim().slice(0, 500);
  const [existing] = await db
    .select()
    .from(schema.artifacts)
    .where(and(
      eq(schema.artifacts.teamId, opts.bot.teamId),
      eq(schema.artifacts.botId, opts.bot.id),
      eq(schema.artifacts.kind, 'link'),
      eq(schema.artifacts.url, cleanUrl),
    ))
    .limit(1);
  if (existing) {
    const [updated] = await db
      .update(schema.artifacts)
      .set({
        title: cleanTitle,
        description: cleanDesc || existing.description,
        conversationId: opts.conversationId ?? existing.conversationId,
        runId: opts.runId ?? existing.runId,
        tier: 'deliverable',
        version: existing.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(schema.artifacts.id, existing.id))
      .returning();
    return updated;
  }
  const [row] = await db
    .insert(schema.artifacts)
    .values({
      id: newId('art'),
      teamId: opts.bot.teamId,
      botId: opts.bot.id,
      conversationId: opts.conversationId,
      runId: opts.runId ?? null,
      kind: 'link',
      tier: 'deliverable',
      title: cleanTitle,
      url: cleanUrl,
      description: cleanDesc,
    })
    .returning();
  return row;
}

/** 云端同步成功后清理同一对话下被替代的未置顶本机重复记录 */
export async function pruneSupersededLocalArtifact(teamId: string, botId: string, conversationId: string, localPath: string) {
  await db.delete(schema.artifacts).where(
    and(
      eq(schema.artifacts.teamId, teamId),
      eq(schema.artifacts.botId, botId),
      eq(schema.artifacts.conversationId, conversationId),
      eq(schema.artifacts.path, localPath),
      isNull(schema.artifacts.sourcePath),
      sql`not exists (select 1 from settings where key like 'artifact-pin:%:' || ${schema.artifacts.id})`,
    ),
  );
}

/** 校验交付路径是否允许：禁止隐藏文件（.git / .env / .browser-profile 等），但放行 Bot 自己的私有目录 /workspace/.bots/<botId>/ */
export function isAllowedDeliverablePath(input: string, botId: string): boolean {
  if (!input || input.includes('\0') || input.includes('://')) return false;
  const parts = input.split('/');
  const ownPrivatePrefix = `/workspace/.bots/${botId}/`;
  const norm = nodePath.posix.normalize(input);
  if (norm.startsWith('/workspace/.bots/') || norm === '/workspace/.bots') {
    if (!norm.startsWith(ownPrivatePrefix)) return false;
    const rel = norm.slice(ownPrivatePrefix.length);
    if (!rel) return false;
    return !rel.split('/').some((part) => part.startsWith('.') && !['.', '..'].includes(part));
  }
  return !parts.some((part) => part.startsWith('.') && !['.', '..'].includes(part));
}

/** 显式交付前确认文件在该 Bot 可读的工作目录、确实存在且可读取。 */
export async function verifyDeliverable(bot: Bot, input: string): Promise<{ path: string; size?: number } | null> {
  if (!isAllowedDeliverablePath(input, bot.id)) return null;
  const path = nodePath.posix.normalize(input.startsWith('/') || !onCloud(bot, input) ? input : `/workspace/${input}`);
  try {
    // 没有云电脑时，模型 Bot 的 /workspace/… 和相对路径都在本机工作区（lib/workspace.ts）
    const ws = await import('./workspace.js');
    const localModel = bot.engine === 'model' && (await ws.teamIsLocal(bot.teamId));
    if (onCloud(bot, input) && !localModel) {
      if (!path.startsWith('/workspace/')) return null;
      const { getSandbox } = await import('../sandbox/index.js');
      const response = await (await getSandbox(bot.teamId)).raw(path, undefined, bot.id);
      const length = response.headers.get('content-length');
      await response.body?.cancel().catch(() => {});
      if (!response.ok) return null;
      return { path, size: length === null ? undefined : Number(length) };
    }
    const root = await realpath(agentRoot(bot));
    const absolute = await realpath(localModel ? ws.mapLocalPath(root, input) : nodePath.resolve(root, path));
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
  for (const match of text.matchAll(/`(\/[^`\n]+)`|\]\(<(\/[^>\n]+)>\)|(?<![\w:/])(\/(?:Users|home|workspace)\/[^\s`'"()<>|（）【】，。；、:：]+(?:\.[a-z0-9]{1,10}))(?=[\s`'"()<>|（）【】，。；、:：]|$)/gi)) {
    const path = match[1] ?? match[2] ?? match[3];
    if (nodePath.extname(path)) paths.add(path);
  }
  return [...paths];
}

export const newShareToken = () => randomBytes(18).toString('base64url');

/**
 * Bot 生成的 HTML 一律放进沙箱：不同源、拿不到 Cookie、不能调用 Niuma Bot 接口。
 * 允许脚本（图表、交互）和外链资源。
 */
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'private, no-store',
};
