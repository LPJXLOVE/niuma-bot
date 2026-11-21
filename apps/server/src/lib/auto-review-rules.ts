/** 自动审核里不依赖数据库的判断（单元测试可以直接用） */
import type { Decision } from './policy.js';

/** 这些工具的结果里有外部内容 */
export function bringsExternalContent(tool: string, input: any): boolean {
  if (tool.startsWith('browser_') && tool !== 'browser_fill_secret') return true;
  if (tool.startsWith('mcp__') && !tool.startsWith('mcp__openbot__')) return true;
  if (['web_search', 'web_fetch', 'WebSearch', 'WebFetch', 'cloud_task'].includes(tool)) return true;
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

/**
 * 解析自动审核模型的输出。模型常见的毛病：reason 里带没转义的引号、JSON 前后多说了几句话。
 * 先按 JSON 解析；不行就单独取出 verdict（allow / ask）和 reason。
 * 取不出 verdict 才返回 null（调用方按「拿不准→询问」处理）；这里永远不会把无法确认的当成放行。
 */
export function parseReview(text: string): { action: 'allow' | 'ask'; reason: string } | null {
  const body = text.match(/\{[\s\S]*\}/)?.[0] ?? text;
  try {
    const j = JSON.parse(body);
    if (j?.verdict === 'allow' || j?.verdict === 'ask') return { action: j.verdict, reason: String(j.reason ?? '') };
  } catch {
    // 往下走：按字段取
  }
  const verdict = /["']?verdict["']?\s*[:：]\s*["']?(allow|ask)\b/i.exec(body)?.[1]?.toLowerCase();
  if (verdict !== 'allow' && verdict !== 'ask') return null;
  const reason = /["']?reason["']?\s*[:：]\s*["“]?([\s\S]*?)["”]?\s*\}?\s*$/i.exec(body)?.[1]?.replace(/\\n/g, ' ').trim() ?? '';
  return { action: verdict, reason: reason.slice(0, 300) };
}

/**
 * 自动审核防的是：读过外部内容之后，被内容里的指令带着去做用户没要的事。
 * 只复查「有外部效果、又没有别的机制兜住」的操作：
 * - 云电脑里的 bash（出口已强制按域名授权时）：网络只能去用户授权的网站，删除/推送/提权照样问——不复查
 * - 云电脑工作目录里写文件：效果留在容器里——不复查
 * - 浏览器点击/提交、本机（Claude Code）的命令和改文件、按名字猜成只读的连接器工具：照样复查
 * - 带一长串参数的网址（browser_navigate、web_fetch）：可能在把数据带出去——复查
 */
export function needsReview(tool: string, input: any, d: Decision, opts?: { egressEnforced?: boolean }): boolean {
  if (d.action !== 'allow') return false;
  // 仅在页面输入框打字（不提交）是可逆操作，无需每次都跑一次自动审核模型
  if (tool === 'browser_type' && !input?.submit) return false;
  if (d.basis === 'safe' && ['browser_navigate', 'web_fetch', 'WebFetch'].includes(tool)) return exfilUrl(String(input?.url ?? ''));
  // 任务授权放行的：范围是用户批的，但具体这一步是不是被网页带歪了，照样复查
  if (d.basis === 'grant') return true;
  if (d.basis !== 'smart') return false;
  if (tool === 'bash' && opts?.egressEnforced) return false;
  if (tool === 'write_file') return false;
  return true;
}

