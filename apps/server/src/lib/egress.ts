/**
 * Bot 命令的网络出口：这次能连哪些域名。
 *
 * 审批的对象是「数据离开云电脑去了哪」，不是命令文本（命令能换成 python / node 绕过正则，出口绕不过去）。
 * 能访问的域名 = 默认的包仓库 + 这个对话里用户批准过的 + Bot 的「始终允许」域名规则；全部自动模式不限制。
 * 云电脑里由守护进程的代理和 iptables 执行（sandbox/egress-proxy.mjs、sandbox/entry.sh）。
 */
import { redis } from './redis.js';
import type { ApprovalRule } from './policy.js';

/** 装依赖用的包仓库：只读下载为主，默认放行，免得每个任务一开始就卡在 pip install */
export const DEFAULT_EGRESS = ['pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org', 'registry.yarnpkg.com'];

/** 域名规则用的工具名（存在 Bot 的 approvalRules 里，pattern 是域名） */
export const NETWORK_RULE_TOOL = 'network';
export const MAX_DOMAINS_PER_REQUEST = 10;
const GRANT_TTL = 7 * 86_400;

const PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'com.cn', 'net.cn', 'org.cn', 'com.hk', 'com.tw', 'com.au', 'co.jp', 'co.kr', 'com.br', 'co.in',
  'github.io', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'herokuapp.com', 'appspot.com', 'cloudfront.net', 'amazonaws.com', 'azurewebsites.net', 'ngrok.io', 'ngrok-free.app',
]);

const grantKey =(conversationId: string) => `egress:conv:${conversationId}`;

/**
 * 把用户/模型写的域名整理成规则：去掉协议、路径、端口，小写。
 * 不接受 *、IP 地址（内网地址不该靠一张卡片开放）、没有点的主机名（容器名，比如 postgres）。
 */
export function normalizeDomain(input: string): string | null {
  let d = String(input ?? '').trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  const wildcard = d.startsWith('*.');
  const body = wildcard ? d.slice(2) : d;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(body) || body.split('.').some((l) => !l || l.startsWith('-') || l.endsWith('-'))) return null;
  if (/^\d+(\.\d+){3}$/.test(body)) return null;
  // 内网专用的主机名（host.docker.internal、xxx.local…）：代理反正会按解析出的内网地址拦下，别让它出现在卡片上、存成永远用不上的规则
  if (/\.(internal|local|localhost|lan|home\.arpa|intranet|corp)$/.test(body)) return null;
  // 公共后缀（co.uk、com.cn、github.io…）本身或它的通配等于放开一大片不相干的网站
  if (PUBLIC_SUFFIXES.has(body)) return null;
  return wildcard ? `*.${body}` : body;
}

export function normalizeDomains(list: unknown): { ok: string[]; bad: string[] } {
  const ok = new Set<string>();
  const bad: string[] = [];
  for (const x of Array.isArray(list) ? list : []) {
    const d = normalizeDomain(String(x));
    if (d) ok.add(d);
    else bad.push(String(x));
  }
  return { ok: [...ok], bad };
}

/** 和沙箱代理同样的匹配：example.com 含子域名；*.example.com 只含子域名 */
export function domainCovered(host: string, patterns: string[]): boolean {
  const h = host.toLowerCase();
  return patterns.some((p) => p === '*' || (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p || h.endsWith(`.${p}`)));
}

export async function conversationGrants(conversationId: string): Promise<string[]> {
  return redis.smembers(grantKey(conversationId)).catch(() => []);
}

export async function grantDomains(conversationId: string, domains: string[]) {
  if (!domains.length) return;
  await redis.multi().sadd(grantKey(conversationId), ...domains).expire(grantKey(conversationId), GRANT_TTL).exec();
}

/** Bot 自己的域名规则（「始终允许」存下来的）；询问规则命中的域名不放行 */
export function botDomainRules(rules: ApprovalRule[] | null | undefined) {
  const list = (rules ?? []).filter((r) => r.tool === NETWORK_RULE_TOOL && r.pattern);
  return { allow: list.filter((r) => r.effect === 'allow').map((r) => r.pattern!), ask: list.filter((r) => r.effect === 'ask').map((r) => r.pattern!) };
}

/** 这次命令能连的域名（交给沙箱代理） */
export async function egressAllowList(bot: { approvalMode: string; approvalRules?: ApprovalRule[] | null }, conversationId: string): Promise<string[]> {
  if (bot.approvalMode === 'auto') return ['*'];
  const { allow, ask } = botDomainRules(bot.approvalRules);
  const all = [...DEFAULT_EGRESS, ...allow, ...(await conversationGrants(conversationId))];
  // 用户写了「询问」规则的域名：从名单里拿掉（包括通过默认值或授权进来的同名/子域名）
  return [...new Set(all.filter((d) => !ask.some((a) => domainCovered(d.replace(/^\*\./, ''), [a]))))];
}

/**
 * 保险箱凭据绑定的域名（和 vault.domainMatches 一样：空格/逗号分隔，*.x.com 等同 x.com，留空 = 不限）。
 * 返回 null 表示没绑定。
 */
export function secretDomains(domain: string | null | undefined): string[] | null {
  const list = String(domain ?? '').split(/[\s,，;；]+/).map((d) => normalizeDomain(d.trim().replace(/^\*\./, ''))).filter((d): d is string => !!d);
  return String(domain ?? '').trim() ? list : null;
}

/**
 * 带了凭据的命令能连哪里：所有绑定了域名的凭据都允许的域名（交集）。
 * 同一条命令里的每个凭据都在它的环境变量里，它能连到的任何地方都可能收到全部凭据，所以不能取并集。
 * 凭据的绑定就是用户的授权，不要求再经过 request_network_access；但用户写的「询问」域名规则照样拿掉。
 * 没有绑定域名的凭据不收窄（照常用对话的授权）。
 */
export function restrictForSecrets(base: string[], bound: (string[] | null)[], rules?: ApprovalRule[] | null): string[] {
  const lists = bound.filter((l): l is string[] => l !== null);
  if (!lists.length) return base;
  const candidates = [...new Set(lists.flat())];
  const { ask } = botDomainRules(rules);
  return candidates.filter((d) => lists.every((l) => domainCovered(d, l)) && !ask.some((a) => domainCovered(d, [a])));
}

/** request_network_access 要的域名里，还没被放行的那些 */
export async function domainsStillNeeded(bot: { approvalMode: string; approvalRules?: ApprovalRule[] | null }, conversationId: string, domains: string[]) {
  const have = await egressAllowList(bot, conversationId);
  return domains.filter((d) => !domainCovered(d.replace(/^\*\./, 'x.'), have));
}
