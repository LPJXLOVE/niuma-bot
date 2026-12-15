import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { actorOf, auditReq } from '../lib/audit.js';
import { newId } from '../lib/id.js';
import { defaultAgentCwd, uploadsDir } from '../lib/paths.js';
import { syncNativeSkills } from '../lib/skill-native.js';
import { discoverBotSkills, readDiscoveredSkillContent, readDiscoveredSkillRaw } from '../lib/skill-discover.js';
import { finishImport, importDirOf, normalizeName, previewImport, takeImport } from '../lib/skill-import.js';
import { contentTypeOf, listFiles, readSkillFile, removeSkillFile, replaceDir, skillDir, teamSkillDir, writeSkillFile } from '../lib/skill-files.js';
import { deleteTeamSkill, filesOf, getHistory, getPublishPolicy, getSource, getTeamSkills, isPrivate, publishTeamSkill, purgeSkill, recordHistory, saveTeamSkills, setPublishPolicy, setSource, skillUsage, visibleTo } from '../lib/skills.js';
import { lintSkill } from '../lib/skill-lint.js';
import { botOf, childOf, requireTeamAdmin, tenant } from '../lib/tenant.js';
import { applyTeamSkill } from '../lib/skill-install.js';

const skillBody = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_\-一-龥]+$/, '技能名只能包含字母、数字、下划线、短横线或中文'),
  description: z.string().default(''),
  content: z.string().min(1),
});

const err = (msg: string, statusCode: number) => Object.assign(new Error(msg), { statusCode });
const byOf = (req: any) => actorOf(req).name;

