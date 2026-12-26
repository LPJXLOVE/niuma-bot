'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, kindOf, mediaUrl, relTime, type Artifact } from '@/lib/api';
import { dedupeArtifacts, isProcessArtifact } from '@/lib/artifact-view';
import { translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { AudioWaveIcon, ChevronIcon, ExternalIcon, FileIcon, GridIcon, ListIcon, PinIcon, PlayIcon, SearchIcon, XIcon } from './icons';
import { AudioPlayer, fmtSize } from './media';
import { HtmlPreview } from './html-preview';
import { MarkdownPreview } from './markdown-preview';

type Entry = Artifact & { pinned: boolean; conversationKind: 'direct' | 'group' | 'thread'; conversationBotId: string };
const FILTERS = [
  { id: 'all', key: 'lib.filter.all' },
  { id: 'pinned', key: 'lib.filter.pinned' },
  { id: 'page', key: 'lib.filter.page' },
  { id: 'media', key: 'lib.filter.media' },
  { id: 'file', key: 'lib.filter.file' },
] as const;
type Filter = (typeof FILTERS)[number]['id'];
const MEDIA_TYPES = [
  { id: 'all', key: 'lib.media.all' },
  { id: 'image', key: 'lib.media.image' },
  { id: 'video', key: 'lib.media.video' },
  { id: 'audio', key: 'lib.media.audio' },
] as const;
type MediaFilter = (typeof MEDIA_TYPES)[number]['id'];

function entryKind(entry: Entry) {
  return entry.kind === 'page' ? 'page' : kindOf(entry.path ?? entry.mediaType ?? entry.title);
}

function isMedia(entry: Entry) {
  return ['image', 'video', 'audio'].includes(entryKind(entry));
}

function isVisual(entry: Entry) {
  return ['image', 'video'].includes(entryKind(entry));
}

function storageLabel(entry: Entry, locale: Locale) {
  if (entry.path?.startsWith('/workspace/')) return translate(chatMessages, 'lib.storage.cloud', undefined, locale);
  if (/^\/(?:Users|home)\//.test(entry.path ?? '')) return translate(chatMessages, 'lib.storage.local', undefined, locale);
  return null;
}

function assetUrl(entry: Entry, download = false) {
  return entry.botId && entry.path ? mediaUrl(entry.botId, entry.path, download) : undefined;
}

function sourceUrl(entry: Entry) {
  return entry.conversationKind === 'group'
    ? `/g/${entry.conversationId}`
    : `/b/${entry.conversationBotId}?c=${entry.conversationId}`;
}

function PreviewDownload({ href }: { href: string }) {
  const { t } = useI18n();
  return <a className="btn shrink-0" href={href} download title={t('download')}>
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="size-4">
      <path d="M12 3v12m-4-4 4 4 4-4M5 15v4a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-4" />
    </svg>
    {t('download')}
  </a>;
}

function Thumbnail({ entry, cover = false, videoFrame = true }: { entry: Entry; cover?: boolean; videoFrame?: boolean }) {
  const url = assetUrl(entry);
  const kind = entryKind(entry);
  const target = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!videoFrame || kind !== 'video' || !url || !target.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    }, { rootMargin: '100px' });
    observer.observe(target.current);
    return () => observer.disconnect();
  }, [videoFrame, kind, url]);

  return (
    <span ref={target} className={`relative flex shrink-0 items-center justify-center overflow-hidden bg-hover text-xs font-semibold text-muted ${cover ? 'aspect-[4/3] w-full' : 'size-10 rounded-lg'}`} aria-hidden="true">
      {kind === 'image' && url && !failed ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} className={`size-full ${cover ? 'object-contain' : 'object-cover'}`} />
      ) : kind === 'video' ? (
        <>
          {videoFrame && visible && url && !failed && (
            <video src={`${url}#t=0.1`} preload="metadata" muted playsInline onError={() => setFailed(true)} className={`pointer-events-none absolute inset-0 size-full ${cover ? 'object-contain' : 'object-cover'}`} />
          )}
          <span className={cover ? 'absolute bottom-2 left-2 flex size-6 items-center justify-center rounded-full bg-black/65 text-white backdrop-blur-xs' : videoFrame ? 'absolute right-0.5 bottom-0.5 flex size-4 items-center justify-center rounded-full bg-black/65 text-white' : ''}>
            <PlayIcon className={cover ? 'ml-0.5 size-3' : 'ml-0.5 size-2.5'} />
          </span>
        </>
      ) : kind === 'page' ? <ExternalIcon className="size-4" /> : kind === 'audio' ? <AudioWaveIcon className="size-4 text-accent" /> : <FileIcon className="size-4" />}
    </span>
  );
}

