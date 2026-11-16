'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, kindOf, mediaUrl, relTime, type Artifact } from '@/lib/api';
import { ExternalIcon, FileIcon, PinIcon, XIcon } from './icons';
import { fmtSize } from './media';
import { MarkdownPreview } from './markdown-preview';

type Entry = Artifact & { pinned: boolean; conversationKind: 'direct' | 'group' | 'thread'; conversationBotId: string };
const FILTERS = [{ id: 'all', label: '全部' }, { id: 'media', label: '媒体' }, { id: 'file', label: '文件' }, { id: 'page', label: '网页' }] as const;

function entryKind(entry: Entry) {
  return entry.kind === 'page' ? 'page' : kindOf(entry.path ?? entry.mediaType ?? entry.title);
}

function isMedia(entry: Entry) {
  return ['image', 'video', 'audio'].includes(entryKind(entry));
}

function assetUrl(entry: Entry, download = false) {
  return entry.botId && entry.path ? mediaUrl(entry.botId, entry.path, download) : undefined;
}

function sourceUrl(entry: Entry) {
  return entry.conversationKind === 'group'
    ? `/g/${entry.conversationId}`
    : `/b/${entry.conversationBotId}?c=${entry.conversationId}`;
}

function Thumbnail({ entry }: { entry: Entry }) {
  const url = assetUrl(entry);
  const kind = entryKind(entry);
  return (
    <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-hover text-xs font-semibold text-muted" aria-hidden="true">
      {kind === 'image' && url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" loading="lazy" className="size-full object-cover" />
      ) : kind === 'page' ? <ExternalIcon className="size-4" /> : kind === 'video' ? '▶' : kind === 'audio' ? '♫' : <FileIcon className="size-4" />}
    </span>
  );
}

function MediaViewer({ entries, selected, select, onClose }: { entries: Entry[]; selected: Entry; select: (id: string) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  const [failed, setFailed] = useState<string | null>(null);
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
        if (event.target instanceof HTMLMediaElement) return;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          move(event.key === 'ArrowLeft' ? -1 : 1);
        }
      }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-bg text-fg backdrop:bg-black/75"
    >
      <div className="flex h-full flex-col">
        <header className="flex items-center gap-3 border-b border-line px-4 py-3">
          <button type="button" className="btn shrink-0" onClick={onClose}>返回聊天</button>
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{selected.title}</h2>
          {download && <a className="btn shrink-0" href={download} download>下载</a>}
        </header>
        <div className="flex min-h-0 flex-1 items-center justify-between gap-2 p-3 sm:p-5">
          <button type="button" className="btn shrink-0" aria-label="上一个媒体" disabled={index <= 0} onClick={() => move(-1)}>‹</button>
          <div className="flex h-full min-w-0 flex-1 items-center justify-center">
            {!src || failed === src ? <p className="text-sm text-muted">无法加载预览</p> : kind === 'image' ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img key={src} src={src} alt={selected.title} onError={() => setFailed(src)} className="max-h-full max-w-full rounded-lg object-contain" />
            ) : kind === 'video' ? (
              <video key={src} src={src} aria-label={selected.title} controls playsInline preload="metadata" onError={() => setFailed(src)} className="max-h-full max-w-full rounded-lg bg-black" />
            ) : (
              <audio key={src} src={src} aria-label={selected.title} controls preload="metadata" onError={() => setFailed(src)} className="max-w-full" />
            )}
          </div>
          <button type="button" className="btn shrink-0" aria-label="下一个媒体" disabled={index + 1 >= entries.length} onClick={() => move(1)}>›</button>
        </div>
        <footer className="border-t border-line px-4 py-3">
          <div className="mb-2 text-center text-xs text-muted" aria-live="polite">{index + 1} / {entries.length}</div>
          <div className="mx-auto flex w-fit max-w-full gap-1.5 overflow-x-auto p-0.5">
            {entries.map((entry) => (
              <button key={entry.id} type="button" title={entry.title} aria-label={entry.title} aria-current={entry.id === selected.id ? 'true' : undefined}
                className={`shrink-0 rounded-lg ${entry.id === selected.id ? 'ring-2 ring-accent' : 'opacity-65 hover:opacity-100'}`}
                onClick={() => select(entry.id)}>
                <Thumbnail entry={entry} />
              </button>
            ))}
          </div>
        </footer>
      </div>
    </dialog>
  );
}

