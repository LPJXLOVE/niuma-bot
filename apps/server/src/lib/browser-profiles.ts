import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { getSetting, setSetting } from './settings.js';
import { sandboxCall } from '../sandbox/index.js';

export const DEFAULT_BROWSER_PROFILE_ID = 'default';

export interface StoredBrowserProfile {
  id: string;
  name: string;
  description?: string;
  createdAt: string;
}

export interface BrowserProfileView extends StoredBrowserProfile {
  isDefault: boolean;
  usedBy: { id: string; name: string }[];
}

const keyOf = (teamId: string) => `browser-profiles:${teamId}`;
const bad = (msg: string, statusCode = 400) => Object.assign(new Error(msg), { statusCode });

async function readStored(teamId: string): Promise<StoredBrowserProfile[]> {
  const raw = await getSetting<StoredBrowserProfile[]>(keyOf(teamId));
  if (!Array.isArray(raw)) return [];
  return raw.filter((p) => p && typeof p.id === 'string' && p.id !== DEFAULT_BROWSER_PROFILE_ID && typeof p.name === 'string');
}

/** 列出团队所有浏览器身份（包含内置的「默认共享」以及各身份正在被哪些 Bot 使用） */
export async function listBrowserProfiles(teamId: string): Promise<BrowserProfileView[]> {
  const [custom, teamBots] = await Promise.all([
    readStored(teamId),
    db.select({ id: schema.bots.id, name: schema.bots.name, agentConfig: schema.bots.agentConfig }).from(schema.bots).where(eq(schema.bots.teamId, teamId)),
  ]);
  const validIds = new Set([DEFAULT_BROWSER_PROFILE_ID, ...custom.map((p) => p.id)]);
  const usedMap = new Map<string, { id: string; name: string }[]>();
  for (const b of teamBots) {
    const rawId = b.agentConfig?.browserProfileId;
    const pid = rawId && validIds.has(rawId) ? rawId : DEFAULT_BROWSER_PROFILE_ID;
    const list = usedMap.get(pid) ?? [];
    list.push({ id: b.id, name: b.name });
    usedMap.set(pid, list);
  }
  const def: BrowserProfileView = {
    id: DEFAULT_BROWSER_PROFILE_ID,
    name: '默认共享',
    description: '团队内所有未单独指定身份的 Bot 共用这里的登录状态',
    createdAt: '',
    isDefault: true,
    usedBy: usedMap.get(DEFAULT_BROWSER_PROFILE_ID) ?? [],
  };
  return [
    def,
    ...custom.map((p) => ({
      ...p,
      isDefault: false,
      usedBy: usedMap.get(p.id) ?? [],
    })),
  ];
}

