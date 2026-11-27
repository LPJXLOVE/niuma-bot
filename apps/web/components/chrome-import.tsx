'use client';
import { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface BrowserInfo { id: string; name: string; profiles: { id: string; name: string }[] }
interface Site { site: string; cookies: number }

/** 从本机浏览器导入登录状态：选网站 → 解密（macOS 会弹窗请你授权）→ 写进云电脑的浏览器 */
export function ChromeImport() {
  const { t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const [browsers, setBrowsers] = useState<BrowserInfo[] | null>(null);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState('');
  const [sites, setSites] = useState<Site[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    api<BrowserInfo[]>('/api/chrome-import/profiles').then((b) => {
      setBrowsers(b);
      const first = b[0]?.profiles[0];
      if (first) setChoice(`${b[0].id}::${first.id}`);
    }).catch(() => setBrowsers([]));
  }, []);

  const [browser, profile] = choice.split('::');
  useEffect(() => {
    if (!open || !choice) return;
    setSites(null);
    setPicked(new Set());
    api<Site[]>('/api/chrome-import/sites', { method: 'POST', body: { browser, profile } }).then(setSites).catch((e) => setMsg({ ok: false, text: e.message }));
  }, [open, choice, browser, profile]);

  const shown = useMemo(() => (sites ?? []).filter((s) => !q || s.site.includes(q.trim().toLowerCase())).slice(0, 80), [sites, q]);

  async function run() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ sites: number; added: number; failed: number }>('/api/chrome-import', { method: 'POST', body: { browser, profile, sites: [...picked] } });
      setMsg({
        ok: true,
        text: r.failed
          ? t('chromeImport.importedWithFail', { sites: r.sites, added: r.added, failed: r.failed })
          : t('chromeImport.imported', { sites: r.sites, added: r.added }),
      });
      setPicked(new Set());
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  }

  if (!browsers?.length) return null;
  return (
    <div className="card p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">{t('chromeImport.title')}</div>
          <div className="mt-0.5 text-xs text-muted">{t('chromeImport.desc', { browsers: browsers.map((b) => b.name).join(' / ') })}</div>
        </div>
        {!open && <button className="btn h-8 shrink-0 px-3 text-xs" onClick={() => setOpen(true)}>{t('chromeImport.selectSites')}</button>}
      </div>
      {open && (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap gap-2">
            <select className="input w-auto" value={choice} onChange={(e) => setChoice(e.target.value)}>
              {browsers.flatMap((b) => b.profiles.map((p) => <option key={`${b.id}::${p.id}`} value={`${b.id}::${p.id}`}>{b.name} · {p.name}</option>))}
            </select>
            <input className="input min-w-40 flex-1" placeholder={t('chromeImport.searchPlaceholder')} value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          {!sites ? (
            <div className="text-sm text-muted">{t('chromeImport.reading')}</div>
          ) : (
            <div className="max-h-72 overflow-y-auto rounded-xl border border-line">
              {shown.map((s) => (
                <label key={s.site} className="flex cursor-pointer items-center gap-2.5 border-b border-line px-3 py-2 text-sm last:border-0 hover:bg-hover">
                  <input type="checkbox" checked={picked.has(s.site)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(s.site); else n.delete(s.site); setPicked(n); }} />
                  <span className="min-w-0 flex-1 truncate">{s.site}</span>
                  <span className="text-xs text-muted tabular-nums">{s.cookies}</span>
                </label>
              ))}
              {shown.length === 0 && <div className="p-3 text-sm text-muted">{t('chromeImport.noMatches')}</div>}
            </div>
          )}
          <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">{t('chromeImport.warning')}</p>
          {msg && <div className={`rounded-lg px-3 py-2 text-sm ${msg.ok ? 'bg-accent-soft text-accent' : 'bg-err/10 text-err'}`}>{msg.text}</div>}
          <div className="flex gap-2">
            <button className="btn-primary" disabled={!picked.size || busy} onClick={run}>{busy ? t('chromeImport.importing') : picked.size ? t('chromeImport.importBtn', { n: picked.size }) : t('chromeImport.importBtnEmpty')}</button>
            <button className="btn" onClick={() => { setOpen(false); setMsg(null); }}>{tc('collapse')}</button>
          </div>
        </div>
      )}
    </div>
  );
}
