'use client';
import { useEffect, useState } from 'react';
import { api, type WebSearchStatus } from '@/lib/api';
import { Dialog } from '@/components/dialog';
import { Toggle } from '@/components/settings-ui';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

export function WebSearchTab({ isAdmin }: { isAdmin: boolean }) {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const [status, setStatus] = useState<WebSearchStatus | null>(null);
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const confirmDelete = useDeleteConfirmation();
  const load = () => api<WebSearchStatus>('/api/settings/web-search').then(setStatus).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  function edit() { setKey(''); setEnabled(status?.configured ? status.enabled : true); setNote(''); setError(''); setEditing(true); }
  async function submit(test: boolean) {
    setBusy(true); setError(''); setNote('');
    try {
      if (test) {
        const r = await api<{ latencyMs: number }>('/api/settings/web-search/test', { method: 'POST', body: { apiKey: key || undefined } });
        setNote(t('models.search.testOk', { ms: r.latencyMs }));
      } else {
        setStatus(await api<WebSearchStatus>('/api/settings/web-search', { method: 'PUT', body: { provider: 'tavily', apiKey: key || undefined, enabled } }));
        setKey(''); setEditing(false); setNote(t('models.search.saved'));
      }
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!await confirmDelete({ title: t('models.search.removeTitle'), description: t('models.search.removeDesc') })) return;
    setBusy(true); setError(''); setNote('');
    try { await api('/api/settings/web-search', { method: 'DELETE' }); await load(); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }
  const feedback = <>{error && <p role="alert" className="text-sm text-err">{error}</p>}{note && <p role="status" className="text-sm text-accent">{note}</p>}</>;
  return <>
    {!editing && feedback}
    {!status ? <p className="text-sm text-muted">{error ? t('models.search.loadFailed') : tc('loading')}{error && <button className="ml-2 underline" onClick={load}>{tc('retry')}</button>}</p> : <section className="card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><div className="flex items-center gap-2"><h2 className="font-semibold">Tavily</h2><span className={`rounded-full px-2 py-0.5 text-xs ${status.configured && status.enabled ? 'bg-accent-soft text-accent' : 'bg-hover text-muted'}`}>{!status.configured ? t('models.search.unconfigured') : status.enabled ? t('models.search.enabled') : t('models.search.disabled')}</span></div><p className="mt-1 text-xs text-muted">{t('models.search.desc')}</p></div>
        {isAdmin && <button className="btn" disabled={busy} onClick={edit}>{status.configured ? t('models.search.manage') : t('models.search.configure')}</button>}
      </div>
      {!isAdmin && !status.configured && <p className="mt-3 text-xs text-muted">{t('models.search.askAdmin')}</p>}
      {isAdmin && status.configured && <div className="mt-3 border-t border-line pt-3"><button className="text-xs text-muted hover:text-err" disabled={busy} onClick={remove}>{t('models.search.removeBtn')}</button></div>}
    </section>}
    {editing && <Dialog title={t('models.search.dialogTitle')} className="max-w-md" onClose={() => { setKey(''); setEditing(false); setError(''); setNote(''); }} busy={busy} footer={<><button className="btn" title={t('models.search.testTooltip')} disabled={busy || (!key.trim() && !status?.configured)} onClick={() => submit(true)}>{t('models.testConnection')}</button><button className="btn-primary" disabled={busy || (!key.trim() && !status?.configured)} onClick={() => submit(false)}>{busy ? t('models.search.processing') : tc('save')}</button></>}>
      <div className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3"><label htmlFor="web-search-key" className="text-sm font-medium">API Key</label><a className="text-xs text-accent hover:underline" href="https://app.tavily.com" target="_blank" rel="noreferrer">{t('models.search.getKey')}</a></div>
          <input id="web-search-key" data-dialog-focus className="input" type="password" autoComplete="new-password" value={key} placeholder={status?.configured ? t('models.search.keySavedPlaceholder') : 'tvly-…'} onChange={(e) => setKey(e.target.value)} disabled={busy} />
        </div>
        <fieldset disabled={busy} className="disabled:opacity-60"><Toggle title={t('models.search.teamEnable')} checked={enabled} onChange={setEnabled} /></fieldset>
        <p className="text-xs text-muted">{t('models.search.quotaNote')}</p>
        {feedback}
      </div>
    </Dialog>}
  </>;
}
