'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface Digest { enabled: boolean; time: string; timezone: string; weekdaysOnly: boolean; conversationId: string | null; lastSentAt: string | null }

/** 团队设置：主 Bot 每日简报 */
export function DigestSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const { locale } = useI18n();
  const t = useMessages(pagesMessages);
  const [d, setD] = useState<Digest | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<{ botId: string; conversationId?: string } | null>(null);
  const load = useCallback(() => api<Digest>('/api/settings/digest').then(setD).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);

  const save = async (patch: Partial<Digest>) => {
    if (!d) return;
    const next = { ...d, ...patch };
    setD(next);
    setMsg(null);
    try {
      await api('/api/settings/digest', { method: 'PUT', body: { enabled: next.enabled, time: next.time, timezone: next.timezone, weekdaysOnly: next.weekdaysOnly } });
      setMsg(t('digest.saved'));
    } catch (e: any) {
      setMsg(`❌ ${e.message}`);
      load();
    }
  };
  const sendNow = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ botId: string; conversationId?: string }>('/api/settings/digest/send', { method: 'POST', body: { window: '24h' } });
      setLast(r);
      setMsg(t('digest.sent'));
      load();
    } catch (e: any) {
      setMsg(`❌ ${e.message}`);
    }
    setBusy(false);
  };

  if (!d) return null;
  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && (
      <div>
        <div className="font-medium">{t('digest.title')}</div>
        <p className="mt-0.5 text-xs text-muted">{t('digest.desc')}</p>
      </div>
      )}
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={!isAdmin} checked={d.enabled} onChange={(e) => save({ enabled: e.target.checked })} />
          {t('digest.enable')}
        </label>
        <label className="flex items-center gap-2 whitespace-nowrap">
          {t('digest.time')}
          <input type="time" className="input w-auto min-w-32" disabled={!isAdmin} value={d.time} onChange={(e) => e.target.value && save({ time: e.target.value })} />
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={!isAdmin} checked={d.weekdaysOnly} onChange={(e) => save({ weekdaysOnly: e.target.checked })} />
          {t('digest.weekdaysOnly')}
        </label>
        <span className="text-xs text-muted">{t('digest.timezone', { tz: d.timezone })}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <button className="btn" onClick={sendNow} disabled={busy}>{t('digest.sendNow')}</button>
        {(last || (d.conversationId && d.lastSentAt)) && <span className="text-xs text-muted">{t('digest.lastSent', { time: d.lastSentAt ? new Date(d.lastSentAt).toLocaleString(locale) : '' })}</span>}
        {last && <Link className="text-accent" href="/inbox?tab=digest">{t('digest.viewLink')}</Link>}
        {msg && <span className="text-xs">{msg}</span>}
      </div>
    </div>
  );
}
