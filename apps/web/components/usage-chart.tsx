'use client';
import { useMemo, useState } from 'react';

export interface DayUsage { date: string; runs: number; inputTokens: number; outputTokens: number }

export const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));

/** 刻度步长取整：1 / 2 / 5 × 10^n，大约 4 格 */
function niceStep(raw: number) {
  if (raw <= 0) return 250;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

const SERIES = [
  { key: 'inputTokens' as const, label: '输入 token', color: 'var(--series-1)' },
  { key: 'outputTokens' as const, label: '输出 token', color: 'var(--series-2)' },
];

/** 每日 token 用量：输入 + 输出的堆叠柱，悬停显示当天明细；可切换为表格 */
export function UsageChart({ data }: { data: DayUsage[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const W = 720, H = 220, L = 44, R = 8, T = 10, B = 26;
  const { max, ticks } = useMemo(() => {
    const top = Math.max(...data.map((d) => d.inputTokens + d.outputTokens), 0);
    const step = niceStep(top / 4);
    const n = Math.max(1, Math.ceil(top / step));
    return { max: step * n, ticks: Array.from({ length: n + 1 }, (_, i) => i * step) };
  }, [data]);
  const slot = (W - L - R) / Math.max(data.length, 1);
  const bw = Math.max(Math.min(slot * 0.62, 22), 3);
  const y = (v: number) => T + (H - T - B) * (1 - v / max);
  const labelEvery = Math.ceil(data.length / 7);
  const h = hover !== null ? data[hover] : null;

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-4 text-xs text-muted">
        {SERIES.map((s) => (
          <span key={s.key} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm" style={{ background: s.color }} /> {s.label}
          </span>
        ))}
        <button className="ml-auto rounded-full px-2 py-0.5 hover:bg-hover" onClick={() => setTable(!table)}>{table ? '图表' : '表格'}</button>
      </div>
      {table ? (
        <div className="max-h-72 overflow-auto rounded-xl border border-line">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-panel text-xs text-muted">
              <tr><th className="px-3 py-2 text-left font-medium">日期</th><th className="px-3 py-2 text-right font-medium">任务</th><th className="px-3 py-2 text-right font-medium">输入</th><th className="px-3 py-2 text-right font-medium">输出</th></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {[...data].reverse().map((d) => (
                <tr key={d.date}><td className="px-3 py-1.5">{d.date}</td><td className="px-3 py-1.5 text-right tabular-nums">{d.runs}</td><td className="px-3 py-1.5 text-right tabular-nums">{d.inputTokens.toLocaleString()}</td><td className="px-3 py-1.5 text-right tabular-nums">{d.outputTokens.toLocaleString()}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="relative">
          <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="每日 token 用量">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="var(--grid)" strokeWidth={1} />
                <text x={L - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted" fontSize={10}>{fmtTokens(t)}</text>
              </g>
            ))}
            {data.map((d, i) => {
              const x = L + slot * i + (slot - bw) / 2;
              const inH = (H - T - B) * (d.inputTokens / max);
              const outH = (H - T - B) * (d.outputTokens / max);
              const base = H - B;
              const gap = d.inputTokens && d.outputTokens ? 2 : 0;
              const r = Math.min(4, bw / 2);
              return (
                <g key={d.date} opacity={hover === null || hover === i ? 1 : 0.45}>
                  {d.inputTokens > 0 && <path d={bar(x, base - inH, bw, inH, d.outputTokens ? 0 : r)} fill="var(--series-1)" />}
                  {d.outputTokens > 0 && <path d={bar(x, base - inH - gap - outH, bw, Math.max(outH, 1), r)} fill="var(--series-2)" />}
                  {i % labelEvery === 0 && (
                    <text x={x + bw / 2} y={H - 8} textAnchor="middle" className="fill-muted" fontSize={10}>{d.date.slice(5)}</text>
                  )}
                  {/* 命中区域比柱子大 */}
                  <rect x={L + slot * i} y={T} width={slot} height={H - T - B} fill="transparent" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} />
                </g>
              );
            })}
            <line x1={L} x2={W - R} y1={H - B} y2={H - B} stroke="var(--border)" />
          </svg>
          {h && hover !== null && (
            <div
              className="pointer-events-none absolute top-0 z-10 rounded-xl border border-line bg-panel px-3 py-2 text-xs shadow-soft"
              style={{ left: `${((L + slot * hover + slot / 2) / W) * 100}%`, transform: `translateX(${hover > data.length / 2 ? '-105%' : '5%'})` }}
            >
              <div className="mb-1 font-medium">{h.date}</div>
              <div className="text-muted">任务 <span className="text-fg tabular-nums">{h.runs}</span></div>
              {SERIES.map((s) => (
                <div key={s.key} className="flex items-center gap-1.5 text-muted">
                  <span className="size-2 rounded-sm" style={{ background: s.color }} />
                  {s.label} <span className="ml-auto pl-3 text-fg tabular-nums">{h[s.key].toLocaleString()}</span>
                </div>
              ))}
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
