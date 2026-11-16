import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { actorOf, auditReq } from '../lib/audit.js';
import { newId } from '../lib/id.js';
import { uploadsDir } from '../lib/paths.js';
import { finishImport, importDirOf, normalizeName, previewImport, takeImport } from '../lib/skill-import.js';
import { contentTypeOf, listFiles, readSkillFile, removeSkillFile, replaceDir, skillDir, teamSkillDir, writeSkillFile } from '../lib/skill-files.js';
import { deleteTeamSkill, filesOf, getHistory, getSource, getTeamSkills, publishTeamSkill, purgeSkill, recordHistory, setSource, skillUsage } from '../lib/skills.js';
import { botOf, childOf, tenant } from '../lib/tenant.js';

const skillBody = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_\-一-龥]+$/, '技能名只能包含字母、数字、下划线、短横线或中文'),
  description: z.string().default(''),
  content: z.string().min(1),
});

const err = (msg: string, statusCode: number) => Object.assign(new Error(msg), { statusCode });
const byOf = (req: any) => actorOf(req).name;

/** 新建或覆盖同名技能（覆盖时记历史）；文件目录由调用方处理 */
async function upsertSkill(botId: string, v: { name: string; description: string; content: string }, overwrite: boolean, by: string, force = false) {
  const [old] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, botId), eq(schema.skills.name, v.name)));
  if (old) {
    if (!overwrite && !force) throw err(`已经有一个叫「${v.name}」的技能了，可以选择覆盖，或者换个名字`, 409);
    await recordHistory(old.id, old, v, by);
    const [s] = await db.update(schema.skills).set({ description: v.description, content: v.content }).where(eq(schema.skills.id, old.id)).returning();
    return { skill: s, created: false };
  }
  const [s] = await db.insert(schema.skills).values({ id: newId('skill'), botId, ...v }).returning();
  return { skill: s, created: true };
}

async function detail(s: typeof schema.skills.$inferSelect) {
  return { ...s, files: await filesOf(s.id) };
}

