import { callNode, hasBrowserNode } from '../../lib/nodes.js';
import { sandboxCall, sandboxStatus } from '../../sandbox/index.js';

/**
 * 浏览器工具跑在哪里：
 * - cloud：团队的云电脑（Docker 里的 Chromium，隔离、可无人值守）
 * - local：用户 Chrome 里的 Niuma Bot 扩展（真实登录状态和家用 IP，但碰的是用户本人的账号）
 * 自动选择：云电脑可用就用云电脑；没有云电脑才用扩展。这样装了扩展也不会悄悄改变已有 Bot 的行为。
 */
export type BrowserBackend = 'cloud' | 'local';

const cache = new Map<string, { at: number; backend: BrowserBackend }>();
const TTL_MS = 15_000;

export async function browserBackend(teamId: string): Promise<BrowserBackend> {
  const hit = cache.get(teamId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.backend;
  let backend: BrowserBackend = 'cloud';
  const cloud = await sandboxStatus().catch(() => ({ ready: false }));
  if (!cloud.ready && (await hasBrowserNode(teamId))) backend = 'local';
  cache.set(teamId, { at: Date.now(), backend });
  return backend;
}

/** 云电脑不可用、也没有扩展在线时，给模型一个能照着做的说明 */
const NO_BROWSER = '现在没有可用的浏览器：团队的云电脑用不了，也没有在线的 Chrome 扩展。请告诉用户：要么启动云电脑，要么在网页「团队 → 浏览器扩展」里安装并配对 Niuma Bot 扩展。';

export async function browserCall<T = any>(teamId: string, body: Record<string, unknown>, timeoutMs = 90_000): Promise<T> {
  if ((await browserBackend(teamId)) === 'local') {
    const res = await callNode(teamId, undefined, 'browser', body, timeoutMs);
    if (!res.ok) throw new Error(res.error ?? '浏览器扩展执行失败');
    return res.result as T;
  }
  if (!(await sandboxStatus().catch(() => ({ ready: false }))).ready) throw new Error(NO_BROWSER);
  return sandboxCall<T>(teamId, '/browser', body, timeoutMs);
}
