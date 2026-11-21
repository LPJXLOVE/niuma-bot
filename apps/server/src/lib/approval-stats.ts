/**
 * 审批本身的效果：弹了多少张卡片、用户批了多少。
 * 一类卡片如果总是被批准，它就只是在打扰用户——要么该加一条允许规则，要么策略本身该改。
 */

/** 不算风险审批的卡片：请用户接管、填表单 */
const NOT_RISK = new Set(['request_human_takeover', 'request_user_form']);

/**
 * 把具体的审批原因归成一类：去掉命令内容、元素名称、「藏在 xargs 里」这类细节，
 * 分类器 / 自动审核的长句子归到它们各自的来源，这样同一类原因才能放在一起数。
 */
export function reasonKey(reason: string | null | undefined): string {
  let r = String(reason ?? '').trim();
  if (!r) return '（没有记录原因）';
  if (r.startsWith('自动审核')) return '自动审核：读过外部内容后复查';
  if (r.startsWith('命中你的规则')) return '命中你写的自然语言规则';
  if (r.startsWith('命令要访问这些网站')) return '访问新的网站';
  if (r.startsWith('命中询问规则')) return r.slice(0, 60);
  // 分类器的结论写成「长句子（规则层原因）」：按括号里的规则层原因归类
  const wrapped = /（([^（）]+)）$/.exec(r);
  // 括号里得像一句中文原因（不是时区、路径这类细节）
  if (wrapped && !wrapped[1].startsWith('藏在') && /[\u4e00-\u9fff]{2}/.test(wrapped[1]) && !/[/\\]/.test(wrapped[1]) && r.length - wrapped[0].length > 12) r = wrapped[1];
  return r
    .replace(/（藏在[^）]*里）/g, '')
    .replace(/「[^」]*」/g, '「…」')
    .replace(/[：:].*$/, '')
    .trim()
    .slice(0, 40) || '（没有记录原因）';
}

export interface ApprovalRow { toolName: string; status: string; reason: string | null }
export interface ReasonStat { reason: string; total: number; approved: number; denied: number; expired: number; tools: string[] }
export interface ApprovalStats { total: number; approved: number; denied: number; expired: number; pending: number; byReason: ReasonStat[]; alwaysApproved: ReasonStat[] }

/** 至少这么多张、一次都没拒绝过：算「总是被批准」 */
export const ALWAYS_APPROVED_MIN = 3;

export function summarizeApprovals(rows: ApprovalRow[]): ApprovalStats {
  const risk = rows.filter((r) => !NOT_RISK.has(r.toolName));
  const by = new Map<string, ReasonStat & { toolSet: Set<string> }>();
  const out: ApprovalStats = { total: 0, approved: 0, denied: 0, expired: 0, pending: 0, byReason: [], alwaysApproved: [] };
  for (const r of risk) {
    if (r.status === 'pending') {
      out.pending++;
      continue;
    }
    const k = reasonKey(r.reason);
    const s = by.get(k) ?? { reason: k, total: 0, approved: 0, denied: 0, expired: 0, tools: [], toolSet: new Set<string>() };
    s.total++;
    s.toolSet.add(r.toolName);
    if (r.status === 'approved') s.approved++;
    else if (r.status === 'denied') s.denied++;
    else if (r.status === 'expired') s.expired++;
    by.set(k, s);
    out.total++;
    if (r.status === 'approved') out.approved++;
    else if (r.status === 'denied') out.denied++;
    else if (r.status === 'expired') out.expired++;
  }
  out.byReason = [...by.values()].map(({ toolSet, ...s }) => ({ ...s, tools: [...toolSet] })).sort((a, b) => b.total - a.total);
  out.alwaysApproved = out.byReason.filter((s) => s.total >= ALWAYS_APPROVED_MIN && s.approved === s.total);
  return out;
}
