const LOGIN_URL_RE = /(?:^|[/?&#._-])(login|signin|sign-in|passport|oauth|auth\/login)(?:$|[/?&#._-]|\.html)/i;
const LOGIN_HOST_RE = /^(?:login|passport|sso|auth|accounts)\./i;
const LOGIN_PROMPT_RE =
  /(微信扫码登录|使用微信扫一扫|请使用微信扫描二维码|扫码登录|扫码进入|微信视频号助手登录|登录已过期|登录状态已失效|重新登录|扫描二维码登录|二维码加载失败|加载失败[，,]?\s*点击重试|scan qr code to sign in|session expired)/i;
const AUTHENTICATED_HINT_RE =
  /(发表视频|内容管理|作品管理|草稿箱|创作者服务|数据中心|退出登录|账号设置|发布作品)/i;

/** 用于 SPA / 微前端（如微信视频号 wujie）等待鉴权渲染就绪的信号词 */
export const KEEPALIVE_SETTLE_HINTS = [
  '发表视频',
  '内容管理',
  '作品管理',
  '创作者服务',
  '数据中心',
  '发布作品',
  '扫码登录',
  '扫一扫',
  '重新登录',
  '加载失败',
];

/** 纯函数：根据最终 URL、标题和页面快照判断是否已掉线（无 DB/Redis 依赖，便于纯单测） */
export function detectKeepaliveExpired(input: {
  finalUrl: string;
  title?: string;
  snapshotText?: string;
  expectedUrlPrefix?: string;
}): { expired: boolean; reason?: string } {
  const url = (input.finalUrl || '').trim();
  const title = (input.title || '').trim();
  const text = (input.snapshotText || '').trim();

  if (input.expectedUrlPrefix?.trim()) {
    const prefix = input.expectedUrlPrefix.trim();
    if (url && !url.startsWith(prefix)) {
      return { expired: true, reason: `页面已离开预期地址（当前：${url}）` };
    }
  }

  if (url) {
    try {
      const parsed = new URL(url);
      if (LOGIN_HOST_RE.test(parsed.hostname) || LOGIN_URL_RE.test(parsed.pathname)) {
        return { expired: true, reason: `页面已跳转到登录页（${parsed.hostname}${parsed.pathname}）` };
      }
    } catch {
      if (LOGIN_URL_RE.test(url)) {
        return { expired: true, reason: `页面已跳转到登录页（${url}）` };
      }
    }
  }

  const combined = `${title}\n${text}`;
  if (LOGIN_PROMPT_RE.test(combined) && !AUTHENTICATED_HINT_RE.test(combined)) {
    return { expired: true, reason: '页面提示需要重新扫码或登录' };
  }

  return { expired: false };
}
