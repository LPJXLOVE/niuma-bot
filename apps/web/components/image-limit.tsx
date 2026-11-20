'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

export interface ImageLimitState { dailyLimit: number; last24h: number; byModel30d?: Record<string, number> }

/** 团队 24 小时图片生成上限（0 = 不限制） */
export function ImageLimit({ isAdmin, onSaved, onLoaded }: { isAdmin: boolean; onSaved?: () => void; onLoaded?: (s: ImageLimitState) => void }) {
  const [s, setS] = useState<ImageLimitState | null>(null);
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<ImageLimitState>('/api/settings/image-limit').then((x) => { setS(x); onLoaded?.(x); }).catch(() => {}), [onLoaded]);
  useEffect(() => { load(); }, [load]);
  if (!s) return null;
  const pct = s.dailyLimit > 0 ? Math.min(100, Math.round((s.last24h / s.dailyLimit) * 100)) : 0;

  async function save() {
    const n = Number(val);
    if (!Number.isInteger(n) || n < 0) return setErr('请填写大于等于 0 的整数');
    try {
      setS(await api('/api/settings/image-limit', { method: 'PUT', body: { dailyLimit: n } }));
      setEditing(false);
      setErr(null);
      onSaved?.();
    } catch (e: any) {
      setErr(e.message);
    }
  }

  return (
    <section className="card space-y-2.5 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold">24 小时生图上限</h2>
          <p className="mt-0.5 text-xs text-muted">团队 24 小时共享额度，达到上限后暂停生图（0 表示不限）。</p>
        </div>
        {isAdmin && !editing && (
          <button type="button" className="btn h-8 px-2.5 text-xs" onClick={() => { setVal(String(s.dailyLimit)); setEditing(true); }}>
            修改
          </button>
        )}
      </div>
      {editing ? (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              className="input h-8 w-28 text-sm"
              type="number"
              min="0"
              step="1"
              value={val}
              onChange={(e) => setVal(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void save(); }}
              autoFocus
            />
            <span className="text-xs text-muted">张 / 24 小时</span>
            <button type="button" className="btn-primary h-8 px-3 text-xs" onClick={save}>保存</button>
            <button type="button" className="btn h-8 px-3 text-xs" onClick={() => { setEditing(false); setErr(null); }}>取消</button>
          </div>
          {err && <div className="text-xs text-err">{err}</div>}
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between text-xs text-muted">
            <span>近 24 小时已生成 <b className={`text-sm font-semibold tabular-nums ${s.dailyLimit > 0 && pct >= 80 ? 'text-warn' : 'text-fg'}`}>{s.last24h}</b> 张</span>
            <span className="tabular-nums">{s.dailyLimit > 0 ? `上限 ${s.dailyLimit} 张` : '不限制'}</span>
          </div>
          {s.dailyLimit > 0 && (
            <div className="h-1.5 overflow-hidden rounded-full bg-hover">
              <div className={`h-full rounded-full transition-all ${pct >= 100 ? 'bg-err' : pct >= 80 ? 'bg-warn' : 'bg-accent'}`} style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
