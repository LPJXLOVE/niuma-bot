/** 自动审核里不依赖数据库的判断（单元测试可以直接用） */
import type { Decision } from './policy.js';

/** 这些工具的结果里有外部内容 */
export function bringsExternalContent(tool: string, input: any): boolean {
  if (tool.startsWith('browser_') && tool !== 'browser_fill_secret') return true;
  if (tool.startsWith('mcp__') && !tool.startsWith('mcp__niuma_bot__') && !tool.startsWith('mcp__openbot__')) return true;
  if (['web_search', 'web_fetch', 'WebSearch', 'WebFetch', 'cloud_task'].includes(tool)) return true;
  if (tool === 'bash' || tool === 'cloud_bash' || tool === 'Bash') {
    // 按 ; && | 换行拆开逐段看，免得一段本机访问掩护另一段 git pull
    return String(input?.command ?? '').split(/[;&|\n]+/).some(bashBringsExternalContent);
  }
  return false;
}

/** 本机或内网地址：访问它们拿到的不算外部内容 */
export function isLocalHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some((x) => Number(x) > 255)) return false;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/**
 * 命令会不会带进外部内容。只访问本机 / 内网地址（localhost、127.*、10.*、192.168.*、172.16-31.*）不算；
 * 有任何公网地址、或者看不出访问了哪里（比如 git pull、gh api），都按外部内容处理。
 */
function bashBringsExternalContent(cmd: string): boolean {
  const net = /\b(curl|wget|lynx|w3m|http(ie)?)\b/i.test(cmd);
  const repo = /\b(gh\s+api|git\s+(clone|pull|fetch))\b/i.test(cmd);
  const urlHosts = [...cmd.matchAll(/https?:\/\/(?:[^\s/@'"]*@)?(\[[^\]]+\]|[^\s/:'"?#]+)/gi)].map((m) => m[1]);
  if (!net && !repo && !urlHosts.length) return false;
  if (urlHosts.some((h) => !isLocalHost(h))) return true;
  if (repo && !urlHosts.length) return true; // git pull、gh api：看不出访问了哪里
  if (urlHosts.length) return false;
  // curl 192.168.0.104:7860 这种不带 http:// 的写法：命令里出现的主机名 / IP 都得是本机或内网
  const hosts = [...cmd.matchAll(/(?:^|[\s'"=])(?:[^\s/@'"]*@)?((?:\d{1,3}\.){3}\d{1,3}|localhost|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?=[\s/'"?#]|$)/gi)].map((m) => m[1]);
  return hosts.length === 0 || hosts.some((h) => !isLocalHost(h));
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

/** 明显的凭据/密钥文件路径 */
const SECRET_PATH = /(^|\/|\\)(\.env(\.[^/\s'"`]+)?|id_(rsa|ed25519|ecdsa)|credentials(\.\w+)?|\.npmrc|\.netrc|\.aws|\.ssh|secrets?\.json|secrets?\.ya?ml)(\b|$)/i;

/**
 * 这些工具会把私密/敏感数据带入上下文（保险箱密钥、凭据文件、私有外部连接器、长期记忆、本机文件）。
 * 只有「接触过私密数据 + 接触过外部不可信内容」同时成立时，公开网页浏览/URL 参数才构成数据外泄风险（Lethal Trifecta）。
 */
export function bringsPrivateData(tool: string, input: any): boolean {
  if (['browser_fill_secret', 'list_secrets', 'request_secret', 'recall', 'recall_history', 'local_read_file'].includes(tool)) return true;
  if (tool.startsWith('mcp__') && !tool.startsWith('mcp__niuma_bot__') && !tool.startsWith('mcp__openbot__')) return true;
  if (['read_file', 'Read', 'cloud_read_file'].includes(tool)) {
    const p = String(input?.path ?? input?.file_path ?? '');
    return SECRET_PATH.test(p);
  }
  if (tool === 'bash' || tool === 'cloud_bash' || tool === 'Bash') {
    return SECRET_PATH.test(String(input?.command ?? ''));
  }
  return false;
}

const decodeSafe = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** 带一长串参数的网址：可能在把数据带出去（先 URL 解码，避免中文搜索词因百分号编码被放大 9 倍误报） */
const exfilUrl = (url: string) => {
  try {
    const u = new URL(url);
    return decodeSafe(u.search).length > 40 || decodeSafe(u.hash).length > 40;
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
export function needsReview(tool: string, input: any, d: Decision, opts?: { egressEnforced?: boolean; hasPrivateData?: boolean }): boolean {
  if (d.action !== 'allow') return false;
  // 仅在页面输入框打字（不提交）是可逆操作，无需每次都跑一次自动审核模型
  if (tool === 'browser_type' && !input?.submit) return false;
  // URL 外泄防的是「私密数据 + 不可信外部内容 + 外发出口」；本轮从未接触过私密数据时，公开浏览/搜索不存在可外泄秘密
  if (d.basis === 'safe' && ['browser_navigate', 'web_fetch', 'WebFetch'].includes(tool)) {
    if (opts?.hasPrivateData === false) return false;
    return exfilUrl(String(input?.url ?? ''));
  }
  // 任务授权放行的：范围是用户批的，但具体这一步是不是被网页带歪了，照样复查
  if (d.basis === 'grant') return true;
  if (d.basis !== 'smart') return false;
  if (tool === 'bash' && opts?.egressEnforced) return false;
  if (tool === 'write_file') return false;
  return true;
}

