import { getBrowserProfileProxy } from '../../lib/browser-profiles.js';
import { callNode, hasBrowserNode } from '../../lib/nodes.js';
import { redis } from '../../lib/redis.js';
import { sandboxCall, sandboxStatus } from '../../sandbox/index.js';

/**
 * 浏览器工具跑在哪里：
 * - cloud：团队的云电脑（Docker 里的 Chromium，隔离、可无人值守）
 * - local：用户 Chrome 里的 Niuma Bot 扩展（真实登录状态和家用 IP，但碰的是用户本人的账号）
 * 默认优先云电脑，没有云电脑才走扩展；管理员也可在「云电脑与设备 → Chrome 扩展」里开启「优先使用 Chrome 扩展」。
 */
export type BrowserBackend = 'cloud' | 'local';

const cache = new Map<string, { at: number; backend: BrowserBackend; cloudReady: boolean }>();
const TTL_MS = 15_000;
const preferExtKey = (teamId: string) => `nodes:ext-prefer:${teamId}`;

export async function getPreferExtension(teamId: string): Promise<boolean> {
  try { return (await redis.get(preferExtKey(teamId))) === '1'; } catch { return false; }
}

export async function setPreferExtension(teamId: string, prefer: boolean): Promise<void> {
  if (prefer) await redis.set(preferExtKey(teamId), '1');
  else await redis.del(preferExtKey(teamId));
  cache.delete(teamId);
}

async function resolveBackendState(teamId: string): Promise<{ backend: BrowserBackend; cloudReady: boolean }> {
  const hit = cache.get(teamId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  const [cloud, hasExt, preferExt] = await Promise.all([
    sandboxStatus().catch(() => ({ ready: false })),
    hasBrowserNode(teamId),
    getPreferExtension(teamId),
  ]);
  let backend: BrowserBackend = 'cloud';
  if (hasExt && (preferExt || !cloud.ready)) backend = 'local';
  const entry = { at: Date.now(), backend, cloudReady: cloud.ready };
  cache.set(teamId, entry);
  return entry;
}

export async function browserBackend(teamId: string): Promise<BrowserBackend> {
  return (await resolveBackendState(teamId)).backend;
}

/** 云电脑不可用、也没有扩展在线时，给模型一个能照着做的说明 */
const NO_BROWSER =
  '现在没有能用的浏览器：没有云电脑，也没有连上 Chrome 扩展。能用网页搜索就先用网页搜索把能做的做完；需要打开网页操作时，用一句话告诉用户：' +
  '在「云电脑与设备 → Chrome 扩展」装上 Niuma Bot 扩展，我就能用你自己的 Chrome 上网；或者开通云电脑。不要提 Docker、容器、镜像这些词，也不要反复重试。';

const browserMutexKey = (teamId: string, scope: string) => `browser:mutex:${teamId}:${scope}`;

/** 云电脑下这些动作只读无需互斥 */
const UNLOCKED_CLOUD_ACTIONS = new Set(['list_spaces']);
/** 云电脑下这些动作涉及全局焦点/生命周期，需按 profile 互斥 */
const PROFILE_LEVEL_CLOUD_ACTIONS = new Set(['wake', 'takeover_end', 'delete_profile']);

/**
 * 计算浏览器互斥锁范围：
 * - local（本机 Chrome 扩展）：无多窗口 Isolated Spaces 隔离，按 profile 全局串行；
 * - cloud（云电脑）：底层已支持同 BrowserContext 下按 owner 开独立 Space 窗口并发，
 *   因此带 owner 的常规页面操作（含 browser_wait / browser_run / snapshot 等）按 profile + owner 互斥，
 *   既保证单个 Bot/子任务自身有序，又让不同 Bot 真正并行、不再互相阻塞超时。
 */
export function resolveBrowserMutexScope(backend: BrowserBackend, body: Record<string, unknown>): string | null {
  const profile = typeof body.profile === 'string' && body.profile.trim() ? body.profile.trim() : 'default';
  if (backend === 'local') return profile;
  const action = typeof body.action === 'string' ? body.action : '';
  if (UNLOCKED_CLOUD_ACTIONS.has(action)) return null;
  const owner = typeof body.owner === 'string' ? body.owner.trim() : '';
  if (!owner || PROFILE_LEVEL_CLOUD_ACTIONS.has(action)) return profile;
  return `${profile}:owner:${owner}`;
}

/** 工具层自动互斥：防止同范围并发操作互相抢页面 */
async function withBrowserMutex<T>(teamId: string, scope: string | null, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  if (!scope) return fn();
  const key = browserMutexKey(teamId, scope);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ttlMs = Math.max(timeoutMs + 15_000, 60_000);
  const waitUntil = Date.now() + Math.min(timeoutMs, 60_000);
  let locked = false;
  while (Date.now() < waitUntil) {
    try {
      if ((await redis.set(key, token, 'PX', ttlMs, 'NX')) === 'OK') {
        locked = true;
        break;
      }
    } catch {
      // Redis 不可用时不阻塞工具本身
      return fn();
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!locked) {
    throw new Error(
      scope.includes(':owner:')
        ? '当前任务的浏览器操作仍在执行中，等待超时，请稍后再试'
        : '浏览器正被另一个 Bot 占用，等待超时，请稍后再试',
    );
  }
  try {
    return await fn();
  } finally {
    await redis.eval(
      'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
      1,
      key,
      token,
    ).catch(() => {});
  }
}

export async function browserCall<T = any>(teamId: string, body: Record<string, unknown>, timeoutMs = 90_000): Promise<T> {
  const { backend, cloudReady } = await resolveBackendState(teamId);
  const scope = resolveBrowserMutexScope(backend, body);
  return withBrowserMutex(teamId, scope, timeoutMs, async () => {
    if (backend === 'local') {
      const res = await callNode(teamId, undefined, 'browser', body, timeoutMs);
      if (!res.ok) throw new Error(res.error ?? '浏览器扩展执行失败');
      return res.result as T;
    }
    if (!cloudReady) throw new Error(NO_BROWSER);
    const proxy = body.proxy !== undefined ? body.proxy : await getBrowserProfileProxy(teamId, body.profile as string | undefined).catch(() => null);
    return sandboxCall<T>(teamId, '/browser', { ...body, proxy }, timeoutMs);
  });
}
