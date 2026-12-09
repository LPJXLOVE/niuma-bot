import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { decrypt, encrypt } from './crypto.js';
import { getSetting, setSetting } from './settings.js';
import { sandboxCall } from '../sandbox/index.js';
import { checkCron, nextRuns } from './cron.js';

export const DEFAULT_BROWSER_PROFILE_ID = 'default';
export const DEFAULT_PROXY_BYPASS = 'localhost,127.0.0.1,.local';
export const DEFAULT_KEEPALIVE_CRON = '0 9,21 * * *';
export const DEFAULT_KEEPALIVE_TZ = 'Asia/Shanghai';

export interface StoredBrowserProxy {
  /** 标准代理地址（不含账密），例如 http://1.2.3.4:8080 或 socks5://1.2.3.4:1080 */
  server: string;
  username?: string;
  passwordEnc?: string;
  bypass?: string;
}

export interface BrowserProxyView {
  server: string;
  username?: string;
  hasPassword: boolean;
  bypass?: string;
}

export interface ResolvedBrowserProxy {
  server: string;
  username?: string;
  password?: string;
  bypass?: string;
}

export interface BrowserProxyInput {
  server: string;
  username?: string;
  password?: string;
  /** true 表示清空已保存密码 */
  clearPassword?: boolean;
  bypass?: string;
}

export interface BrowserKeepaliveConfig {
  enabled: boolean;
  cron: string;
  timezone: string;
  urls: string[];
  expectedUrlPrefix?: string;
}

export interface BrowserKeepaliveState {
  status: 'ok' | 'expired' | 'error' | 'skipped';
  checkedAt: string;
  finalUrl?: string;
  reason?: string;
  alertedAt?: string;
}

export interface BrowserKeepaliveInput {
  enabled: boolean;
  cron?: string;
  timezone?: string;
  urls: string[];
  expectedUrlPrefix?: string | null;
}

export interface BrowserKeepaliveView extends BrowserKeepaliveConfig {
  nextRunAt: string | null;
  state: BrowserKeepaliveState | null;
}

export interface StoredBrowserProfile {
  id: string;
  name: string;
  description?: string;
  proxy?: StoredBrowserProxy | null;
  keepalive?: BrowserKeepaliveConfig | null;
  keepaliveState?: BrowserKeepaliveState | null;
  createdAt: string;
}

export interface BrowserProfileView {
  id: string;
  name: string;
  description?: string;
  proxy?: BrowserProxyView | null;
  keepalive?: BrowserKeepaliveView | null;
  createdAt: string;
  isDefault: boolean;
  usedBy: { id: string; name: string }[];
}

const keyOf = (teamId: string) => `browser-profiles:${teamId}`;
const defaultMetaKeyOf = (teamId: string) => `browser-profile-default:${teamId}`;
const bad = (msg: string, statusCode = 400) => Object.assign(new Error(msg), { statusCode });

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks4:']);

/**
 * 校验并归一化代理输入：
 * - 支持直接粘贴带账密的 URL（如 http://user:pass@1.2.3.4:8080 或 socks5://user:pass@host:1080）
 * - 也支持分开填写 server / username / password
 * - 空 server 视为关闭代理（返回 null）
 */
