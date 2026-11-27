'use client';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { ImageLimit } from '@/components/image-limit';
import { PageHeader } from '@/components/shell';
import { fmtDuration, fmtPct, fmtTokens, UsageChart, type DayUsage } from '@/components/usage-chart';
import { api, engineLabel, type AuthState, type Engine, type Provider } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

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

const TRIGGER_META: Record<string, { key: keyof typeof pagesMessages & string; bg?: boolean }> = {
  user: { key: 'usage.trigger.user' },
  group: { key: 'usage.trigger.group' },
  routine: { key: 'usage.trigger.routine' },
  delegate: { key: 'usage.trigger.delegate' },
  callback: { key: 'usage.trigger.callback' },
  email: { key: 'usage.trigger.email' },
  exchange: { key: 'usage.trigger.exchange' },
  factory: { key: 'usage.trigger.factory' },
  cloud: { key: 'usage.trigger.cloud', bg: true },
  reflect: { key: 'usage.trigger.reflect', bg: true },
};

type BotSortKey = 'tokens' | 'runs' | 'failed' | 'inputTokens' | 'cacheRate' | 'outputTokens' | 'costUsd';

export default function UsagePage() {
  const { locale, t: tc } = useI18n();
  const tr = useMessages(pagesMessages);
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
      <PageHeader title={tr('usage.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-4 px-4 py-6">
          {error && <p role="alert" className="text-sm text-err">{error}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
              <span>{tr('usage.subtitle')}</span>
              {selectedBot && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-accent">
                  <span>{tr('usage.filteredBy', { name: selectedBot.name })}</span>
                  <button onClick={() => setBotId(null)} className="hover:underline" aria-label={tr('usage.clearFilter')}>×</button>
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button onClick={load} disabled={loading} className="rounded-full px-2.5 py-1 text-xs text-muted hover:bg-hover hover:text-fg disabled:opacity-50">
                {loading ? tr('usage.refreshing') : tc('refresh')}
              </button>
              <div className="flex gap-0.5 rounded-full bg-hover p-0.5 text-xs">
                {[7, 30, 90].map((d) => (
                  <button key={d} onClick={() => setDays(d)} className={`rounded-full px-2.5 py-1 ${days === d ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`}>{tr('usage.days', { d })}</button>
                ))}
              </div>
            </div>
          </div>
          {t && (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat
                label={tr('usage.stat.runs')}
                value={t.runs.toLocaleString()}
                sub={rate === null ? tr('usage.stat.noRuns') : `${tr('usage.stat.runSub', { rate, failed: t.failed })}${avgDur ? tr('usage.stat.avgDurSuffix', { dur: avgDur }) : ''}`}
              />
              <Stat
                label={tr('usage.stat.inputTokens')}
                value={fmtTokens(t.inputTokens)}
                sub={tr('usage.stat.cacheSub', { cached: fmtTokens(t.cachedInputTokens ?? 0), pct: fmtPct(t.cachedInputTokens ?? 0, t.inputTokens) })}
              />
              <Stat
                label={tr('usage.stat.outputTokens')}
                value={fmtTokens(t.outputTokens)}
                sub={t.wastedTokens ? tr('usage.stat.wastedSub', { out: t.outputTokens.toLocaleString(), wasted: fmtTokens(t.wastedTokens) }) : t.outputTokens.toLocaleString()}
              />
              <Stat
                label={t.estimatedCostUsd != null && t.estimatedCostUsd !== t.costUsd ? tr('usage.stat.estCost') : tr('usage.stat.reportedCost')}
                value={
                  t.estimatedCostUsd != null && t.estimatedCostUsd !== t.costUsd
                    ? `~$${t.estimatedCostUsd.toFixed(2)}`
                    : t.costUsd === null ? '—' : `$${t.costUsd.toFixed(2)}`
                }
                sub={
                  t.estimatedCostUsd != null && t.estimatedCostUsd !== t.costUsd
                    ? `${t.costUsd !== null ? tr('usage.stat.reportedPrefix', { cost: t.costUsd.toFixed(2) }) : ''}${tr('usage.stat.estCostSub')}`
                    : t.costUnreportedRuns ? tr('usage.stat.unreportedRuns', { n: t.costUnreportedRuns }) : tr('usage.stat.providerBillNote')
                }
              />
            </div>
          )}

          <CollabStats days={days} />

          {u && <Quota month={u.month} isAdmin={isAdmin} onSaved={load} />}

          {(hasImageModels || !!u?.images?.count) && <ImageLimit isAdmin={isAdmin} onSaved={load} />}

          {!!u?.images?.count && (
            <div className="card flex flex-wrap items-center gap-x-6 gap-y-1 p-4">
              <div><div className="text-xs text-muted">{tr('usage.images.title', { days: u.days })}</div><div className="text-2xl font-semibold tabular-nums">{u.images.count} <span className="text-sm font-normal text-muted">{tr('usage.images.unit')}</span></div></div>
              <div className="text-sm text-muted">
                {u.images.costUsd === null ? <>{tr('usage.images.noPriceBefore')}<a className="underline" href="/models?tab=image">{tr('usage.images.noPriceLink')}</a>{tr('usage.images.noPriceAfter')}</> : <>{tr('usage.images.estBefore')}<b className="text-fg">${u.images.costUsd.toFixed(2)}</b>{tr('usage.images.estAfter')}</>}
                {u.images.tests > 0 && <>{tr('usage.images.testsNote', { n: u.images.tests })}</>}
              </div>
            </div>
          )}

          <div className="card p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="font-medium">{tr('usage.trend.title')}{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
            </div>
            {u ? <UsageChart data={u.daily} imagesDaily={u.images?.daily} /> : <div className="h-56" />}
          </div>

          {!!u?.byModel?.length && (
            <div className="card overflow-hidden">
              <div className="flex items-baseline justify-between px-4 pt-4 pb-2">
                <div className="font-medium">{tr('usage.byModel.title')}{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <div className="text-xs text-muted">{tr('usage.byModel.hint')}</div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium">{tr('usage.col.model')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.runs')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.input')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.cacheRate')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.output')}</th>
                      <th className="px-4 py-2 text-right font-medium">{tr('usage.col.cost')}</th>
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
                          <td className="px-4 py-2 text-right tabular-nums text-muted" title={isEst && m.costUsd !== null ? tr('usage.reportedTooltip', { cost: m.costUsd.toFixed(2) }) : undefined}>{displayCost}</td>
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
                <div className="font-medium">{tr('usage.byTrigger.title')}{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <div className="text-xs text-muted">{tr('usage.byTrigger.hint')}</div>
              </div>
              <div className="space-y-2.5">
                {u.byTrigger.map((row) => {
                  const total = row.inputTokens + row.outputTokens;
                  const pct = triggerTotalTokens > 0 ? Math.round((total / triggerTotalTokens) * 100) : 0;
                  const meta = TRIGGER_META[row.trigger];
                  return (
                    <div key={row.trigger} className="space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 text-xs">
                        <span className="font-medium text-fg">{meta ? tr(meta.key) : row.trigger}</span>
                        {meta?.bg && <span className="rounded-full bg-hover px-1.5 text-[10px] text-muted">{tr('usage.trigger.bgBadge')}</span>}
                        <span className="text-muted tabular-nums">{tr('usage.trigger.runsCount', { n: row.runs })}</span>
                        <span className="ml-auto text-muted tabular-nums">
                          {fmtTokens(total)} ({pct}%)
                          {row.inputTokens > 0 && tr('usage.trigger.cacheInline', { pct: fmtPct(row.cachedInputTokens, row.inputTokens) })}
                          {row.costUsd !== null && ` · $${row.costUsd.toFixed(2)}`}
                        </span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-hover">
                        <div className="h-full rounded-full" style={{ width: `${Math.max(pct, total > 0 ? 2 : 0)}%`, background: meta?.bg ? 'var(--series-2)' : 'var(--series-1)' }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="card overflow-hidden">
            <div className="flex items-baseline justify-between px-4 pt-4 pb-2">
              <div className="font-medium">{tr('usage.byBot.title')}</div>
              <div className="text-xs text-muted">{tr('usage.byBot.hint')}</div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm">
                <thead className="text-xs text-muted">
                  <tr>
                    <th className="px-4 py-2 text-left font-medium">Bot</th>
                    <SortTh label={tr('usage.col.runs')} active={sortKey === 'runs'} asc={sortAsc} onClick={() => toggleSort('runs')} />
                    <SortTh label={tr('usage.col.failed')} active={sortKey === 'failed'} asc={sortAsc} onClick={() => toggleSort('failed')} />
                    <SortTh label={tr('usage.col.input')} active={sortKey === 'inputTokens'} asc={sortAsc} onClick={() => toggleSort('inputTokens')} />
                    <SortTh label={tr('usage.col.cacheRate')} active={sortKey === 'cacheRate'} asc={sortAsc} onClick={() => toggleSort('cacheRate')} />
                    <SortTh label={tr('usage.col.output')} active={sortKey === 'outputTokens'} asc={sortAsc} onClick={() => toggleSort('outputTokens')} />
                    <th className="px-3 py-2 text-right font-medium">{tr('usage.col.avgDur')}</th>
                    {!!u?.images?.count && <th className="px-3 py-2 text-right font-medium">{tr('usage.col.images')}</th>}
                    <SortTh label={tr('usage.col.cost')} active={sortKey === 'costUsd'} asc={sortAsc} onClick={() => toggleSort('costUsd')} className="px-4" />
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
                            <span className="shrink-0 rounded-full bg-hover px-1.5 text-[10px] text-muted">{engineLabel(b.engine, locale)}</span>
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
                <div className="font-medium">{tr('usage.byGroup.title')}{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <div className="text-xs text-muted">{tr('usage.byGroup.hint')}</div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium">{tr('usage.byGroup.colGroup')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.byGroup.colTopics')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.runs')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.failed')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.totalTokens')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.cacheRate')}</th>
                      <th className="px-4 py-2 text-right font-medium">{tr('usage.col.cost')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {u.byGroup.map((g) => {
                      const total = g.inputTokens + g.outputTokens;
                      return (
                        <tr key={g.id} className="hover:bg-hover">
                          <td className="max-w-[280px] px-4 py-2">
                            <Link href={`/g/${g.id}`} className="block truncate font-medium hover:text-accent">
                              {g.title || tr('usage.byGroup.untitled')}
                            </Link>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-muted">{g.topicCount}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{g.runs}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${g.failed ? 'text-err' : 'text-muted'}`}>{g.failed}</td>
                          <td className="px-3 py-2 text-right tabular-nums" title={tr('usage.tokensTooltip', { in: g.inputTokens.toLocaleString(), out: g.outputTokens.toLocaleString() })}>{fmtTokens(total)}</td>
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
                <div className="font-medium">{tr('usage.byRoutine.title')}{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <Link href="/inbox" className="text-xs text-muted hover:text-fg">{tr('usage.byRoutine.manageLink')}</Link>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium">{tr('usage.byRoutine.colName')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.byRoutine.colTriggers')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.failed')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.totalTokens')}</th>
                      <th className="px-4 py-2 text-right font-medium">{tr('usage.col.cost')}</th>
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
                                {rt.targetKind === 'group' ? tr('usage.groupPrefix', { name: rt.targetName }) : rt.targetName}
                              </span>
                            </Link>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{rt.runs}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${rt.failed ? 'text-err' : 'text-muted'}`}>{rt.failed}</td>
                          <td className="px-3 py-2 text-right tabular-nums" title={tr('usage.tokensTooltip', { in: rt.inputTokens.toLocaleString(), out: rt.outputTokens.toLocaleString() })}>{fmtTokens(total)}</td>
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
                <div className="font-medium">{tr('usage.topConv.title', { n: u.topConversations.length })}{selectedBot ? ` · ${selectedBot.name}` : ''}</div>
                <div className="text-xs text-muted">{tr('usage.topConv.hint')}</div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium">{tr('usage.topConv.colConv')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.runs')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.totalTokens')}</th>
                      <th className="px-3 py-2 text-right font-medium">{tr('usage.col.cacheRate')}</th>
                      <th className="px-4 py-2 text-right font-medium">{tr('usage.col.cost')}</th>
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
                              <span className="truncate font-medium">{c.title || tr('usage.topConv.untitled')}</span>
                              <span className="shrink-0 text-xs text-muted">{c.botName}</span>
                            </Link>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{c.runs}</td>
                          <td className="px-3 py-2 text-right tabular-nums" title={tr('usage.tokensTooltip', { in: c.inputTokens.toLocaleString(), out: c.outputTokens.toLocaleString() })}>{fmtTokens(total)}</td>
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
const KIND_KEYS: Record<string, keyof typeof pagesMessages & string> = {
  direct: 'usage.collab.kind.direct',
  group: 'usage.collab.kind.group',
  thread: 'usage.collab.kind.thread',
};
const pctOf = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);

/** 协作效果：私聊和群聊的返工率、目标达成对比。达成率只来自用户的明确评价，覆盖率低时仅供参考 */
function CollabStats({ days }: { days: number }) {
  const tr = useMessages(pagesMessages);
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
        <div className="text-sm font-medium">{tr('usage.collab.title', { days })}</div>
        <p className="mt-0.5 text-xs text-muted">{tr('usage.collab.desc')}</p>
      </div>
      <table className="mt-2 w-full text-sm">
        <thead className="text-xs text-muted">
          <tr className="border-b border-line">
            <th className="px-4 py-2 text-left font-medium">{tr('usage.collab.colType')}</th>
            <th className="px-3 py-2 text-right font-medium">{tr('usage.collab.colUserRuns')}</th>
            <th className="px-3 py-2 text-right font-medium">{tr('usage.collab.colRework')}</th>
            <th className="px-3 py-2 text-right font-medium">{tr('usage.collab.colAchieved')}</th>
            <th className="px-3 py-2 text-right font-medium">{tr('usage.collab.colCoverage')}</th>
            <th className="px-4 py-2 text-right font-medium">{tr('usage.collab.colAvgTokens')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((k) => (
            <tr key={k.kind} className="border-b border-line last:border-0">
              <td className="px-4 py-2">{KIND_KEYS[k.kind] ? tr(KIND_KEYS[k.kind]) : k.kind}</td>
              <td className="px-3 py-2 text-right tabular-nums">{k.userRuns}</td>
              <td className="px-3 py-2 text-right tabular-nums" title={tr('usage.collab.reworkTooltip', { regen: k.regenerateRuns, corr: k.correctionRuns })}>{pctOf(k.reworkRate)}</td>
              <td className="px-3 py-2 text-right tabular-nums" title={tr('usage.collab.achievedTooltip', { a: k.achieved, p: k.partial, f: k.failed })}>{pctOf(k.achievedRate)}</td>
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
  const { t: tc } = useI18n();
  const tr = useMessages(pagesMessages);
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
        <span className="font-medium">{tr('usage.quota.title')}</span>
        <span className="text-sm tabular-nums">{month.usedTokens.toLocaleString()}{month.limit ? ` / ${month.limit.toLocaleString()} token` : ' token'}</span>
        {!month.limit && <span className="text-xs text-muted">{tr('usage.quota.noLimit')}</span>}
        {pct >= 100 && <span className="text-xs font-medium text-err">{tr('usage.quota.exceeded')}</span>}
        {pct >= 80 && pct < 100 && <span className="text-xs font-medium text-warn">{tr('usage.quota.nearLimit', { pct: Math.round(pct) })}</span>}
        {isAdmin && !editing && <button className="ml-auto text-xs text-accent" onClick={() => setEditing(true)}>{month.limit ? tr('usage.quota.edit') : tr('usage.quota.set')}</button>}
      </div>
      {month.limit && (
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-hover" role="meter" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
          <div className={`h-full rounded-full ${level}`} style={{ width: `${Math.max(pct, 1)}%` }} />
        </div>
      )}
      {editing && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input className="input w-48 tabular-nums" inputMode="numeric" placeholder={tr('usage.quota.placeholder')} value={val} onChange={(e) => setVal(e.target.value.replace(/\D/g, ''))} />
          <span className="text-xs text-muted">{tr('usage.quota.unit')}</span>
          <button className="btn-primary" disabled={!val} onClick={() => save(Number(val))}>{tc('save')}</button>
          {month.limit && <button className="btn" onClick={() => save(null)}>{tr('usage.quota.clear')}</button>}
          <button className="btn" onClick={() => setEditing(false)}>{tc('cancel')}</button>
          {err && <span className="text-xs text-err">{err}</span>}
        </div>
      )}
    </div>
  );
}
