/**
 * 侧栏偏好（按人、按团队保存）：置顶、免打扰、归档。
 * id 是 Bot 的 ID 或群聊（对话）的 ID。存在设置表里，不改数据库结构。
 */
import { getSetting, setSetting } from './settings.js';

export interface SidebarPrefs { pinned: string[]; muted: string[]; archived: string[] }
const KEY = (userId: string, teamId: string) => `sidebar:${userId}:${teamId}`;
const EMPTY: SidebarPrefs = { pinned: [], muted: [], archived: [] };

export async function getPrefs(userId: string, teamId: string): Promise<SidebarPrefs> {
  return { ...EMPTY, ...((await getSetting<SidebarPrefs>(KEY(userId, teamId))) ?? {}) };
}

export async function updatePrefs(userId: string, teamId: string, id: string, patch: { pinned?: boolean; muted?: boolean; archived?: boolean }) {
  const p = await getPrefs(userId, teamId);
  const toggle = (list: string[], on: boolean | undefined) => (on === undefined ? list : on ? [...list.filter((x) => x !== id), id] : list.filter((x) => x !== id));
  const next: SidebarPrefs = { pinned: toggle(p.pinned, patch.pinned), muted: toggle(p.muted, patch.muted), archived: toggle(p.archived, patch.archived) };
  // 归档的不再置顶；置顶的自动取消归档
  if (patch.archived) next.pinned = next.pinned.filter((x) => x !== id);
  if (patch.pinned) next.archived = next.archived.filter((x) => x !== id);
  await setSetting(KEY(userId, teamId), next);
  return next;
}

/** 这个人有没有把这个 Bot（或群聊）设为免打扰 */
export async function isMuted(userId: string, teamId: string, ids: (string | null | undefined)[]) {
  const p = await getPrefs(userId, teamId);
  return ids.some((id) => !!id && p.muted.includes(id));
}
