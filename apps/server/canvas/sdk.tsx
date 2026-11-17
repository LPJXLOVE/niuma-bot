import * as React from 'react';

/** Canvas 组件库：Bot 写的 React 代码里用 `import { ... } from '@openbot/canvas'`。保持小而稳，参数尽量少。 */
const { useEffect, useMemo, useRef, useState } = React;
type Kids = { children?: React.ReactNode };
const PALETTE = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)'];

export function fmt(v: unknown, digits = 1): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v == null ? '' : String(v);
  const a = Math.abs(v);
  if (a >= 1e9) return `${+(v / 1e9).toFixed(digits)}B`;
  if (a >= 1e6) return `${+(v / 1e6).toFixed(digits)}M`;
  if (a >= 1e4) return `${+(v / 1e3).toFixed(digits)}K`;
  return Number.isInteger(v) ? v.toLocaleString('zh-CN') : v.toLocaleString('zh-CN', { maximumFractionDigits: digits + 1 });
}

export function Page({ title, subtitle, children }: { title?: string; subtitle?: string } & Kids) {
  return (
    <main className="oc-page" data-oc="Page">
      {(title || subtitle) && <header className="oc-head">{title && <h1>{title}</h1>}{subtitle && <p>{subtitle}</p>}</header>}
      <div className="oc-stack" style={{ gap: 20 }}>{children}</div>
    </main>
  );
}

export function Stack({ gap = 12, direction = 'column', align, children }: { gap?: number; direction?: 'row' | 'column'; align?: 'start' | 'center' | 'end' | 'stretch' } & Kids) {
  return <div className="oc-stack" data-oc="Stack" style={{ gap, flexDirection: direction, flexWrap: direction === 'row' ? 'wrap' : undefined, alignItems: align }}>{children}</div>;
}

export function Grid({ cols = 2, gap = 16, children }: { cols?: number; gap?: number } & Kids) {
  return <div className="oc-grid" data-oc="Grid" style={{ gap, ['--cols' as string]: Math.max(1, Math.min(6, cols)) }}>{children}</div>;
}

export function Card({ title, subtitle, children }: { title?: string; subtitle?: string } & Kids) {
  return (
    <section className="oc-card" data-oc="Card" data-oc-title={title}>
      {(title || subtitle) && <div className="oc-card-head">{title && <h3>{title}</h3>}{subtitle && <span>{subtitle}</span>}</div>}
      {children}
    </section>
  );
}

export function Stat({ label, value, delta, hint }: { label: string; value: React.ReactNode; delta?: number | string; hint?: string }) {
  const num = typeof delta === 'number' ? delta : undefined;
  const tone = num == null ? '' : num > 0 ? 'up' : num < 0 ? 'down' : '';
  return (
    <div className="oc-card oc-stat" data-oc="Stat" data-oc-title={label}>
      <div className="oc-label">{label}</div>
      <div className="oc-value">{typeof value === 'number' ? fmt(value) : value}</div>
      {(delta != null || hint) && <div className={`oc-delta ${tone}`}>{delta != null && (num != null ? `${num > 0 ? '▲' : num < 0 ? '▼' : ''} ${Math.abs(num)}%` : delta)}{hint && <span className="oc-hint"> {hint}</span>}</div>}
    </div>
  );
}

export function Badge({ tone = 'neutral', children }: { tone?: 'neutral' | 'good' | 'warn' | 'bad' | 'info' } & Kids) {
  return <span className={`oc-badge ${tone}`} data-oc="Badge">{children}</span>;
}

export function Callout({ tone = 'info', title, children }: { tone?: 'info' | 'good' | 'warn' | 'bad'; title?: string } & Kids) {
  return <div className={`oc-callout ${tone}`} data-oc="Callout" data-oc-title={title}>{title && <strong>{title}</strong>}<div>{children}</div></div>;
}

export function Progress({ value, max = 100, label }: { value: number; max?: number; label?: string }) {
  const pct = Math.max(0, Math.min(100, (value / (max || 1)) * 100));
  return (
    <div data-oc="Progress" data-oc-title={label}>
      {label && <div className="oc-row"><span>{label}</span><span className="oc-hint">{Math.round(pct)}%</span></div>}
      <div className="oc-bar"><div style={{ width: `${pct}%` }} /></div>
    </div>
  );
}

export function Tabs({ items }: { items: { label: string; content: React.ReactNode }[] }) {
  const [i, setI] = useState(0);
  const cur = items[Math.min(i, items.length - 1)];
  return (
    <div data-oc="Tabs">
      <div className="oc-tabs" role="tablist">
        {items.map((t, n) => <button key={n} role="tab" aria-selected={n === i} className={n === i ? 'on' : ''} onClick={() => setI(n)}>{t.label}</button>)}
      </div>
      <div className="oc-tabpanel">{cur?.content}</div>
    </div>
  );
}

