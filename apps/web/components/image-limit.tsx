'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';

export interface ImageLimitState { dailyLimit: number; last24h: number; byModel30d?: Record<string, number> }

/** 团队 24 小时图片生成上限（0 = 不限制） */
export function ImageLimit({ isAdmin, onSaved, onLoaded }: { isAdmin: boolean; onSaved?: () => void; onLoaded?: (s: ImageLimitState) => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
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
    if (!Number.isInteger(n) || n < 0) return setErr(m('imageLimit.invalidInt'));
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
          <h2 className="font-semibold">{m('imageLimit.title')}</h2>
          <p className="mt-0.5 text-xs text-muted">{m('imageLimit.desc')}</p>
        </div>
        {isAdmin && !editing && (
          <button type="button" className="btn h-8 px-2.5 text-xs" onClick={() => { setVal(String(s.dailyLimit)); setEditing(true); }}>
            {m('imageLimit.modify')}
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
            <span className="text-xs text-muted">{m('imageLimit.unit')}</span>
            <button type="button" className="btn-primary h-8 px-3 text-xs" onClick={save}>{t('save')}</button>
            <button type="button" className="btn h-8 px-3 text-xs" onClick={() => { setEditing(false); setErr(null); }}>{t('cancel')}</button>
          </div>
          {err && <div className="text-xs text-err">{err}</div>}
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between text-xs text-muted">
            <span>{m('imageLimit.usedPrefix')}<b className={`text-sm font-semibold tabular-nums ${s.dailyLimit > 0 && pct >= 80 ? 'text-warn' : 'text-fg'}`}>{s.last24h}</b>{m('imageLimit.usedSuffix')}</span>
            <span className="tabular-nums">{s.dailyLimit > 0 ? m('imageLimit.limitMax', { limit: s.dailyLimit }) : m('imageLimit.unlimited')}</span>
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
