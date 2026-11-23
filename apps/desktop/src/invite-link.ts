import { normalizeServerUrl } from './config.js';

export const INVITE_SCHEME = 'niumabot';

export interface InviteLink {
  /** 规范化后的服务器地址 */
  url: string;
  /** 备注名（团队名），已清理 */
  name: string;
}

/** 从命令行参数里找邀请链接（Windows / Linux：点链接会把它作为参数启动或传给已运行的实例） */
export function findInviteArg(argv: string[]): string | null {
  return argv.find((a) => a.toLowerCase().startsWith(`${INVITE_SCHEME}://`)) ?? null;
}

/**
 * 解析 `niumabot://connect?url=https://bot.example.com&name=团队名`。
 * 链接可以来自任何人（网页、聊天、邮件），所以这里只做格式校验，不会自动连接：
 * 调用方必须把地址展示给用户，由用户确认后才连。
 */
export function parseInviteLink(raw: string): InviteLink | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== `${INVITE_SCHEME}:` || u.hostname !== 'connect') return null;
  const target = u.searchParams.get('url');
  if (!target) return null;

  let normalized: string;
  try {
    // 先按完整 URL 校验协议，再规范化（normalizeServerUrl 会给缺协议的地址补 https，邀请链接不允许省略协议）
    const t = new URL(target);
    if (t.protocol !== 'https:' && t.protocol !== 'http:') return null;
    // 地址里带账号密码是典型的钓鱼写法（https://bot.example.com@evil.com）
    if (t.username || t.password) return null;
    if (!t.hostname) return null;
    normalized = normalizeServerUrl(target);
  } catch {
    return null;
  }
  if (!normalized) return null;

  // 备注名只用于显示：去掉控制字符，限制长度
  const name = (u.searchParams.get('name') ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  return { url: normalized, name };
}

export function buildInviteLink(serverUrl: string, name?: string): string {
  const q = new URLSearchParams({ url: serverUrl });
  if (name) q.set('name', name);
  return `${INVITE_SCHEME}://connect?${q.toString()}`;
}