export function normalizeProxyInput(
  input: BrowserProxyInput | null | undefined,
  existing?: StoredBrowserProxy | null,
): StoredBrowserProxy | null {
  if (input === null) return null;
  if (input === undefined) return existing ?? null;
  const rawServer = input.server.trim();
  if (!rawServer) return null;

  // 允许省略协议，默认按 http:// 处理
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawServer) ? rawServer : `http://${rawServer}`;
  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    throw bad('代理地址格式不正确，例如 http://1.2.3.4:8080 或 socks5://1.2.3.4:1080');
  }
  if (!ALLOWED_PROTOCOLS.has(u.protocol.toLowerCase())) {
    throw bad('仅支持 http、https、socks5、socks4 协议代理');
  }
  if (!u.hostname) throw bad('代理地址缺少主机名或 IP');
  if (u.port) {
    const portNum = Number(u.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw bad('代理端口必须在 1 到 65535 之间');
    }
  }

  const cleanServer = `${u.protocol.toLowerCase()}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
  const urlUser = u.username ? decodeURIComponent(u.username) : '';
  const urlPass = u.password ? decodeURIComponent(u.password) : '';

  const username = (input.username !== undefined ? input.username.trim() : urlUser || existing?.username || '').slice(0, 128) || undefined;

  let passwordEnc: string | undefined;
  if (input.clearPassword) {
    passwordEnc = undefined;
  } else if (input.password !== undefined && input.password !== '') {
    passwordEnc = encrypt(input.password);
  } else if (urlPass) {
    passwordEnc = encrypt(urlPass);
  } else if (existing?.passwordEnc) {
    passwordEnc = existing.passwordEnc;
  }

  const bypassRaw = input.bypass !== undefined ? input.bypass.trim() : existing?.bypass ?? '';
  const bypass = bypassRaw.slice(0, 300) || undefined;

  return {
    server: cleanServer,
    ...(username ? { username } : {}),
    ...(passwordEnc ? { passwordEnc } : {}),
    ...(bypass ? { bypass } : {}),
  };
}

function toProxyView(p?: StoredBrowserProxy | null): BrowserProxyView | null {
  if (!p?.server) return null;
  return {
    server: p.server,
    ...(p.username ? { username: p.username } : {}),
    hasPassword: !!p.passwordEnc,
    ...(p.bypass ? { bypass: p.bypass } : {}),
  };
}

export function normalizeKeepaliveInput(
  input: BrowserKeepaliveInput | null | undefined,
  existing?: BrowserKeepaliveConfig | null,
): BrowserKeepaliveConfig | null {
  if (input === null) return null;
  if (input === undefined) return existing ?? null;
  const enabled = Boolean(input.enabled);
  const timezone = (input.timezone?.trim() || existing?.timezone || DEFAULT_KEEPALIVE_TZ).slice(0, 64);
  const cron = (input.cron?.trim() || existing?.cron || DEFAULT_KEEPALIVE_CRON).slice(0, 80);
  const rawUrls = Array.isArray(input.urls) ? input.urls : [];
  const urls: string[] = [];
  for (const item of rawUrls) {
    const trimmed = String(item ?? '').trim();
    if (!trimmed) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw bad(`保活网址格式不正确：${trimmed}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw bad(`保活网址仅支持 http / https：${trimmed}`);
    }
    const clean = parsed.toString().slice(0, 500);
    if (!urls.includes(clean)) urls.push(clean);
    if (urls.length >= 3) break;
  }
  if (enabled && urls.length === 0) {
    throw bad('开启保活前请至少填写 1 个有效的保活网址');
  }
  if (enabled || cron) {
    try {
      checkCron(cron, timezone);
    } catch (e: any) {
      throw bad(e?.message || '保活定时规则（cron）格式不正确');
    }
  }
  const expectedRaw =
    input.expectedUrlPrefix !== undefined
      ? (input.expectedUrlPrefix ?? '').trim()
      : (existing?.expectedUrlPrefix ?? '');
  const expectedUrlPrefix = expectedRaw.slice(0, 300) || undefined;
  if (!enabled && urls.length === 0) return null;
  return {
    enabled,
    cron,
    timezone,
    urls,
    ...(expectedUrlPrefix ? { expectedUrlPrefix } : {}),
  };
}

function toKeepaliveView(
  cfg?: BrowserKeepaliveConfig | null,
  state?: BrowserKeepaliveState | null,
): BrowserKeepaliveView | null {
  if (!cfg) return null;
  let nextRunAt: string | null = null;
  if (cfg.enabled && cfg.urls.length > 0 && cfg.cron) {
    try {
      nextRunAt = nextRuns(cfg.cron, cfg.timezone || DEFAULT_KEEPALIVE_TZ, 1)[0] ?? null;
    } catch {
      nextRunAt = null;
    }
  }
  return {
    ...cfg,
    nextRunAt,
    state: state ?? null,
  };
}