export async function createBrowserProfile(teamId: string, input: { name: string; description?: string }): Promise<BrowserProfileView> {
  const name = input.name.trim();
  if (!name) throw bad('身份名称不能为空');
  const custom = await readStored(teamId);
  if (custom.length >= 30) throw bad('一个团队最多创建 30 个自定义浏览器身份');
  if (custom.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw bad('已经有同名的浏览器身份');
  const item: StoredBrowserProfile = {
    id: `bp_${randomBytes(6).toString('hex')}`,
    name: name.slice(0, 40),
    description: input.description?.trim().slice(0, 120) || undefined,
    createdAt: new Date().toISOString(),
  };
  await setSetting(keyOf(teamId), [...custom, item]);
  return { ...item, isDefault: false, usedBy: [] };
}

export async function updateBrowserProfile(teamId: string, id: string, input: { name?: string; description?: string }): Promise<BrowserProfileView> {
  if (id === DEFAULT_BROWSER_PROFILE_ID) throw bad('默认共享身份不可修改');
  const custom = await readStored(teamId);
  const idx = custom.findIndex((p) => p.id === id);
  if (idx < 0) throw bad('找不到这个浏览器身份', 404);
  const nextName = input.name !== undefined ? input.name.trim() : custom[idx].name;
  if (!nextName) throw bad('身份名称不能为空');
  if (custom.some((p, i) => i !== idx && p.name.toLowerCase() === nextName.toLowerCase())) throw bad('已经有同名的浏览器身份');
  custom[idx] = {
    ...custom[idx],
    name: nextName.slice(0, 40),
    description: input.description !== undefined ? (input.description.trim().slice(0, 120) || undefined) : custom[idx].description,
  };
  await setSetting(keyOf(teamId), custom);
  const all = await listBrowserProfiles(teamId);
  return all.find((p) => p.id === id)!;
}

export async function deleteBrowserProfile(teamId: string, id: string): Promise<{ deleted: true; resetBots: number }> {
  if (id === DEFAULT_BROWSER_PROFILE_ID) throw bad('不能删除默认共享身份');
  const custom = await readStored(teamId);
  if (!custom.some((p) => p.id === id)) throw bad('找不到这个浏览器身份', 404);
  await setSetting(keyOf(teamId), custom.filter((p) => p.id !== id));

  // 把绑定了这个身份的 Bot 重置回默认共享
  const teamBots = await db.select({ id: schema.bots.id, agentConfig: schema.bots.agentConfig }).from(schema.bots).where(eq(schema.bots.teamId, teamId));
  let resetBots = 0;
  for (const b of teamBots) {
    if (b.agentConfig?.browserProfileId === id) {
      const next = { ...(b.agentConfig ?? {}), browserProfileId: null };
      await db.update(schema.bots).set({ agentConfig: next }).where(eq(schema.bots.id, b.id));
      resetBots++;
    }
  }
  // 通知云电脑关闭对应浏览器窗口并清理磁盘目录（云电脑未启动时忽略）
  await sandboxCall(teamId, '/browser', { action: 'delete_profile', profile: id }, 20_000).catch(() => {});
  return { deleted: true, resetBots };
}

/** 校验身份 ID 是否属于当前团队，无效时安全回退 default */
export async function resolveBrowserProfileId(teamId: string, profileId?: string | null): Promise<string> {
  if (!profileId || profileId === DEFAULT_BROWSER_PROFILE_ID) return DEFAULT_BROWSER_PROFILE_ID;
  const custom = await readStored(teamId);
  return custom.some((p) => p.id === profileId) ? profileId : DEFAULT_BROWSER_PROFILE_ID;
}

/**
 * 动态只读提示：仅当 Bot 绑定了非默认身份时返回一句话（默认身份返回 null，0 token）。
 * 用于在真正启用 browser 工具组时告知模型自己当前所在的账号身份。
 */
export async function getBrowserProfileHint(teamId: string, profileId?: string | null): Promise<string | null> {
  if (!profileId || profileId === DEFAULT_BROWSER_PROFILE_ID) return null;
  const custom = await readStored(teamId);
  const hit = custom.find((p) => p.id === profileId);
  if (!hit) return null;
  return `当前云电脑浏览器身份：「${hit.name}」${hit.description ? `（${hit.description}）` : ''}。仅操作此身份对应的账号；需要人工扫码或登录时请明确告知用户在「${hit.name}」身份下登录。`;
}

/** 将团队里的某个浏览器身份分配给指定 Bot（支持 Bot ID 或团队内唯一名称；profileId 为空或 default 表示切回默认共享） */
export async function assignBrowserProfileToBot(
  teamId: string,
  target: string,
  profileId?: string | null,
): Promise<{ botId: string; botName: string; profileId: string; profileName: string }> {
  const key = target.trim();
  if (!key) throw bad('请指定目标 Bot 的 ID 或名称');
  const teamBots = await db
    .select({ id: schema.bots.id, name: schema.bots.name, agentConfig: schema.bots.agentConfig })
    .from(schema.bots)
    .where(eq(schema.bots.teamId, teamId));
  let bot = teamBots.find((b) => b.id === key);
  if (!bot) {
    const byName = teamBots.filter((b) => b.name.toLowerCase() === key.toLowerCase());
    if (byName.length > 1) throw bad(`团队里有多个叫「${key}」的 Bot，请改用 Bot ID 指定`);
    bot = byName[0];
  }
  if (!bot) throw bad(`找不到名为或 ID 为「${key}」的 Bot`, 404);

  let nextId: string = DEFAULT_BROWSER_PROFILE_ID;
  let profileName = '默认共享';
  if (profileId && profileId.trim() && profileId.trim() !== DEFAULT_BROWSER_PROFILE_ID) {
    const pKey = profileId.trim();
    const custom = await readStored(teamId);
    const hit = custom.find((p) => p.id === pKey) ?? custom.find((p) => p.name.toLowerCase() === pKey.toLowerCase());
    if (!hit) throw bad(`找不到浏览器身份「${pKey}」，请先用 list_browser_profiles 查看或用 create_browser_profile 创建`, 404);
    nextId = hit.id;
    profileName = hit.name;
  }

  const nextConfig = { ...(bot.agentConfig ?? {}), browserProfileId: nextId === DEFAULT_BROWSER_PROFILE_ID ? null : nextId };
  await db.update(schema.bots).set({ agentConfig: nextConfig }).where(eq(schema.bots.id, bot.id));
  return { botId: bot.id, botName: bot.name, profileId: nextId, profileName };
}
