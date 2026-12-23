/**
 * 演化选择门（Fitness Gate & 自动回滚）。
 *
 * 解决自我进化中的「只变异、无选择」风险：
 * - 每次更新「执行经验手册」时保存最近 3 个版本快照（含版本号、摘要、内容）
 * - 每次任务结束按任务指纹（routineId 或目标域名集合）记录当前版本的耗时、步数、错误率
 * - 若新版本在同一任务指纹下连续 2 次明显劣化（耗时 +30% 且步数 +25%，或错误率 +15pp），
 *   自动回滚到上一版本，并记录被否决的改动摘要，避免下次复盘重复引入同一坏规则。
 */
import { redis } from './redis.js';
import type { ExecutionProfile } from './run-telemetry.js';

export interface FingerprintStats {
  runs: number;
  avgSec: number;
  avgSteps: number;
  avgErrRate: number;
  consecutiveRegressions: number;
}

export interface PlaybookSnapshot {
  version: number;
  description: string;
  content: string;
  createdAt: string;
  stats: Record<string, FingerprintStats>;
}

export interface PlaybookHistoryState {
  snapshots: PlaybookSnapshot[];
  rejectedSummaries: string[];
}

export interface QualitySignals {
  failedRun?: boolean;
  negativeFeedback?: boolean;
  hadRework?: boolean;
}

export interface FitnessDecision {
  action: 'keep' | 'rollback';
  fingerprint: string;
  reason?: string;
  rollbackTarget?: PlaybookSnapshot;
  rejectedSummary?: string;
}

const HISTORY_KEY = (botId: string, skillName = 'default') => `skill-fitness:${botId}:${skillName}`;
const HISTORY_TTL_SEC = 90 * 86_400;
const MAX_SNAPSHOTS = 3;
const MAX_REJECTED = 6;

export function taskFingerprint(opts: { routineId?: string | null; domainsTouched?: string[] }): string {
  if (opts.routineId) return `routine:${opts.routineId}`;
  const domains = [...new Set((opts.domainsTouched ?? []).map((d) => d.toLowerCase()))].sort().slice(0, 5);
  if (domains.length) return `domains:${domains.join(',')}`;
  return 'general';
}

export function isRegression(
  current: { sec: number; steps: number; errRate: number },
  baseline: { avgSec: number; avgSteps: number; avgErrRate: number },
): boolean {
  const slowerAndLonger =
    baseline.avgSec >= 20 &&
    baseline.avgSteps >= 5 &&
    current.sec >= baseline.avgSec * 1.3 &&
    current.steps >= baseline.avgSteps * 1.25;
  const muchMoreErrors = current.errRate - baseline.avgErrRate >= 0.15;
  return slowerAndLonger || muchMoreErrors;
}