export type Column<T = any> = { key: string; label?: string; align?: 'left' | 'right' | 'center'; format?: (v: any, row: T) => React.ReactNode };
export function Table<T extends Record<string, any>>({ columns, rows, pageSize = 20, sortable = true, empty = '没有数据' }: { columns: (Column<T> | string)[]; rows: T[]; pageSize?: number; sortable?: boolean; empty?: string }) {
  const cols: Column<T>[] = columns.map((c) => (typeof c === 'string' ? { key: c, label: c } : c));
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const [page, setPage] = useState(0);
  const sorted = useMemo(() => {
    if (!sort) return rows;
    return [...rows].sort((a, b) => {
      const x = a[sort.key], y = b[sort.key];
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''), 'zh-CN')) * sort.dir;
    });
  }, [rows, sort]);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const cur = Math.min(page, pages - 1);
  const view = sorted.slice(cur * pageSize, cur * pageSize + pageSize);
  return (
    <div className="oc-tablewrap" data-oc="Table">
      <table className="oc-table">
        <thead><tr>{cols.map((c) => (
          <th key={c.key} style={{ textAlign: c.align }} className={sortable ? 'sortable' : ''} onClick={() => sortable && setSort((s) => (s?.key === c.key ? (s.dir === 1 ? { key: c.key, dir: -1 } : null) : { key: c.key, dir: 1 }))}>
            {c.label ?? c.key}{sort?.key === c.key ? (sort.dir === 1 ? ' ↑' : ' ↓') : ''}
          </th>))}</tr></thead>
        <tbody>
          {view.map((r, n) => <tr key={n}>{cols.map((c) => <td key={c.key} style={{ textAlign: c.align ?? (typeof r[c.key] === 'number' ? 'right' : undefined) }}>{c.format ? c.format(r[c.key], r) : typeof r[c.key] === 'number' ? fmt(r[c.key]) : (r[c.key] as React.ReactNode)}</td>)}</tr>)}
          {!view.length && <tr><td colSpan={cols.length} className="oc-empty">{empty}</td></tr>}
        </tbody>
      </table>
      {pages > 1 && <div className="oc-pager"><button disabled={cur === 0} onClick={() => setPage(cur - 1)}>上一页</button><span>{cur + 1} / {pages}</span><button disabled={cur >= pages - 1} onClick={() => setPage(cur + 1)}>下一页</button></div>}
    </div>
  );
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(220, el.clientWidth)));
    ro.observe(el);
    setW(Math.max(220, el.clientWidth));
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

