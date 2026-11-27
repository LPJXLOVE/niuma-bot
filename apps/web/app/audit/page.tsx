'use client';
import { useCallback, useEffect, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { api } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface Log {
  id: string; actorType: 'user' | 'bot' | 'system'; actorId: string | null; actorName: string; action: string;
  targetType: string | null; targetId: string | null; summary: string; detail: any; status: 'ok' | 'error' | 'denied'; createdAt: string;
}

const CATS = [
  { id: '', key: 'audit.cat.all' as const },
  { id: 'tools', key: 'audit.cat.tools' as const },
  { id: 'approvals', key: 'audit.cat.approvals' as const },
  { id: 'secrets', key: 'audit.cat.secrets' as const },
  { id: 'admin', key: 'audit.cat.admin' as const },
];
const STATUS_CLS = { ok: 'text-ok bg-accent-soft', error: 'text-err bg-err/10', denied: 'text-warn bg-warn-soft' };
const ACTOR_ICON = { user: '👤', bot: '🤖', system: '⚙️' };

export default function AuditPage() {
  const { locale } = useI18n();
  const t = useMessages(pagesMessages);
  const [cat, setCat] = useState('');
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [items, setItems] = useState<Log[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (before?: string) => {
    const qs = new URLSearchParams({ limit: '50' });
    if (cat) qs.set('category', cat);
    if (onlyProblems) qs.set('status', 'error,denied');
    if (before) qs.set('before', before);
    try {
      const r = await api<{ items: Log[]; hasMore: boolean }>(`/api/audit?${qs}`);
      setItems((x) => (before ? [...x, ...r.items] : r.items));
      setHasMore(r.hasMore);
      setError(null);
    } catch (e: any) { setError(e.message); }
  }, [cat, onlyProblems]);
  useEffect(() => { load(); }, [load]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader title={t('audit.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-3 px-4 py-6">
          <div className="flex flex-wrap items-center gap-1.5">
            {CATS.map((c) => (
              <button key={c.id} onClick={() => setCat(c.id)} className={`rounded-full border px-3 py-1 text-sm ${cat === c.id ? 'border-accent bg-accent-soft text-accent' : 'border-line hover:bg-hover'}`}>{t(c.key)}</button>
            ))}
            <label className="ml-auto flex items-center gap-1.5 text-sm text-muted">
              <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} /> {t('audit.onlyProblems')}
            </label>
          </div>
          {error && <div className="card p-4 text-err">{error}</div>}
          {!error && items.length === 0 && <div className="card p-8 text-center text-muted">{t('audit.empty')}</div>}
          <div className="card divide-y divide-line overflow-hidden">
            {items.map((l) => (
              <div key={l.id}>
                <button className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-hover" onClick={() => setOpen(open === l.id ? null : l.id)}>
                  <span className="w-[86px] shrink-0 text-xs text-muted tabular-nums">{new Date(l.createdAt).toLocaleString(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}</span>
                  <span className="flex w-36 shrink-0 items-center gap-1 truncate text-sm"><span>{ACTOR_ICON[l.actorType]}</span><span className="truncate">{l.actorName}</span></span>
                  <span className="min-w-0 flex-1 truncate text-sm">{l.summary}</span>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_CLS[l.status]}`}>{t(`audit.status.${l.status}`)}</span>
                </button>
                {open === l.id && (
                  <div className="space-y-1 bg-bg px-4 py-3 text-xs">
                    <div className="text-muted">{t('audit.actionLabel')} <code className="rounded bg-code px-1">{l.action}</code>{l.targetType && <> {t('audit.targetLabel')} {l.targetType} <code className="rounded bg-code px-1">{l.targetId}</code></>}</div>
                    {l.targetType === 'conversation' && l.actorType === 'bot' && l.actorId && <a className="text-accent hover:underline" href={`/b/${l.actorId}?c=${l.targetId}`}>{t('audit.openConv')}</a>}
                    {l.detail && <pre className="max-h-60 overflow-auto rounded-lg bg-code p-2 font-mono whitespace-pre-wrap">{JSON.stringify(l.detail, null, 2)}</pre>}
                  </div>
                )}
              </div>
            ))}
          </div>
          {hasMore && <button className="btn w-full" onClick={() => load(items.at(-1)?.createdAt)}>{t('audit.loadMore')}</button>}
          <p className="text-center text-xs text-muted">{t('audit.footer')}</p>
        </div>
      </div>
    </div>
  );
}
