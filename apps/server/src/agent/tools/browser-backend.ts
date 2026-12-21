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

const browserMutexKey = (teamId: string, profile: string) => `browser:mutex:${teamId}:${profile}`;

/** 工具层自动互斥：同一团队 + 同一浏览器身份（profile）下的并发浏览器操作自动排队，防止多 Bot 并行互相抢页面 */
async function withBrowserMutex<T>(teamId: string, profile: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  const key = browserMutexKey(teamId, profile);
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
  if (!locked) throw new Error('浏览器正被另一个 Bot 占用，等待超时，请稍后再试');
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
  const profile = typeof body.profile === 'string' && body.profile.trim() ? body.profile.trim() : 'default';
  return withBrowserMutex(teamId, profile, timeoutMs, async () => {
    const { backend, cloudReady } = await resolveBackendState(teamId);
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
