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

const cache = new Map<string, { at: number; backend: BrowserBackend }>();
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

export async function browserBackend(teamId: string): Promise<BrowserBackend> {
  const hit = cache.get(teamId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.backend;
  const [cloud, hasExt, preferExt] = await Promise.all([
    sandboxStatus().catch(() => ({ ready: false })),
    hasBrowserNode(teamId),
    getPreferExtension(teamId),
  ]);
  let backend: BrowserBackend = 'cloud';
  if (hasExt && (preferExt || !cloud.ready)) backend = 'local';
  cache.set(teamId, { at: Date.now(), backend });
  return backend;
}

/** 云电脑不可用、也没有扩展在线时，给模型一个能照着做的说明 */
const NO_BROWSER =
  '现在没有能用的浏览器：没有云电脑，也没有连上 Chrome 扩展。能用网页搜索就先用网页搜索把能做的做完；需要打开网页操作时，用一句话告诉用户：' +
  '在「云电脑与设备 → Chrome 扩展」装上 Niuma Bot 扩展，我就能用你自己的 Chrome 上网；或者开通云电脑。不要提 Docker、容器、镜像这些词，也不要反复重试。';

export async function browserCall<T = any>(teamId: string, body: Record<string, unknown>, timeoutMs = 90_000): Promise<T> {
  if ((await browserBackend(teamId)) === 'local') {
    const res = await callNode(teamId, undefined, 'browser', body, timeoutMs);
    if (!res.ok) throw new Error(res.error ?? '浏览器扩展执行失败');
    return res.result as T;
  }
  if (!(await sandboxStatus().catch(() => ({ ready: false }))).ready) throw new Error(NO_BROWSER);
  const proxy = body.proxy !== undefined ? body.proxy : await getBrowserProfileProxy(teamId, body.profile as string | undefined).catch(() => null);
  return sandboxCall<T>(teamId, '/browser', { ...body, proxy }, timeoutMs);
}