export function resolveStoredProxy(p?: StoredBrowserProxy | null): ResolvedBrowserProxy | null {
  if (!p?.server) return null;
  let password: string | undefined;
  if (p.passwordEnc) {
    try {
      password = decrypt(p.passwordEnc);
    } catch {
      password = undefined;
    }
  }
  return {
    server: p.server,
    ...(p.username ? { username: p.username } : {}),
    ...(password ? { password } : {}),
    bypass: p.bypass || DEFAULT_PROXY_BYPASS,
  };
}

async function readStored(teamId: string): Promise<StoredBrowserProfile[]> {
  const raw = await getSetting<StoredBrowserProfile[]>(keyOf(teamId));
  if (!Array.isArray(raw)) return [];
  return raw.filter((p) => p && typeof p.id === 'string' && p.id !== DEFAULT_BROWSER_PROFILE_ID && typeof p.name === 'string');
}

interface DefaultProfileMeta {
  proxy?: StoredBrowserProxy | null;
  keepalive?: BrowserKeepaliveConfig | null;
  keepaliveState?: BrowserKeepaliveState | null;
}

async function readDefaultMeta(teamId: string): Promise<DefaultProfileMeta> {
  const raw = await getSetting<DefaultProfileMeta>(defaultMetaKeyOf(teamId));
  return raw && typeof raw === 'object' ? raw : {};
}

async function readDefaultProxy(teamId: string): Promise<StoredBrowserProxy | null> {
  const raw = await readDefaultMeta(teamId);
  return raw.proxy?.server ? raw.proxy : null;
}

/** 列出团队所有浏览器身份（包含内置的「默认共享」以及各身份正在被哪些 Bot 使用） */
export async function listBrowserProfiles(teamId: string): Promise<BrowserProfileView[]> {
  const [custom, defaultMeta, teamBots] = await Promise.all([
    readStored(teamId),
    readDefaultMeta(teamId),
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
    proxy: toProxyView(defaultMeta.proxy?.server ? defaultMeta.proxy : null),
    keepalive: toKeepaliveView(defaultMeta.keepalive, defaultMeta.keepaliveState),
    createdAt: '',
    isDefault: true,
    usedBy: usedMap.get(DEFAULT_BROWSER_PROFILE_ID) ?? [],
  };
  return [
    def,
    ...custom.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      proxy: toProxyView(p.proxy),
      keepalive: toKeepaliveView(p.keepalive, p.keepaliveState),
      createdAt: p.createdAt,
      isDefault: false,
      usedBy: usedMap.get(p.id) ?? [],
    })),
  ];
}

/** 读取指定身份解密后的代理配置（供云电脑启动 Chromium 使用） */
export async function getBrowserProfileProxy(teamId: string, profileId?: string | null): Promise<ResolvedBrowserProxy | null> {
  const pid = !profileId || profileId === DEFAULT_BROWSER_PROFILE_ID ? DEFAULT_BROWSER_PROFILE_ID : profileId;
  if (pid === DEFAULT_BROWSER_PROFILE_ID) {
    return resolveStoredProxy(await readDefaultProxy(teamId));
  }
  const custom = await readStored(teamId);
  const hit = custom.find((p) => p.id === pid);
  if (!hit) return resolveStoredProxy(await readDefaultProxy(teamId));
  return resolveStoredProxy(hit.proxy);
}

