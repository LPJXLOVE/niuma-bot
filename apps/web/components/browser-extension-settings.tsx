'use client';
import { useCallback, useEffect, useState } from 'react';
import { CopyButton } from '@/components/tool-card';
import { API_URL, api, type AuthState } from '@/lib/api';
import { getDesktopBridge } from '@/lib/desktop';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface Ext { id: string; name: string; createdAt: number }

const CHROME_EXT_ID = 'ilbcbafbpkaknnfklebifdiooeppnpgn';
const CHROME_STORE_URL = `https://chromewebstore.google.com/detail/niuma-bot/${CHROME_EXT_ID}`;

type ChromeRuntime = {
  sendMessage?: (
    extensionId: string,
    message: unknown,
    callback: (response?: { ok?: boolean; connected?: boolean; error?: string }) => void,
  ) => void;
  lastError?: { message?: string };
};

function sendToExtension(message: unknown): Promise<{ ok?: boolean; connected?: boolean; error?: string } | null> {
  return new Promise((resolve) => {
    const rt = (typeof window !== 'undefined' ? (window as unknown as { chrome?: { runtime?: ChromeRuntime } }).chrome?.runtime : undefined);
    if (!rt?.sendMessage) return resolve(null);
    try {
      rt.sendMessage(CHROME_EXT_ID, message, (res) => {
        if (rt.lastError || !res?.ok) return resolve(null);
        resolve(res);
      });
    } catch {
      resolve(null);
    }
  });
}

