'use client';
import { useCallback, useEffect, useState } from 'react';
import { CopyButton } from '@/components/tool-card';
import { api } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

interface Ext { id: string; name: string; createdAt: number }

const CHROME_STORE_URL = 'https://chromewebstore.google.com/detail/niuma-bot/ilbcbafbpkaknnfklebifdiooeppnpgn';

/** 团队设置 · 浏览器扩展：没有云电脑时，让 Bot 用你自己的 Chrome 上网。生成一次性配对码，在扩展弹窗里填入。 */
export function BrowserExtensionSettings() {
  const { locale } = useI18n();
  const t = useMessages(pagesMessages);
  const [exts, setExts] = useState<Ext[]>([]);
  const [online, setOnline] = useState(false);
  const [code, setCode] = useState<{ value: string; until: number } | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const [e, n] = await Promise.all([
      api<{ extensions: Ext[] }>('/api/nodes/extensions'),
      api<{ nodes: { kind?: string }[] }>('/api/nodes'),
    ]);
    setExts(e.extensions);
    setOnline(n.nodes.some((x) => x.kind === 'browser'));
  }, []);
  useEffect(() => { void load().catch(() => {}); }, [load]);
  // 配对码有效期内轮询，扩展连上后自动刷新
  useEffect(() => {
    if (!code) return;
    const t = setInterval(() => { void load().catch(() => {}); if (Date.now() > code.until) setCode(null); }, 3000);
    return () => clearInterval(t);
  }, [code, load]);

  async function pair() {
    setError('');
    try {
      const r = await api<{ code: string; expiresInSec: number }>('/api/nodes/pair-code', { method: 'POST', body: {} });
      setCode({ value: r.code, until: Date.now() + r.expiresInSec * 1000 });
    } catch (e: any) { setError(e.message); }
  }
  async function revoke(id: string) {
    await api(`/api/nodes/extensions/${id}`, { method: 'DELETE' });
    await load();
  }

  return (
    <div className="card space-y-4 p-4 sm:p-5">
      <div>
        <div className="flex items-center gap-2 text-sm font-medium">
          {t('ext.title')}
          <span className="flex items-center gap-1.5 text-xs font-normal text-muted"><span className={`size-2 rounded-full ${online ? 'bg-ok' : 'bg-muted/40'}`} />{online ? t('ext.online') : t('ext.offline')}</span>
        </div>
        <p className="mt-1 text-xs text-muted">
          {t('ext.desc')}
        </p>
      </div>

      <ol className="list-decimal space-y-1 pl-5 text-xs text-muted">
        <li>
          {t('ext.step1Before')}
          <a href={CHROME_STORE_URL} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2 hover:opacity-80">
            {t('ext.step1Link')}
          </a>
          {t('ext.step1After')}
        </li>
        <li>{t('ext.step2Before')}<code>{typeof window === 'undefined' ? '' : window.location.origin}</code>{t('ext.step2After')}</li>
      </ol>

      <details className="text-xs text-muted">
        <summary className="cursor-pointer">{t('ext.pairSummary')}</summary>
        <div className="mt-2 space-y-2">
          {code ? (
            <div className="flex items-center gap-3 rounded-xl bg-accent-soft px-4 py-3">
              <code className="text-lg font-semibold tracking-widest text-accent">{code.value}</code>
              <CopyButton text={code.value} />
              <span className="text-xs text-muted">{t('ext.pairHint')}</span>
            </div>
          ) : (
            <button type="button" className="btn h-8 px-3 text-xs" onClick={pair}>{t('ext.genCode')}</button>
          )}
          {error && <div className="rounded-xl bg-err/10 px-3.5 py-2 text-xs text-err">{error}</div>}
        </div>
      </details>

      {exts.length > 0 && (
        <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
          {exts.map((x) => (
            <div key={x.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
              <span className="min-w-0 flex-1 truncate">{x.name}<span className="ml-2 text-xs text-muted">{t('ext.pairedAt', { date: new Date(x.createdAt).toLocaleDateString(locale) })}</span></span>
              <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => revoke(x.id)}>{t('ext.revoke')}</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
