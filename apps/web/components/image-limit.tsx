'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

export interface ImageLimitState { dailyLimit: number; last24h: number; byModel30d?: Record<string, number> }

/** 图片生成上限：24 小时内最多几张（团队级，和 token 额度一样；0 = 不限制）。图片比对话贵得多，定时任务无人在场时也会生成，所以默认有上限 */
export function ImageLimit({ isAdmin, onSaved, onLoaded }: { isAdmin: boolean; onSaved?: () => void; onLoaded?: (s: ImageLimitState) => void }) {
  const [s, setS] = useState<ImageLimitState | null>(null);
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<ImageLimitState>('/api/settings/image-limit').then((x) => { setS(x); onLoaded?.(x); }).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  if (!s) return null;
  const pct = s.dailyLimit > 0 ? Math.min(100, Math.round((s.last24h / s.dailyLimit) * 100)) : 0;
  async function save() {
    const n = Number(val);
    if (!Number.isInteger(n) || n < 0) return setErr('要填一个大于等于 0 的整数');
    try { setS(await api('/api/settings/image-limit', { method: 'PUT', body: { dailyLimit: n } })); setEditing(false); setErr(null); onSaved?.(); } catch (e: any) { setErr(e.message); }
  }
  return (
    <div className="card space-y-2 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-medium">图片生成上限</div>
        {isAdmin && !editing && <button className="btn text-xs" onClick={() => { setVal(String(s.dailyLimit)); setEditing(true); }}>修改</button>}
      </div>
      {editing ? (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <input className="input w-32" type="number" min="0" step="1" value={val} onChange={(e) => setVal(e.target.value)} autoFocus />
            <span className="text-sm text-muted">张 / 24 小时（0 = 不限制）</span>
            <button className="btn-primary" onClick={save}>保存</button>
            <button className="btn" onClick={() => { setEditing(false); setErr(null); }}>取消</button>
          </div>
          {err && <div className="text-xs text-err">{err}</div>}
        </div>
      ) : (
        <>
          <div className="text-sm">最近 24 小时已生成 <b className={s.dailyLimit > 0 && pct >= 80 ? 'text-warn' : ''}>{s.last24h}</b> 张{s.dailyLimit > 0 ? ` / 上限 ${s.dailyLimit} 张` : '（不限制）'}</div>
          {s.dailyLimit > 0 && <div className="h-1.5 overflow-hidden rounded-full bg-hover"><div className={`h-full rounded-full ${pct >= 100 ? 'bg-err' : pct >= 80 ? 'bg-warn' : 'bg-accent'}`} style={{ width: `${pct}%` }} /></div>}
          <p className="text-xs text-muted">到了上限，Bot 会被告知停止生成。每张图的价格比一次对话贵得多，定时任务和条件触发在你不在时也会生成。</p>
        </>
      )}
    </div>
  );
}

