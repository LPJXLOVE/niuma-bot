'use client';

import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, mediaUrl, type Artifact } from '@/lib/api';
import { translate, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { PreviewConversationContext } from './markdown-preview';

type BotFileSource = { botId: string; path: string };

class FileUnavailable extends Error {
  constructor(readonly status: number) {
    super(translate(chatMessages, 'preview.fileUnavailable'));
  }
}

/** HTML 交付物常含内联 Base64 图片（如公众号排版导出），放宽到 30 MB */
const MAX_PREVIEW_BYTES = 30 * 1024 * 1024;

async function readHtml(src: string, signal: AbortSignal) {
  const response = await fetch(src, { credentials: 'include', signal });
  if (!response.ok || !response.body) throw new FileUnavailable(response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_PREVIEW_BYTES) {
        await reader.cancel();
        throw new Error(translate(chatMessages, 'preview.htmlTooLarge'));
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/** 将 HTML 里的相对资源路径（如 ./cover.png、images/a.jpg）解析到当前 Bot 文件接口 */
function resolveAssetUrl(raw: string, source?: BotFileSource): string {
  const trimmed = raw.trim();
  if (!trimmed || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(trimmed)) return raw;
  if (!source) return raw;
  try {
    const root = 'https://document.invalid/';
    const base = new URL(source.path.split('/').map(encodeURIComponent).join('/').replace(/^\//, ''), root);
    const resolved = new URL(trimmed, base);
    if (resolved.origin !== base.origin) return raw;
    const relative = !source.path.startsWith('/') && !trimmed.startsWith('/');
    const abs = mediaUrl(source.botId, decodeURIComponent(relative ? resolved.pathname.slice(1) : resolved.pathname));
    return abs.startsWith('/') && typeof window !== 'undefined' ? `${window.location.origin}${abs}` : abs;
  } catch {
    return raw;
  }
}

function rewriteRelativeAssets(html: string, source?: BotFileSource): string {
  if (!source) return html;
  return html.replace(
    /(\b(?:src|poster)\s*=\s*)(["'])([^"']+)\2/gi,
    (_m, prefix: string, quote: string, val: string) => `${prefix}${quote}${resolveAssetUrl(val, source)}${quote}`,
  );
}

/** HTML 交付物全屏预览弹窗：与 MarkdownPreview 保持一致的交互（全屏 dialog、返回按钮、下载、跨 Bot 兜底、2MB 限流），支持预览/源码与宽屏/手机视口切换 */
export function HtmlPreview({
  name,
  src,
  downloadSrc,
  downloadLabel,
  backLabel,
  source,
  onClose,
}: {
  name: string;
  src: string;
  downloadSrc: string;
  downloadLabel?: string;
  backLabel?: string;
  source?: BotFileSource;
  onClose: () => void;
}) {
  const tc = useMessages(chatMessages);
  const resolvedDownloadLabel = downloadLabel ?? tc('preview.downloadFile');
  const resolvedBackLabel = backLabel ?? tc('preview.backToChat');
  const dialog = useRef<HTMLDialogElement>(null);
  const conversationId = useContext(PreviewConversationContext);
  const botId = source?.botId;
  const path = source?.path;
  const [result, setResult] = useState<{ text: string; resolved?: BotFileSource } | { error: string } | null>(null);
  const [view, setView] = useState<'preview' | 'source'>('preview');
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    const read = async () => {
      try {
        return { text: await readHtml(src, abort.signal) };
      } catch (error) {
        if (
          abort.signal.aborted ||
          !conversationId ||
          !path?.startsWith('/') ||
          !(error instanceof FileUnavailable) ||
          ![403, 404].includes(error.status)
        ) {
          throw error;
        }
        // 原对话可能引用队友的绝对路径，用资料库里对应的 Bot 重新打开。
        const entries = await api<Artifact[]>(`/api/conversations/${conversationId}/artifacts`);
        const matches = entries.filter((entry) => entry.kind === 'file' && entry.path === path && entry.botId && entry.botId !== botId);
        const owner = matches.length === 1 ? matches[0].botId : null;
        if (!owner) throw error;
        const text = await readHtml(mediaUrl(owner, path), abort.signal);
        return { text, resolved: { botId: owner, path } };
      }
    };
    read().then(
      (content) => { if (!abort.signal.aborted) setResult(content); },
      (error) => { if (!abort.signal.aborted) setResult({ error: error instanceof Error ? error.message : tc('preview.loadFailed') }); },
    );
    return () => abort.abort();
  }, [src, conversationId, botId, path]);

  const resolved = result && 'resolved' in result ? result.resolved : undefined;
  const renderedHtml = result && 'text' in result ? rewriteRelativeAssets(result.text, resolved ?? source) : '';

  return createPortal(
    <dialog
      ref={dialog}
      aria-label={name}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-bg text-fg backdrop:bg-black/75"
    >
      <div className="flex h-full flex-col">
        <header className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-4 py-3 sm:gap-3">
          <button type="button" className="btn shrink-0" onClick={onClose}>{resolvedBackLabel}</button>
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{name}</h2>
          <div className="inline-flex shrink-0 rounded-full border border-line bg-bg p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setView('preview')}
              className={`rounded-full px-2.5 py-0.5 transition ${view === 'preview' ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
            >
              {tc('preview.tabPreview')}
            </button>
            <button
              type="button"
              onClick={() => setView('source')}
              className={`rounded-full px-2.5 py-0.5 transition ${view === 'source' ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
            >
              {tc('preview.tabSource')}
            </button>
          </div>
          {view === 'preview' && (
            <div className="hidden shrink-0 rounded-full border border-line bg-bg p-0.5 text-xs sm:inline-flex">
              <button
                type="button"
                onClick={() => setViewport('desktop')}
                className={`rounded-full px-2.5 py-0.5 transition ${viewport === 'desktop' ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
              >
                {tc('preview.viewportDesktop')}
              </button>
              <button
                type="button"
                onClick={() => setViewport('mobile')}
                className={`rounded-full px-2.5 py-0.5 transition ${viewport === 'mobile' ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
              >
                {tc('preview.viewportMobile')}
              </button>
            </div>
          )}
          <a
            className="btn shrink-0"
            href={resolved ? mediaUrl(resolved.botId, resolved.path, true) : downloadSrc}
            download={name}
          >
            {resolvedDownloadLabel}
          </a>
        </header>

        <div className="flex min-h-0 flex-1 justify-center overflow-auto bg-bg">
          {!result ? (
            <p role="status" className="px-4 py-6 text-sm text-muted">{tc('preview.loadingFile')}</p>
          ) : 'error' in result ? (
            <p role="alert" className="px-4 py-6 text-sm text-err">{result.error}</p>
          ) : !result.text.trim() ? (
            <p className="px-4 py-6 text-sm text-muted">{tc('preview.emptyFile')}</p>
          ) : view === 'source' ? (
            <div className="w-full max-w-4xl px-4 py-6 sm:px-8">
              <pre className="overflow-auto whitespace-pre-wrap rounded-2xl border border-line bg-panel p-4 font-mono text-xs leading-relaxed text-fg">
                {result.text}
              </pre>
            </div>
          ) : (
            <div
              className={`flex h-full transition-all ${
                viewport === 'mobile'
                  ? 'my-4 h-[calc(100%-32px)] w-[390px] max-w-full overflow-hidden rounded-2xl border border-line shadow-soft'
                  : 'w-full'
              }`}
            >
              <iframe
                title={name}
                srcDoc={renderedHtml}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                className="h-full w-full border-0 bg-white"
              />
            </div>
          )}
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

/** 行内 HTML 文件链接：与 MarkdownFileLink 保持一致的点击预览体验 */
export function HtmlFileLink({ botId, path, children }: BotFileSource & { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  let filePath = path;
  try { filePath = decodeURIComponent(path); } catch { /* 文件名里的百分号按原样处理 */ }
  const name = filePath.split('/').pop() || filePath;
  return (
    <>
      <button type="button" className="inline cursor-pointer text-left text-accent hover:underline" onClick={() => setOpen(true)}>
        {children}
      </button>
      {open && (
        <HtmlPreview
          name={name}
          src={mediaUrl(botId, filePath)}
          downloadSrc={mediaUrl(botId, filePath, true)}
          source={{ botId, path: filePath }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