/** 云电脑与设备 · Chrome 浏览器扩展 */
export function BrowserExtensionSettings() {
  const { locale } = useI18n();
  const t = useMessages(pagesMessages);
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  const [exts, setExts] = useState<Ext[]>([]);
  const [online, setOnline] = useState(false);
  const [preferExt, setPreferExt] = useState(false);
  const [savingPrefer, setSavingPrefer] = useState(false);
  const [code, setCode] = useState<{ value: string; until: number } | null>(null);
  const [error, setError] = useState('');
  const [extState, setExtState] = useState<'unknown' | 'detected' | 'connected'>('unknown');
  const [connecting, setConnecting] = useState(false);
  const isDesktopApp = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);
  const pairServerBase = API_URL || (typeof window === 'undefined' ? '' : window.location.origin);

  const load = useCallback(async () => {
    const auth = await api<AuthState>('/api/auth/state');
    const admin = auth.team?.role === 'owner' || auth.team?.role === 'admin';
    setIsAdmin(admin);
    if (!admin) return;
    const [e, n] = await Promise.all([
      api<{ extensions: Ext[]; preferExtension?: boolean }>('/api/nodes/extensions'),
      api<{ nodes: { kind?: string }[] }>('/api/nodes'),
    ]);
    setExts(e.extensions);
    setPreferExt(Boolean(e.preferExtension));
    setOnline(n.nodes.some((x) => x.kind === 'browser'));
  }, []);

  const probeExt = useCallback(async () => {
    const res = await sendToExtension({ type: 'ping' });
    if (!res) return setExtState('unknown');
    setExtState(res.connected ? 'connected' : 'detected');
  }, []);

  useEffect(() => {
    void load().catch(() => {});
    void probeExt();
    const refresh = () => {
      void load().catch(() => {});
      void probeExt();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load, probeExt]);

  useEffect(() => {
    if (!code) return;
    const timer = setInterval(() => {
      void load().catch(() => {});
      if (Date.now() > code.until) setCode(null);
    }, 3000);
    return () => clearInterval(timer);
  }, [code, load]);

  async function oneClickConnect() {
    setError('');
    setConnecting(true);
    try {
      const { code: pairCode } = await api<{ code: string }>('/api/nodes/pair-code', { method: 'POST', body: {} });
      const { token } = await api<{ token: string }>('/api/nodes/pair/exchange', { method: 'POST', body: { code: pairCode, name: 'Chrome 扩展' } });
      const res = await sendToExtension({ type: 'pair', token });
      if (!res?.ok) throw new Error(res?.error || '未检测到浏览器扩展，请确认扩展已启用');
      setExtState('connected');
      setTimeout(() => { void load().catch(() => {}); void probeExt(); }, 800);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setConnecting(false);
    }
  }

  async function pair() {
    setError('');
    try {
      const r = await api<{ code: string; expiresInSec: number }>('/api/nodes/pair-code', { method: 'POST', body: {} });
      setCode({ value: r.code, until: Date.now() + r.expiresInSec * 1000 });
    } catch (e: any) { setError(e.message); }
  }

  async function togglePrefer(next: boolean) {
    setError('');
    setSavingPrefer(true);
    setPreferExt(next);
    try {
      const r = await api<{ preferExtension: boolean }>('/api/nodes/extensions/preference', {
        method: 'PATCH',
        body: { preferExtension: next },
      });
      setPreferExt(Boolean(r.preferExtension));
    } catch (e: any) {
      setPreferExt(!next);
      setError(e.message);
    } finally {
      setSavingPrefer(false);
    }
  }

  async function revoke(id: string) {
    await api(`/api/nodes/extensions/${id}`, { method: 'DELETE' });
    await load();
    void probeExt();
  }

  const openStore = (e: React.MouseEvent<HTMLAnchorElement>) => {
    const openExt = getDesktopBridge()?.openExternal;
    if (openExt) {
      e.preventDefault();
      void openExt(CHROME_STORE_URL);
    }
  };

  if (isAdmin === false) {
    return <div className="card p-4 text-xs text-muted">{t('ext.adminOnly')}</div>;
  }

  return (
    <div className="card space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium">
            {t('ext.title')}
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-bg px-2 py-0.5 text-[11px] font-normal text-muted">
              <span className={`size-1.5 rounded-full ${online ? 'bg-ok' : 'bg-muted/40'}`} />
              {online ? t('ext.online') : t('ext.offline')}
            </span>
          </div>
          <p className="mt-1 text-xs text-muted">{t('ext.desc')}</p>
        </div>

        <div className="shrink-0">
          {extState === 'connected' ? (
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-ok/10 px-2.5 py-1.5 text-xs font-medium text-ok">
              <span className="size-1.5 rounded-full bg-ok" />
              {t('ext.thisChromeConnected')}
            </span>
          ) : online ? (
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-ok/10 px-2.5 py-1.5 text-xs font-medium text-ok">
              <span className="size-1.5 rounded-full bg-ok" />
              {t('ext.connectedBadge')}
            </span>
          ) : extState === 'detected' ? (
            <button type="button" className="btn-primary h-8 px-3 text-xs" disabled={connecting} onClick={oneClickConnect}>
              {connecting ? t('ext.connecting') : t('ext.oneClickConnect')}
            </button>
          ) : exts.length > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-bg px-2.5 py-1.5 text-xs text-muted">
              <span className="size-1.5 rounded-full bg-muted/40" />
              {t('ext.offlineHint')}
            </span>
          ) : (
            <a href={CHROME_STORE_URL} target="_blank" rel="noopener noreferrer" onClick={openStore} className="btn-primary inline-flex h-8 items-center px-3 text-xs">
              {t('ext.installBtn')}
            </a>
          )}
        </div>
      </div>

      {error && <div className="rounded-xl bg-err/10 px-3.5 py-2 text-xs text-err">{error}</div>}

      <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-line bg-bg/50 px-3.5 py-2.5">
        <div className="min-w-0">
          <div className="text-xs font-medium">{t('ext.preferTitle')}</div>
          <div className="mt-0.5 text-[11px] text-muted">{t('ext.preferDesc')}</div>
        </div>
        <input
          type="checkbox"
          className="size-4 shrink-0 accent-[var(--accent)]"
          checked={preferExt}
          disabled={savingPrefer}
          onChange={(e) => togglePrefer(e.target.checked)}
        />
      </label>

      {exts.length > 0 && (
        <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
          {exts.map((x) => (
            <div key={x.id} className="flex items-center gap-3 px-3.5 py-2.5 text-xs">
              <span className="min-w-0 flex-1 truncate font-medium">
                {x.name}
                <span className="ml-2 font-normal text-muted">{t('ext.pairedAt', { date: new Date(x.createdAt).toLocaleDateString(locale) })}</span>
              </span>
              <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => revoke(x.id)}>{t('ext.revoke')}</button>
            </div>
          ))}
        </div>
      )}

      <details className="text-xs text-muted" open={isDesktopApp && !online}>
        <summary className="cursor-pointer select-none hover:text-fg">{t('ext.manualSummary')}</summary>
        <div className="mt-2.5 space-y-2.5 rounded-xl border border-line bg-bg/50 p-3">
          <p className="leading-relaxed">{t('ext.manualHint')}</p>
          {code ? (
            <div className="flex flex-wrap items-center gap-2.5 rounded-lg bg-accent-soft px-3 py-2">
              <code className="text-sm font-semibold tracking-widest text-accent">{code.value}</code>
              <CopyButton text={pairServerBase ? `${code.value}@${pairServerBase}` : code.value} />
              <span className="text-[11px] text-muted">{t('ext.pairHint')}</span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="btn h-7 px-2.5 text-xs" onClick={pair}>{t('ext.genCode')}</button>
              {(online || exts.length > 0) && (
                <a href={CHROME_STORE_URL} target="_blank" rel="noopener noreferrer" onClick={openStore} className="text-xs text-muted underline-offset-2 hover:text-fg hover:underline">
                  {t('ext.installAnother')}
                </a>
              )}
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
