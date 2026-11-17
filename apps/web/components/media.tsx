'use client';
import { createContext, useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { kindOf, mediaUrl, type MediaKind } from '@/lib/api';
import { XIcon } from './icons';
import { MarkdownPreview } from './markdown-preview';

/** 当前对话的 Bot，用来把本地路径换成可访问的地址 */
export const BotContext = createContext<string | null>(null);
export const useBotId = () => useContext(BotContext);

const fileName = (p: string) => decodeURIComponent(p.split(/[?#]/)[0].split('/').pop() || p);

export function Lightbox({ src, onClose }: { src: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm" onClick={onClose}>
      <button className="absolute top-4 right-4 flex size-9 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20" aria-label="关闭"><XIcon /></button>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" className="max-h-full max-w-full rounded-lg object-contain shadow-2xl" onClick={(e) => e.stopPropagation()} />
    </div>,
    document.body,
  );
}

/** 文件是否存在（HEAD 请求）：null = 还没确认（先显示），false = 不存在（隐藏） */
function useFileExists(src: string, enabled: boolean): boolean | null {
  const [checked, setChecked] = useState<{ src: string; exists: boolean } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    fetch(src, { method: 'HEAD', credentials: 'include' }).then((r) => {
      if (alive && (r.ok || r.status === 403 || r.status === 404)) {
        setChecked({ src, exists: r.ok });
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [src, enabled]);
  return checked?.src === src ? checked.exists : null;
}

/** 一个媒体文件的预览：图片 / 视频 / 音频 / PDF / 其他文件 */
export function MediaPreview({ src, name, kind, downloadSrc, compact, source, verifyPath }: { src: string; name: string; kind?: MediaKind; downloadSrc?: string; compact?: boolean; source?: { botId: string; path: string }; verifyPath?: boolean }) {
  const k = kind ?? kindOf(name);
  const [zoom, setZoom] = useState(false);
  const [broken, setBroken] = useState(false);
  // 聊天里的相对路径可能只是 ZIP 内的文件名，存在后再生成预览。
  const exists = useFileExists(src, !!source && (verifyPath || k === 'markdown' || k === 'file'));
  if (exists === false || (verifyPath && exists !== true)) return null;

  if (k === 'markdown') return (
    <>
      <FileChip name={name} onOpen={() => setZoom(true)} note="预览 Markdown" />
      {zoom && <MarkdownPreview name={name} src={src} downloadSrc={downloadSrc ?? src} source={source} onClose={() => setZoom(false)} />}
    </>
  );
  if (broken) return <FileChip name={name} href={downloadSrc ?? src} note="无法预览" />;
  if (k === 'image')
    return (
      <>
        <button type="button" onClick={() => setZoom(true)} className="block overflow-hidden rounded-2xl border border-line bg-hover" title={name}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={src} alt={name} loading="lazy" onError={() => setBroken(true)} className={`${compact ? 'max-h-40' : 'max-h-80'} max-w-full object-contain`} />
        </button>
        {zoom && <Lightbox src={src} onClose={() => setZoom(false)} />}
      </>
    );
  if (k === 'video')
    return <video src={`${src}#t=0.001`} controls preload="metadata" onError={() => setBroken(true)} className={`${compact ? 'max-h-48' : 'max-h-96'} max-w-full rounded-2xl border border-line bg-black`} />;
  if (k === 'audio')
    return (
      <div className="w-full max-w-sm rounded-2xl border border-line bg-panel p-2">
        <div className="mb-1 truncate px-1 text-xs text-muted">🎵 {name}</div>
        <audio src={src} controls preload="metadata" onError={() => setBroken(true)} className="w-full" />
      </div>
    );
  if (k === 'pdf')
    return (
      <div className="w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-panel">
        <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-sm">
          <span>📄</span>
          <span className="min-w-0 flex-1 truncate">{name}</span>
          <a href={src} target="_blank" rel="noreferrer" className="text-xs text-accent">新窗口打开</a>
        </div>
        {!compact && <iframe src={src} title={name} className="h-96 w-full bg-white" />}
      </div>
    );
  return <FileChip name={name} href={downloadSrc ?? src} />;
}

export function FileChip({ name, href, note, size, onOpen }: { name: string; href?: string; note?: string; size?: number; onOpen?: () => void }) {
  const ext = name.split('.').pop()?.toUpperCase().slice(0, 4) ?? 'FILE';
  const body = (
    <>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-[10px] font-bold text-accent">{ext}</span>
      <span className="min-w-0">
        <span className="block truncate text-sm font-medium">{name}</span>
        <span className="block text-xs text-muted">{note ?? (size ? fmtSize(size) : href ? '点击下载' : '')}</span>
      </span>
    </>
  );
  const cls = 'flex max-w-xs items-center gap-2.5 rounded-2xl border border-line bg-panel px-2.5 py-2 transition hover:bg-hover';
  if (onOpen) return <button type="button" className={`${cls} cursor-pointer text-left`} onClick={onOpen}>{body}</button>;
  return href ? <a href={href} target="_blank" rel="noreferrer" className={cls}>{body}</a> : <div className={cls}>{body}</div>;
}

export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

/** Bot 提到的本地文件路径 → 预览 */
export function BotFile({ path, compact, ownerId, verifyPath }: { path: string; compact?: boolean; ownerId?: string; verifyPath?: boolean }) {
  const contextBotId = useBotId();
  const botId = ownerId ?? contextBotId;
  if (!botId) return null;
  return <MediaPreview src={mediaUrl(botId, path)} downloadSrc={mediaUrl(botId, path, true)} name={fileName(path)} compact={compact} source={{ botId, path }} verifyPath={verifyPath} />;
}

export function MediaGallery({ paths, compact, inferred }: { paths: string[]; compact?: boolean; inferred?: boolean }) {
  if (!paths.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {paths.map((p) => <BotFile key={p} path={p} compact={compact} verifyPath={inferred && !p.startsWith('/')} />)}
    </div>
  );
}