/** 最小变更门（Change Gate）：比较新旧规则集 Jaccard 相似度，避免无实质改动却空涨版本号挤掉稳定基线 */
export function hasMeaningfulRuleChange(existingContent: string | null | undefined, newRules: string[]): boolean {
  const norm = (s: string) =>
    s
      .trim()
      .replace(/^[-*•]\s*/, '')
      .toLowerCase()
      .replace(/[\s，。,.!！？?：:；;“”"'`（）()]/g, '');
  const oldSet = new Set(
    String(existingContent ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- ') || l.startsWith('* '))
      .map(norm)
      .filter(Boolean),
  );
  const newSet = new Set(newRules.map(norm).filter(Boolean));
  if (!newSet.size) return false;
  if (!oldSet.size) return true;
  let inter = 0;
  for (const x of newSet) if (oldSet.has(x)) inter++;
  const union = oldSet.size + newSet.size - inter;
  const jaccard = union > 0 ? inter / union : 1;
  return jaccard < 0.9;
}

/** 纯函数：质量优先适应度评估（防 Reward Hacking：业务失败/用户👎/返工直接判劣化） */
export function evaluatePlaybookFitness(
  state: PlaybookHistoryState,
  currentVersion: number,
  profile: Pick<ExecutionProfile, 'totalDurationSec' | 'totalSteps' | 'totalToolCalls' | 'totalToolErrors'>,
  fingerprint: string,
  quality: QualitySignals = {},
): { nextState: PlaybookHistoryState; decision: FitnessDecision } {
  const snapshots = state.snapshots.map((s) => ({
    ...s,
    stats: Object.fromEntries(Object.entries(s.stats).map(([k, v]) => [k, { ...v }])),
  }));
  const rejectedSummaries = [...state.rejectedSummaries];

  const curIdx = snapshots.findIndex((s) => s.version === currentVersion);
  if (curIdx < 0) {
    return { nextState: { snapshots, rejectedSummaries }, decision: { action: 'keep', fingerprint } };
  }

  const cur = snapshots[curIdx];
  const errRate = profile.totalToolErrors / Math.max(1, profile.totalToolCalls);
  const prevSnap = snapshots
    .filter((s) => s.version < currentVersion && s.stats[fingerprint]?.runs > 0)
    .sort((a, b) => b.version - a.version)[0];

  const existing = cur.stats[fingerprint] ?? { runs: 0, avgSec: 0, avgSteps: 0, avgErrRate: 0, consecutiveRegressions: 0 };
  const n = existing.runs + 1;
  const qualityFailed = Boolean(quality.failedRun || quality.negativeFeedback || quality.hadRework);
  const perfRegressed = prevSnap
    ? isRegression(
        { sec: profile.totalDurationSec, steps: profile.totalSteps, errRate },
        prevSnap.stats[fingerprint],
      )
    : false;
  const regressed = qualityFailed || perfRegressed;

  cur.stats[fingerprint] = {
    runs: n,
    avgSec: Number(((existing.avgSec * existing.runs + profile.totalDurationSec) / n).toFixed(1)),
    avgSteps: Number(((existing.avgSteps * existing.runs + profile.totalSteps) / n).toFixed(1)),
    avgErrRate: Number(((existing.avgErrRate * existing.runs + errRate) / n).toFixed(3)),
    consecutiveRegressions: regressed ? existing.consecutiveRegressions + 1 : 0,
  };

  if (prevSnap && cur.stats[fingerprint].consecutiveRegressions >= 2) {
    const base = prevSnap.stats[fingerprint];
    const qualityTag = qualityFailed ? '（含业务失败/用户👎/返工）' : '';
    const reason = `v${currentVersion} 在 ${fingerprint} 连续 2 次劣化${qualityTag}（本次 ${profile.totalDurationSec}s/${profile.totalSteps}步/${Math.round(errRate * 100)}%错 vs v${prevSnap.version} 基线 ${base.avgSec}s/${base.avgSteps}步/${Math.round(base.avgErrRate * 100)}%错），自动回滚到 v${prevSnap.version}`;
    if (cur.description && !rejectedSummaries.includes(cur.description)) {
      rejectedSummaries.unshift(cur.description);
      if (rejectedSummaries.length > MAX_REJECTED) rejectedSummaries.length = MAX_REJECTED;
    }
    const pruned = snapshots.filter((s) => s.version !== currentVersion);
    return {
      nextState: { snapshots: pruned, rejectedSummaries },
      decision: {
        action: 'rollback',
        fingerprint,
        reason,
        rollbackTarget: prevSnap,
        rejectedSummary: cur.description,
      },
    };
  }

  return {
    nextState: { snapshots, rejectedSummaries },
    decision: { action: 'keep', fingerprint },
  };
}

export async function loadPlaybookHistory(botId: string, skillName = 'default'): Promise<PlaybookHistoryState> {
  try {
    const raw = await redis.get(HISTORY_KEY(botId, skillName));
    if (!raw) return { snapshots: [], rejectedSummaries: [] };
    const parsed = JSON.parse(raw);
    return {
      snapshots: Array.isArray(parsed?.snapshots) ? parsed.snapshots : [],
      rejectedSummaries: Array.isArray(parsed?.rejectedSummaries) ? parsed.rejectedSummaries : [],
    };
  } catch {
    return { snapshots: [], rejectedSummaries: [] };
  }
}

export async function savePlaybookHistory(botId: string, state: PlaybookHistoryState, skillName = 'default'): Promise<void> {
  const trimmed: PlaybookHistoryState = {
    snapshots: state.snapshots.slice(-MAX_SNAPSHOTS),
    rejectedSummaries: state.rejectedSummaries.slice(0, MAX_REJECTED),
  };
  await redis.set(HISTORY_KEY(botId, skillName), JSON.stringify(trimmed), 'EX', HISTORY_TTL_SEC).catch(() => {});
}

export function recordPlaybookSnapshot(
  state: PlaybookHistoryState,
  snap: { version: number; description: string; content: string; baselineFingerprint?: string; baselineProfile?: ExecutionProfile },
): PlaybookHistoryState {
  const stats: Record<string, FingerprintStats> = {};
  if (snap.baselineFingerprint && snap.baselineProfile) {
    stats[snap.baselineFingerprint] = {
      runs: 1,
      avgSec: snap.baselineProfile.totalDurationSec,
      avgSteps: snap.baselineProfile.totalSteps,
      avgErrRate: Number((snap.baselineProfile.totalToolErrors / Math.max(1, snap.baselineProfile.totalToolCalls)).toFixed(3)),
      consecutiveRegressions: 0,
    };
  }
  const nextSnapshots = [
    ...state.snapshots.filter((s) => s.version !== snap.version),
    {
      version: snap.version,
      description: snap.description,
      content: snap.content,
      createdAt: new Date().toISOString(),
      stats,
    },
  ].slice(-MAX_SNAPSHOTS);
  return {
    snapshots: nextSnapshots,
    rejectedSummaries: state.rejectedSummaries,
  };
}