function MediaViewer({ entries, selected, select, onClose }: { entries: Entry[]; selected: Entry; select: (id: string) => void; onClose: () => void }) {
  const tc = useMessages(chatMessages);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  const [failed, setFailed] = useState<string | null>(null);
  const activeThumb = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeThumb.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected.id]);
  const index = entries.findIndex((item) => item.id === selected.id);
  const move = (step: number) => {
    const next = entries[index + step];
    if (next) select(next.id);
  };
  const src = assetUrl(selected);
  const download = assetUrl(selected, true);
  const kind = entryKind(selected);

  return (
    <dialog
      ref={dialog}
      aria-label={selected.title}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.target instanceof HTMLMediaElement || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          move(event.key === 'ArrowLeft' ? -1 : 1);
        }
      }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-bg text-fg backdrop:bg-black/75"
    >
      <div className="flex h-full flex-col">
        <header className="flex items-center gap-3 border-b border-line px-4 py-3">
          <button type="button" className="btn shrink-0" onClick={onClose}>{tc('lib.backToLibrary')}</button>
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{selected.title}</h2>
          {download && <PreviewDownload href={download} />}
        </header>
        <div className="flex min-h-0 flex-1 items-center justify-between gap-2 p-3 sm:p-5">
          {entries.length > 1 && <button type="button" className="btn shrink-0" aria-label={tc('lib.prevMedia')} disabled={index <= 0} onClick={() => move(-1)}><ChevronIcon className="size-4 rotate-180" /></button>}
          <div className="flex h-full min-w-0 flex-1 items-center justify-center">
            {!src || failed === src ? <p className="text-sm text-muted">{tc('preview.loadFailed')}</p> : kind === 'image' ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img key={src} src={src} alt={selected.title} onError={() => setFailed(src)} className="max-h-full max-w-full rounded-lg object-contain" />
            ) : kind === 'video' ? (
              <video key={src} src={src} aria-label={selected.title} controls controlsList="nodownload" playsInline preload="metadata" onError={() => setFailed(src)} className="max-h-full max-w-full rounded-lg bg-black" />
            ) : (
              <div className="w-full max-w-md">
                <AudioPlayer key={src} src={src} name={selected.title} downloadSrc={download} onError={() => setFailed(src)} />
              </div>
            )}
          </div>
          {entries.length > 1 && <button type="button" className="btn shrink-0" aria-label={tc('lib.nextMedia')} disabled={index + 1 >= entries.length} onClick={() => move(1)}><ChevronIcon className="size-4" /></button>}
        </div>
        {entries.length > 1 && <footer className="border-t border-line px-4 py-3">
          <div className="mb-2 text-center text-xs text-muted" aria-live="polite">{index + 1} / {entries.length}</div>
          <div className="mx-auto flex w-fit max-w-full gap-1.5 overflow-x-auto p-0.5">
            {entries.map((entry) => (
              <button key={entry.id} type="button" title={entry.title} aria-label={entry.title} aria-current={entry.id === selected.id ? 'true' : undefined}
                ref={entry.id === selected.id ? activeThumb : undefined}
                className={`shrink-0 rounded-lg ${entry.id === selected.id ? 'ring-2 ring-accent' : 'opacity-65 hover:opacity-100'}`}
                onClick={() => select(entry.id)}>
                <Thumbnail entry={entry} videoFrame={false} />
              </button>
            ))}
          </div>
        </footer>}
      </div>
    </dialog>
  );
}

