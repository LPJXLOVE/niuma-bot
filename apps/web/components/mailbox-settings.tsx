'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface Mailbox { configured: boolean; host?: string; port?: number; secure?: boolean; user?: string; folder?: string; lastCheckedAt?: string | null; lastError?: string | null; processed?: number }

const PRESETS: { nameKey?: keyof typeof pagesMessages & string; name?: string; host: string; port: number }[] = [
  { nameKey: 'mailbox.preset.qq', host: 'imap.qq.com', port: 993 },
  { nameKey: 'mailbox.preset.163', host: 'imap.163.com', port: 993 },
  { name: 'Gmail', host: 'imap.gmail.com', port: 993 },
  { name: 'Outlook', host: 'outlook.office365.com', port: 993 },
];

/** 邮件触发用的收件箱（IMAP） */
export function MailboxSettings({ embedded }: { embedded?: boolean } = {}) {
  const { locale, t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const [mb, setMb] = useState<Mailbox | null>(null);
  const [f, setF] = useState({ host: '', port: 993, secure: true, user: '', password: '', folder: 'INBOX' });
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () =>
    api<Mailbox>('/api/settings/mailbox').then((m) => {
      setMb(m);
      if (m.configured) setF({ host: m.host!, port: m.port!, secure: m.secure!, user: m.user!, password: '', folder: m.folder! });
    });
  useEffect(() => { load(); }, []);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ messages: number }>('/api/settings/mailbox', { method: 'PUT', body: { ...f, password: f.password || undefined } });
      setMsg(t('mailbox.saveOk', { n: r.messages }));
      setF({ ...f, password: '' });
      load();
    } catch (e: any) {
      setMsg(`❌ ${e.message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && (
      <div>
        <div className="font-medium">{t('mailbox.title')}</div>
        <p className="mt-0.5 text-xs text-muted">
          {t('mailbox.desc')}
        </p>
      </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        {PRESETS.map((p) => {
          const label = p.nameKey ? t(p.nameKey) : p.name!;
          return (
            <button key={p.host} className="btn text-xs" onClick={() => setF({ ...f, host: p.host, port: p.port, secure: true })}>{label}</button>
          );
        })}
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_100px]">
        <label><span className="label">{t('mailbox.hostLabel')}</span><input className="input" value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder="imap.qq.com" /></label>
        <label><span className="label">{t('mailbox.portLabel')}</span><input className="input" type="number" value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} /></label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label><span className="label">{t('mailbox.userLabel')}</span><input className="input" autoComplete="off" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} /></label>
        <label><span className="label">{t('mailbox.passwordLabel')}{mb?.configured && t('mailbox.passwordKeep')}</span><input className="input" type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.secure} onChange={(e) => setF({ ...f, secure: e.target.checked })} /> SSL/TLS</label>
        <label className="flex items-center gap-2 text-sm">{t('mailbox.folderLabel')} <input className="input w-32 py-1" value={f.folder} onChange={(e) => setF({ ...f, folder: e.target.value })} /></label>
      </div>
      {msg && <div className="text-sm">{msg}</div>}
      {mb?.configured && (
        <div className="rounded-xl bg-hover px-3 py-2 text-xs text-muted">
          {t('mailbox.statusLine', {
            user: mb.user ?? '',
            last: mb.lastCheckedAt ? new Date(mb.lastCheckedAt).toLocaleString(locale) : t('mailbox.neverChecked'),
            n: mb.processed ?? 0,
          })}
          {mb.lastError && <div className="mt-1 text-err">{t('mailbox.lastError', { error: mb.lastError })}</div>}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button className="btn-primary" onClick={save} disabled={busy || !f.host || !f.user}>{busy ? t('mailbox.testing') : mb?.configured ? tc('save') : t('mailbox.testAndSave')}</button>
        {mb?.configured && (
          <>
            <button className="btn" onClick={async () => { await api('/api/settings/mailbox/check', { method: 'POST' }); setMsg(t('mailbox.checkStarted')); setTimeout(load, 3000); }}>{t('mailbox.checkNow')}</button>
            <button className="btn-danger" onClick={async () => { if (confirm(t('mailbox.disconnectConfirm'))) { await api('/api/settings/mailbox', { method: 'DELETE' }); setMsg(null); load(); } }}>{t('channel.disconnect')}</button>
          </>
        )}
      </div>
    </div>
  );
}