export function ConversationLibrary({ conversationId, onClose }: { conversationId: string; onClose: () => void }) {
  const [items, setItems] = useState<Entry[] | null>(null);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['id']>('all');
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
      if (seq === request.current) setError(e instanceof Error ? e.message : '无法加载产物');
    }
  }, [conversationId]);
  useEffect(() => {
    void load();
    // 子任务可能还在其他对话中执行，也需要跟进它的产物。
    const timer = window.setInterval(load, 8000);
    return () => { window.clearInterval(timer); request.current++; };
  }, [load]);

  const shown = (items ?? []).filter((entry) => filter === 'all' ||
    (filter === 'media' && isMedia(entry)) ||
    (filter === 'file' && entry.kind === 'file' && !isMedia(entry)) ||
    (filter === 'page' && entry.kind === 'page'));
  const media = (items ?? []).filter((entry) => isMedia(entry) && assetUrl(entry));
  const activeMedia = media.find((entry) => entry.id === selected);
  const document = items?.find((entry) => entry.id === selected && entryKind(entry) === 'markdown');
  const documentSrc = document && assetUrl(document);
  const documentDownload = document && assetUrl(document, true);
  const weekStart = new Date();
  weekStart.setHours(0, 0, 0, 0);
  weekStart.setDate(weekStart.getDate() - (weekStart.getDay() + 6) % 7);
  const sections = [
    { title: '已置顶', entries: shown.filter((e) => e.pinned) },
    { title: '本周', entries: shown.filter((e) => !e.pinned && new Date(e.updatedAt) >= weekStart) },
    { title: '更早', entries: shown.filter((e) => !e.pinned && new Date(e.updatedAt) < weekStart) },
  ];

  async function reconcile() {
    setReconciling(true);
    setReconcileMessage('');
    try {
      const { added } = await api<{ added: number }>(`/api/conversations/${conversationId}/artifacts/reconcile`, { method: 'POST' });
      setReconcileMessage(added ? `已补登 ${added} 个可打开的文件` : '没有发现可补登的文件');
      await load();
    } catch {
      setReconcileMessage('补登失败，请重试');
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
      setError(e instanceof Error ? e.message : '无法更新置顶');
    } finally {
      setSaving(null);
    }
  }

  return (
    <>
      <button type="button" className="fixed inset-0 z-30 bg-black/35 lg:hidden" onClick={onClose} aria-label="关闭资料库" />
      <aside aria-label="对话资料库" className="fixed inset-y-0 right-0 z-40 flex w-full max-w-[380px] flex-col border-l border-line bg-panel shadow-soft lg:static lg:z-auto lg:w-[340px] lg:shrink-0 lg:shadow-none">
        <div className="flex items-center justify-between px-4 py-3">
          <h2 className="text-base font-semibold">资料库</h2>
          <button type="button" className="ml-auto mr-2 text-xs text-muted hover:text-fg" onClick={() => void reconcile()} disabled={reconciling}>
            {reconciling ? '检查中…' : '补登旧文件'}
          </button>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭资料库"><XIcon /></button>
        </div>
        <div className="flex gap-1.5 border-b border-line px-4 pb-3" aria-label="产物类型">
          {FILTERS.map(({ id, label }) => (
            <button type="button" key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}
              className={`rounded-full px-2.5 py-1 text-xs ${filter === id ? 'bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-hover'}`}>{label}</button>
          ))}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          {reconcileMessage && <p role="status" className="px-1 pb-3 text-xs text-muted">{reconcileMessage}</p>}
          {error && <div role="alert" className="px-1 pb-3 text-sm text-err">{error} <button type="button" className="underline" onClick={() => void load()}>重试</button></div>}
          {!items && !error && <div role="status" className="px-1 text-sm text-muted">加载中…</div>}
          {items && !shown.length && <p className="px-1 py-3 text-sm text-muted">{items.length ? '这个分类还没有产物' : '这段对话还没有产物'}</p>}
          {sections.filter(({ entries }) => entries.length).map(({ title, entries }) => (
            <section key={title} className="mb-4">
              <h3 className="px-1 pb-2 text-xs font-medium text-muted">{title}</h3>
              <ul className="space-y-1">
                {entries.map((entry) => {
                  const download = assetUrl(entry, true);
                  const details = (
                    <>
                      <Thumbnail entry={entry} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{entry.title}</span>
                        <span className="block truncate text-xs text-muted">{[entry.bot?.name ?? '已删除的 Bot', entry.size !== null ? fmtSize(entry.size) : null, relTime(entry.updatedAt)].filter(Boolean).join(' · ')}</span>
                      </span>
                    </>
                  );
                  const row = 'flex min-w-0 flex-1 items-center gap-2 rounded-lg p-1.5 text-left hover:bg-hover';
                  return (
                    <li key={entry.id} className="rounded-xl border border-line">
                      <div className="flex items-center">
                        {entry.kind === 'page' ? <Link className={row} href={`/pages/${entry.id}`}>{details}</Link> :
                          (isMedia(entry) || entryKind(entry) === 'markdown') && download ? <button type="button" className={row} onClick={() => setSelected(entry.id)}>{details}</button> :
                          download ? <a className={row} href={download} download>{details}</a> :
                          <div className={row}>{details}</div>}
                        <button type="button" className={`icon-btn mr-1 ${entry.pinned ? 'text-accent' : ''}`}
                          title={entry.pinned ? '取消置顶' : '置顶'} aria-label={`${entry.pinned ? '取消置顶' : '置顶'} ${entry.title}`}
                          aria-pressed={entry.pinned} disabled={saving !== null} onClick={() => void togglePin(entry)}><PinIcon className="size-4" /></button>
                      </div>
                      {(download || entry.conversationId !== conversationId) && (
                        <div className="flex gap-3 pb-2 pl-14 text-xs text-muted">
                          {entry.conversationId !== conversationId && <Link className="hover:text-accent" href={sourceUrl(entry)} onClick={onClose}>来源对话 ↗</Link>}
                          {download && <a className="hover:text-accent" href={download} download>下载</a>}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </aside>
      {document && documentSrc && documentDownload && document.botId && document.path && (
        <MarkdownPreview key={document.id} name={document.title} src={documentSrc} downloadSrc={documentDownload}
          source={{ botId: document.botId, path: document.path }} onClose={() => setSelected(null)} />
      )}
      {activeMedia && <MediaViewer entries={media} selected={activeMedia} select={setSelected} onClose={() => setSelected(null)} />}
    </>
  );
}