/** 技能增删改后立即把本机引擎（Codex / Claude Code / Antigravity）工作目录里的原生 SKILL.md 同步到最新 */
async function syncBotNativeSkills(botId: string) {
  try {
    const [bot] = await db.select().from(schema.bots).where(eq(schema.bots.id, botId)).limit(1);
    if (!bot || bot.engine === 'model') return;
    const rows = await db.select().from(schema.skills).where(eq(schema.skills.botId, botId));
    const cwd = bot.agentConfig?.cwd?.trim() || defaultAgentCwd(bot.id);
    await syncNativeSkills(cwd, bot.engine, rows);
  } catch (e: any) {
    console.warn('[skills] syncNativeSkills failed:', e?.message ?? e);
  }
}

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
  // ---------- 实时检查（纯规则，编辑时防抖调用） ----------
  app.post('/api/skills/lint', async (req) => {
    const { content } = z.object({ content: z.string() }).parse(req.body);
    return { warnings: lintSkill(content) };
  });

  // ---------- 自动识别本机 / 工作区原生技能（只读发现 + 按需纳管） ----------
  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>('/api/bots/:id/skills/discovered', async (req) => {
    const bot = await botOf(req, req.params.id);
    const rows = await db.select({ name: schema.skills.name }).from(schema.skills).where(eq(schema.skills.botId, bot.id));
    return discoverBotSkills(bot, rows.map((r) => r.name), { refresh: req.query.refresh === '1' || req.query.refresh === 'true' });
  });

  app.get<{ Params: { id: string }; Querystring: { id?: string } }>('/api/bots/:id/skills/discovered/content', async (req) => {
    const bot = await botOf(req, req.params.id);
    const discId = req.query.id?.trim();
    if (!discId) throw err('缺少技能 id', 400);
    const rows = await db.select({ name: schema.skills.name }).from(schema.skills).where(eq(schema.skills.botId, bot.id));
    const res = await readDiscoveredSkillContent(bot, rows.map((r) => r.name), discId);
    if (!res) throw err('未找到该本机技能，请刷新后重试', 404);
    return res;
  });

  app.post<{ Params: { id: string } }>('/api/bots/:id/skills/import-discovered', async (req) => {
    const bot = await botOf(req, req.params.id);
    const b = z.object({ id: z.string().min(1), name: z.string().optional(), overwrite: z.boolean().optional() }).parse(req.body);
    const raw = await readDiscoveredSkillRaw(bot, b.id);
    if (!raw) throw err('未找到该本机技能，请刷新后重试', 404);
    const preview = await previewImport(bot.id, { type: 'raw', name: raw.name, skillMd: raw.skillMd, files: raw.files });
    try {
      const name = b.name !== undefined ? b.name.trim() : preview.name;
      if (!name) throw err('无法确定技能名，请指定名称', 400);
      if (normalizeName(name) !== name) throw err('技能名只能包含字母、数字、下划线、短横线或中文', 400);
      const { skill, created } = await upsertSkill(bot.id, { name, description: preview.description, content: preview.content }, !!b.overwrite, byOf(req));
      await replaceDir(importDirOf(preview.token), skillDir(skill.id));
      await syncBotNativeSkills(bot.id);
      await auditReq(req, { action: created ? 'skill.create' : 'skill.update', target: { type: 'skill', id: skill.id }, summary: `从本机纳管技能「${name}」` });
      return detail(skill);
    } finally {
      await finishImport(preview.token);
    }
  });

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
          source: src ? { teamSkillId: src.teamSkillId, version: src.version, latestVersion: lib.find((x) => x.id === src.teamSkillId)?.version ?? src.version, required: !!lib.find((x) => x.id === src.teamSkillId)?.required } : null,
          usage: usage[s.name] ?? null,
          // 要求确认、却没写怎么算确认的地方（只提示，见 lib/skill-lint.ts）
          lint: lintSkill(s.content),
        };
      }),
    );
  });

  app.post<{ Params: { id: string } }>('/api/bots/:id/skills', async (req) => {
    await botOf(req, req.params.id);
    const b = skillBody.parse(req.body);
    const [s] = await db.insert(schema.skills).values({ id: newId('skill'), botId: req.params.id, ...b }).returning();
    await syncBotNativeSkills(req.params.id);
    return { ...s, lint: lintSkill(s.content) };
  });

  app.patch<{ Params: { sid: string } }>('/api/skills/:sid', async (req) => {
    const old = await childOf(req, schema.skills, req.params.sid, '技能');
    const b = skillBody.extend({ description: z.string() }).partial().parse(req.body);
    await recordHistory(old.id, old, b, byOf(req));
    const [s] = await db.update(schema.skills).set(b).where(eq(schema.skills.id, req.params.sid)).returning();
    await syncBotNativeSkills(old.botId);
    return { ...s, lint: lintSkill(s.content) };
  });

  app.delete<{ Params: { sid: string } }>('/api/skills/:sid', async (req) => {
    const cur = await childOf(req, schema.skills, req.params.sid, '技能');
    const src = await getSource(cur.id);
    if (src && (await getTeamSkills(tenant(req).teamId)).some((x) => x.id === src.teamSkillId && x.required)) throw err('这是团队必装的技能，不能从 Bot 上删除（管理员可以取消必装）', 409);
    await db.delete(schema.skills).where(eq(schema.skills.id, req.params.sid));
    await purgeSkill(req.params.sid);
    await syncBotNativeSkills(cur.botId);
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
    await syncBotNativeSkills(bot.id);
    await auditReq(req, { action: created ? 'skill.create' : 'skill.update', target: { type: 'skill', id: skill.id }, summary: `导入技能「${name}」` });
    return detail(skill);
  });

  /** 直接安装：GitHub 链接，或云电脑里的技能目录（Bot 的 install_skill 也走这套逻辑） */
  app.post<{ Params: { id: string } }>('/api/bots/:id/skills/install-source', async (req) => {
    const bot = await botOf(req, req.params.id);
    const b = z.object({ url: z.string().optional(), path: z.string().optional(), name: z.string().optional(), overwrite: z.boolean().optional() }).parse(req.body);
    const { installSkill } = await import('../lib/skill-install.js');
    const r = await installSkill(bot, b, { name: b.name, overwrite: b.overwrite, by: byOf(req) });
    await auditReq(req, { action: r.created ? 'skill.create' : 'skill.update', target: { type: 'skill', id: r.skill.id }, summary: `安装技能「${r.skill.name}」` });
    return { ...r, skill: await detail(r.skill) };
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
    await syncBotNativeSkills(cur.botId);
    await auditReq(req, { action: 'skill.update', target: { type: 'skill', id: cur.id }, summary: `恢复技能「${cur.name}」的历史版本` });
    return s;
  });

  // ---------- 团队技能库 / 个人库 ----------
  const isAdmin = (t: ReturnType<typeof tenant>) => t.teamRole === 'owner' || t.teamRole === 'admin';
  /** 个人库只有本人能看、能用；团队库所有人可见 */
  const findVisible = async (t: ReturnType<typeof tenant>, id: string) => visibleTo(await getTeamSkills(t.teamId), t.userId).find((x) => x.id === id);

  app.get('/api/team-skills', async (req) => {
    const t = tenant(req);
    return visibleTo(await getTeamSkills(t.teamId), t.userId);
  });

  /** 成员能不能发布到团队库（管理员始终可以） */
  app.get('/api/team-skills/policy', async (req) => {
    const t = tenant(req);
    const p = await getPublishPolicy(t.teamId);
    return { ...p, canPublish: isAdmin(t) || p.memberPublish, admin: isAdmin(t) };
  });
  app.put('/api/team-skills/policy', async (req) => {
    const t = requireTeamAdmin(req);
    const { memberPublish } = z.object({ memberPublish: z.boolean() }).parse(req.body);
    await setPublishPolicy(t.teamId, { memberPublish });
    await auditReq(req, { action: 'skill.policy', target: { type: 'team', id: t.teamId }, summary: memberPublish ? '允许成员发布技能到团队技能库' : '不再允许成员发布技能到团队技能库（只有管理员可以发布）' });
    return { memberPublish };
  });

  app.post('/api/team-skills', async (req) => {
    const t = tenant(req);
    const { skillId, scope } = z.object({ skillId: z.string().min(1), scope: z.enum(['team', 'private']).default('team') }).parse(req.body);
    const skill = await childOf(req, schema.skills, skillId, '技能');
    const bot = await botOf(req, skill.botId);
    if (scope === 'private' && !t.userId) throw err('个人库需要登录账号', 403);
    if (scope === 'team' && !isAdmin(t) && !(await getPublishPolicy(t.teamId)).memberPublish) throw err('团队管理员关闭了成员发布，请让管理员发布这个技能', 403);
    const item = await publishTeamSkill(bot.teamId, skill, { userId: t.userId, botId: bot.id, botName: bot.name }, scope);
    // 必装技能更新了版本：所有 Bot 跟着更新
    if (item.required) await syncRequired(bot.teamId, item.id);
    await auditReq(req, { action: 'skill.publish', target: { type: 'skill', id: skill.id }, summary: scope === 'private' ? `把技能「${skill.name}」存到个人库（v${item.version}）` : `把技能「${skill.name}」发布到团队技能库（v${item.version}）` });
    return item;
  });

  /** 管理员：设为必装 / 取消。必装的技能所有 Bot 都有，Bot 自己删不掉 */
  app.put<{ Params: { id: string } }>('/api/team-skills/:id/required', async (req) => {
    const t = requireTeamAdmin(req);
    const { required } = z.object({ required: z.boolean() }).parse(req.body);
    const list = await getTeamSkills(t.teamId);
    const item = list.find((x) => x.id === req.params.id);
    if (!item || isPrivate(item)) throw err('团队技能库里没有这个技能', 404);
    await saveTeamSkills(t.teamId, list.map((x) => (x.id === item.id ? { ...x, required } : x)));
    const installed = required ? await syncRequired(t.teamId, item.id) : 0;
    await auditReq(req, { action: 'skill.required', target: { type: 'skill', id: item.id }, summary: required ? `把「${item.name}」设为团队必装（已添加到 ${installed} 个 Bot）` : `取消「${item.name}」的团队必装` });
    return { ok: true, required, installed };
  });

  /** 管理员：把团队技能库的最新版本一键同步到所有已安装该技能的 Bot（不强装到未安装的 Bot） */
  app.post<{ Params: { id: string } }>('/api/team-skills/:id/sync', async (req) => {
    const t = requireTeamAdmin(req);
    const list = await getTeamSkills(t.teamId);
    const item = list.find((x) => x.id === req.params.id);
    if (!item || isPrivate(item)) throw err('团队技能库里没有这个技能', 404);
    const bots = await db.select({ id: schema.bots.id }).from(schema.bots).where(eq(schema.bots.teamId, t.teamId));
    let updated = 0;
    for (const b of bots) {
      const botSkills = await db.select().from(schema.skills).where(eq(schema.skills.botId, b.id));
      let hasInstalled = false;
      for (const s of botSkills) {
        const src = await getSource(s.id);
        if (src?.teamSkillId === item.id) {
          hasInstalled = true;
          break;
        }
      }
      if (!hasInstalled) continue;
      await applyTeamSkill(b.id, item, true, byOf(req));
      updated++;
    }
    await auditReq(req, { action: 'skill.sync', target: { type: 'skill', id: item.id }, summary: `同步团队技能「${item.name}」v${item.version} 到 ${updated} 个已安装 Bot` });
    return { ok: true, updated, version: item.version };
  });

  app.delete<{ Params: { id: string } }>('/api/team-skills/:id', async (req) => {
    const t = tenant(req);
    const item = await findVisible(t, req.params.id);
    if (!item) throw err('技能库里没有这个技能', 404);
    const own = !!t.userId && (isPrivate(item) ? item.ownerUserId === t.userId : item.publishedBy.userId === t.userId);
    if (!isAdmin(t) && !own) throw err('只有团队管理员或发布者可以删除', 403);
    await deleteTeamSkill(t.teamId, item.id);
    await auditReq(req, { action: 'skill.unpublish', target: { type: 'skill', id: item.id }, summary: `从${isPrivate(item) ? '个人库' : '团队技能库'}删除「${item.name}」` });
    return { ok: true };
  });

  /** 把必装技能装到（或更新到）团队里的每个 Bot */
  async function syncRequired(teamId: string, only: string) {
    const bots = await db.select().from(schema.bots).where(eq(schema.bots.teamId, teamId));
    const { installRequiredSkills } = await import('../lib/skill-install.js');
    for (const b of bots) await installRequiredSkills(b.id, teamId, only);
    return bots.length;
  }

  app.post<{ Params: { id: string } }>('/api/bots/:id/skills/install', async (req) => {
    const bot = await botOf(req, req.params.id);
    const t = tenant(req);
    const b = z.object({ teamSkillId: z.string().min(1), overwrite: z.boolean().optional() }).parse(req.body);
    const item = await findVisible(t, b.teamSkillId);
    if (!item) throw err('技能库里没有这个技能', 404);
    // 同名但不是从这个库技能装的：要用户明确选择覆盖
    const [old] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, bot.id), eq(schema.skills.name, item.name)));
    if (old && !b.overwrite && (await getSource(old.id))?.teamSkillId !== item.id) throw err(`已经有一个叫「${item.name}」的技能了，可以选择覆盖，或者换个名字`, 409);
    const { skill } = await applyTeamSkill(bot.id, item, !!b.overwrite, byOf(req));
    await auditReq(req, { action: 'skill.create', target: { type: 'skill', id: skill.id }, summary: `从${isPrivate(item) ? '个人库' : '团队技能库'}安装「${item.name}」（v${item.version}）` });
    return detail(skill);
  });
}
