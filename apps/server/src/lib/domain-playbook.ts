/**
 * 跨 Bot 共享的按域名工艺库（Domain Procedural Playbook）。
 *
 * 独立存储于 Redis（`domain-playbook:<teamId>` Hash），不混入用户面向的「团队共享记忆」（team_memories），
 * 避免 DOM/控件级机器工艺污染人类维护的业务共享记忆，也不抢占团队记忆召回预算。
 * - 支持「语义合并覆写（replace）」模式：复盘时把该域名已有规则喂给模型统一合并，防同义反复熵增。
 * - 团队内任意 Bot 启动任务时，按角色与当前消息命中对应域名后自动注入上下文。
 */
import { redis } from './redis.js';

const KEY = (teamId: string) => `domain-playbook:${teamId}`;
const MAX_RULES_PER_DOMAIN = 8;
const MAX_CHARS_PER_DOMAIN = 900;
const MAX_INJECTED_CHARS = 1100;

export interface DomainPlaybookEntry {
  domain: string;
  rules: string[];
  updatedAt: string;
}

export function normalizePlaybookDomain(raw: string): string | null {
  let d = String(raw ?? '').trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (!d || d === 'localhost' || /^\d+(\.\d+){3}$/.test(d)) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) return null;
  return d;
}

export function cleanDomainRules(rules: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rules) {
    const cleaned = String(r ?? '').trim().replace(/^[-*•]\s*/, '');
    if (cleaned.length < 6 || cleaned.length > 220) continue;
    const key = cleaned.toLowerCase().replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_RULES_PER_DOMAIN) break;
  }
  return out;
}

export function formatDomainRules(rules: string[]): string {
  const joined = cleanDomainRules(rules).map((r) => `- ${r}`).join('\n');
  return joined.length > MAX_CHARS_PER_DOMAIN ? `${joined.slice(0, MAX_CHARS_PER_DOMAIN - 1)}…` : joined;
}

export async function loadTeamDomainPlaybooks(teamId: string): Promise<DomainPlaybookEntry[]> {
  try {
    const raw = await redis.hgetall(KEY(teamId));
    const entries: DomainPlaybookEntry[] = [];
    for (const [domain, val] of Object.entries(raw ?? {})) {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed?.rules) && parsed.rules.length) {
          entries.push({ domain, rules: parsed.rules.map(String), updatedAt: String(parsed.updatedAt ?? '') });
        }
      } catch {}
    }
    return entries.sort((a, b) => a.domain.localeCompare(b.domain));
  } catch {
    return [];
  }
}

/**
 * 语义合并覆写（replace）：调用方已将旧规则一并喂给复盘模型去重合并，
 * 因此直接以合并后的精炼规则集替换该域名条目，防止同义反复熵增。
 */
export async function saveDomainPlaybooks(
  teamId: string,
  entries: { domain: string; rules: string[] }[],
): Promise<string[]> {
  const updated: string[] = [];
  const existing = new Map((await loadTeamDomainPlaybooks(teamId)).map((e) => [e.domain, e]));
  for (const entry of entries) {
    const domain = normalizePlaybookDomain(entry.domain);
    const cleaned = cleanDomainRules(entry.rules ?? []);
    if (!domain || !cleaned.length) continue;
    const prev = existing.get(domain);
    const prevKey = prev ? prev.rules.join('\n') : '';
    const nextKey = cleaned.join('\n');
    if (prevKey === nextKey) continue;
    const payload: DomainPlaybookEntry = { domain, rules: cleaned, updatedAt: new Date().toISOString() };
    await redis.hset(KEY(teamId), domain, JSON.stringify(payload)).catch(() => {});
    updated.push(domain);
  }
  return updated;
}

/** 按当前任务文本（角色 + 用户消息）筛选命中的跨 Bot 网站工艺并渲染 */
export function renderRelevantDomainPlaybooks(
  entries: DomainPlaybookEntry[],
  contextTexts: string[],
): string {
  if (!entries.length) return '';
  const haystack = contextTexts.join('\n').toLowerCase();
  const matched: { domain: string; content: string }[] = [];
  for (const entry of entries) {
    const domain = entry.domain.toLowerCase();
    const parts = domain.split('.');
    const rootDomain = parts.length >= 2 ? parts.slice(-2).join('.') : domain;
    if (haystack.includes(domain) || haystack.includes(rootDomain)) {
      const content = formatDomainRules(entry.rules);
      if (content) matched.push({ domain, content });
    }
    if (matched.length >= 4) break;
  }
  if (!matched.length) return '';
  let out = '## 团队共享网站工艺（跨 Bot 实测沉淀，访问对应站点时优先遵守）';
  for (const m of matched) {
    const block = `\n### ${m.domain}\n${m.content}`;
    if (out.length + block.length > MAX_INJECTED_CHARS) break;
    out += block;
  }
  return out;
}
