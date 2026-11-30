import { createReadStream } from 'node:fs';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import multipart from '@fastify/multipart';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db, schema } from '../db/index.js';
import { newId } from '../lib/id.js';
import { mimeOf } from '../lib/media.js';
import { defaultAgentCwd, uploadsDir } from '../lib/paths.js';
import { agentRoot, onCloud, teamAgentRoots } from '../lib/bot-files.js';
import { sandboxRaw } from '../sandbox/index.js';
import { botOf, tenant } from '../lib/tenant.js';
import { and } from 'drizzle-orm';

export { uploadsDir };

/** 发送宿主机上的文件，支持 Range */
async function sendHostFile(req: FastifyRequest, reply: FastifyReply, abs: string, downloadName?: string) {
  const st = await stat(abs).catch(() => null);
  if (!st?.isFile()) return reply.code(404).send({ error: '文件不存在' });
  const type = mimeOf(abs);
  reply.header('accept-ranges', 'bytes').header('content-type', type).header('cache-control', 'private, max-age=300');
  if (downloadName) reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '');
  if (m) {
    const start = m[1] ? Number(m[1]) : 0;
    const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    reply.code(206).header('content-range', `bytes ${start}-${end}/${st.size}`).header('content-length', end - start + 1);
    return reply.send(createReadStream(abs, { start, end }));
  }
  reply.header('content-length', st.size);
  return reply.send(createReadStream(abs));
}

/** 上传的附件是否属于这个团队（路径形如 <uploadsDir>/<uploadId>/<name>） */
async function uploadBelongs(abs: string, teamId: string) {
  const rel = path.relative(uploadsDir, abs).split(path.sep);
  if (rel.length < 2) return false;
  const [u] = await db.select().from(schema.uploads).where(and(eq(schema.uploads.id, rel[0]), eq(schema.uploads.teamId, teamId)));
  return !!u;
}

/** 解析出路径，并确认它在允许的根目录内（防止通过 ../ 或软链接读取任意文件） */
async function resolveInside(root: string, p: string): Promise<string | null> {
  const abs = path.resolve(root, p);
  const real = await realpath(abs).catch(() => null);
  const realRoot = await realpath(root).catch(() => root);
  if (!real) return null;
  return real === realRoot || real.startsWith(realRoot + path.sep) ? real : null;
}

export async function mediaRoutes(app: FastifyInstance) {
  await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024, files: 10 } });

  /** Bot 产出的文件：模型引擎 → 云电脑；本机 Agent → 它的工作目录 */
  app.get<{ Params: { id: string }; Querystring: { path: string; download?: string } }>('/api/bots/:id/media', async (req, reply) => {
    const bot = await botOf(req, req.params.id);
    let p = req.query.path ?? '';
    if (/^file:\/\//i.test(p)) {
      p = p.replace(/^file:\/\/(?:localhost)?/i, '').replace(/#.*$/, '');
      if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1);
    }
    const name = req.query.download ? path.basename(p) : undefined;

    // 用户上传的附件也可能被 Bot 引用
    const up = await resolveInside(uploadsDir, p);
    if (up) {
      if (!(await uploadBelongs(up, bot.teamId))) return reply.code(404).send({ error: '文件不存在' });
      return sendHostFile(req, reply, up, name);
    }

    // 委派回来的文件在另一个本机 Agent 的工作目录里（任何 Bot 的对话里都会引用到）：同一团队的都可以打开
    if (path.isAbsolute(p) && !p.startsWith('/workspace/')) {
      for (const other of await teamAgentRoots(bot.teamId)) {
        const abs = await resolveInside(other.root, p);
        if (abs) return sendHostFile(req, reply, abs, name);
      }
    }

    // /workspace/… 一律是团队云电脑上的（包括交接给别的 Bot 的副本）
    if (!onCloud(bot, p) && !p.startsWith('/workspace/')) {
      const root = bot.agentConfig?.cwd || defaultAgentCwd(bot.id);
      const abs = await resolveInside(root, p);
      if (!abs) return reply.code(403).send({ error: '只能访问团队里 Bot 工作目录中的文件' });
      return sendHostFile(req, reply, abs, name);
    }

    // 没有云电脑时，模型 Bot 的 /workspace/… 和相对路径落在它的本机工作目录（lib/workspace.ts）
    if (bot.engine === 'model') {
      const ws = await import('../lib/workspace.js');
      if (await ws.teamIsLocal(bot.teamId)) {
        let abs: string | null = null;
        try {
          abs = await resolveInside(agentRoot(bot), ws.mapLocalPath(agentRoot(bot), p));
        } catch {
          abs = null;
        }
        if (!abs) return reply.code(404).send({ error: '文件不存在' });
        return sendHostFile(req, reply, abs, name);
      }
    }

    // 云电脑：只允许访问 /workspace 下的文件（HEAD 探测加 2.5s 硬超时，避免 Docker 卡死占满浏览器连接池导致切换团队/其他接口卡住）
    const sbPath = path.posix.normalize(p.startsWith('/') ? p : `/workspace/${p}`);
    if (!sbPath.startsWith('/workspace/')) return reply.code(403).send({ error: '只能访问云电脑 /workspace 里的文件' });
    let res: Response;
    try {
      res = await sandboxRaw(bot.teamId, sbPath, req.headers.range, undefined, req.method === 'HEAD' ? 2500 : 15000);
    } catch (e: any) {
      return reply.code(503).send({ error: e?.message || '云电脑暂不可用' });
    }
    if (!res.ok && res.status !== 206) {
      // Bot 曾经是本机 Agent、后来切回模型引擎时，历史消息里的相对路径可能在它的本机目录里
      if (res.status === 404 && !p.startsWith('/')) {
        const abs = await resolveInside(agentRoot(bot), p);
        if (abs) return sendHostFile(req, reply, abs, name);
      }
      return reply.code(res.status).send({ error: '文件不存在' });
    }
    reply.code(res.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = res.headers.get(h);
      if (v) reply.header(h, v);
    }
    if (name) reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    reply.header('cache-control', 'private, max-age=300');
    return reply.send(Readable.fromWeb(res.body as any));
  });

  /** 上传附件 */
  app.post('/api/uploads', async (req) => {
    const { teamId } = tenant(req);
    const out = [];
    for await (const part of req.files()) {
      const id = newId('up');
      const name = path.basename(part.filename || 'file').replace(/[\\/\0]/g, '_').slice(0, 200) || 'file';
      const dir = path.join(uploadsDir, id);
      await mkdir(dir, { recursive: true });
      const buf = await part.toBuffer();
      await writeFile(path.join(dir, name), buf);
      const item = { id, name, mediaType: part.mimetype || mimeOf(name), size: buf.length };
      await db.insert(schema.uploads).values({ ...item, teamId });
      out.push(item);
    }
    return out;
  });

  app.get<{ Params: { id: string; name: string }; Querystring: { download?: string } }>('/api/uploads/:id/:name', async (req, reply) => {
    const abs = await resolveInside(uploadsDir, path.join(req.params.id, req.params.name));
    if (!abs || !(await uploadBelongs(abs, tenant(req).teamId))) return reply.code(404).send({ error: '文件不存在' });
    return sendHostFile(req, reply, abs, req.query.download ? path.basename(abs) : undefined);
  });
}
