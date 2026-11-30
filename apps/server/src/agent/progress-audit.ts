/**
 * 进展检测的事件写进审计：卡住（每一级）、提醒后恢复、计划太久没推进（影子模式）。
 * evals/replay-progress.ts 读这些记录，算各种提醒的恢复率——先测量，再决定哪些提醒值得留。
 */
import { audit } from '../lib/audit.js';
import type { StallCheck, StallRecovery } from './progress.js';

export function progressAuditHooks(a: { teamId: string; bot: { id: string; name: string }; conversationId: string; runId: string; sub?: string }) {
  const base = { teamId: a.teamId, actor: { type: 'bot' as const, id: a.bot.id, name: a.bot.name }, target: { type: 'conversation', id: a.conversationId } };
  const where = a.sub ? `（${a.sub}）` : '';
  return {
    onEscalate(c: StallCheck) {
      audit({
        ...base,
        action: 'run.stalled',
        summary: c.stop ? `连续 ${c.sinceNew} 次操作没有进展，已让 Bot 停下来说明卡点${where}` : `连续 ${c.sinceNew} 次操作没有进展，已提醒 Bot（第 ${c.level} 级）${where}`,
        detail: { runId: a.runId, level: c.level, sinceNew: c.sinceNew, repeating: c.repeating, ...(a.sub ? { sub: a.sub } : {}) },
      });
    },
    onRecover(r: StallRecovery) {
      audit({
        ...base,
        action: 'run.stall_recovered',
        summary: `提醒后恢复了进展（第 ${r.level} 级，用了 ${r.calls} 次调用${r.inspected ? '，附了看图结果' : ''}）${where}`,
        detail: { runId: a.runId, ...r, ...(a.sub ? { sub: a.sub } : {}) },
      });
    },
    onPlanStall(p: { title: string | null; calls: number }) {
      audit({
        ...base,
        action: 'run.plan_stalled',
        summary: `计划「${p.title ?? '当前项'}」做了 ${p.calls} 次调用还没推进（只记录，未提醒 Bot）${where}`,
        detail: { runId: a.runId, ...p, ...(a.sub ? { sub: a.sub } : {}) },
      });
    },
  };
}
