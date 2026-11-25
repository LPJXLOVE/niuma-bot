'use client';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { ImageLimit } from '@/components/image-limit';
import { PageHeader } from '@/components/shell';
import { fmtDuration, fmtPct, fmtTokens, UsageChart, type DayUsage } from '@/components/usage-chart';
import { api, ENGINE_LABEL, type AuthState, type Engine, type Provider } from '@/lib/api';

interface BotUsageRow {
  id: string;
  name: string;
  avatar: string;
  engine: Engine;
  runs: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  wastedTokens?: number;
  avgDurationMs?: number | null;
  costUsd: number | null;
  estimatedCostUsd?: number | null;
}

interface ModelUsageRow {
  modelId: string;
  runs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  estimatedCostUsd: number | null;
}

interface TriggerUsageRow {
  trigger: string;
  runs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

interface TopConversationRow {
  id: string;
  title: string;
  kind: string;
  botId: string;
  botName: string;
  botAvatar: string;
  runs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  lastRunAt: string;
}

interface GroupUsageRow {
  id: string;
  title: string;
  topicCount: number;
  runs: number;
  failed: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  lastRunAt: string;
}

interface RoutineUsageRow {
  id: string;
  name: string;
  triggerType: string;
  enabled: boolean;
  targetKind: 'group' | 'bot';
  targetId: string;
  targetName: string;
  runs: number;
  failed: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  lastRunAt: string;
}

interface Usage {
  days: number;
  botId?: string | null;
  totals: {
    runs: number;
    succeeded: number;
    failed: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number | null;
    estimatedCostUsd?: number | null;
    cachedInputTokens: number;
    wastedTokens?: number;
    avgDurationMs?: number | null;
    costUnreportedRuns: number;
  };
  daily: DayUsage[];
  byBot: BotUsageRow[];
  byModel?: ModelUsageRow[];
  byGroup?: GroupUsageRow[];
  byRoutine?: RoutineUsageRow[];
  byTrigger?: TriggerUsageRow[];
  topConversations?: TopConversationRow[];
  month: { usedTokens: number; limit: number | null };
  images?: { count: number; costUsd: number | null; daily: Record<string, number>; byBot: Record<string, { count: number; costUsd: number | null }>; tests: number };
}

const TRIGGER_LABEL: Record<string, { label: string; bg?: boolean }> = {
  user: { label: '主对话' },
  group: { label: '群聊协作' },
  routine: { label: '定时任务' },
  delegate: { label: '委派子任务' },
  callback: { label: '委派回流' },
  email: { label: '邮件触发' },
  exchange: { label: 'Bot 问答' },
  factory: { label: '流水线' },
  cloud: { label: '云电脑子任务', bg: true },
  reflect: { label: '后台复盘与审核', bg: true },
};

type BotSortKey = 'tokens' | 'runs' | 'failed' | 'inputTokens' | 'cacheRate' | 'outputTokens' | 'costUsd';

export default function UsagePage() {
  const [days, setDays] = useState(30);
  const [botId, setBotId] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState<BotSortKey>('tokens');
  const [sortAsc, setSortAsc] = useState(false);
  const [u, setU] = useState<Usage | null>(null);
  const [loading, setLoading] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [hasImageModels, setHasImageModels] = useState(false);
  useEffect(() => { api<Provider[]>('/api/providers').then((l) => setHasImageModels(l.some((p) => p.kind !== 'anthropic' && (p.imageModels ?? []).length > 0))).catch(() => {}); }, []);
  const requestId = useRef(0);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    const id = ++requestId.current;
    setLoading(true);
    const qs = new URLSearchParams({ days: String(days), ...(botId ? { botId } : {}) });
    return api<Usage>(`/api/usage?${qs}`)
      .then((value) => { if (id === requestId.current) { setU(value); setError(''); } })
      .catch((e) => { if (id === requestId.current) setError(e.message); })
      .finally(() => { if (id === requestId.current) setLoading(false); });
  }, [days, botId]);
  useEffect(() => {
    load();
    const refresh = () => { if (document.visibilityState === 'visible') load(); };
    const timer = setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    return () => { ++requestId.current; clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [load]);
  useEffect(() => { api<AuthState>('/api/auth/state').then((a) => setIsAdmin(a.team?.role === 'owner' || a.team?.role === 'admin')); }, []);

  const t = u?.totals;
  const rate = t && t.runs ? Math.round((t.succeeded / t.runs) * 100) : null;
  const avgDur = fmtDuration(t?.avgDurationMs);
  const selectedBot = u?.byBot.find((b) => b.id === botId) ?? null;

  const sortedBots = useMemo(() => {
    if (!u?.byBot) return [];
    const valOf = (b: BotUsageRow): number => {
      if (sortKey === 'tokens') return b.inputTokens + b.outputTokens;
      if (sortKey === 'cacheRate') return b.inputTokens > 0 ? b.cachedInputTokens / b.inputTokens : -1;
      if (sortKey === 'costUsd') return b.estimatedCostUsd ?? b.costUsd ?? -1;
      return b[sortKey];
    };
    return [...u.byBot].sort((a, b) => {
      const diff = valOf(a) - valOf(b);
      return sortAsc ? diff : -diff;
    });
  }, [u?.byBot, sortKey, sortAsc]);

  const triggerTotalTokens = useMemo(
    () => (u?.byTrigger ?? []).reduce((acc, x) => acc + x.inputTokens + x.outputTokens, 0),
    [u?.byTrigger],
  );

  function toggleSort(key: BotSortKey) {
    if (sortKey === key) setSortAsc((v) => !v);
    else { setSortKey(key); setSortAsc(false); }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title="用量统计" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-4 px-4 py-6">
          {error && <p role="alert" className="text-sm text-err">{error}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
              <span>按北京时间任务开始日统计，含后台模型消耗；费用仅含已上报部分。</span>
              {selectedBot && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-accent">
                  <span>已筛选：{selectedBot.name}</span>
                  <button onClick={() => setBotId(null)} className="hover:underline" aria-label="清除筛选">×</button>
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button onClick={load} disabled={loading} className="rounded-full px-2.5 py-1 text-xs text-muted hover:bg-hover hover:text-fg disabled:opacity-50">
                {loading ? '刷新中…' : '刷新'}
              </button>
              <div className="flex gap-0.5 rounded-full bg-hover p-0.5 text-xs">
                {[7, 30, 90].map((d) => (
                  <button key={d} onClick={() => setDays(d)} className={`rounded-full px-2.5 py-1 ${days === d ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`}>{d} 天</button>
                ))}
              </div>
            </div>
          </div>
          {t && (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat
                label="任务"
                value={t.runs.toLocaleString()}
                sub={rate === null ? '还没有任务' : `成功率 ${rate}% · 失败 ${t.failed}${avgDur ? ` · 均耗 ${avgDur}` : ''}`}
              />
              <Stat
                label="输入 token"
                value={fmtTokens(t.inputTokens)}
                sub={`缓存 ${fmtTokens(t.cachedInputTokens ?? 0)} (${fmtPct(t.cachedInputTokens ?? 0, t.inputTokens)})`}
              />
              <Stat
                label="输出 token"
                value={fmtTokens(t.outputTokens)}
                sub={t.wastedTokens ? `${t.outputTokens.toLocaleString()} · 失败/取消 ${fmtTokens(t.wastedTokens)}` : t.outputTokens.toLocaleString()}
              />
              <Stat
                label={t.estimatedCostUsd != null && t.estimatedCostUsd !== t.costUsd ? '估算总费用' : '已上报费用'}
                value={
                  t.estimatedCostUsd != null && t.estimatedCostUsd !== t.costUsd
                    ? `~$${t.estimatedCostUsd.toFixed(2)}`
                    : t.costUsd === null ? '—' : `$${t.costUsd.toFixed(2)}`
                }
                sub={
                  t.estimatedCostUsd != null && t.estimatedCostUsd !== t.costUsd
                    ? `${t.costUsd !== null ? `已上报 $${t.costUsd.toFixed(2)} · ` : ''}含常见模型单价估算`
                    : t.costUnreportedRuns ? `${t.costUnreportedRuns} 条用量记录未包含费用` : '以服务商账单为准'
                }
              />
            </div>
          )}

          <CollabStats days={days} />

          {u && <Quota month={u.month} isAdmin={isAdmin} onSaved={load} />}

          {(hasImageModels || !!u?.images?.count) && <ImageLimit isAdmin={isAdmin} onSaved={load} />}

          {!!u?.images?.count && (
            <div className="card flex flex-wrap items-center gap-x-6 gap-y-1 p-4">
              <div><div className="text-xs text-muted">图片生成（近 {u.days} 天）</div><div className="text-2xl font-semibold tabular-nums">{u.images.count} <span className="text-sm font-normal text-muted">张</span></div></div>
              <div className="text-sm text-muted">
                {u.images.costUsd === null ? <>没有填单张估价，所以不显示花费（在 <a className="underline" href="/models?tab=image">模型 · 图片模型</a> 里填）</> : <>估算花费 <b className="text-fg">${u.images.costUsd.toFixed(2)}</b>（按你填的单张价格，以服务商账单为准）</>}
                {u.images.tests > 0 && <> · 其中设置页试生成 {u.images.tests} 张</>}
              </div>
            </div>
          )}

          <div className="card p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="font-medium">每日用量趋势{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
            </div>
            {u ? <UsageChart data={u.daily} imagesDaily={u.images?.daily} /> : <div className="h-56" />}
          </div>

          {!!u?.byModel?.length && (
            <div className="card overflow-hidden">
              <div className="flex items-baseline justify-between px-4 pt-4 pb-2">
                <div className="font-medium">按模型{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <div className="text-xs text-muted">未上报费用的常见模型按官方公开单价估算（带 ~ 标记）</div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium">模型</th>
                      <th className="px-3 py-2 text-right font-medium">任务</th>
                      <th className="px-3 py-2 text-right font-medium">输入</th>
                      <th className="px-3 py-2 text-right font-medium">缓存率</th>
                      <th className="px-3 py-2 text-right font-medium">输出</th>
                      <th className="px-4 py-2 text-right font-medium">费用</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {u.byModel.map((m) => {
                      const isEst = m.estimatedCostUsd != null && m.estimatedCostUsd !== m.costUsd;
                      const displayCost = isEst ? `~$${m.estimatedCostUsd!.toFixed(2)}` : m.costUsd === null ? '—' : `$${m.costUsd.toFixed(2)}`;
                      return (
                        <tr key={m.modelId}>
                          <td className="px-4 py-2 font-mono text-xs">{m.modelId}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{m.runs}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmtTokens(m.inputTokens)}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-muted">{fmtPct(m.cachedInputTokens, m.inputTokens)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmtTokens(m.outputTokens)}</td>
                          <td className="px-4 py-2 text-right tabular-nums text-muted" title={isEst && m.costUsd !== null ? `已上报 $${m.costUsd.toFixed(2)}` : undefined}>{displayCost}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {!!u?.byTrigger?.length && (
            <div className="card p-4">
              <div className="mb-3 flex items-baseline justify-between gap-2">
                <div className="font-medium">按来源分布{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <div className="text-xs text-muted">区分主对话、定时任务与后台消耗</div>
              </div>
              <div className="space-y-2.5">
                {u.byTrigger.map((row) => {
                  const total = row.inputTokens + row.outputTokens;
                  const pct = triggerTotalTokens > 0 ? Math.round((total / triggerTotalTokens) * 100) : 0;
                  const meta = TRIGGER_LABEL[row.trigger] ?? { label: row.trigger };
                  return (
                    <div key={row.trigger} className="space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 text-xs">
                        <span className="font-medium text-fg">{meta.label}</span>
                        {meta.bg && <span className="rounded-full bg-hover px-1.5 text-[10px] text-muted">后台</span>}
                        <span className="text-muted tabular-nums">{row.runs} 次</span>
                        <span className="ml-auto text-muted tabular-nums">
                          {fmtTokens(total)} ({pct}%)
                          {row.inputTokens > 0 && ` · 缓存 ${fmtPct(row.cachedInputTokens, row.inputTokens)}`}
                          {row.costUsd !== null && ` · $${row.costUsd.toFixed(2)}`}
                        </span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-hover">
                        <div className="h-full rounded-full" style={{ width: `${Math.max(pct, total > 0 ? 2 : 0)}%`, background: meta.bg ? 'var(--series-2)' : 'var(--series-1)' }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="card overflow-hidden">
            <div className="flex items-baseline justify-between px-4 pt-4 pb-2">
              <div className="font-medium">按 Bot</div>
              <div className="text-xs text-muted">点击某一行可筛选上方趋势与分布</div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm">
                <thead className="text-xs text-muted">
                  <tr>
                    <th className="px-4 py-2 text-left font-medium">Bot</th>
                    <SortTh label="任务" active={sortKey === 'runs'} asc={sortAsc} onClick={() => toggleSort('runs')} />
                    <SortTh label="失败" active={sortKey === 'failed'} asc={sortAsc} onClick={() => toggleSort('failed')} />
                    <SortTh label="输入" active={sortKey === 'inputTokens'} asc={sortAsc} onClick={() => toggleSort('inputTokens')} />
                    <SortTh label="缓存率" active={sortKey === 'cacheRate'} asc={sortAsc} onClick={() => toggleSort('cacheRate')} />
                    <SortTh label="输出" active={sortKey === 'outputTokens'} asc={sortAsc} onClick={() => toggleSort('outputTokens')} />
                    <th className="px-3 py-2 text-right font-medium">均耗</th>
                    {!!u?.images?.count && <th className="px-3 py-2 text-right font-medium">图片</th>}
                    <SortTh label="费用" active={sortKey === 'costUsd'} asc={sortAsc} onClick={() => toggleSort('costUsd')} className="px-4" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {sortedBots.map((b) => {
                    const active = botId === b.id;
                    return (
                      <tr
                        key={b.id}
                        onClick={() => setBotId(active ? null : b.id)}
                        className={`cursor-pointer transition hover:bg-hover ${active ? 'bg-accent-soft/40' : ''}`}
                      >
                        <td className="px-4 py-2">
                          <span className="flex items-center gap-2">
                            <Avatar id={b.id} emoji={b.avatar} size={24} />
                            <span className="truncate font-medium">{b.name}</span>
                            <span className="shrink-0 rounded-full bg-hover px-1.5 text-[10px] text-muted">{ENGINE_LABEL[b.engine]}</span>
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">{b.runs}</td>
                        <td className={`px-3 py-2 text-right tabular-nums ${b.failed ? 'text-err' : 'text-muted'}`}>{b.failed}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmtTokens(b.inputTokens)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-muted">{fmtPct(b.cachedInputTokens ?? 0, b.inputTokens)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmtTokens(b.outputTokens)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-muted">{fmtDuration(b.avgDurationMs) ?? '—'}</td>
                        {!!u?.images?.count && <td className="px-3 py-2 text-right tabular-nums">{u.images.byBot[b.id]?.count ?? 0}</td>}
                        <td className="px-4 py-2 text-right tabular-nums text-muted">
                          {b.estimatedCostUsd != null && b.estimatedCostUsd !== b.costUsd
                            ? `~$${b.estimatedCostUsd.toFixed(2)}`
                            : b.costUsd === null ? '—' : `$${b.costUsd.toFixed(2)}`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {!!u?.byGroup?.length && (
            <div className="card overflow-hidden">
              <div className="flex items-baseline justify-between px-4 pt-4 pb-2">
                <div className="font-medium">按协作群（产线）{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <div className="text-xs text-muted">汇总该群全部期次的消耗</div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium">协作群</th>
                      <th className="px-3 py-2 text-right font-medium">活跃期次</th>
                      <th className="px-3 py-2 text-right font-medium">任务</th>
                      <th className="px-3 py-2 text-right font-medium">失败</th>
                      <th className="px-3 py-2 text-right font-medium">总 Token</th>
                      <th className="px-3 py-2 text-right font-medium">缓存率</th>
                      <th className="px-4 py-2 text-right font-medium">费用</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {u.byGroup.map((g) => {
                      const total = g.inputTokens + g.outputTokens;
                      return (
                        <tr key={g.id} className="hover:bg-hover">
                          <td className="max-w-[280px] px-4 py-2">
                            <Link href={`/g/${g.id}`} className="block truncate font-medium hover:text-accent">
                              {g.title || '未命名群聊'}
                            </Link>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-muted">{g.topicCount}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{g.runs}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${g.failed ? 'text-err' : 'text-muted'}`}>{g.failed}</td>
                          <td className="px-3 py-2 text-right tabular-nums" title={`输入 ${g.inputTokens.toLocaleString()} · 输出 ${g.outputTokens.toLocaleString()}`}>{fmtTokens(total)}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-muted">{fmtPct(g.cachedInputTokens, g.inputTokens)}</td>
                          <td className="px-4 py-2 text-right tabular-nums text-muted">{g.costUsd === null ? '—' : `$${g.costUsd.toFixed(2)}`}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {!!u?.byRoutine?.length && (
            <div className="card overflow-hidden">
              <div className="flex items-baseline justify-between px-4 pt-4 pb-2">
                <div className="font-medium">按自动化任务{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <Link href="/inbox" className="text-xs text-muted hover:text-fg">在待我处理中管理 →</Link>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium">自动化任务</th>
                      <th className="px-3 py-2 text-right font-medium">触发次数</th>
                      <th className="px-3 py-2 text-right font-medium">失败</th>
                      <th className="px-3 py-2 text-right font-medium">总 Token</th>
                      <th className="px-4 py-2 text-right font-medium">费用</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {u.byRoutine.map((rt) => {
                      const total = rt.inputTokens + rt.outputTokens;
                      const href = rt.targetKind === 'group' ? `/g/${rt.targetId}` : `/b/${rt.targetId}`;
                      return (
                        <tr key={rt.id} className="hover:bg-hover">
                          <td className="max-w-[320px] px-4 py-2">
                            <Link href={href} className="flex items-center gap-2 hover:text-accent">
                              <span className={`inline-block size-1.5 shrink-0 rounded-full ${rt.enabled ? 'bg-ok' : 'bg-muted/40'}`} />
                              <span className="truncate font-medium">{rt.name}</span>
                              <span className="shrink-0 rounded-full bg-hover px-1.5 text-[10px] text-muted">
                                {rt.targetKind === 'group' ? `群 · ${rt.targetName}` : rt.targetName}
                              </span>
                            </Link>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{rt.runs}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${rt.failed ? 'text-err' : 'text-muted'}`}>{rt.failed}</td>
                          <td className="px-3 py-2 text-right tabular-nums" title={`输入 ${rt.inputTokens.toLocaleString()} · 输出 ${rt.outputTokens.toLocaleString()}`}>{fmtTokens(total)}</td>
                          <td className="px-4 py-2 text-right tabular-nums text-muted">{rt.costUsd === null ? '—' : `$${rt.costUsd.toFixed(2)}`}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {!!u?.topConversations?.length && (
            <div className="card overflow-hidden">
              <div className="flex items-baseline justify-between px-4 pt-4 pb-2">
                <div className="font-medium">高消耗对话 Top {u.topConversations.length}{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <div className="text-xs text-muted">点击可直接打开对话排查</div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium">对话</th>
                      <th className="px-3 py-2 text-right font-medium">任务</th>
                      <th className="px-3 py-2 text-right font-medium">总 Token</th>
                      <th className="px-3 py-2 text-right font-medium">缓存率</th>
                      <th className="px-4 py-2 text-right font-medium">费用</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {u.topConversations.map((c) => {
                      const href = c.kind === 'group' ? `/g/${c.id}` : `/b/${c.botId}?c=${c.id}`;
                      const total = c.inputTokens + c.outputTokens;
                      return (
                        <tr key={c.id} className="hover:bg-hover">
                          <td className="max-w-[320px] px-4 py-2">
                            <Link href={href} className="flex items-center gap-2 hover:text-accent">
                              <Avatar id={c.botId} emoji={c.botAvatar} size={20} />
                              <span className="truncate font-medium">{c.title || '未命名对话'}</span>
                              <span className="shrink-0 text-xs text-muted">{c.botName}</span>
                            </Link>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{c.runs}</td>
                          <td className="px-3 py-2 text-right tabular-nums" title={`输入 ${c.inputTokens.toLocaleString()} · 输出 ${c.outputTokens.toLocaleString()}`}>{fmtTokens(total)}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-muted">{fmtPct(c.cachedInputTokens, c.inputTokens)}</td>
                          <td className="px-4 py-2 text-right tabular-nums text-muted">{c.costUsd === null ? '—' : `$${c.costUsd.toFixed(2)}`}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface CollabKind {
  kind: string; runs: number; userRuns: number; reworkRuns: number; regenerateRuns: number; correctionRuns: number; reworkRate: number | null;
  achieved: number; partial: number; failed: number; rated: number; ratedCoverage: number | null; achievedRate: number | null; avgBillableTokens: number;
}
const KIND_LABEL: Record<string, string> = { direct: '私聊', group: '群聊', thread: '群聊子线程' };
const pctOf = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);

/** 协作效果：私聊和群聊的返工率、目标达成对比。达成率只来自用户的明确评价，覆盖率低时仅供参考 */
function CollabStats({ days }: { days: number }) {
  const [rows, setRows] = useState<CollabKind[] | null>(null);
  useEffect(() => {
    let live = true;
    api<{ kinds: CollabKind[] }>(`/api/collab-stats?days=${days}`).then((r) => { if (live) setRows(r.kinds); }).catch(() => { if (live) setRows(null); });
    return () => { live = false; };
  }, [days]);
  if (!rows?.length) return null;
  return (
    <div className="card overflow-hidden">
      <div className="px-4 pt-3">
        <div className="text-sm font-medium">协作效果（近 {days} 天）</div>
        <p className="mt-0.5 text-xs text-muted">返工 = 点了重新生成，或完成后很快被纠正（后者按措辞判断，可能有误差）。达成率只统计你评价过（👍/👎、看板任务完成）的任务，评价覆盖率低时请勿据此下结论。</p>
      </div>
      <table className="mt-2 w-full text-sm">
        <thead className="text-xs text-muted">
          <tr className="border-b border-line">
            <th className="px-4 py-2 text-left font-medium">类型</th>
            <th className="px-3 py-2 text-right font-medium">用户发起</th>
            <th className="px-3 py-2 text-right font-medium">返工率</th>
            <th className="px-3 py-2 text-right font-medium">达成率</th>
            <th className="px-3 py-2 text-right font-medium">评价覆盖</th>
            <th className="px-4 py-2 text-right font-medium">平均计费 token</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((k) => (
            <tr key={k.kind} className="border-b border-line last:border-0">
              <td className="px-4 py-2">{KIND_LABEL[k.kind] ?? k.kind}</td>
              <td className="px-3 py-2 text-right tabular-nums">{k.userRuns}</td>
              <td className="px-3 py-2 text-right tabular-nums" title={`重新生成 ${k.regenerateRuns} · 纠正 ${k.correctionRuns}`}>{pctOf(k.reworkRate)}</td>
              <td className="px-3 py-2 text-right tabular-nums" title={`达成 ${k.achieved} · 部分 ${k.partial} · 未达成 ${k.failed}`}>{pctOf(k.achievedRate)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-muted">{pctOf(k.ratedCoverage)}</td>
              <td className="px-4 py-2 text-right tabular-nums text-muted">{fmtTokens(k.avgBillableTokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SortTh({ label, active, asc, onClick, className = 'px-3' }: { label: string; active: boolean; asc: boolean; onClick: () => void; className?: string }) {
  return (
    <th className={`${className} py-2 text-right font-medium`}>
      <button onClick={onClick} className={`inline-flex items-center gap-0.5 hover:text-fg ${active ? 'text-fg' : ''}`}>
        {label}
        {active && <span className="text-[10px]">{asc ? '↑' : '↓'}</span>}
      </button>
    </th>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="card p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {sub && <div title={sub} className="mt-0.5 truncate text-xs text-muted">{sub}</div>}
    </div>
  );
}

/** 本月额度：进度条 + 管理员可修改 */
function Quota({ month, isAdmin, onSaved }: { month: Usage['month']; isAdmin: boolean; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(month.limit ? String(month.limit) : '');
  const [err, setErr] = useState<string | null>(null);
  const pct = month.limit ? Math.min(100, (month.usedTokens / month.limit) * 100) : 0;
  const level = pct >= 100 ? 'bg-err' : pct >= 80 ? 'bg-warn' : 'bg-accent';

  async function save(limit: number | null) {
    setErr(null);
    try {
      await api('/api/settings/limits', { method: 'PUT', body: { monthlyTokens: limit } });
      setEditing(false);
      onSaved();
    } catch (e: any) { setErr(e.message); }
  }

  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-medium">本月用量</span>
        <span className="text-sm tabular-nums">{month.usedTokens.toLocaleString()}{month.limit ? ` / ${month.limit.toLocaleString()} token` : ' token'}</span>
        {!month.limit && <span className="text-xs text-muted">· 未设置额度</span>}
        {pct >= 100 && <span className="text-xs font-medium text-err">⚠️ 已达上限，新任务会被拒绝</span>}
        {pct >= 80 && pct < 100 && <span className="text-xs font-medium text-warn">⚠️ 已用 {Math.round(pct)}%</span>}
        {isAdmin && !editing && <button className="ml-auto text-xs text-accent" onClick={() => setEditing(true)}>{month.limit ? '修改额度' : '设置额度'}</button>}
      </div>
      {month.limit && (
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-hover" role="meter" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
          <div className={`h-full rounded-full ${level}`} style={{ width: `${Math.max(pct, 1)}%` }} />
        </div>
      )}
      {editing && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input className="input w-48 tabular-nums" inputMode="numeric" placeholder="例如 5000000" value={val} onChange={(e) => setVal(e.target.value.replace(/\D/g, ''))} />
          <span className="text-xs text-muted">token / 月</span>
          <button className="btn-primary" disabled={!val} onClick={() => save(Number(val))}>保存</button>
          {month.limit && <button className="btn" onClick={() => save(null)}>取消额度</button>}
          <button className="btn" onClick={() => setEditing(false)}>取消</button>
          {err && <span className="text-xs text-err">{err}</span>}
        </div>
      )}
    </div>
  );
}