function FileDetails({ entry, src, download, onClose }: { entry: Entry; src: string; download: string; onClose: () => void }) {
  const { locale } = useI18n();
  const tc = useMessages(chatMessages);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const kind = entryKind(entry);
  return (
    <dialog ref={dialog} aria-label={entry.title} onCancel={(event) => { event.preventDefault(); onClose(); }}
      className={`dialog-panel ${kind === 'pdf' ? 'max-w-[920px]' : 'max-w-[460px]'}`}>
      <header className="flex items-center gap-2 border-b border-line px-4 py-3">
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={entry.title}>{entry.title}</h2>
        <PreviewDownload href={download} />
        <button type="button" className="icon-btn" aria-label={tc('lib.closePreview')} onClick={onClose}><XIcon className="size-4" /></button>
      </header>
      {kind === 'pdf' ? <iframe src={src} title={entry.title} className="h-[min(70dvh,720px)] w-full bg-white" /> : (
        <div className="flex items-center gap-3 px-4 py-5 text-sm text-muted">
          <Thumbnail entry={entry} />
          <div>
            <div>{tc('lib.downloadable')}</div>
            <div className="mt-1 text-xs">{[storageLabel(entry, locale), entry.size != null ? fmtSize(entry.size) : null].filter(Boolean).join(' · ')}</div>
          </div>
        </div>
      )}
    </dialog>
  );
}

function LibraryEntry({ entry, gallery, showSource, saving, onSelect, onPin, onPromote, onClose }: {
  entry: Entry; gallery?: boolean; showSource: boolean; saving: boolean;
  onSelect: () => void; onPin: () => void; onPromote?: () => void; onClose: () => void;
}) {
  const { locale } = useI18n();
  const tc = useMessages(chatMessages);
  const canOpen = !!assetUrl(entry);
  const location = storageLabel(entry, locale);
  const details = (
    <>
      <Thumbnail key={entry.path} entry={entry} cover={gallery} />
      <span className={`block min-w-0 flex-1 ${gallery ? 'px-2 pt-2' : ''}`}>
        <span className={`block text-sm leading-5 font-medium ${gallery ? 'min-h-10 line-clamp-2 break-all' : 'truncate'}`} title={entry.title}>{entry.title}</span>
        <span className="mt-0.5 block truncate text-[11px] text-muted">{[
          entry.bot?.name, location, entry.size != null ? fmtSize(entry.size) : null, gallery ? null : relTime(entry.updatedAt, locale),
        ].filter(Boolean).join(' · ') || relTime(entry.updatedAt, locale)}</span>
      </span>
    </>
  );
  const action = gallery ? 'block w-full overflow-hidden rounded-t-xl text-left hover:bg-hover' : 'flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-hover';
  const pinLabel = entry.pinned ? tc('lib.unpin') : tc('lib.pin');
  const pin = (
    <button type="button" className={`icon-btn ${entry.pinned ? 'text-accent' : 'text-muted'}`}
      title={pinLabel} aria-label={`${pinLabel} ${entry.title}`}
      aria-pressed={entry.pinned} disabled={saving} onClick={onPin}><PinIcon className="size-4" /></button>
  );
  const actions = (gallery || showSource || onPromote) && (
    <div className={`flex items-center gap-2 text-xs text-muted ${gallery ? 'px-2 py-1' : 'pb-2 pl-[3.375rem] pr-2'}`}>
      {showSource && <Link className="hover:text-accent" href={sourceUrl(entry)} onClick={onClose}>{tc('lib.sourceConv')}</Link>}
      {onPromote && (
        <button type="button" disabled={saving} onClick={onPromote} className="text-accent hover:underline disabled:opacity-50">
          {tc('lib.markDeliverable')}
        </button>
      )}
      {gallery && <div className="ml-auto">{pin}</div>}
    </div>
  );
  return (
    <li className={`min-w-0 ${gallery ? 'rounded-xl border border-line bg-panel' : 'rounded-lg hover:bg-hover/70 focus-within:bg-hover/70'}`}>
      <div className={gallery ? '' : 'flex items-center pr-1'}>
        {entry.kind === 'page' ? <Link className={action} href={`/pages/${entry.id}`}>{details}</Link> :
          entry.kind === 'link' && entry.url ? <a className={action} href={entry.url} target="_blank" rel="noopener noreferrer">{details}</a> :
          canOpen ? <button type="button" className={action} onClick={onSelect}>{details}</button> :
          <div className={action}>{details}</div>}
        {!gallery && pin}
      </div>
      {actions}
    </li>
  );
}

