/**
 * 任务级授权：Agent 在开始做事之前声明这次任务要越过哪些边界（在某个网站上传/发布、往某个连接器写、推送代码、用某个凭据），
 * 用户在一张卡片上批准一次，之后落在范围里的操作不再一步一问。
 *
 * - 只覆盖「按风险猜出来要问」的操作（basis = smart）：用户自己写的询问规则、必须本人确认的（发邮件草稿、接管）、
 *   「每次确认」模式照样问；不可逆的（删除、归档、付款、强推）不在任何授权范围里
 * - 放行的依据记成 basis = grant：读过外部内容之后照样交给自动审核复查（防的是被网页带着在授权范围里乱做）
 * - 一次批准在这个对话里 24 小时有效
 */
import { redis } from './redis.js';
import { normalizeDomain } from './egress.js';
import { parseShell, render } from './shell-parse.js';

export const TASK_GRANT_TOOL = 'request_task_permissions';
export type GrantKind = 'site_actions' | 'connector_write' | 'git_push' | 'use_credential';
/** changeSetId：这条授权来自一张改动单（见 change-sets.ts）：单子还在执行时才有效，每一步要对照清单复查 */
export interface TaskGrant { kind: GrantKind; where: string; detail?: string; changeSetId?: string }

export const GRANT_KINDS: Record<GrantKind, string> = {
  site_actions: '在网站上上传文件、填写并提交、点击发布/发送',
  connector_write: '通过连接器新建、修改内容',
  git_push: '推送代码到远程仓库',
  use_credential: '把保险箱里的凭据填进网页',
};
const GRANT_TTL = 24 * 3600;
const MAX_GRANTS = 10;
const key = (conversationId: string) => `taskgrants:${conversationId}`;

/** 这些动作做了撤不回：不管授权写了什么都照样问 */
const IRREVERSIBLE = /(^|[^a-z])(delete|remove|purge|destroy|archive|revoke|refund|transfer|pay|charge|cancel|drop|wipe|erase|trash)([^a-z]|$)/i;
const BROWSER_SITE_TOOLS = new Set(['browser_upload', 'browser_click', 'browser_click_xy', 'browser_press', 'browser_select', 'browser_drag', 'browser_type']);

/** 整理 Agent 申请的授权：认不得的种类、空的范围、太宽的（* 或公共后缀）都不收 */
export function normalizeGrants(list: unknown): { ok: TaskGrant[]; bad: string[] } {
  const ok: TaskGrant[] = [];
  const bad: string[] = [];
  for (const raw of Array.isArray(list) ? list.slice(0, MAX_GRANTS) : []) {
    const kind = String((raw as any)?.kind ?? '') as GrantKind;
    const whereRaw = String((raw as any)?.where ?? '').trim();
    const detail = String((raw as any)?.detail ?? '').trim().slice(0, 200) || undefined;
    if (!(kind in GRANT_KINDS) || !whereRaw || whereRaw === '*') {
      bad.push(`${kind || '?'}:${whereRaw || '?'}`);
      continue;
    }
    let where: string | null = whereRaw;
    if (kind === 'site_actions') where = normalizeSiteHost(whereRaw);
    else if (kind === 'connector_write') where = /^[\w.-]{1,64}$/.test(whereRaw) ? whereRaw.toLowerCase() : null;
    else if (kind === 'git_push') where = /^[\w.-]{1,64}$/.test(whereRaw) ? whereRaw : null;
    else if (kind === 'use_credential') where = /^[\w.-]{1,64}$/.test(whereRaw) ? whereRaw : null;
    if (!where) bad.push(`${kind}:${whereRaw}`);
    else if (!ok.some((g) => g.kind === kind && g.where === where)) ok.push({ kind, where, ...(detail ? { detail } : {}) });
  }
  return { ok, bad };
}

export async function conversationGrants(conversationId: string): Promise<TaskGrant[]> {
  const raw = await redis.get(key(conversationId)).catch(() => null);
  try {
    return raw ? (JSON.parse(raw) as TaskGrant[]) : [];
  } catch {
    return [];
  }
}

export async function addGrants(conversationId: string, grants: TaskGrant[]) {
  const merged = [...(await conversationGrants(conversationId))];
  for (const g of grants) if (!merged.some((m) => m.kind === g.kind && m.where === g.where && m.changeSetId === g.changeSetId)) merged.push(g);
  await redis.set(key(conversationId), JSON.stringify(merged.slice(-MAX_GRANTS * 3)), 'EX', GRANT_TTL);
}

const hostOf = (url: string | undefined) => {
  try {
    return url ? new URL(url).hostname.toLowerCase() : '';
  } catch {
    return '';
  }
};
/**
 * 任务授权、改动单的「网站」：公网域名同网络授权（normalizeDomain）；另外认内网地址——localhost、内网 IP、
 * 单段主机名（erp）、.local/.lan 这类。它们只用来判断「当前页面在不在范围里」，不会放开网络访问（那边照样不认内网）
 */