export async function createBrowserProfile(
  teamId: string,
  input: { name: string; description?: string; proxy?: BrowserProxyInput | null; keepalive?: BrowserKeepaliveInput | null },
): Promise<BrowserProfileView> {
  const name = input.name.trim();
  if (!name) throw bad('身份名称不能为空');
  const custom = await readStored(teamId);
  if (custom.length >= 30) throw bad('一个团队最多创建 30 个自定义浏览器身份');
  if (custom.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw bad('已经有同名的浏览器身份');
  const proxy = normalizeProxyInput(input.proxy, null);
  const keepalive = normalizeKeepaliveInput(input.keepalive, null);
  const item: StoredBrowserProfile = {
    id: `bp_${randomBytes(6).toString('hex')}`,
    name: name.slice(0, 40),
    description: input.description?.trim().slice(0, 120) || undefined,
    ...(proxy ? { proxy } : {}),
    ...(keepalive ? { keepalive } : {}),
    createdAt: new Date().toISOString(),
  };
  await setSetting(keyOf(teamId), [...custom, item]);
  if (keepalive) {
    const { syncKeepaliveSchedule } = await import('./browser-keepalive.js');
    await syncKeepaliveSchedule(teamId, item.id, keepalive);
  }
  return {
    id: item.id,
    name: item.name,
    description: item.description,
    proxy: toProxyView(item.proxy),
    keepalive: toKeepaliveView(item.keepalive, null),
    createdAt: item.createdAt,
    isDefault: false,
    usedBy: [],
  };
}

export async function updateBrowserProfile(
  teamId: string,
  id: string,
  input: { name?: string; description?: string; proxy?: BrowserProxyInput | null; keepalive?: BrowserKeepaliveInput | null },
): Promise<BrowserProfileView> {
  if (id === DEFAULT_BROWSER_PROFILE_ID) {
    if (input.proxy === undefined && input.keepalive === undefined) {
      throw bad('默认共享身份仅支持修改代理或登录保活配置');
    }
    const prevMeta = await readDefaultMeta(teamId);
    const proxyChanged = input.proxy !== undefined;
    const keepaliveChanged = input.keepalive !== undefined;
    const nextProxy = proxyChanged ? normalizeProxyInput(input.proxy, prevMeta.proxy ?? null) : (prevMeta.proxy ?? null);
    const nextKeepalive = keepaliveChanged ? normalizeKeepaliveInput(input.keepalive, prevMeta.keepalive ?? null) : (prevMeta.keepalive ?? null);
    await setSetting(defaultMetaKeyOf(teamId), {
      ...prevMeta,
      proxy: nextProxy,
      keepalive: nextKeepalive,
      ...(keepaliveChanged && !nextKeepalive ? { keepaliveState: null } : {}),
    });
    if (proxyChanged) {
      // 重启默认浏览器实例让新代理生效（磁盘登录态完整保留）
      await sandboxCall(teamId, '/browser', { action: 'restart_profile', profile: DEFAULT_BROWSER_PROFILE_ID }, 15_000).catch(() => {});
    }
    if (keepaliveChanged) {
      const { syncKeepaliveSchedule } = await import('./browser-keepalive.js');
      await syncKeepaliveSchedule(teamId, DEFAULT_BROWSER_PROFILE_ID, nextKeepalive);
    }
    const all = await listBrowserProfiles(teamId);
    return all.find((p) => p.id === DEFAULT_BROWSER_PROFILE_ID)!;
  }

  const custom = await readStored(teamId);
  const idx = custom.findIndex((p) => p.id === id);
  if (idx < 0) throw bad('找不到这个浏览器身份', 404);
  const nextName = input.name !== undefined ? input.name.trim() : custom[idx].name;
  if (!nextName) throw bad('身份名称不能为空');
  if (custom.some((p, i) => i !== idx && p.name.toLowerCase() === nextName.toLowerCase())) throw bad('已经有同名的浏览器身份');

  const proxyChanged = input.proxy !== undefined;
  const keepaliveChanged = input.keepalive !== undefined;
  const nextProxy = proxyChanged ? normalizeProxyInput(input.proxy, custom[idx].proxy) : custom[idx].proxy;
  const nextKeepalive = keepaliveChanged ? normalizeKeepaliveInput(input.keepalive, custom[idx].keepalive) : custom[idx].keepalive;

  custom[idx] = {
    ...custom[idx],
    name: nextName.slice(0, 40),
    description: input.description !== undefined ? (input.description.trim().slice(0, 120) || undefined) : custom[idx].description,
    proxy: nextProxy ?? null,
    keepalive: nextKeepalive ?? null,
    ...(keepaliveChanged && !nextKeepalive ? { keepaliveState: null } : {}),
  };
  await setSetting(keyOf(teamId), custom);
  if (proxyChanged) {
    await sandboxCall(teamId, '/browser', { action: 'restart_profile', profile: id }, 15_000).catch(() => {});
  }
  if (keepaliveChanged) {
    const { syncKeepaliveSchedule } = await import('./browser-keepalive.js');
    await syncKeepaliveSchedule(teamId, id, nextKeepalive);
  }
  const all = await listBrowserProfiles(teamId);
  return all.find((p) => p.id === id)!;
}

export async function deleteBrowserProfile(teamId: string, id: string): Promise<{ deleted: true; resetBots: number }> {
  if (id === DEFAULT_BROWSER_PROFILE_ID) throw bad('不能删除默认共享身份');
  const custom = await readStored(teamId);
  if (!custom.some((p) => p.id === id)) throw bad('找不到这个浏览器身份', 404);
  await setSetting(keyOf(teamId), custom.filter((p) => p.id !== id));
  const { removeKeepaliveSchedule } = await import('./browser-keepalive.js');
  await removeKeepaliveSchedule(teamId, id);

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

/** 供保活执行器读取身份信息与关联 Bot 列表 */
export async function getBrowserProfileForKeepalive(
  teamId: string,
  profileId: string,
): Promise<{
  id: string;
  name: string;
  keepalive: BrowserKeepaliveConfig | null;
  keepaliveState: BrowserKeepaliveState | null;
  usedByBotIds: string[];
} | null> {
  const [custom, defaultMeta, teamBots] = await Promise.all([
    readStored(teamId),
    readDefaultMeta(teamId),
    db.select({ id: schema.bots.id, agentConfig: schema.bots.agentConfig }).from(schema.bots).where(eq(schema.bots.teamId, teamId)),
  ]);
  const validIds = new Set([DEFAULT_BROWSER_PROFILE_ID, ...custom.map((p) => p.id)]);
  const pid = !profileId || profileId === DEFAULT_BROWSER_PROFILE_ID ? DEFAULT_BROWSER_PROFILE_ID : profileId;
  const usedByBotIds = teamBots
    .filter((b) => {
      const rawId = b.agentConfig?.browserProfileId;
      const resolved = rawId && validIds.has(rawId) ? rawId : DEFAULT_BROWSER_PROFILE_ID;
      return resolved === pid;
    })
    .map((b) => b.id);

  if (pid === DEFAULT_BROWSER_PROFILE_ID) {
    return {
      id: DEFAULT_BROWSER_PROFILE_ID,
      name: '默认共享',
      keepalive: defaultMeta.keepalive ?? null,
      keepaliveState: defaultMeta.keepaliveState ?? null,
      usedByBotIds,
    };
  }
  const hit = custom.find((p) => p.id === pid);
  if (!hit) return null;
  return {
    id: hit.id,
    name: hit.name,
    keepalive: hit.keepalive ?? null,
    keepaliveState: hit.keepaliveState ?? null,
    usedByBotIds,
  };
}

/** 持久化保活最近一次检查状态 */
export async function saveBrowserProfileKeepaliveState(
  teamId: string,
  profileId: string,
  state: BrowserKeepaliveState,
): Promise<void> {
  if (profileId === DEFAULT_BROWSER_PROFILE_ID) {
    const prevMeta = await readDefaultMeta(teamId);
    await setSetting(defaultMetaKeyOf(teamId), { ...prevMeta, keepaliveState: state });
    return;
  }
  const custom = await readStored(teamId);
  const idx = custom.findIndex((p) => p.id === profileId);
  if (idx < 0) return;
  custom[idx] = { ...custom[idx], keepaliveState: state };
  await setSetting(keyOf(teamId), custom);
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
  const proxyHint = hit.proxy?.server ? `，已配置独立代理 ${hit.proxy.server}` : '';
  return `当前云电脑浏览器身份：「${hit.name}」${hit.description ? `（${hit.description}）` : ''}${proxyHint}。仅操作此身份对应的账号；需要人工扫码或登录时请明确告知用户在「${hit.name}」身份下登录。`;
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