export function ConversationLibrary({ conversationId, onClose, embedded = false }: { conversationId: string; onClose: () => void; embedded?: boolean }) {
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  const [items, setItems] = useState<Entry[] | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>('all');
  const [query, setQuery] = useState('');
  const [layout, setLayout] = useState<'gallery' | 'list'>('list');
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileMessage, setReconcileMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const load = useCallback(async () => {
    const seq = ++request.current;
    try {
      const data = await api<Entry[]>(`/api/conversations/${conversationId}/artifacts`);
      if (seq === request.current) { setItems(data); setError(null); }
    } catch (e) {
      if (seq === request.current) setError(e instanceof Error ? e.message : tc('lib.loadError'));
    }
  }, [conversationId, tc]);
  useEffect(() => {
    void load();
    // 子任务可能还在其他对话中执行，也需要跟进它的产物。
    const timer = window.setInterval(load, 8000);
    window.addEventListener('openbot:artifacts', load);
    return () => { window.removeEventListener('openbot:artifacts', load); window.clearInterval(timer); request.current++; };
  }, [load]);

  const deduped = dedupeArtifacts(items ?? []);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = deduped.filter((entry) => {
    if (filter === 'pinned' && !entry.pinned) return false;
    if (filter === 'page' && entry.kind !== 'page') return false;
    if (filter === 'file' && (entry.kind !== 'file' || isMedia(entry))) return false;
    if (filter === 'media' && (!isMedia(entry) || (mediaFilter !== 'all' && entryKind(entry) !== mediaFilter))) return false;
    const searchable = [entry.title, entry.bot?.name].filter(Boolean).join(' ').toLowerCase();
    return words.every((word) => searchable.includes(word));
  });
  const collapseProcess = words.length === 0 && (filter === 'all' || filter === 'file');
  const primaryShown = collapseProcess ? shown.filter((e) => !isProcessArtifact(e)) : shown;
  const processShown = collapseProcess ? shown.filter((e) => isProcessArtifact(e)) : [];
  const file = items?.find((entry) => entry.id === selected && entry.kind === 'file' && !isMedia(entry));
  const fileSrc = file && assetUrl(file);
  const fileDownload = file && assetUrl(file, true);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const weekStart = new Date(today);
  weekStart.setDate(weekStart.getDate() - (weekStart.getDay() + 6) % 7);
  const sectionKeys = ['lib.section.pinned', 'lib.section.today', 'lib.section.thisWeek', 'lib.section.earlier'] as const;
  const sections = sectionKeys.map((key) => ({ key, title: tc(key), entries: [] as Entry[] }));
  for (const entry of primaryShown) {
    const updated = new Date(entry.updatedAt);
    sections[entry.pinned ? 0 : updated >= today ? 1 : updated >= weekStart ? 2 : 3].entries.push(entry);
  }
  const media = sections.flatMap(({ entries }) => {
    const ordered = layout === 'gallery' ? [...entries.filter(isVisual), ...entries.filter((entry) => !isVisual(entry))] : entries;
    return ordered.filter((entry) => isMedia(entry) && assetUrl(entry));
  });
  const activeMedia = media.find((entry) => entry.id === selected);

  async function promoteToDeliverable(entry: Entry) {
    setSaving(entry.id);
    try {
      await api(`/api/artifacts/${entry.id}/tier`, { method: 'PATCH', body: { tier: 'deliverable' } });
      setItems((prev) => prev?.map((x) => (x.id === entry.id ? { ...x, tier: 'deliverable' } : x)) ?? null);
      window.dispatchEvent(new Event('openbot:artifacts'));
    } finally {
      setSaving(null);
    }
  }

  function renderEntry(entry: Entry, gallery = false) {
    const canPromote = entry.tier === 'working';
    return <LibraryEntry key={entry.id} entry={entry} gallery={gallery} showSource={entry.conversationId !== conversationId}
      saving={saving !== null} onClose={onClose} onSelect={() => setSelected(entry.id)} onPin={() => void togglePin(entry)}
      onPromote={canPromote ? () => void promoteToDeliverable(entry) : undefined} />;
  }

  async function reconcile() {
    setReconciling(true);
    setReconcileMessage('');
    try {
      const { added } = await api<{ added: number }>(`/api/conversations/${conversationId}/artifacts/reconcile`, { method: 'POST' });
      setReconcileMessage(added ? tc('lib.reconcileAdded', { n: added }) : tc('lib.reconcileNone'));
      await load();
    } catch {
      setReconcileMessage(tc('lib.reconcileFailed'));
    } finally {
      setReconciling(false);
    }
  }

  async function togglePin(entry: Entry) {
    setSaving(entry.id);
    try {
      await api(`/api/artifacts/${entry.id}/pin`, { method: 'PATCH', body: { pinned: !entry.pinned } });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : tc('lib.pinFailed'));
    } finally {
      setSaving(null);
    }
  }

  const body = (
    <>
      {!embedded && (
        <div className="flex items-center gap-2 px-4 pt-3 pb-2">
          <h2 className="text-base font-semibold">{tc('lib.title')}</h2>
          <button type="button" className="ml-auto text-xs text-muted hover:text-fg disabled:opacity-60" onClick={() => void reconcile()} disabled={reconciling}>
            {reconciling ? tc('lib.checking') : tc('lib.reconcileOld')}
          </button>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={tc('lib.closeLibrary')}><XIcon /></button>
        </div>
      )}
      <div className={`flex gap-2 px-4 pb-2 ${embedded ? 'pt-3' : ''}`}>
        <div className="relative min-w-0 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted" />
          <input type="search" aria-label={tc('lib.searchAria')} placeholder={tc('lib.searchPlaceholder')} className="input h-9 py-1 pl-8 text-sm" value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-line p-0.5" role="group" aria-label={tc('lib.viewModeAria')}>
          <button type="button" className={`icon-btn size-7 ${layout === 'gallery' ? 'bg-accent-soft text-accent' : 'text-muted'}`} title={tc('lib.galleryView')} aria-label={tc('lib.galleryView')} aria-pressed={layout === 'gallery'} onClick={() => setLayout('gallery')}><GridIcon className="size-4" /></button>
          <button type="button" className={`icon-btn size-7 ${layout === 'list' ? 'bg-accent-soft text-accent' : 'text-muted'}`} title={tc('lib.listView')} aria-label={tc('lib.listView')} aria-pressed={layout === 'list'} onClick={() => setLayout('list')}><ListIcon className="size-4" /></button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-1 gap-y-1 border-b border-line px-4" role="group" aria-label={tc('lib.artifactTypeAria')}>
        {FILTERS.map(({ id, key }) => (
          <button type="button" key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}
            className={`border-b-2 px-2.5 py-2 text-xs ${filter === id ? 'border-accent font-medium text-accent' : 'border-transparent text-muted hover:text-fg'}`}>{tc(key)}</button>
        ))}
        {embedded && (
          <button type="button" className="ml-auto text-[11px] text-muted hover:text-fg disabled:opacity-60" onClick={() => void reconcile()} disabled={reconciling}>
            {reconciling ? tc('lib.checking') : tc('lib.reconcileShort')}
          </button>
        )}
      </div>
      {filter === 'media' && <div className="flex flex-wrap gap-1 px-4 pt-2" role="group" aria-label={tc('lib.mediaTypeAria')}>
        {MEDIA_TYPES.map(({ id, key }) => (
          <button type="button" key={id} aria-pressed={mediaFilter === id} onClick={() => setMediaFilter(id)}
            className={`rounded-full px-2.5 py-1 text-xs ${mediaFilter === id ? 'bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-hover'}`}>{tc(key)}</button>
        ))}
      </div>}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {reconcileMessage && <p role="status" className="px-1 pb-3 text-xs text-muted">{reconcileMessage}</p>}
        {error && <div role="alert" className="px-1 pb-3 text-sm text-err">{error} <button type="button" className="underline" onClick={() => void load()}>{t('retry')}</button></div>}
        {!items && !error && <div role="status" className="px-1 text-sm text-muted">{t('loading')}</div>}
        {items && !shown.length && <p className="py-3 text-sm text-muted">{words.length ? tc('lib.emptySearch') : filter === 'pinned' ? tc('lib.emptyPinned') : items.length ? tc('lib.emptyCategory') : tc('lib.emptyAll')}</p>}
        {sections.filter(({ entries }) => entries.length).map(({ key, title, entries }) => {
          const visuals = layout === 'gallery' ? entries.filter(isVisual) : [];
          const rows = layout === 'gallery' ? entries.filter((entry) => !isVisual(entry)) : entries;
          return (
            <section key={key} className="mb-5 space-y-2">
              <h3 className="text-xs font-medium text-muted">{title}</h3>
              {visuals.length > 0 && <ul className="grid grid-cols-2 gap-2.5">{visuals.map((entry) => renderEntry(entry, true))}</ul>}
              {rows.length > 0 && <ul className="space-y-0.5">{rows.map((entry) => renderEntry(entry))}</ul>}
            </section>
          );
        })}
        {processShown.length > 0 && (
          <details className="mt-2 rounded-xl border border-line/70 bg-sidebar/40 px-2.5 py-2">
            <summary className="cursor-pointer text-xs font-medium text-muted hover:text-fg">
              {tc('lib.processFiles', { n: processShown.length })}
            </summary>
            <ul className="mt-2 space-y-0.5">{processShown.map((entry) => renderEntry(entry))}</ul>
          </details>
        )}
      </div>
    </>
  );

  return (
    <>
      {embedded ? (
        <div className="flex min-h-0 flex-1 flex-col">{body}</div>
      ) : (
        <>
          <button type="button" className="fixed inset-0 z-30 bg-black/35 lg:hidden" onClick={onClose} aria-label={tc('lib.closeLibrary')} />
          <aside aria-label={tc('lib.asideAria')} className="mobile-panel fixed inset-y-0 right-0 z-40 flex w-full max-w-[420px] flex-col border-l border-line bg-panel shadow-soft lg:static lg:z-auto lg:w-[380px] lg:shrink-0 lg:shadow-none xl:w-[420px]">
            {body}
          </aside>
        </>
      )}
      {file && fileSrc && fileDownload && ((entryKind(file) === 'markdown' || entryKind(file) === 'text') && file.botId && file.path ? (
        <MarkdownPreview key={file.id} name={file.title} src={fileSrc} downloadSrc={fileDownload} downloadLabel={t('download')} backLabel={tc('lib.backToLibrary')}
          source={{ botId: file.botId, path: file.path }} plain={entryKind(file) === 'text'} onClose={() => setSelected(null)} />
      ) : entryKind(file) === 'html' && file.botId && file.path ? (
        <HtmlPreview key={file.id} name={file.title} src={fileSrc} downloadSrc={fileDownload} downloadLabel={t('download')} backLabel={tc('lib.backToLibrary')}
          source={{ botId: file.botId, path: file.path }} onClose={() => setSelected(null)} />
      ) : <FileDetails key={file.id} entry={file} src={fileSrc} download={fileDownload} onClose={() => setSelected(null)} />)}
      {activeMedia && <MediaViewer entries={media} selected={activeMedia} select={setSelected} onClose={() => setSelected(null)} />}
    </>
  );
}
