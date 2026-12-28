'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { kindOf, mediaUrl, type MediaKind } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import {
  AudioWaveIcon,
  ChevronIcon,
  DownloadIcon,
  ExpandIcon,
  ExternalIcon,
  FileIcon,
  PauseIcon,
  PlayIcon,
  VideoIcon,
  VolumeIcon,
  VolumeMuteIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './icons';
import { HtmlPreview } from './html-preview';
import { MarkdownPreview } from './markdown-preview';

/** 当前对话的 Bot，用来把本地路径换成可访问的地址 */
export const BotContext = createContext<string | null>(null);
export const useBotId = () => useContext(BotContext);

const fileName = (p: string) => decodeURIComponent(p.split(/[?#]/)[0].split('/').pop() || p);

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export const fmtSize = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;

/** 根据字符串生成稳定、自然的波形柱高度（0.22 ~ 1） */
function waveformBars(seed: string, count: number): number[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const bars: number[] = [];
  for (let i = 0; i < count; i++) {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    const raw = ((h >>> 0) % 1000) / 1000;
    // 两端略低、中间略饱满，像真实录音包络
    const env = 0.65 + 0.35 * Math.sin((i / Math.max(1, count - 1)) * Math.PI);
    bars.push(Math.max(0.2, Math.min(1, (0.24 + raw * 0.76) * env)));
  }
  return bars;
}

const SPEED_OPTIONS = [1, 1.25, 1.5, 2, 0.75] as const;

export interface LightboxItem {
  src: string;
  name?: string;
  kind?: 'image' | 'video' | 'audio';
  downloadSrc?: string;
}

export function Lightbox({
  src,
  name,
  kind = 'image',
  downloadSrc,
  items,
  initialIndex = 0,
  onClose,
}: {
  src: string;
  name?: string;
  kind?: 'image' | 'video' | 'audio';
  downloadSrc?: string;
  items?: LightboxItem[];
  initialIndex?: number;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  const list = useMemo<LightboxItem[]>(
    () => (items && items.length > 0 ? items : [{ src, name, kind, downloadSrc }]),
    [items, src, name, kind, downloadSrc],
  );
  const [index, setIndex] = useState(() => Math.max(0, Math.min(initialIndex, list.length - 1)));
  const [scale, setScale] = useState(1);
  const current = list[index] ?? list[0];
  const currentKind = current.kind ?? 'image';
  const currentName = current.name || fileName(current.src);
  const currentDownload = current.downloadSrc ?? current.src;
  const hasMultiple = list.length > 1;

  const move = useCallback(
    (step: number) => {
      setIndex((i) => {
        const next = i + step;
        if (next < 0 || next >= list.length) return i;
        return next;
      });
      setScale(1);
    },
    [list.length],
  );

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.target instanceof HTMLMediaElement) return;
      if (hasMultiple && e.key === 'ArrowLeft') {
        e.preventDefault();
        move(-1);
      } else if (hasMultiple && e.key === 'ArrowRight') {
        e.preventDefault();
        move(1);
      } else if (currentKind === 'image' && (e.key === '+' || e.key === '=')) {
        e.preventDefault();
        setScale((s) => Math.min(3, +(s + 0.25).toFixed(2)));
      } else if (currentKind === 'image' && e.key === '-') {
        e.preventDefault();
        setScale((s) => Math.max(0.5, +(s - 0.25).toFixed(2)));
      } else if (currentKind === 'image' && e.key === '0') {
        e.preventDefault();
        setScale(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose, hasMultiple, move, currentKind]);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={currentName}
      className="fixed inset-0 z-50 flex flex-col bg-black/90 text-white backdrop-blur-md"
      onClick={onClose}
    >
      {/* 顶部工具栏 */}
      <header
        className="flex shrink-0 items-center gap-2 border-b border-white/10 bg-black/40 px-3 py-2.5 sm:px-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="truncate text-sm font-medium text-white/95" title={currentName}>
            {currentName}
          </span>
          {hasMultiple && (
            <span className="shrink-0 rounded-full bg-white/12 px-2 py-0.5 text-[11px] tabular-nums text-white/75">
              {index + 1} / {list.length}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {currentKind === 'image' && (
            <div className="mr-1 hidden items-center gap-0.5 rounded-full bg-white/10 p-0.5 sm:flex">
              <button
                type="button"
                className="flex size-7 cursor-pointer items-center justify-center rounded-full text-white/80 transition hover:bg-white/15 hover:text-white disabled:opacity-35"
                onClick={() => setScale((s) => Math.max(0.5, +(s - 0.25).toFixed(2)))}
                disabled={scale <= 0.5}
                aria-label={tc('media.zoomOut')}
                title={tc('media.zoomOutTitle')}
              >
                <ZoomOutIcon className="size-4" />
              </button>
              <button
                type="button"
                className="min-w-11 cursor-pointer rounded-full px-1.5 py-0.5 text-center text-xs tabular-nums text-white/85 transition hover:bg-white/15"
                onClick={() => setScale(1)}
                title={tc('media.resetZoomTitle')}
              >
                {Math.round(scale * 100)}%
              </button>
              <button
                type="button"
                className="flex size-7 cursor-pointer items-center justify-center rounded-full text-white/80 transition hover:bg-white/15 hover:text-white disabled:opacity-35"
                onClick={() => setScale((s) => Math.min(3, +(s + 0.25).toFixed(2)))}
                disabled={scale >= 3}
                aria-label={tc('media.zoomIn')}
                title={tc('media.zoomInTitle')}
              >
                <ZoomInIcon className="size-4" />
              </button>
            </div>
          )}
          <a
            href={current.src}
            target="_blank"
            rel="noreferrer"
            className="flex size-8 items-center justify-center rounded-full bg-white/10 text-white/85 transition hover:bg-white/20 hover:text-white"
            aria-label={tc('canvas.openNewWindow')}
            title={tc('canvas.openNewWindow')}
          >
            <ExternalIcon className="size-4" />
          </a>
          <a
            href={currentDownload}
            download
            className="flex h-8 items-center gap-1.5 rounded-full bg-white/12 px-3 text-xs font-medium text-white transition hover:bg-white/22"
            aria-label={t('download')}
            title={t('download')}
          >
            <DownloadIcon className="size-3.5" />
            <span className="hidden sm:inline">{t('download')}</span>
          </a>
          <button
            type="button"
            onClick={onClose}
            className="flex size-8 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20"
            aria-label={t('close')}
            title={tc('media.closeEsc')}
          >
            <XIcon className="size-4" />
          </button>
        </div>
      </header>

      {/* 主展示区 */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center p-3 sm:p-6">
        {hasMultiple && (
          <button
            type="button"
            disabled={index <= 0}
            onClick={(e) => {
              e.stopPropagation();
              move(-1);
            }}
            className="absolute left-3 z-10 flex size-10 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/15 backdrop-blur-sm transition hover:bg-black/80 disabled:pointer-events-none disabled:opacity-25 sm:left-5"
            aria-label={tc('media.prev')}
          >
            <ChevronIcon className="size-5 rotate-180" />
          </button>
        )}

        <div
          className={`flex max-h-full max-w-full items-center justify-center ${scale > 1 ? 'overflow-auto' : 'overflow-hidden'}`}
          onClick={(e) => e.stopPropagation()}
        >
          {currentKind === 'video' ? (
            <video
              key={current.src}
              src={current.src}
              controls
              playsInline
              autoPlay
              preload="metadata"
              className="max-h-[calc(100dvh-9rem)] max-w-[min(1120px,92vw)] rounded-xl bg-black shadow-2xl"
            />
          ) : currentKind === 'audio' ? (
            <div className="w-[min(460px,90vw)]">
              <AudioPlayer src={current.src} name={currentName} downloadSrc={currentDownload} />
            </div>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={current.src}
              src={current.src}
              alt={currentName}
              style={scale !== 1 ? { transform: `scale(${scale})`, transformOrigin: 'center center' } : undefined}
              onClick={() => setScale((s) => (s === 1 ? 1.75 : 1))}
              onWheel={(e) => {
                if (!e.ctrlKey && !e.metaKey) return;
                e.preventDefault();
                setScale((s) => Math.max(0.5, Math.min(3, +(s + (e.deltaY < 0 ? 0.2 : -0.2)).toFixed(2))));
              }}
              className={`max-h-[calc(100dvh-9rem)] max-w-[92vw] rounded-lg object-contain shadow-2xl transition-transform duration-150 ${
                scale > 1 ? 'cursor-zoom-out' : 'cursor-zoom-in'
              }`}
            />
          )}
        </div>

        {hasMultiple && (
          <button
            type="button"
            disabled={index >= list.length - 1}
            onClick={(e) => {
              e.stopPropagation();
              move(1);
            }}
            className="absolute right-3 z-10 flex size-10 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/15 backdrop-blur-sm transition hover:bg-black/80 disabled:pointer-events-none disabled:opacity-25 sm:right-5"
            aria-label={tc('media.next')}
          >
            <ChevronIcon className="size-5" />
          </button>
        )}
      </div>

      {/* 多图缩略图条 */}
      {hasMultiple && (
        <footer
          className="shrink-0 border-t border-white/10 bg-black/40 px-4 py-2.5"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mx-auto flex w-fit max-w-full gap-1.5 overflow-x-auto p-0.5">
            {list.map((item, i) => {
              const active = i === index;
              const k = item.kind ?? 'image';
              return (
                <button
                  key={`${item.src}-${i}`}
                  type="button"
                  onClick={() => {
                    setIndex(i);
                    setScale(1);
                  }}
                  title={item.name || fileName(item.src)}
                  aria-current={active ? 'true' : undefined}
                  className={`relative flex size-11 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-lg bg-white/10 transition ${
                    active ? 'ring-2 ring-accent opacity-100' : 'opacity-55 hover:opacity-90'
                  }`}
                >
                  {k === 'image' ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={item.src} alt="" className="size-full object-cover" />
                  ) : k === 'video' ? (
                    <VideoIcon className="size-4 text-white/90" />
                  ) : (
                    <AudioWaveIcon className="size-4 text-white/90" />
                  )}
                </button>
              );
            })}
          </div>
        </footer>
      )}
    </div>,
    document.body,
  );
}

/** 录音 / 音频自定义播放器：波形进度条、拖拽定位、倍速、静音、下载 */
export function AudioPlayer({
  src,
  name,
  downloadSrc,
  compact,
  summary,
  extraActions,
  onError,
}: {
  src: string;
  name: string;
  downloadSrc?: string;
  compact?: boolean;
  summary?: string;
  extraActions?: ReactNode;
  onError?: () => void;
}) {
  const tc = useMessages(chatMessages);
  const audioRef = useRef<HTMLAudioElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rateIdx, setRateIdx] = useState(0);
  const [muted, setMuted] = useState(false);
  const [seeking, setSeeking] = useState(false);

  const barCount = compact ? 26 : 38;
  const bars = useMemo(() => waveformBars(`${name}:${src}`, barCount), [name, src, barCount]);
  const progress = duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0;
  const rate = SPEED_OPTIONS[rateIdx];

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  };

  const seekToClientX = (clientX: number) => {
    const el = audioRef.current;
    const track = trackRef.current;
    if (!el || !track || !duration) return;
    const rect = track.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    const next = ratio * duration;
    el.currentTime = next;
    setCurrentTime(next);
  };

  const cycleRate = () => {
    const nextIdx = (rateIdx + 1) % SPEED_OPTIONS.length;
    setRateIdx(nextIdx);
    if (audioRef.current) audioRef.current.playbackRate = SPEED_OPTIONS[nextIdx];
  };

  const toggleMute = () => {
    const el = audioRef.current;
    if (!el) return;
    el.muted = !muted;
    setMuted(!muted);
  };

  return (
    <div
      className={`w-full ${compact ? 'max-w-[340px]' : 'max-w-[420px]'} rounded-2xl border border-line bg-panel px-3 py-2.5 text-fg shadow-[0_1px_2px_rgb(0_0_0/0.03)]`}
    >
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d)) setDuration(d);
        }}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d)) setDuration(d);
        }}
        onTimeUpdate={(e) => {
          if (!seeking) setCurrentTime(e.currentTarget.currentTime);
        }}
        onPlay={() => {
          setPlaying(true);
          setWaiting(false);
        }}
        onPause={() => {
          setPlaying(false);
          setWaiting(false);
        }}
        onWaiting={() => setWaiting(true)}
        onCanPlay={() => setWaiting(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrentTime(0);
        }}
        onError={onError}
        className="hidden"
      />

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={togglePlay}
          aria-label={playing ? tc('media.pauseName', { name }) : tc('media.playName', { name })}
          className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-accent text-white shadow-xs transition hover:brightness-95 active:scale-95"
        >
          {waiting ? (
            <span className="size-4 animate-spin rounded-full border-2 border-white/35 border-t-white" />
          ) : playing ? (
            <PauseIcon className="size-4" />
          ) : (
            <PlayIcon className="ml-0.5 size-4" />
          )}
        </button>

        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-center gap-1.5">
            <AudioWaveIcon className={`size-3.5 shrink-0 ${playing ? 'text-accent' : 'text-muted'}`} />
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={name}>
              {name}
            </span>
            {summary && <span className="shrink-0 text-[11px] text-muted">{summary}</span>}
          </div>

          {/* 波形进度条 */}
          <div
            ref={trackRef}
            role="slider"
            tabIndex={0}
            aria-label={tc('media.progressAria', { name })}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(currentTime)}
            onPointerDown={(e) => {
              if (!duration) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              setSeeking(true);
              seekToClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (seeking) seekToClientX(e.clientX);
            }}
            onPointerUp={(e) => {
              if (!seeking) return;
              setSeeking(false);
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            }}
            onKeyDown={(e) => {
              const el = audioRef.current;
              if (!el || !duration) return;
              if (e.key === 'ArrowRight') {
                e.preventDefault();
                el.currentTime = Math.min(duration, el.currentTime + 5);
                setCurrentTime(el.currentTime);
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                el.currentTime = Math.max(0, el.currentTime - 5);
                setCurrentTime(el.currentTime);
              } else if (e.key === ' ') {
                e.preventDefault();
                togglePlay();
              }
            }}
            className="group/wave flex h-7 cursor-pointer touch-none items-center gap-[2.5px] select-none"
          >
            {bars.map((h, i) => {
              const ratio = (i + 0.5) / bars.length;
              const filled = progress > 0 && ratio <= progress;
              return (
                <span
                  key={i}
                  style={{ height: `${Math.round(h * 100)}%` }}
                  className={`flex-1 rounded-full transition-colors duration-100 ${
                    filled ? 'bg-accent' : 'bg-fg/15 group-hover/wave:bg-fg/25'
                  }`}
                />
              );
            })}
          </div>

          <div className="flex items-center gap-2 text-[11px] text-muted">
            <span className="tabular-nums">
              {formatDuration(currentTime)}
              <span className="mx-1 opacity-50">/</span>
              {duration > 0 ? formatDuration(duration) : '--:--'}
            </span>
            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                onClick={cycleRate}
                title={tc('media.playbackSpeed')}
                className={`cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-medium tabular-nums transition hover:bg-hover hover:text-fg ${
                  rate !== 1 ? 'bg-accent-soft text-accent' : 'text-muted'
                }`}
              >
                {rate}×
              </button>
              {!compact && (
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? tc('media.unmute') : tc('media.mute')}
                  title={muted ? tc('media.unmute') : tc('media.mute')}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted transition hover:bg-hover hover:text-fg"
                >
                  {muted ? <VolumeMuteIcon className="size-3.5" /> : <VolumeIcon className="size-3.5" />}
                </button>
              )}
              {extraActions}
              {downloadSrc && (
                <a
                  href={downloadSrc}
                  download
                  aria-label={tc('media.downloadName', { name })}
                  title={tc('media.downloadName', { name })}
                  className="flex size-6 items-center justify-center rounded-md text-muted transition hover:bg-hover hover:text-fg"
                >
                  <DownloadIcon className="size-3.5" />
                </a>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 视频卡片：原生播放 + playsInline + 时长角标 + 剧场放大 + 下载栏 */
export function VideoCard({
  src,
  name,
  downloadSrc,
  compact,
  summary,
  extraActions,
  showMeta = true,
  maxHeightClass,
  onError,
}: {
  src: string;
  name: string;
  downloadSrc?: string;
  compact?: boolean;
  summary?: string;
  extraActions?: ReactNode;
  showMeta?: boolean;
  maxHeightClass?: string;
  onError?: () => void;
}) {
  const tc = useMessages(chatMessages);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [theater, setTheater] = useState(false);
  const dl = downloadSrc ?? src;

  return (
    <>
      <div className="group/video w-fit max-w-full overflow-hidden rounded-2xl border border-line bg-panel shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
        <div className="relative bg-black">
          <video
            ref={videoRef}
            src={`${src}#t=0.001`}
            controls
            playsInline
            preload="metadata"
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) setDuration(d);
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onError={onError}
            className={`block ${maxHeightClass ?? (compact ? 'max-h-52' : 'max-h-96')} max-w-full bg-black`}
          />
          {!playing && duration !== null && (
            <span className="pointer-events-none absolute top-2 left-2 rounded-md bg-black/65 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-white backdrop-blur-xs">
              {formatDuration(duration)}
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              videoRef.current?.pause();
              setTheater(true);
            }}
            aria-label={tc('media.theaterAria', { name })}
            title={tc('media.theaterTitle')}
            className="absolute top-2 right-2 flex size-7 cursor-pointer items-center justify-center rounded-full bg-black/60 text-white opacity-0 ring-1 ring-white/15 backdrop-blur-xs transition group-hover/video:opacity-100 focus-visible:opacity-100 hover:bg-black/80 max-md:opacity-90"
          >
            <ExpandIcon className="size-3.5" />
          </button>
        </div>
        {showMeta && (
          <div className="flex w-0 min-w-full items-center gap-2 border-t border-line/70 px-2.5 py-1.5 text-xs">
            <VideoIcon className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate font-medium text-fg/90" title={name}>
              {name}
            </span>
            {summary && <span className="shrink-0 text-[11px] text-muted">{summary}</span>}
            {extraActions}
            <a
              href={dl}
              download
              aria-label={tc('media.downloadName', { name })}
              title={tc('media.downloadName', { name })}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted transition hover:bg-hover hover:text-fg"
            >
              <DownloadIcon className="size-3.5" />
            </a>
          </div>
        )}
      </div>
      {theater && <Lightbox src={src} name={name} kind="video" downloadSrc={dl} onClose={() => setTheater(false)} />}
    </>
  );
}

/** 图片卡片：加载骨架屏、平滑淡入、悬浮放大与下载、可接外部画廊灯箱 */
export function ImageCard({
  src,
  name,
  downloadSrc,
  compact,
  summary,
  extraActions,
  showFooter = false,
  fillGrid = false,
  imgClassName,
  onOpen,
  onError,
}: {
  src: string;
  name: string;
  downloadSrc?: string;
  compact?: boolean;
  summary?: string;
  extraActions?: ReactNode;
  showFooter?: boolean;
  fillGrid?: boolean;
  imgClassName?: string;
  onOpen?: () => void;
  onError?: () => void;
}) {
  const tc = useMessages(chatMessages);
  const [zoom, setZoom] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const dl = downloadSrc ?? src;

  const open = () => {
    if (onOpen) onOpen();
    else setZoom(true);
  };

  return (
    <>
      <div
        className={`group/img overflow-hidden rounded-2xl border border-line bg-panel shadow-[0_1px_2px_rgb(0_0_0/0.03)] ${
          fillGrid ? 'w-full' : showFooter ? 'w-fit min-w-[184px] max-w-full' : 'w-fit max-w-full'
        }`}
      >
        <div className="relative flex justify-center overflow-hidden bg-hover">
          <button
            type="button"
            onClick={open}
            className={`relative block cursor-zoom-in overflow-hidden ${fillGrid ? 'aspect-[4/3] w-full' : 'max-w-full'}`}
            title={name}
          >
            {!loaded && (
              <span
                aria-hidden="true"
                className={`block animate-pulse bg-hover ${fillGrid ? 'absolute inset-0' : compact ? 'h-32 w-44' : 'h-48 w-64'}`}
              />
            )}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt={name}
              loading="lazy"
              decoding="async"
              onLoad={() => setLoaded(true)}
              onError={onError}
              className={`block transition duration-200 group-hover/img:scale-[1.02] ${
                loaded ? 'opacity-100' : 'opacity-0'
              } ${
                imgClassName ??
                (fillGrid
                  ? 'size-full object-cover'
                  : `${compact ? 'max-h-44' : 'max-h-80'} max-w-full object-contain`)
              }`}
            />
          </button>
          <div className="pointer-events-none absolute top-2 right-2 flex items-center gap-1 opacity-0 transition group-hover/img:opacity-100 focus-within:opacity-100 max-md:opacity-90">
            <button
              type="button"
              onClick={open}
              aria-label={tc('media.zoomViewAria', { name })}
              title={tc('media.zoomView')}
              className="pointer-events-auto flex size-7 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/15 backdrop-blur-xs transition hover:bg-black/75"
            >
              <ZoomInIcon className="size-3.5" />
            </button>
            <a
              href={dl}
              download
              aria-label={tc('media.downloadName', { name })}
              title={tc('media.downloadName', { name })}
              onClick={(e) => e.stopPropagation()}
              className="pointer-events-auto flex size-7 items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/15 backdrop-blur-xs transition hover:bg-black/75"
            >
              <DownloadIcon className="size-3.5" />
            </a>
          </div>
        </div>
        {showFooter && (
          <div className="flex w-0 min-w-full items-center gap-2 border-t border-line/70 px-2.5 py-1.5 text-xs">
            <span className="min-w-0 flex-1 truncate text-muted" title={name}>
              {name}
            </span>
            {summary && <span className="shrink-0 text-[11px] text-muted/80">{summary}</span>}
            {extraActions}
          </div>
        )}
      </div>
      {!onOpen && zoom && <Lightbox src={src} name={name} kind="image" downloadSrc={dl} onClose={() => setZoom(false)} />}
    </>
  );
}

/** PDF 预览卡片：支持嵌入式预览、弹窗全屏预览与直接下载 */
function PdfCard({
  src,
  name,
  downloadSrc,
  compact,
}: {
  src: string;
  name: string;
  downloadSrc?: string;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  const [expanded, setExpanded] = useState(false);
  const dl = downloadSrc ?? src;

  return (
    <>
      <div className={`w-full ${compact ? 'max-w-sm' : 'max-w-xl'} overflow-hidden rounded-2xl border border-line bg-panel shadow-[0_1px_2px_rgb(0_0_0/0.03)]`}>
        <div className="flex items-center gap-2.5 border-b border-line/70 px-3 py-2 text-sm">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-err/10 text-[10px] font-bold text-err">
            PDF
          </span>
          <span className="min-w-0 flex-1 truncate font-medium" title={name}>
            {name}
          </span>
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted transition hover:bg-hover hover:text-fg"
            aria-label={tc('media.expandPreviewAria', { name })}
            title={tc('media.expandPreview')}
          >
            <ExpandIcon className="size-3.5" />
          </button>
          <a
            href={src}
            target="_blank"
            rel="noreferrer"
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition hover:bg-hover hover:text-fg"
            aria-label={tc('canvas.openNewWindow')}
            title={tc('canvas.openNewWindow')}
          >
            <ExternalIcon className="size-3.5" />
          </a>
          <a
            href={dl}
            download
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition hover:bg-hover hover:text-fg"
            aria-label={tc('media.downloadName', { name })}
            title={t('download')}
          >
            <DownloadIcon className="size-3.5" />
          </a>
        </div>
        {!compact && <iframe src={src} title={name} className="h-96 w-full bg-white" />}
      </div>
      {expanded &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={name}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 backdrop-blur-sm sm:p-6"
            onClick={() => setExpanded(false)}
          >
            <div
              className="flex h-[min(88dvh,860px)] w-[min(980px,95vw)] flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <header className="flex items-center gap-2 border-b border-line px-4 py-2.5">
                <span className="rounded-md bg-err/10 px-1.5 py-0.5 text-[10px] font-bold text-err">PDF</span>
                <span className="min-w-0 flex-1 truncate text-sm font-semibold">{name}</span>
                <a href={dl} download className="btn h-8 px-3 text-xs">
                  <DownloadIcon className="size-3.5" /> {t('download')}
                </a>
                <button
                  type="button"
                  onClick={() => setExpanded(false)}
                  className="icon-btn"
                  aria-label={t('close')}
                >
                  <XIcon className="size-4" />
                </button>
              </header>
              <iframe src={src} title={name} className="min-h-0 flex-1 bg-white" />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

/** 文件是否存在（HEAD 请求）：null = 还没确认（先显示），false = 不存在（隐藏） */
function useFileExists(src: string, enabled: boolean): boolean | null {
  const [checked, setChecked] = useState<{ src: string; exists: boolean } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    fetch(src, { method: 'HEAD', credentials: 'include' })
      .then((r) => {
        if (alive && (r.ok || r.status === 403 || r.status === 404)) {
          setChecked({ src, exists: r.ok });
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [src, enabled]);
  return checked?.src === src ? checked.exists : null;
}

/** 一个媒体文件的预览：图片 / 视频 / 音频 / PDF / Markdown / 其他文件 */
export function MediaPreview({
  src,
  name,
  kind,
  downloadSrc,
  compact,
  source,
  verifyPath,
  onImageOpen,
}: {
  src: string;
  name: string;
  kind?: MediaKind;
  downloadSrc?: string;
  compact?: boolean;
  source?: { botId: string; path: string };
  verifyPath?: boolean;
  onImageOpen?: () => void;
}) {
  const tc = useMessages(chatMessages);
  const k = kind ?? kindOf(name);
  const [zoom, setZoom] = useState(false);
  const [broken, setBroken] = useState(false);
  // 聊天里的相对路径可能只是 ZIP 内的文件名，存在后再生成预览。
  const exists = useFileExists(src, !!source && (verifyPath || k === 'markdown' || k === 'text' || k === 'html' || k === 'file'));
  if (exists === false || (verifyPath && exists !== true)) return null;

  if (k === 'markdown' || k === 'text')
    return (
      <>
        <FileChip name={name} onOpen={() => setZoom(true)} note={tc(k === 'text' ? 'media.previewText' : 'media.previewMarkdown')} />
        {zoom && <MarkdownPreview name={name} src={src} downloadSrc={downloadSrc ?? src} source={source} plain={k === 'text'} onClose={() => setZoom(false)} />}
      </>
    );
  if (k === 'html')
    return (
      <>
        <FileChip name={name} onOpen={() => setZoom(true)} note={tc('media.previewHtml')} />
        {zoom && <HtmlPreview name={name} src={src} downloadSrc={downloadSrc ?? src} source={source} onClose={() => setZoom(false)} />}
      </>
    );
  if (broken) return <FileChip name={name} href={downloadSrc ?? src} note={tc('media.cannotPreview')} />;
  if (k === 'image')
    return (
      <ImageCard
        src={src}
        name={name}
        downloadSrc={downloadSrc ?? src}
        compact={compact}
        onOpen={onImageOpen}
        onError={() => setBroken(true)}
      />
    );
  if (k === 'video')
    return (
      <VideoCard
        src={src}
        name={name}
        downloadSrc={downloadSrc ?? src}
        compact={compact}
        onError={() => setBroken(true)}
      />
    );
  if (k === 'audio')
    return (
      <AudioPlayer
        src={src}
        name={name}
        downloadSrc={downloadSrc ?? src}
        compact={compact}
        onError={() => setBroken(true)}
      />
    );
  if (k === 'pdf') return <PdfCard src={src} name={name} downloadSrc={downloadSrc ?? src} compact={compact} />;
  return <FileChip name={name} href={downloadSrc ?? src} />;
}

function fileBadgeTone(ext: string): string {
  if (['PDF'].includes(ext)) return 'bg-err/12 text-err';
  if (['HTML', 'HTM'].includes(ext)) return 'bg-orange-500/12 text-orange-600 dark:text-orange-400';
  if (['JSON', 'YAML', 'YML', 'TOML', 'XML'].includes(ext)) return 'bg-sky-500/12 text-sky-600 dark:text-sky-400';
  if (['TS', 'TSX', 'JS', 'JSX', 'PY', 'SH', 'SQL', 'GO', 'RS'].includes(ext)) return 'bg-violet-500/12 text-violet-600 dark:text-violet-400';
  if (['MP3', 'WAV', 'M4A', 'OGG', 'FLAC', 'AAC', 'OPUS'].includes(ext)) return 'bg-amber-500/12 text-amber-600 dark:text-amber-400';
  if (['MP4', 'MOV', 'WEBM', 'M4V'].includes(ext)) return 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-400';
  if (['XLS', 'XLSX', 'CSV', 'TSV'].includes(ext)) return 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400';
  if (['ZIP', 'TAR', 'GZ', '7Z', 'RAR'].includes(ext)) return 'bg-purple-500/12 text-purple-600 dark:text-purple-400';
  return 'bg-accent-soft text-accent';
}

export function FileChip({
  name,
  href,
  note,
  size,
  onOpen,
}: {
  name: string;
  href?: string;
  note?: string;
  size?: number;
  onOpen?: () => void;
}) {
  const tc = useMessages(chatMessages);
  const rawExt = name.includes('.') ? name.split('.').pop()?.toUpperCase().slice(0, 4) ?? 'FILE' : 'FILE';
  const tone = fileBadgeTone(rawExt);
  const body = (
    <>
      <span className={`flex size-9 shrink-0 items-center justify-center rounded-xl text-[10px] font-bold tracking-tight ${tone}`}>
        {rawExt === 'FILE' ? <FileIcon className="size-4" /> : rawExt}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13.5px] font-medium leading-tight">{name}</span>
        <span className="mt-0.5 block truncate text-xs text-muted">
          {note ?? (size ? fmtSize(size) : href ? tc('media.clickToDownload') : '')}
        </span>
      </span>
      {href && !onOpen && (
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted/70 transition group-hover/chip:bg-hover group-hover/chip:text-fg">
          <DownloadIcon className="size-3.5" />
        </span>
      )}
    </>
  );
  const cls =
    'group/chip flex max-w-xs items-center gap-2.5 rounded-2xl border border-line bg-panel px-2.5 py-2 transition hover:border-line hover:bg-hover/70';
  if (onOpen)
    return (
      <button type="button" className={`${cls} cursor-pointer text-left`} onClick={onOpen}>
        {body}
      </button>
    );
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className={cls}>
      {body}
    </a>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/** Bot 提到的本地文件路径 → 预览 */
export function BotFile({
  path,
  compact,
  ownerId,
  verifyPath,
  onImageOpen,
}: {
  path: string;
  compact?: boolean;
  ownerId?: string;
  verifyPath?: boolean;
  onImageOpen?: () => void;
}) {
  const contextBotId = useBotId();
  const botId = ownerId ?? contextBotId;
  if (!botId) return null;
  return (
    <MediaPreview
      src={mediaUrl(botId, path)}
      downloadSrc={mediaUrl(botId, path, true)}
      name={fileName(path)}
      compact={compact}
      source={{ botId, path }}
      verifyPath={verifyPath}
      onImageOpen={onImageOpen}
    />
  );
}

export function MediaGallery({ paths, compact, inferred }: { paths: string[]; compact?: boolean; inferred?: boolean }) {
  const botId = useBotId();
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  if (!paths.length) return null;

  const imagePaths = paths.filter((p) => kindOf(p) === 'image');
  const lightboxItems: LightboxItem[] = botId
    ? imagePaths.map((p) => ({
        src: mediaUrl(botId, p),
        downloadSrc: mediaUrl(botId, p, true),
        name: fileName(p),
        kind: 'image',
      }))
    : [];

  return (
    <>
      <div className="flex flex-wrap items-start gap-2">
        {paths.map((p) => {
          const imgIdx = imagePaths.indexOf(p);
          return (
            <BotFile
              key={p}
              path={p}
              compact={compact}
              verifyPath={inferred && !p.startsWith('/')}
              onImageOpen={imgIdx >= 0 && lightboxItems.length > 1 ? () => setLightboxIdx(imgIdx) : undefined}
            />
          );
        })}
      </div>
      {lightboxIdx !== null && lightboxItems.length > 0 && (
        <Lightbox
          src={lightboxItems[lightboxIdx].src}
          items={lightboxItems}
          initialIndex={lightboxIdx}
          onClose={() => setLightboxIdx(null)}
        />
      )}
    </>
  );
}
