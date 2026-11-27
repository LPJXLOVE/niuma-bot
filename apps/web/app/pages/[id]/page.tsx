'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { ExternalIcon, ShareIcon } from '@/components/icons';
import { PageHeader } from '@/components/shell';
import { absoluteShareUrl, api, pageViewUrl, type Artifact } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { pagesMessages } from '@/lib/i18n/locales/pages';

/** 查看网页报告：沙箱 iframe 全屏展示 + 分享 */
export default function PageView() {
  const { locale, t: tc } = useI18n();
  const t = useMessages(pagesMessages);
  const { id } = useParams<{ id: string }>();
  const [a, setA] = useState<Artifact | null>(null);
  const [share, setShare] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api<Artifact>(`/api/artifacts/${id}`).then(setA).catch((e) => setError(e.message)), [id]);
  useEffect(() => { load(); }, [load]);

  async function toggle(shared: boolean) {
    setA(await api<Artifact>(`/api/artifacts/${id}`, { method: 'PATCH', body: { shared } }));
  }

  if (error) return <div className="p-6 text-err">{error}</div>;
  if (!a) return null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        back="/results"
        title={
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="truncate">{a.title}</span>
            <span className="shrink-0 text-xs font-normal text-muted">{t('pages.version', { v: a.version, time: new Date(a.updatedAt).toLocaleString(locale) })}</span>
          </span>
        }
        right={
          <div className="relative flex shrink-0 gap-1.5">
            {a.conversationId && a.botId && <Link className="btn hidden sm:inline-flex" href={`/b/${a.botId}?c=${a.conversationId}`}>{t('files.sourceConv')}</Link>}
            <a className="btn" href={pageViewUrl(a.id)} target="_blank" rel="noreferrer"><ExternalIcon className="size-4" /><span className="hidden sm:inline">{t('pages.newWindow')}</span></a>
            <button className={a.shared ? 'btn-primary' : 'btn'} onClick={() => setShare(!share)}><ShareIcon className="size-4" />{a.shared ? t('pages.shared') : t('pages.share')}</button>
            {share && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setShare(false)} />
                <div className="absolute top-11 right-0 z-40 w-80 space-y-3 rounded-2xl border border-line bg-panel p-4 shadow-soft">
                  <label className="flex items-center justify-between gap-2 text-sm">
                    <span><span className="block font-medium">{t('pages.publicLink')}</span><span className="text-xs text-muted">{t('pages.publicLinkDesc')}</span></span>
                    <input type="checkbox" className="size-5 accent-[var(--accent)]" checked={a.shared} onChange={(e) => toggle(e.target.checked)} />
                  </label>
                  {a.shared && a.shareUrl && (
                    <div className="flex gap-1.5">
                      <input className="input py-1.5 font-mono text-xs" readOnly value={absoluteShareUrl(a.shareUrl)} onFocus={(e) => e.target.select()} />
                      <button className="btn shrink-0 text-xs" onClick={async () => { await navigator.clipboard.writeText(absoluteShareUrl(a.shareUrl!)); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? tc('copied') : tc('copy')}</button>
                    </div>
                  )}
                  <p className="text-[11px] text-muted">{t('pages.sandboxNote')}</p>
                </div>
              </>
            )}
          </div>
        }
      />
      <iframe key={a.version} src={pageViewUrl(a.id)} sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads" title={a.title} className="min-h-0 w-full flex-1 border-0 bg-white" />
    </div>
  );
}