export function normalizeSiteHost(input: string): string | null {
  const domain = normalizeDomain(input);
  if (domain) return domain;
  const h = String(input ?? '').trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (h === 'localhost') return h;
  // 容器看宿主机用的别名，不是谁的内网后台
  if (h === 'host.docker.internal') return null;
  const ip = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    if (ip.slice(1).some((x) => Number(x) > 255)) return null;
    const internal = a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
    return internal ? h : null;
  }
  if (/^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/.test(h)) return h;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.(internal|local|localhost|lan|home\.arpa|intranet|corp)$/.test(h)) return h;
  return null;
}

const siteCovered = (host: string, domain: string) => !!host && (domain.startsWith('*.') ? host.endsWith(domain.slice(1)) : host === domain || host.endsWith(`.${domain}`));

/** 和推送一起出现也无害的 git 子命令（commit --amend、reset、clean、rebase 不在里面） */
const HARMLESS_GIT = new Set(['add', 'commit', 'status', 'log', 'diff', 'show', 'fetch', 'pull', 'branch', 'remote', 'rev-parse', 'tag']);
function gitSub(argv: string[]): string[] {
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree'].includes(argv[i]) ? 2 : 1;
  return argv.slice(i);
}

/**
 * 命令里的 git push 都是普通推送：返回推送的远程名。
 * 授权只管推送本身；别的子命令（mkdir、echo、git add…）交给 otherOk 按平常的规则逐条看，
 * 每条单独看都能直接放行才算（没给 otherOk 时只认 cd 和无害的 git 操作）。
 * 强推（-f、--force、+refspec）、删除远程分支、镜像推送、commit --amend、sudo 包着的：返回 null（照样问）。
 */
function plainPushRemote(command: string, otherOk?: (segment: string) => boolean): string | null {
  const parsed = parseShell(command);
  if (parsed.failed) return null;
  let remote: string | null = null;
  for (const c of parsed.commands) {
    const name = (c.argv[0] ?? '').replace(/^.*\//, '');
    if (c.via && /^(sudo|doas)\b/.test(c.via)) return null;
    if (['cd', 'pushd', 'popd'].includes(name) && !c.writes.length) continue;
    const [sub, ...rest] = name === 'git' ? gitSub(c.argv) : [];
    if (name === 'git' && sub === 'commit' && rest.includes('--amend')) return null;
    if (name !== 'git' || sub !== 'push') {
      if (name === 'git' && HARMLESS_GIT.has(sub) && !c.via) continue;
      if (otherOk?.(render(c))) continue;
      return null;
    }
    if (c.via) return null;
    if (rest.some((w) => /^(-f|--force(-with-lease)?(=.*)?|--force-if-includes|-d|--delete|--mirror|--all|--prune|--tags)$/.test(w) || w.startsWith('+') || w.startsWith(':'))) return null;
    const r = rest.find((w) => !w.startsWith('-')) ?? 'origin';
    if (remote && remote !== r) return null;
    remote = r;
  }
  return remote;
}

/**
 * 这一步落在哪条授权里：返回那条授权，或 null。
 * page：浏览器当前页面的网址（最近一次快照）。
 */
export function grantFor(grants: TaskGrant[], tool: string, input: any, page?: string, otherOk?: (segment: string) => boolean): TaskGrant | null {
  if (!grants.length) return null;
  // 普通授权优先（用户批的是整个范围）；只剩改动单的授权时才用它（调用方要再对照清单复查）
  if (grants.some((g) => g.changeSetId) && grants.some((g) => !g.changeSetId)) {
    return grantFor(grants.filter((g) => !g.changeSetId), tool, input, page, otherOk) ?? grantFor(grants.filter((g) => g.changeSetId), tool, input, page, otherOk);
  }
  if (BROWSER_SITE_TOOLS.has(tool)) {
    const host = hostOf(page);
    return grants.find((g) => g.kind === 'site_actions' && siteCovered(host, g.where)) ?? null;
  }
  if (tool === 'browser_fill_secret') {
    return grants.find((g) => g.kind === 'use_credential' && g.where === String(input?.name ?? '')) ?? null;
  }
  if (tool.startsWith('mcp__')) {
    const [, server = '', ...rest] = tool.split('__');
    if (IRREVERSIBLE.test(rest.join('__').replace(/[-_]/g, ' '))) return null;
    return grants.find((g) => g.kind === 'connector_write' && g.where === server.toLowerCase()) ?? null;
  }
  if (tool === 'bash' || tool === 'Bash') {
    const remote = plainPushRemote(String(input?.command ?? ''), otherOk);
    return remote ? grants.find((g) => g.kind === 'git_push' && g.where === remote) ?? null : null;
  }
  return null;
}

export const describeGrant = (g: TaskGrant) => `${GRANT_KINDS[g.kind]}：${g.where}${g.detail ? `（${g.detail}）` : ''}`;
