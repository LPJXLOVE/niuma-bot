'use client';
import { useMemo, useState } from 'react';
import { useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

export interface DayUsage {
  date: string;
  runs: number;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  costUsd?: number | null;
}

export const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));
export const fmtPct = (part: number, total: number) => (total > 0 ? `${Math.round((part / total) * 100)}%` : '—');
export const fmtDuration = (ms: number | null | undefined) => {
  if (!ms || ms <= 0) return null;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m${rem}s` : `${m}m`;
};

type Metric = 'tokens' | 'runs' | 'cost' | 'images';

/** 刻度步长取整：1 / 2 / 5 × 10^n，大约 4 格 */
function niceStep(raw: number) {
  if (raw <= 0) return 250;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

function niceCostStep(raw: number) {
  if (raw <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

const TOKEN_SERIES = [
  { key: 'freshInput' as const, labelKey: 'usage.chart.freshInput' as const, color: 'var(--series-1)' },
  { key: 'cachedInput' as const, labelKey: 'usage.chart.cachedInput' as const, color: 'color-mix(in srgb, var(--series-1) 42%, transparent)' },
  { key: 'output' as const, labelKey: 'usage.chart.output' as const, color: 'var(--series-2)' },
];

/** 每日用量趋势图：支持 Token（新输入/缓存/输出）/ 任务数 / 费用 / 图片切换、表格视图与 CSV 导出 */
export function UsageChart({ data, imagesDaily }: { data: DayUsage[]; imagesDaily?: Record<string, number> }) {
  const t = useMessages(pagesMessages);
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const [metric, setMetric] = useState<Metric>('tokens');

  const hasCost = useMemo(() => data.some((d) => (d.costUsd ?? 0) > 0), [data]);
  const hasImages = useMemo(() => !!imagesDaily && Object.values(imagesDaily).some((n) => n > 0), [imagesDaily]);
  const activeMetric: Metric = (metric === 'cost' && !hasCost) || (metric === 'images' && !hasImages) ? 'tokens' : metric;

  const rows = useMemo(() => data.map((d) => {
    const cachedInput = Math.min(d.cachedInputTokens ?? 0, d.inputTokens);
    const freshInput = Math.max(0, d.inputTokens - cachedInput);
    return { ...d, cachedInput, freshInput, output: d.outputTokens, cost: d.costUsd ?? 0, images: imagesDaily?.[d.date] ?? 0 };
  }), [data, imagesDaily]);

  const W = 720, H = 220, L = 48, R = 8, T = 10, B = 26;
  const { max, ticks } = useMemo(() => {
    const vals = rows.map((d) => (activeMetric === 'tokens' ? d.inputTokens + d.outputTokens : activeMetric === 'runs' ? d.runs : activeMetric === 'cost' ? d.cost : d.images));
    const top = Math.max(...vals, 0);
    const step = activeMetric === 'cost' ? niceCostStep(top / 4) : niceStep(top / 4);
    const n = Math.max(1, Math.ceil(top / step));
    return { max: step * n, ticks: Array.from({ length: n + 1 }, (_, i) => i * step) };
  }, [rows, activeMetric]);

  const slot = (W - L - R) / Math.max(rows.length, 1);
  const bw = Math.max(Math.min(slot * 0.62, 22), 3);
  const y = (v: number) => T + (H - T - B) * (1 - v / max);
  const labelEvery = Math.ceil(rows.length / 7);
  const h = hover !== null ? rows[hover] : null;

  const fmtTick = (t: number) => {
    if (activeMetric === 'cost') return `$${t >= 10 ? t.toFixed(0) : t.toFixed(2)}`;
    if (activeMetric === 'tokens') return fmtTokens(t);
    return String(Math.round(t));
  };

  function exportCsv() {
    const header = ['date', 'runs', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'cost_usd', ...(hasImages ? ['images'] : [])];
    const lines = [header.join(','), ...rows.map((d) => [d.date, d.runs, d.inputTokens, d.cachedInput, d.output, d.costUsd ?? '', ...(hasImages ? [d.images] : [])].join(','))];
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `openbot-usage-${rows[0]?.date ?? 'data'}-${rows.at(-1)?.date ?? ''}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const metricTabs: { id: Metric; label: string }[] = [
    { id: 'tokens', label: 'Token' },
    { id: 'runs', label: t('usage.col.runs') },
    ...(hasCost ? [{ id: 'cost' as const, label: t('usage.col.cost') }] : []),
    ...(hasImages ? [{ id: 'images' as const, label: t('usage.col.images') }] : []),
  ];

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-3 text-xs text-muted">
        <div className="flex gap-0.5 rounded-full bg-hover p-0.5">
          {metricTabs.map((mt) => (
            <button key={mt.id} onClick={() => setMetric(mt.id)} className={`rounded-full px-2.5 py-0.5 transition ${activeMetric === mt.id ? 'bg-panel font-medium text-fg shadow-soft' : 'text-muted hover:text-fg'}`}>
              {mt.label}
            </button>
          ))}
        </div>
        {activeMetric === 'tokens' && !table && (
          <div className="flex flex-wrap items-center gap-3">
            {TOKEN_SERIES.map((s) => (
              <span key={s.key} className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-sm" style={{ background: s.color }} /> {t(s.labelKey)}
              </span>
            ))}
          </div>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button className="rounded-full px-2 py-0.5 hover:bg-hover" onClick={exportCsv}>{t('usage.chart.exportCsv')}</button>
          <button className="rounded-full px-2 py-0.5 hover:bg-hover" onClick={() => setTable(!table)}>{table ? t('usage.chart.chartView') : t('usage.chart.tableView')}</button>
        </div>
      </div>
      {table ? (
        <div className="max-h-72 overflow-auto rounded-xl border border-line">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-panel text-xs text-muted">
              <tr>
                <th className="px-3 py-2 text-left font-medium">{t('usage.chart.colDate')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('usage.col.runs')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('usage.col.input')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('usage.chart.cachedInput')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('usage.col.output')}</th>
                {hasImages && <th className="px-3 py-2 text-right font-medium">{t('usage.col.images')}</th>}
                {hasCost && <th className="px-3 py-2 text-right font-medium">{t('usage.col.cost')}</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {[...rows].reverse().map((d) => (
                <tr key={d.date}>
                  <td className="px-3 py-1.5">{d.date}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{d.runs}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{d.inputTokens.toLocaleString()}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-muted">{d.cachedInput > 0 ? `${d.cachedInput.toLocaleString()} (${fmtPct(d.cachedInput, d.inputTokens)})` : '—'}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{d.output.toLocaleString()}</td>
                  {hasImages && <td className="px-3 py-1.5 text-right tabular-nums">{d.images || '—'}</td>}
                  {hasCost && <td className="px-3 py-1.5 text-right tabular-nums text-muted">{d.costUsd == null ? '—' : `$${d.costUsd.toFixed(2)}`}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="relative">
          <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={t('usage.trend.title')}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="var(--grid)" strokeWidth={1} />
                <text x={L - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted" fontSize={10}>{fmtTick(t)}</text>
              </g>
            ))}
            {rows.map((d, i) => {
              const x = L + slot * i + (slot - bw) / 2;
              const base = H - B;
              const r = Math.min(4, bw / 2);
              const chartH = H - T - B;
              if (activeMetric === 'tokens') {
                const segs = [
                  { val: d.freshInput, color: TOKEN_SERIES[0].color },
                  { val: d.cachedInput, color: TOKEN_SERIES[1].color },
                  { val: d.output, color: TOKEN_SERIES[2].color },
                ].filter((s) => s.val > 0);
                let cursor = base;
                return (
                  <g key={d.date} opacity={hover === null || hover === i ? 1 : 0.45}>
                    {segs.map((s, idx) => {
                      const sh = Math.max(chartH * (s.val / max), 1);
                      const gap = idx > 0 ? 1.5 : 0;
                      const topY = cursor - gap - sh;
                      cursor = topY;
                      return <path key={idx} d={bar(x, topY, bw, sh, idx === segs.length - 1 ? r : 0)} fill={s.color} />;
                    })}
                    {i % labelEvery === 0 && (
                      <text x={x + bw / 2} y={H - 8} textAnchor="middle" className="fill-muted" fontSize={10}>{d.date.slice(5)}</text>
                    )}
                    <rect x={L + slot * i} y={T} width={slot} height={chartH} fill="transparent" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} />
                  </g>
                );
              }
              const val = activeMetric === 'runs' ? d.runs : activeMetric === 'cost' ? d.cost : d.images;
              const vh = val > 0 ? Math.max(chartH * (val / max), 2) : 0;
              return (
                <g key={d.date} opacity={hover === null || hover === i ? 1 : 0.45}>
                  {vh > 0 && <path d={bar(x, base - vh, bw, vh, r)} fill={activeMetric === 'cost' ? 'var(--series-2)' : 'var(--series-1)'} />}
                  {i % labelEvery === 0 && (
                    <text x={x + bw / 2} y={H - 8} textAnchor="middle" className="fill-muted" fontSize={10}>{d.date.slice(5)}</text>
                  )}
                  <rect x={L + slot * i} y={T} width={slot} height={chartH} fill="transparent" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} />
                </g>
              );
            })}
            <line x1={L} x2={W - R} y1={H - B} y2={H - B} stroke="var(--border)" />
          </svg>
          {h && hover !== null && (
            <div
              className="pointer-events-none absolute top-0 z-10 min-w-[168px] rounded-xl border border-line bg-panel px-3 py-2 text-xs shadow-soft"
              style={{ left: `${((L + slot * hover + slot / 2) / W) * 100}%`, transform: `translateX(${hover > rows.length / 2 ? '-105%' : '5%'})` }}
            >
              <div className="mb-1 font-medium">{h.date}</div>
              <div className="flex justify-between gap-3 text-muted"><span>{t('usage.col.runs')}</span><span className="text-fg tabular-nums">{h.runs}</span></div>
              <div className="flex items-center gap-1.5 text-muted">
                <span className="size-2 rounded-sm" style={{ background: TOKEN_SERIES[0].color }} />
                <span>{t('usage.chart.freshInput')}</span><span className="ml-auto pl-3 text-fg tabular-nums">{h.freshInput.toLocaleString()}</span>
              </div>
              <div className="flex items-center gap-1.5 text-muted">
                <span className="size-2 rounded-sm" style={{ background: TOKEN_SERIES[1].color }} />
                <span>{t('usage.chart.cachedInput')}</span><span className="ml-auto pl-3 text-fg tabular-nums">{h.cachedInput.toLocaleString()}</span>
              </div>
              <div className="flex items-center gap-1.5 text-muted">
                <span className="size-2 rounded-sm" style={{ background: TOKEN_SERIES[2].color }} />
                <span>{t('usage.chart.output')}</span><span className="ml-auto pl-3 text-fg tabular-nums">{h.output.toLocaleString()}</span>
              </div>
              {h.inputTokens > 0 && (
                <div className="mt-1 flex justify-between gap-3 border-t border-line pt-1 text-muted">
                  <span>{t('usage.chart.cacheHitRate')}</span><span className="text-fg tabular-nums">{fmtPct(h.cachedInput, h.inputTokens)}</span>
                </div>
              )}
              {h.images > 0 && <div className="flex justify-between gap-3 text-muted"><span>{t('usage.col.images')}</span><span className="text-fg tabular-nums">{t('usage.chart.imagesVal', { n: h.images })}</span></div>}
              {h.costUsd != null && <div className="flex justify-between gap-3 text-muted"><span>{t('usage.col.cost')}</span><span className="text-fg tabular-nums">${h.costUsd.toFixed(2)}</span></div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 只有上方两个角是圆角的柱子 */
function bar(x: number, y: number, w: number, h: number, r: number) {
  if (h <= 0) return '';
  const rr = Math.min(r, h);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
}