type SeriesProps = { data: Record<string, any>[]; x: string; y: string | string[]; height?: number; stacked?: boolean; format?: (v: number) => string };
function niceMax(max: number) {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  const n = max / p;
  return ([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((step) => n <= step) ?? 10) * p;
}

function Frame({ data, x, y, height = 260, stacked, format = (v) => fmt(v), kind }: SeriesProps & { kind: 'bar' | 'line' | 'area' }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const keys = Array.isArray(y) ? y : [y];
  const m = { l: 44, r: 12, t: 12, b: 28 };
  const iw = width - m.l - m.r, ih = height - m.t - m.b;
  const totals = data.map((d) => (stacked ? keys.reduce((s, k) => s + (Number(d[k]) || 0), 0) : Math.max(...keys.map((k) => Number(d[k]) || 0))));
  const top = niceMax(Math.max(0, ...totals));
  const yAt = (v: number) => m.t + ih - (v / top) * ih;
  const band = iw / Math.max(1, data.length);
  const xAt = (i: number) => m.l + (kind === 'bar' ? band * i + band / 2 : data.length === 1 ? iw / 2 : (iw * i) / (data.length - 1));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => t * top);
  const labelEvery = Math.ceil(data.length / Math.max(2, Math.floor(iw / 64)));
  return (
    <div ref={ref} className="oc-chart" data-oc={{ bar: 'BarChart', line: 'LineChart', area: 'AreaChart' }[kind]}>
      <svg width={width} height={height} onMouseLeave={() => setHover(null)} role="img">
        {ticks.map((t) => <g key={t}><line x1={m.l} x2={width - m.r} y1={yAt(t)} y2={yAt(t)} className="oc-grid-line" /><text x={m.l - 6} y={yAt(t) + 4} textAnchor="end" className="oc-axis">{fmt(t)}</text></g>)}
        {data.map((d, i) => (i % labelEvery === 0 ? <text key={i} x={xAt(i)} y={height - 8} textAnchor="middle" className="oc-axis">{String(d[x])}</text> : null))}
        {kind === 'bar' && data.map((d, i) => {
          const bw = Math.max(2, Math.min(48, (band * 0.7) / (stacked ? 1 : keys.length)));
          let acc = 0;
          return keys.map((k, ki) => {
            const v = Number(d[k]) || 0;
            const y0 = stacked ? yAt(acc + v) : yAt(v);
            const h = stacked ? yAt(acc) - yAt(acc + v) : yAt(0) - yAt(v);
            const bx = stacked ? xAt(i) - bw / 2 : xAt(i) - (bw * keys.length) / 2 + bw * ki;
            if (stacked) acc += v;
            return <rect key={`${i}-${k}`} x={bx} y={y0} width={bw - 1} height={Math.max(0, h)} rx={2} fill={PALETTE[ki % 6]} opacity={hover == null || hover === i ? 1 : 0.45} />;
          });
        })}
        {kind !== 'bar' && keys.map((k, ki) => {
          let acc = data.map(() => 0);
          if (stacked) acc = data.map((d) => keys.slice(0, ki).reduce((s, kk) => s + (Number(d[kk]) || 0), 0));
          const pts = data.map((d, i) => [xAt(i), yAt((Number(d[k]) || 0) + acc[i])] as const);
          const line = pts.map(([px, py], i) => `${i ? 'L' : 'M'}${px},${py}`).join('');
          return (
            <g key={k}>
              {kind === 'area' && pts.length > 1 && <path d={`${line}L${pts[pts.length - 1][0]},${yAt(0)}L${pts[0][0]},${yAt(0)}Z`} fill={PALETTE[ki % 6]} opacity={0.18} />}
              <path d={line} fill="none" stroke={PALETTE[ki % 6]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              {pts.length <= 40 && pts.map(([px, py], i) => <circle key={i} cx={px} cy={py} r={hover === i ? 4 : 2.5} fill={PALETTE[ki % 6]} />)}
            </g>
          );
        })}
        {data.map((_, i) => <rect key={i} x={m.l + band * i} y={m.t} width={band} height={ih} fill="transparent" onMouseEnter={() => setHover(i)} />)}
      </svg>
      {keys.length > 1 && <div className="oc-legend">{keys.map((k, i) => <span key={k}><i style={{ background: PALETTE[i % 6] }} />{k}</span>)}</div>}
      {hover != null && data[hover] && (
        <div className="oc-tip" style={{ left: Math.min(Math.max(xAt(hover), 70), width - 70) }}>
          <b>{String(data[hover][x])}</b>
          {keys.map((k, i) => <div key={k}><i style={{ background: PALETTE[i % 6] }} />{keys.length > 1 ? `${k}：` : ''}{format(Number(data[hover][k]) || 0)}</div>)}
        </div>
      )}
    </div>
  );
}
export const BarChart = (p: SeriesProps) => <Frame {...p} kind="bar" />;
export const LineChart = (p: SeriesProps) => <Frame {...p} kind="line" />;
export const AreaChart = (p: SeriesProps) => <Frame {...p} kind="area" />;

export function PieChart({ data, label, value, size = 200, donut = true }: { data: Record<string, any>[]; label: string; value: string; size?: number; donut?: boolean }) {
  const total = data.reduce((s, d) => s + (Number(d[value]) || 0), 0) || 1;
  const r = size / 2 - 4, ir = donut ? r * 0.6 : 0;
  let a0 = -Math.PI / 2;
  const arcs = data.map((d, i) => {
    const frac = (Number(d[value]) || 0) / total;
    const a1 = a0 + Math.min(frac, 0.9999) * Math.PI * 2;
    const p = (a: number, rr: number) => `${size / 2 + rr * Math.cos(a)},${size / 2 + rr * Math.sin(a)}`;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const path = `M${p(a0, r)}A${r},${r} 0 ${large} 1 ${p(a1, r)}${donut ? `L${p(a1, ir)}A${ir},${ir} 0 ${large} 0 ${p(a0, ir)}Z` : `L${size / 2},${size / 2}Z`}`;
    a0 = a1;
    return { path, frac, d, i };
  });
  return (
    <div className="oc-pie" data-oc="PieChart">
      <svg width={size} height={size}>{arcs.map((a) => <path key={a.i} d={a.path} fill={PALETTE[a.i % 6]} stroke="var(--card)" strokeWidth={1.5} />)}</svg>
      <ul className="oc-legend col">{arcs.map((a) => <li key={a.i}><i style={{ background: PALETTE[a.i % 6] }} />{String(a.d[label])}<span>{fmt(Number(a.d[value]) || 0)} · {(a.frac * 100).toFixed(1)}%</span></li>)}</ul>
    </div>
  );
}

/** 让页面向对话里的 Bot 提问或下指令（用户点按钮时发送到聊天框） */
export function askBot(text: string) {
  window.parent?.postMessage({ type: 'openbot-canvas-ask', text: String(text).slice(0, 2000) }, '*');
}
export function AskButton({ prompt, children }: { prompt: string } & Kids) {
  return <button className="oc-btn" data-oc="AskButton" onClick={() => askBot(prompt)}>{children}</button>;
}
