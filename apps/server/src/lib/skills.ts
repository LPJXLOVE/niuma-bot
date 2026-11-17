/** 技能：历史版本、团队技能库、使用统计（都存在 settings 里，不需要迁移） */
import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { newId } from './id.js';
import { getSetting, setSetting, deleteSetting } from './settings.js';
import { listFiles, removeDir, replaceDir, skillDir, teamSkillDir, type SkillFile } from './skill-files.js';

// ---------- 历史 ----------
export interface SkillVersion { content: string; description: string; at: string; by: string }
const HISTORY_CAP = 20;
const historyKey = (skillId: string) => `skill-history:${skillId}`;

export const getHistory = async (skillId: string) => (await getSetting<SkillVersion[]>(historyKey(skillId))) ?? [];

/** 记下改动前的版本；内容没变就不记 */
export async function recordHistory(skillId: string, prev: { content: string; description: string }, next: { content?: string; description?: string }, by: string) {
  if ((next.content === undefined || next.content === prev.content) && (next.description === undefined || next.description === prev.description)) return;
  const list = await getHistory(skillId);
  list.unshift({ content: prev.content, description: prev.description, at: new Date().toISOString(), by });
  await setSetting(historyKey(skillId), list.slice(0, HISTORY_CAP));
}

// ---------- 来源（从团队技能库安装） ----------
export interface SkillSource { teamSkillId: string; version: number }
const sourceKey = (skillId: string) => `skill-source:${skillId}`;
export const getSource = (skillId: string) => getSetting<SkillSource>(sourceKey(skillId));
export const setSource = (skillId: string, s: SkillSource) => setSetting(sourceKey(skillId), s);

/** 删除技能时一并清理文件、历史、来源 */
export async function purgeSkill(skillId: string) {
  await removeDir(skillDir(skillId));
  await deleteSetting(historyKey(skillId));
  await deleteSetting(sourceKey(skillId));
}

// ---------- 团队技能库 ----------
export interface TeamSkill {
  id: string; name: string; description: string; content: string; files: SkillFile[]; version: number;
  publishedBy: { userId: string | null; botId: string; botName: string }; updatedAt: string;
  /** private = 个人库（只有 ownerUserId 看得到、能用）；缺省 = 团队 */
  scope?: 'team' | 'private'; ownerUserId?: string | null;
  /** 管理员设为必装：所有 Bot 都有这个技能，Bot 自己删不掉 */
  required?: boolean;
}
export const isPrivate = (x: TeamSkill) => x.scope === 'private';
/** 这个人能看到的：团队的 + 自己个人库里的 */
export const visibleTo = (list: TeamSkill[], userId: string | null) => list.filter((x) => !isPrivate(x) || (!!userId && x.ownerUserId === userId));

/** 团队设置：成员能不能发布到团队技能库（默认可以；管理员始终可以） */
export interface PublishPolicy { memberPublish: boolean }
export const getPublishPolicy = async (teamId: string): Promise<PublishPolicy> => ({ memberPublish: true, ...(await getSetting<Partial<PublishPolicy>>(`skill-publish:${teamId}`)) });
export const setPublishPolicy = (teamId: string, p: PublishPolicy) => setSetting(`skill-publish:${teamId}`, p);
const teamKey = (teamId: string) => `team-skills:${teamId}`;
export const getTeamSkills = async (teamId: string) => (await getSetting<TeamSkill[]>(teamKey(teamId))) ?? [];
export const saveTeamSkills = (teamId: string, list: TeamSkill[]) => setSetting(teamKey(teamId), list);

/** 把一个 Bot 技能发布到团队库；同名则更新并升版本 */
export async function publishTeamSkill(teamId: string, skill: { id: string; name: string; description: string; content: string }, by: TeamSkill['publishedBy'], scope: 'team' | 'private' = 'team') {
  const list = await getTeamSkills(teamId);
  const priv = scope === 'private';
  // 同名同范围才算更新；个人库里的只匹配自己的
  const old = list.find((x) => x.name === skill.name && isPrivate(x) === priv && (!priv || x.ownerUserId === by.userId));
  const id = old?.id ?? newId('tskill');
  const files = await replaceDir(skillDir(skill.id), teamSkillDir(id));
  const item: TeamSkill = { id, name: skill.name, description: skill.description, content: skill.content, files, version: (old?.version ?? 0) + 1, publishedBy: by, updatedAt: new Date().toISOString(), scope, ...(priv ? { ownerUserId: by.userId } : {}), ...(old?.required ? { required: true } : {}) };
  await saveTeamSkills(teamId, old ? list.map((x) => (x.id === id ? item : x)) : [...list, item]);
  return item;
}

export async function deleteTeamSkill(teamId: string, id: string) {
  await saveTeamSkills(teamId, (await getTeamSkills(teamId)).filter((x) => x.id !== id));
  await removeDir(teamSkillDir(id));
}

export const filesOf = (skillId: string) => listFiles(skillDir(skillId));

// ---------- 使用统计 ----------
/** 最近 90 天：模型调用 use_skill，加上用户输入 /技能名（展开后的消息以固定前缀开头） */
export async function skillUsage(botId: string): Promise<Record<string, { count: number; lastUsedAt: string }>> {
  const r = await db.execute(sql`
    WITH msgs AS (
      SELECT m.role, m.content, m.created_at
      FROM messages m JOIN conversations cv ON cv.id = m.conversation_id
      WHERE (cv.bot_id = ${botId} OR m.author_bot_id = ${botId}) AND m.created_at > now() - interval '90 days'
    ),
    calls AS (
      SELECT p->'input'->>'name' AS name, created_at
      FROM msgs, jsonb_array_elements(CASE WHEN role = 'assistant' AND jsonb_typeof(content->'content') = 'array' THEN content->'content' ELSE '[]'::jsonb END) p
      WHERE p->>'type' = 'tool-call' AND p->>'toolName' = 'use_skill'
    ),
    slash AS (
      SELECT substring(t from '^【用户调用了技能 /([^】]+)】') AS name, created_at
      FROM (
        SELECT created_at, CASE WHEN jsonb_typeof(content->'content') = 'string' THEN content->>'content' ELSE content->'content'->0->>'text' END AS t
        FROM msgs WHERE role = 'user'
      ) u
      WHERE t LIKE '【用户调用了技能 /%'
    )
    SELECT name, count(*)::int AS count, max(created_at) AS last FROM (SELECT * FROM calls UNION ALL SELECT * FROM slash) x
    WHERE name IS NOT NULL GROUP BY name`);
  const out: Record<string, { count: number; lastUsedAt: string }> = {};
  for (const row of r.rows as any[]) out[row.name] = { count: row.count, lastUsedAt: new Date(row.last).toISOString() };
  return out;
}
