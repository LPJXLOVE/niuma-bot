'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, mediaUrl, type Artifact } from '@/lib/api';
import { translate, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';

type BotFileSource = { botId: string; path: string };
export const PreviewConversationContext = createContext<string | null>(null);

class FileUnavailable extends Error {
  constructor(readonly status: number) {
    super(translate(chatMessages, 'preview.fileUnavailable'));
  }
}
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

async function readMarkdown(src: string, signal: AbortSignal) {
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
        throw new Error(translate(chatMessages, 'preview.mdTooLarge'));
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/** 文档内的相对路径以当前文件所在目录为基准，继续走 Bot 文件接口。 */
function documentUrl(url: string, source?: BotFileSource) {
  const safe = defaultUrlTransform(url);
  if (!safe || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(safe)) return safe;
  if (!source) return '';
  try {
    const root = 'https://document.invalid/';
    const base = new URL(source.path.split('/').map(encodeURIComponent).join('/').replace(/^\//, ''), root);
    const resolved = new URL(safe, base);
    if (resolved.origin !== base.origin) return '';
    const relative = !source.path.startsWith('/') && !safe.startsWith('/');
    return mediaUrl(source.botId, decodeURIComponent(relative ? resolved.pathname.slice(1) : resolved.pathname));
  } catch {
    return '';
  }
}

export function formatPreviewText(name: string, raw: string): string {
  if (/\.json$/i.test(name)) {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function MarkdownPreview({ name, src, downloadSrc, downloadLabel, backLabel, source, plain, onClose }: {
  name: string; src: string; downloadSrc: string; downloadLabel?: string; backLabel?: string; source?: BotFileSource; plain?: boolean; onClose: () => void;
}) {
  const isPlain = plain ?? !/\.(?:md|markdown)$/i.test(name);
  const tc = useMessages(chatMessages);
  const resolvedDownloadLabel = downloadLabel ?? tc('preview.downloadFile');
  const resolvedBackLabel = backLabel ?? tc('preview.backToChat');
  const dialog = useRef<HTMLDialogElement>(null);
  const conversationId = useContext(PreviewConversationContext);
  const botId = source?.botId;
  const path = source?.path;
  const [result, setResult] = useState<{ text: string; resolved?: BotFileSource } | { error: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    const read = async () => {
      try {
        return { text: await readMarkdown(src, abort.signal) };
      } catch (error) {
        if (abort.signal.aborted || !conversationId || !path?.startsWith('/') ||
          !(error instanceof FileUnavailable) || ![403, 404].includes(error.status)) throw error;
        // 原对话可能引用队友的绝对路径，用资料库里对应的 Bot 重新打开。
        const entries = await api<Artifact[]>(`/api/conversations/${conversationId}/artifacts`);
        const matches = entries.filter((entry) => entry.kind === 'file' && entry.path === path && entry.botId && entry.botId !== botId);
        const owner = matches.length === 1 ? matches[0].botId : null;
        if (!owner) throw error;
        const text = await readMarkdown(mediaUrl(owner, path), abort.signal);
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
  const displayText = result && 'text' in result ? (isPlain ? formatPreviewText(name, result.text) : result.text) : '';

  return createPortal(
    <dialog ref={dialog} aria-label={name} onCancel={(event) => { event.preventDefault(); onClose(); }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-bg text-fg backdrop:bg-black/75">
      <div className="flex h-full flex-col">
        <header className="flex items-center gap-3 border-b border-line bg-panel px-4 py-3">
          <button type="button" className="btn shrink-0" onClick={onClose}>{resolvedBackLabel}</button>
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{name}</h2>
          {displayText && (
            <button
              type="button"
              className="btn shrink-0"
              onClick={() => {
                navigator.clipboard?.writeText(displayText).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }).catch(() => {});
              }}
            >
              {copied ? '已复制' : '复制'}
            </button>
          )}
          <a className="btn shrink-0" href={resolved ? mediaUrl(resolved.botId, resolved.path, true) : downloadSrc} download={name}>{resolvedDownloadLabel}</a>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-4 py-6 sm:px-8 sm:py-9">
          <article className="mx-auto max-w-4xl">
            {!result ? <p role="status" className="text-sm text-muted">{tc('preview.loadingFile')}</p> :
              'error' in result ? <p role="alert" className="text-sm text-err">{result.error}</p> :
              !result.text.trim() ? <p className="text-sm text-muted">{tc('preview.emptyFile')}</p> :
              isPlain ? (
                <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-xl border border-line bg-panel p-4 font-mono text-[13px] leading-relaxed text-fg">{displayText}</pre>
              ) : (
                <div className="prose-chat [&_h1]:text-2xl [&_h2]:text-xl [&_h3]:text-lg [&_img]:max-w-full [&_table]:max-w-full">
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    urlTransform={(url) => documentUrl(url, resolved ?? source)}
                    components={{
                      a: ({ href, children }) => <a href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noreferrer">{children}</a>,
                      table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
                    }}
                  >{result.text}</ReactMarkdown>
                </div>
              )}
          </article>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

export function MarkdownFileLink({ botId, path, children }: BotFileSource & { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  let filePath = path;
  try { filePath = decodeURIComponent(path); } catch { /* 文件名里的百分号按原样处理 */ }
  const name = filePath.split('/').pop() || filePath;
  return (
    <>
      <button type="button" className="inline cursor-pointer text-left text-accent hover:underline" onClick={() => setOpen(true)}>{children}</button>
      {open && <MarkdownPreview name={name} src={mediaUrl(botId, filePath)} downloadSrc={mediaUrl(botId, filePath, true)}
        source={{ botId, path: filePath }} onClose={() => setOpen(false)} />}
    </>
  );
}
