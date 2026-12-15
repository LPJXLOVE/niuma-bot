/**
 * Bot 在对话里安装技能：来源是 GitHub 链接，或它在云电脑里已经装好的技能目录（含 SKILL.md）。
 * 装完写进「技能」表，设置页、历史、统计、团队技能库就都能用；绝不执行技能里的任何文件。
 */
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { newId } from './id.js';
import { getSandbox, sandboxCall } from '../sandbox/index.js';
import { MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, replaceDir, skillDir, teamSkillDir } from './skill-files.js';
import { finishImport, importDirOf, normalizeName, previewImport, type ImportSource } from './skill-import.js';
import { getSource, getTeamSkills, isPrivate, recordHistory, setSource, type TeamSkill } from './skills.js';

type Bot = typeof schema.bots.$inferSelect;
const bad = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 });

/** 把云电脑里的一个技能目录读出来（跳过 .git / node_modules / 隐藏文件） */
async function readSandboxSkill(teamId: string, dir: string): Promise<Extract<ImportSource, { type: 'raw' }>> {
  const root = path.posix.normalize(dir.replace(/\/+$/, ''));
  if (!root.startsWith('/workspace/') && !root.startsWith('/home/')) throw bad('只能安装云电脑 /workspace 下的技能目录');
  const sb = await getSandbox(teamId);
  const files = new Map<string, Buffer>();
  let total = 0;
  const walk = async (rel: string): Promise<void> => {
    const listing = await sandboxCall(teamId, '/fs/list', { path: rel ? `${root}/${rel}` : root }).catch((e) => { throw bad(`读取云电脑目录 ${rel ? `${root}/${rel}` : root} 失败：${e?.message ?? e}`); });
    for (const it of listing.items as { name: string; type: string; size: number }[]) {
      if (it.name.startsWith('.') || it.name === 'node_modules') continue;
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.type === 'dir') { await walk(r); continue; }
      if (it.size > MAX_FILE_BYTES) throw bad(`文件 ${r} 太大了（单个不能超过 ${MAX_FILE_BYTES / 1024 / 1024} MB）`);
      total += it.size;
      if (total > MAX_TOTAL_BYTES || files.size > MAX_FILES) throw bad('技能文件太多或太大了');
      const res = await sb.raw(`${root}/${r}`);
      if (!res.ok) throw bad(`无法读取 ${r}`);
      files.set(r, Buffer.from(await res.arrayBuffer()));
    }
  };
  await walk('');
  const md = files.get('SKILL.md');
  if (!md) throw bad(`${dir} 里没有 SKILL.md`);
  files.delete('SKILL.md');
  return { type: 'raw', name: path.posix.basename(root), skillMd: md.toString('utf8'), files };
}

/** 新建或覆盖同名技能（覆盖时记历史）。 */
export async function upsertSkill(botId: string, v: { name: string; description: string; content: string }, overwrite: boolean, by: string) {
  const [old] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, botId), eq(schema.skills.name, v.name)));
  if (old) {
    if (!overwrite) throw Object.assign(new Error(`已经有一个叫「${v.name}」的技能了，可以选择覆盖，或者换个名字`), { statusCode: 409 });
    await recordHistory(old.id, old, v, by);
    const [s] = await db.update(schema.skills).set({ description: v.description, content: v.content }).where(eq(schema.skills.id, old.id)).returning();
    return { skill: s, created: false };
  }
  const [s] = await db.insert(schema.skills).values({ id: newId('skill'), botId, ...v }).returning();
  return { skill: s, created: true };
}

export async function installSkill(bot: Bot, src: { url?: string; path?: string }, opts: { name?: string; overwrite?: boolean; by: string }) {
  if (!!src.url === !!src.path) throw bad('url 和 path 二选一');
  const source: ImportSource = src.url ? { type: 'github', url: src.url } : await readSandboxSkill(bot.teamId, src.path!);
  const preview = await previewImport(bot.id, source);
  if (preview.candidates?.length) {
    const list = preview.candidates.slice(0, 10).map((c) => `- ${c.name}: ${c.url}`).join('\n');
    throw bad(`这个仓库里包含 ${preview.candidates.length} 个技能，请指定具体子目录链接：\n${list}`);
  }
  try {
    const name = opts.name ? normalizeName(opts.name) : preview.name;
    if (!name) throw bad('没能确定技能名，请用 name 参数指定');
    const { skill, created } = await upsertSkill(bot.id, { name, description: preview.description, content: preview.content }, opts.overwrite ?? true, opts.by);
    await replaceDir(importDirOf(preview.token), skillDir(skill.id));
    return { skill, created, files: preview.files.length, warnings: preview.warnings };
  } finally {
    await finishImport(preview.token);
  }
}

/** 把团队/个人库里的一个技能装到 Bot（已装过的直接更新），返回技能行 */
export async function applyTeamSkill(botId: string, item: TeamSkill, overwrite: boolean, by: string) {
  const [old] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, botId), eq(schema.skills.name, item.name)));
  const sameSource = old ? (await getSource(old.id))?.teamSkillId === item.id : false;
  const { skill, created } = await upsertSkill(botId, { name: item.name, description: item.description, content: item.content }, overwrite || sameSource, by);
  await replaceDir(teamSkillDir(item.id), skillDir(skill.id));
  await setSource(skill.id, { teamSkillId: item.id, version: item.version });
  return { skill, created };
}

/** 必装技能：给一个 Bot 补齐（新建 Bot 时、管理员设为必装或更新版本时调用）；同名的自建技能不覆盖 */
export async function installRequiredSkills(botId: string, teamId: string, only?: string) {
  const items = (await getTeamSkills(teamId)).filter((x) => x.required && !isPrivate(x) && (!only || x.id === only));
  for (const item of items) {
    const [old] = await db.select().from(schema.skills).where(and(eq(schema.skills.botId, botId), eq(schema.skills.name, item.name)));
    if (old && (await getSource(old.id))?.teamSkillId !== item.id) continue;
    await applyTeamSkill(botId, item, true, '团队必装').catch(() => {});
  }
}
