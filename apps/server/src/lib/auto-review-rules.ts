/** 自动审核里不依赖数据库的判断（单元测试可以直接用） */
import type { Decision } from './policy.js';

/** 这些工具的结果里有外部内容 */
export function bringsExternalContent(tool: string, input: any): boolean {
  if (tool.startsWith('browser_') && tool !== 'browser_fill_secret') return true;
  if (tool.startsWith('mcp__') && !tool.startsWith('mcp__openbot__')) return true;
  if (['web_search', 'WebSearch', 'WebFetch', 'cloud_task'].includes(tool)) return true;
  if (tool === 'bash' || tool === 'cloud_bash' || tool === 'Bash') {
    return /\b(curl|wget|lynx|w3m|http(ie)?|gh\s+api|git\s+(clone|pull|fetch))\b|https?:\/\//i.test(String(input?.command ?? ''));
  }
  return false;
}

/**
 * 从对话里取出用户本人的要求：
 * - 定时任务的消息只取任务说明（`---` 后面是邮件 / Webhook 带进来的外部数据）
 * - 其他 Bot 交回的结果、群聊交接这类不算
 */
export function intentOf(text: string): string | null {
  const t = text.trim();
  if (/^【(委派结果|成员回复|交回|交接|审阅结果|收到邮件)/.test(t)) return null;
  if (t.startsWith('【定时任务：')) return t.split('\n\n---\n')[0];
  return t;
}

// ---------------- 什么时候要复查 ----------------

/** 带一长串参数的网址：可能在把数据带出去 */
const exfilUrl = (url: string) => {
  try {
    const u = new URL(url);
    return u.search.length > 40 || u.hash.length > 40;
  } catch {
    return false;
  }
};

export function needsReview(tool: string, input: any, d: Decision): boolean {
  if (d.action !== 'allow') return false;
  if (d.basis === 'smart') return true;
  if (d.basis === 'safe' && tool === 'browser_navigate') return exfilUrl(String(input?.url ?? ''));
  return false;
}

