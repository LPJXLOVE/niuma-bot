import { and, desc, eq, getTableColumns, inArray, isNotNull, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { historicalFilePaths, newShareToken, PAGE_HEADERS, publishPage, registerFile, restoreVersion, verifyDeliverable } from '../lib/artifacts.js';
import { canvasRuntime } from '../lib/canvas.js';
import { auditReq } from '../lib/audit.js';
import { botOf, conversationOf, tenant } from '../lib/tenant.js';
import { deleteSetting, setSetting } from '../lib/settings.js';
import { sandboxCall } from '../sandbox/index.js';
import { copyArtifactToCloud } from '../lib/cloud-delivery.js';

type ArtifactRow = typeof schema.artifacts.$inferSelect;
const present = (a: Omit<ArtifactRow, 'html' | 'source'> & { html?: string | null; source?: string | null; canvas?: boolean }) => {
  const { html, source, shareToken, canvas, ...rest } = a;
  return { ...rest, canvas: canvas ?? source != null, shared: !!shareToken, shareUrl: shareToken ? `/api/share/${shareToken}` : null };
};
const pinPrefix = (teamId: string, userId: string | null) => `artifact-pin:${teamId}:${userId ?? 'system'}:`;

async function artifactOf(teamId: string, id: string) {
  const [a] = await db.select().from(schema.artifacts).where(and(eq(schema.artifacts.id, id), eq(schema.artifacts.teamId, teamId)));
  if (!a) throw Object.assign(new Error('成果不存在'), { statusCode: 404 });
  return a;
}

const sendPage = (reply: FastifyReply, html: string) => {
  for (const [k, v] of Object.entries(PAGE_HEADERS)) reply.header(k, v);
  return reply.send(html);
};

export async function artifactRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/api/conversations/:id/artifact-copies', async (req) => {
    const { id } = await conversationOf(req, req.params.id);
    return db.select({ botId: schema.artifacts.botId, path: schema.artifacts.path, sourcePath: schema.artifacts.sourcePath })
      .from(schema.artifacts).where(and(eq(schema.artifacts.teamId, tenant(req).teamId), eq(schema.artifacts.conversationId, id), isNotNull(schema.artifacts.sourcePath)))
      .orderBy(desc(schema.artifacts.createdAt));
  });

  app.post<{ Params: { id: string } }>('/api/conversations/:id/artifact-copies', async (req, reply) => {
    const { id } = await conversationOf(req, req.params.id);
    const { botId, path } = z.object({ botId: z.string().min(1), path: z.string().min(1).max(2000) }).parse(req.body);
    const bot = await botOf(req, botId);
    const [registered] = await db.select({ id: schema.artifacts.id }).from(schema.artifacts).where(and(
      eq(schema.artifacts.teamId, bot.teamId), eq(schema.artifacts.conversationId, id), eq(schema.artifacts.botId, botId),
      eq(schema.artifacts.kind, 'file'), eq(schema.artifacts.path, path),
    )).limit(1);
    if (!registered) {
      const escaped = JSON.stringify(path).slice(1, -1);
      const rows = await db.select({ content: schema.messages.content }).from(schema.messages).where(and(
        eq(schema.messages.conversationId, id), eq(schema.messages.authorBotId, botId), eq(schema.messages.role, 'assistant'),
        sql`strpos(${schema.messages.content}::text, ${escaped}) > 0`,
      ));
      if (!rows.some(({ content }) => {
        const body = (content as { content?: unknown }).content;
        const text = typeof body === 'string' ? body : Array.isArray(body) ? body.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') : '';
        return historicalFilePaths(text).includes(path);
      })) return reply.code(404).send({ error: '这条对话里找不到该产物' });
    }
    try {
      const file = await copyArtifactToCloud(bot, id, path);
      await auditReq(req, { action: 'artifact.copy', target: { type: 'artifact', id: file.id }, summary: '复制产物到云电脑' });
      return { botId, path: file.path, sourcePath: file.sourcePath };
    } catch (e: any) {
      if (e?.statusCode) throw e;
      req.log.warn({ err: e }, 'artifact copy failed');
      return reply.code(502).send({ error: '云电脑暂时无法接收文件，请重试' });
    }
  });

  app.get<{ Params: { id: string } }>('/api/conversations/:id/artifacts', async (req) => {
    const { teamId, userId } = tenant(req);
    const { id } = await conversationOf(req, req.params.id);
    const { html, source, ...metadata } = getTableColumns(schema.artifacts);
    const canvas = sql<boolean>`${schema.artifacts.source} is not null`;
    // 委派和群聊子任务都有真实的关联 ID，回溯多级交接时也不依赖消息文案。
    const scope = sql`
      with recursive scope(id) as (
        select ${id}::text
        union
        select child.id from scope
        join (
          select parent_conversation_id, id from conversations where parent_conversation_id is not null and kind <> 'group'
          union all
          select parent_conversation_id, conversation_id from runs where parent_conversation_id is not null and trigger = 'delegate'
        ) as child on child.parent_conversation_id = scope.id
        join conversations c on c.id = child.id
        join bots b on b.id = c.bot_id and b.team_id = ${teamId}
      )
      select id from scope`;
    const pinned = sql<boolean>`${schema.settings.key} is not null`;
    const rows = await db.select({
      artifact: { ...metadata, canvas },
      bot: { id: schema.bots.id, name: schema.bots.name, avatar: schema.bots.avatar },
      conversationKind: schema.conversations.kind,
      conversationBotId: schema.conversations.botId,
      pinned,
    }).from(schema.artifacts)
      .leftJoin(schema.bots, eq(schema.bots.id, schema.artifacts.botId))
      .innerJoin(schema.conversations, eq(schema.conversations.id, schema.artifacts.conversationId))
      .leftJoin(schema.settings, eq(schema.settings.key, sql`${pinPrefix(teamId, userId)} || ${schema.artifacts.id}`))
      .where(and(eq(schema.artifacts.teamId, teamId), inArray(schema.artifacts.conversationId, sql`(${scope})`)))
      .orderBy(desc(pinned), desc(schema.artifacts.updatedAt), desc(schema.artifacts.id));
    return rows.map(({ artifact, ...context }) => ({ ...present(artifact), ...context }));
  });

  app.post<{ Params: { id: string } }>('/api/conversations/:id/artifacts/reconcile', async (req) => {
    const { id } = await conversationOf(req, req.params.id);
    const rows = await db.select({ botId: schema.messages.authorBotId, content: schema.messages.content })
      .from(schema.messages).where(and(eq(schema.messages.conversationId, id), eq(schema.messages.role, 'assistant')))
      .orderBy(desc(schema.messages.seq)).limit(100);
    const candidates = new Map<string, { botId: string; path: string }>();
    for (const row of rows) {
      if (!row.botId) continue;
      const content = (row.content as { content?: unknown }).content;
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') : '';
      for (const path of historicalFilePaths(text)) candidates.set(JSON.stringify([row.botId, path]), { botId: row.botId, path });
      if (candidates.size >= 24) break;
    }
    const reviews = await db.select({ botId: schema.reviews.botId, summary: schema.reviews.summary, path: schema.reviews.path })
      .from(schema.reviews).where(and(eq(schema.reviews.conversationId, id), eq(schema.reviews.teamId, tenant(req).teamId)))
      .orderBy(desc(schema.reviews.createdAt)).limit(20);
    for (const review of reviews) {
      for (const path of [...historicalFilePaths(review.summary), ...(review.path ? [review.path] : [])]) {
        candidates.set(JSON.stringify([review.botId, path]), { botId: review.botId, path });
      }
    }
    const selected = [...candidates.values()].slice(0, 24);
    const bots = new Map(await Promise.all([...new Set(selected.map((item) => item.botId))].map(async (botId) =>
      [botId, await botOf(req, botId).catch(() => null)] as const)));
    let added = 0;
    for (const { botId, path } of selected) {
      const bot = bots.get(botId);
      if (!bot) continue;
      const file = await verifyDeliverable(bot, path);
      if (file && await registerFile(bot, id, file.path, file.size, true)) added++;
    }
    return { added };
  });

  app.get<{ Querystring: { kind?: string; tier?: string; botId?: string; conversationId?: string; limit?: string } }>('/api/artifacts', async (req) => {
    const { teamId } = tenant(req);
    const q = req.query;
    const tierFilter = q.tier === 'all' ? undefined : q.tier === 'working' ? eq(schema.artifacts.tier, 'working') : eq(schema.artifacts.tier, 'deliverable');
    const rows = await db
      .select()
      .from(schema.artifacts)
      .where(
        and(
          eq(schema.artifacts.teamId, teamId),
          tierFilter,
          q.kind === 'page' || q.kind === 'file' || q.kind === 'link' ? eq(schema.artifacts.kind, q.kind) : undefined,
          q.botId ? eq(schema.artifacts.botId, q.botId) : undefined,
          q.conversationId ? eq(schema.artifacts.conversationId, q.conversationId) : undefined,
        ),
      )
      .orderBy(desc(schema.artifacts.updatedAt))
      .limit(Math.min(Number(q.limit) || 200, 500));
    // 附上 Bot 名称头像与所属对话/协作群归属（支持成果页按群筛选与精准跳回原话题）
    const botIds = [...new Set(rows.map((r) => r.botId).filter(Boolean))] as string[];
    const convIds = [...new Set(rows.map((r) => r.conversationId).filter(Boolean))] as string[];
    const [bots, convs] = await Promise.all([
      botIds.length ? db.select({ id: schema.bots.id, name: schema.bots.name, avatar: schema.bots.avatar }).from(schema.bots).where(inArray(schema.bots.id, botIds)) : Promise.resolve([]),
      convIds.length
        ? db
            .select({
              id: schema.conversations.id,
              title: schema.conversations.title,
              kind: schema.conversations.kind,
              parentConversationId: schema.conversations.parentConversationId,
            })
            .from(schema.conversations)
            .where(inArray(schema.conversations.id, convIds))
        : Promise.resolve([]),
    ]);
    const parentIds = [...new Set(convs.map((c) => c.parentConversationId).filter(Boolean))] as string[];
    const parents = parentIds.length
      ? await db.select({ id: schema.conversations.id, title: schema.conversations.title }).from(schema.conversations).where(inArray(schema.conversations.id, parentIds))
      : [];
    const parentTitle = new Map(parents.map((p) => [p.id, p.title]));
    const byBot = new Map(bots.map((b) => [b.id, b]));
    const byConv = new Map(
      convs.map((c) => {
        const isGroup = c.kind === 'group';
        const rootGroupId = isGroup ? (c.parentConversationId ?? c.id) : null;
        const groupTitle = isGroup ? (c.parentConversationId ? (parentTitle.get(c.parentConversationId) ?? c.title) : c.title) : null;
        return [c.id, { id: c.id, title: c.title, kind: c.kind as 'chat' | 'group', rootGroupId, groupTitle }];
      }),
    );
    return rows.map((r) => ({
      ...present(r),
      bot: r.botId ? (byBot.get(r.botId) ?? null) : null,
      conversation: r.conversationId ? (byConv.get(r.conversationId) ?? null) : null,
    }));
  });

  app.get<{ Params: { id: string } }>('/api/artifacts/:id', async (req) => present(await artifactOf(tenant(req).teamId, req.params.id)));

  /** Canvas 运行时脚本：沙箱 iframe 没有登录状态，所以必须公开；内容带哈希，可以永久缓存 */
  app.get<{ Params: { file: string } }>('/api/share/runtime/:file', async (req, reply) => {
    const rt = canvasRuntime();
    if (req.params.file !== `canvas-${rt.hash}.js`) return reply.code(404).send('not found');
    return reply.header('content-type', 'text/javascript; charset=utf-8').header('cache-control', 'public, max-age=31536000, immutable').header('x-content-type-options', 'nosniff').send(rt.code);
  });

  /** 历史版本（不含内容） */
  app.get<{ Params: { id: string } }>('/api/artifacts/:id/versions', async (req) => {
    const a = await artifactOf(tenant(req).teamId, req.params.id);
    const rows = await db
      .select({ version: schema.artifactVersions.version, title: schema.artifactVersions.title, author: schema.artifactVersions.author, note: schema.artifactVersions.note, createdAt: schema.artifactVersions.createdAt })
      .from(schema.artifactVersions)
      .where(eq(schema.artifactVersions.artifactId, a.id))
      .orderBy(desc(schema.artifactVersions.version));
    // 没有历史的老页面：至少有当前这一版
    return rows.length ? rows : [{ version: a.version, title: a.title, author: 'bot', note: '', createdAt: a.updatedAt }];
  });

  /** 在沙箱里查看某个历史版本 */
  app.get<{ Params: { id: string; version: string } }>('/api/artifacts/:id/versions/:version/view', async (req, reply) => {
    const a = await artifactOf(tenant(req).teamId, req.params.id);
    const [v] = await db.select().from(schema.artifactVersions).where(and(eq(schema.artifactVersions.artifactId, a.id), eq(schema.artifactVersions.version, Number(req.params.version))));
    if (!v) return reply.code(404).send({ error: '版本不存在' });
    const { renderCanvasHtml } = await import('../lib/canvas.js');
    const html = v.source != null ? renderCanvasHtml(v.source, v.title) : v.html;
    if (!html) return reply.code(404).send({ error: '这个版本没有内容' });
    return sendPage(reply, html);
  });

  /** 恢复到历史版本（作为新版本发布，不删除任何历史） */
  app.post<{ Params: { id: string } }>('/api/artifacts/:id/restore', async (req) => {
    const { teamId } = tenant(req);
    const a = await artifactOf(teamId, req.params.id);
    const { version } = z.object({ version: z.number().int().min(1) }).parse(req.body);
    const u = await restoreVersion(teamId, a.id, version, 'user');
    await auditReq(req, { action: 'artifact.restore', target: { type: 'artifact', id: a.id }, summary: `把页面「${a.title}」恢复到第 ${version} 版` });
    return present(u);
  });

  app.patch<{ Params: { id: string } }>('/api/artifacts/:id/tier', async (req) => {
    const { teamId } = tenant(req);
    const a = await artifactOf(teamId, req.params.id);
    const { tier } = z.object({ tier: z.enum(['deliverable', 'working']) }).parse(req.body);
    const [updated] = await db
      .update(schema.artifacts)
      .set({ tier, updatedAt: new Date() })
      .where(and(eq(schema.artifacts.id, a.id), eq(schema.artifacts.teamId, teamId)))
      .returning();
    await auditReq(req, {
      action: tier === 'deliverable' ? 'artifact.promote' : 'artifact.demote',
      target: { type: 'artifact', id: a.id },
      summary: tier === 'deliverable' ? `将「${a.title}」标为交付物` : `将「${a.title}」移出成果`,
    });
    return present(updated);
  });

  app.patch<{ Params: { id: string } }>('/api/artifacts/:id/pin', async (req) => {
    const { teamId, userId } = tenant(req);
    const a = await artifactOf(teamId, req.params.id);
    const { pinned } = z.object({ pinned: z.boolean() }).parse(req.body);
    const key = pinPrefix(teamId, userId) + a.id;
    if (pinned) await setSetting(key, true);
    else await deleteSetting(key);
    return { pinned };
  });

  /** 在沙箱里查看网页（需要登录） */
  app.get<{ Params: { id: string } }>('/api/artifacts/:id/view', async (req, reply) => {
    const a = await artifactOf(tenant(req).teamId, req.params.id);
    if (a.kind !== 'page' || !a.html) return reply.code(400).send({ error: '只有网页可以这样查看' });
    return sendPage(reply, a.html);
  });

  /** 改标题 / 开关公开分享 */
  app.patch<{ Params: { id: string } }>('/api/artifacts/:id', async (req) => {
    const { teamId } = tenant(req);
    const a = await artifactOf(teamId, req.params.id);
    const b = z.object({ title: z.string().trim().min(1).max(120).optional(), shared: z.boolean().optional() }).parse(req.body);
    const patch: Partial<typeof schema.artifacts.$inferInsert> = {};
    if (b.title) patch.title = b.title;
    if (b.shared !== undefined) {
      if (a.kind !== 'page') throw Object.assign(new Error('目前只能分享网页'), { statusCode: 400 });
      patch.shareToken = b.shared ? (a.shareToken ?? newShareToken()) : null;
      await auditReq(req, { action: b.shared ? 'artifact.share' : 'artifact.unshare', target: { type: 'artifact', id: a.id }, summary: `${b.shared ? '公开分享' : '取消分享'}页面「${a.title}」` });
    }
    const [u] = await db.update(schema.artifacts).set(patch).where(eq(schema.artifacts.id, a.id)).returning();
    return present(u);
  });

  app.delete<{ Params: { id: string } }>('/api/artifacts/:id', async (req) => {
    const a = await artifactOf(tenant(req).teamId, req.params.id);
    await db.delete(schema.artifacts).where(eq(schema.artifacts.id, a.id));
    await auditReq(req, { action: 'artifact.delete', target: { type: 'artifact', id: a.id }, summary: `删除成果「${a.title}」` });
    return { ok: true };
  });

  /** 把 Bot 产出的 .html 文件发布成网页（本机 Agent 没有 publish_page 工具时用） */
  app.post('/api/artifacts/from-file', async (req) => {
    const b = z.object({ fileId: z.string(), title: z.string().trim().max(120).optional() }).parse(req.body);
    const f = await artifactOf(tenant(req).teamId, b.fileId);
    if (f.kind !== 'file' || !f.path || !/\.html?$/i.test(f.path) || !f.botId) throw Object.assign(new Error('只能发布 .html 文件'), { statusCode: 400 });
    const bot = await botOf(req, f.botId);
    let html: string;
    const { agentRoot, onCloud } = await import('../lib/bot-files.js');
    const ws = await import('../lib/workspace.js');
    const localModel = bot.engine === 'model' && (await ws.teamIsLocal(bot.teamId));
    if (onCloud(bot, f.path) && !localModel) {
      html = (await sandboxCall(bot.teamId, '/fs/read', { path: f.path, limit: 1_000_000 })).content;
    } else if (bot.engine === 'model') {
      // 没有云电脑时存在本机工作目录里的
      html = (await ws.localRead(agentRoot(bot), { path: f.path, limit: 1_000_000 })).content;
    } else {
      const { readFile, realpath } = await import('node:fs/promises');
      const path = await import('node:path');
      const { defaultAgentCwd } = await import('../lib/paths.js');
      const root = await realpath(bot.agentConfig?.cwd || defaultAgentCwd(bot.id));
      const abs = await realpath(path.resolve(root, f.path));
      if (!abs.startsWith(root + path.sep)) throw Object.assign(new Error('文件不在 Bot 的工作目录里'), { statusCode: 403 });
      html = await readFile(abs, 'utf8');
    }
    const page = await publishPage({ bot, conversationId: f.conversationId, title: b.title || f.title.replace(/\.html?$/i, ''), html });
    return present(page);
  });

  /** 公开分享链接：不需要登录，同样在沙箱里展示 */
  app.get<{ Params: { token: string } }>('/api/share/:token', async (req, reply) => {
    const [a] = await db.select().from(schema.artifacts).where(eq(schema.artifacts.shareToken, req.params.token));
    if (!a?.html) return reply.code(404).type('text/plain; charset=utf-8').send('链接不存在或已取消分享');
    return sendPage(reply, a.html);
  });
}