export async function skillRoutes(app: FastifyInstance) {
  // ---------- 技能列表 / 增删改 ----------
  app.get<{ Params: { id: string } }>('/api/bots/:id/skills', async (req) => {
    const bot = await botOf(req, req.params.id);
    const [rows, usage, lib] = await Promise.all([
      db.select().from(schema.skills).where(eq(schema.skills.botId, bot.id)).orderBy(schema.skills.name),
      skillUsage(bot.id),
      getTeamSkills(bot.teamId),
    ]);
    return Promise.all(
      rows.map(async (s) => {
        const src = await getSource(s.id);
        return {
          ...s,
          files: await filesOf(s.id),
          source: src ? { teamSkillId: src.teamSkillId, version: src.version, latestVersion: lib.find((x) => x.id === src.teamSkillId)?.version ?? src.version } : null,
          usage: usage[s.name] ?? null,
        };
      }),
    );
  });

  app.post<{ Params: { id: string } }>('/api/bots/:id/skills', async (req) => {
    await botOf(req, req.params.id);
    const b = skillBody.parse(req.body);
    const [s] = await db.insert(schema.skills).values({ id: newId('skill'), botId: req.params.id, ...b }).returning();
    return s;
  });

  app.patch<{ Params: { sid: string } }>('/api/skills/:sid', async (req) => {
    const old = await childOf(req, schema.skills, req.params.sid, '技能');
    const b = skillBody.extend({ description: z.string() }).partial().parse(req.body);
    await recordHistory(old.id, old, b, byOf(req));
    const [s] = await db.update(schema.skills).set(b).where(eq(schema.skills.id, req.params.sid)).returning();
    return s;
  });

  app.delete<{ Params: { sid: string } }>('/api/skills/:sid', async (req) => {
    await childOf(req, schema.skills, req.params.sid, '技能');
    await db.delete(schema.skills).where(eq(schema.skills.id, req.params.sid));
    await purgeSkill(req.params.sid);
    return { ok: true };
  });

  // ---------- 附带文件 ----------
  app.get<{ Params: { sid: string } }>('/api/skills/:sid/files', async (req) => {
    await childOf(req, schema.skills, req.params.sid, '技能');
    return filesOf(req.params.sid);
  });

  app.get<{ Params: { sid: string }; Querystring: { path?: string } }>('/api/skills/:sid/file', async (req, reply) => {
    await childOf(req, schema.skills, req.params.sid, '技能');
    const data = await readSkillFile(skillDir(req.params.sid), req.query.path ?? '');
    if (!data) return reply.code(404).send({ error: '文件不存在' });
    const name = path.posix.basename(req.query.path!.replace(/\\/g, '/'));
    return reply
      .header('content-type', contentTypeOf(name))
      .header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(name)}`)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .send(data);
  });

  app.post<{ Params: { sid: string } }>('/api/skills/:sid/files', async (req) => {
    await childOf(req, schema.skills, req.params.sid, '技能');
    const b = z.object({ uploadId: z.string().min(1), path: z.string().min(1).optional() }).parse(req.body);
    const [u] = await db.select().from(schema.uploads).where(and(eq(schema.uploads.id, b.uploadId), eq(schema.uploads.teamId, tenant(req).teamId)));
    if (!u) throw err('上传的文件不存在', 404);
    const data = await readFile(path.join(uploadsDir, u.id, u.name)).catch(() => null);
    if (!data) throw err('上传的文件不存在', 404);
    await writeSkillFile(skillDir(req.params.sid), b.path ?? u.name, data);
    return filesOf(req.params.sid);
  });

  app.delete<{ Params: { sid: string }; Querystring: { path?: string } }>('/api/skills/:sid/files', async (req) => {
    await childOf(req, schema.skills, req.params.sid, '技能');
    if (!(await removeSkillFile(skillDir(req.params.sid), req.query.path ?? ''))) throw err('文件不存在', 404);
    return filesOf(req.params.sid);
  });

  // ---------- 导入 ----------
  const importSource = z.discriminatedUnion('type', [
    z.object({ type: z.literal('github'), url: z.string().min(1) }),
    z.object({ type: z.literal('zip'), uploadId: z.string().min(1) }),
    z.object({ type: z.literal('text'), content: z.string() }),
  ]);

  app.post<{ Params: { id: string } }>('/api/bots/:id/skills/import-preview', async (req) => {
    const bot = await botOf(req, req.params.id);
    const { source } = z.object({ source: importSource }).parse(req.body);
    const teamId = tenant(req).teamId;
    return previewImport(
      bot.id,
      source.type === 'zip'
        ? {
            type: 'zip',
            uploadId: source.uploadId,
            file: async () => {
              const [u] = await db.select().from(schema.uploads).where(and(eq(schema.uploads.id, source.uploadId), eq(schema.uploads.teamId, teamId)));
              const data = u ? await readFile(path.join(uploadsDir, u.id, u.name)).catch(() => null) : null;
              if (!data) throw err('上传的文件不存在', 404);
              return data;
            },
          }
        : source,
    );
  });

  app.post<{ Params: { id: string } }>('/api/bots/:id/skills/import', async (req) => {
    const bot = await botOf(req, req.params.id);
    const b = z.object({ token: z.string().min(1), name: z.string().optional(), description: z.string().optional(), overwrite: z.boolean().optional() }).parse(req.body);
    const meta = await takeImport(b.token, bot.id);
    const name = b.name !== undefined ? b.name.trim() : meta.name;
    if (!name) throw err('请填写技能名', 400);
    if (normalizeName(name) !== name) throw err('技能名只能包含字母、数字、下划线、短横线或中文', 400);
    const { skill, created } = await upsertSkill(bot.id, { name, description: b.description ?? meta.description, content: meta.content }, !!b.overwrite, byOf(req));
    await replaceDir(importDirOf(b.token), skillDir(skill.id));
    await finishImport(b.token);
    await auditReq(req, { action: created ? 'skill.create' : 'skill.update', target: { type: 'skill', id: skill.id }, summary: `导入技能「${name}」` });
    return detail(skill);
  });

  // ---------- 历史版本 ----------
  app.get<{ Params: { sid: string } }>('/api/skills/:sid/history', async (req) => {
    await childOf(req, schema.skills, req.params.sid, '技能');
    return (await getHistory(req.params.sid)).map((h, index) => ({ index, ...h }));
  });

  app.post<{ Params: { sid: string; index: string } }>('/api/skills/:sid/history/:index/restore', async (req) => {
    const cur = await childOf(req, schema.skills, req.params.sid, '技能');
    const h = (await getHistory(cur.id))[Number(req.params.index)];
    if (!h) throw err('这个历史版本不存在', 404);
    await recordHistory(cur.id, cur, { content: h.content, description: h.description }, byOf(req));
    const [s] = await db.update(schema.skills).set({ content: h.content, description: h.description }).where(eq(schema.skills.id, cur.id)).returning();
    await auditReq(req, { action: 'skill.update', target: { type: 'skill', id: cur.id }, summary: `恢复技能「${cur.name}」的历史版本` });
    return s;
  });

  // ---------- 团队技能库 ----------
  app.get('/api/team-skills', async (req) => getTeamSkills(tenant(req).teamId));

  app.post('/api/team-skills', async (req) => {
    const { skillId } = z.object({ skillId: z.string().min(1) }).parse(req.body);
    const skill = await childOf(req, schema.skills, skillId, '技能');
    const bot = await botOf(req, skill.botId);
    const item = await publishTeamSkill(bot.teamId, skill, { userId: tenant(req).userId, botId: bot.id, botName: bot.name });
    await auditReq(req, { action: 'skill.publish', target: { type: 'skill', id: skill.id }, summary: `把技能「${skill.name}」发布到团队技能库（v${item.version}）` });
    return item;
  });

  app.delete<{ Params: { id: string } }>('/api/team-skills/:id', async (req) => {
    const t = tenant(req);
    const item = (await getTeamSkills(t.teamId)).find((x) => x.id === req.params.id);
    if (!item) throw err('技能库里没有这个技能', 404);
    const admin = t.teamRole === 'owner' || t.teamRole === 'admin';
    if (!admin && !(t.userId && item.publishedBy.userId === t.userId)) throw err('只有团队管理员或发布者可以删除', 403);
    await deleteTeamSkill(t.teamId, item.id);
    await auditReq(req, { action: 'skill.unpublish', target: { type: 'skill', id: item.id }, summary: `从团队技能库删除「${item.name}」` });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/bots/:id/skills/install', async (req) => {
    const bot = await botOf(req, req.params.id);
    const b = z.object({ teamSkillId: z.string().min(1), overwrite: z.boolean().optional() }).parse(req.body);
    const item = (await getTeamSkills(bot.teamId)).find((x) => x.id === b.teamSkillId);
    if (!item) throw err('技能库里没有这个技能', 404);
    // 已经从这个库技能安装过的：直接更新
    const [old] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, bot.id), eq(schema.skills.name, item.name)));
    const sameSource = old ? (await getSource(old.id))?.teamSkillId === item.id : false;
    const { skill } = await upsertSkill(bot.id, { name: item.name, description: item.description, content: item.content }, !!b.overwrite, byOf(req), sameSource);
    await replaceDir(teamSkillDir(item.id), skillDir(skill.id));
    await setSource(skill.id, { teamSkillId: item.id, version: item.version });
    await auditReq(req, { action: 'skill.create', target: { type: 'skill', id: skill.id }, summary: `从团队技能库安装「${item.name}」（v${item.version}）` });
    return detail(skill);
  });
}
