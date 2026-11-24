'use client';
import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isLocalRef, kindOf, mediaUrl } from '@/lib/api';
import { BotFile, MediaPreview, useBotId } from './media';
import { MarkdownFileLink } from './markdown-preview';

/** Markdown 解析器会把链接里的中文等字符转成 %XX，这里还原成原始路径；兼容 file:///… 本地链接（Antigravity CLI 常用） */
const decodeRef = (ref: string) => {
  let s = ref;
  try { s = decodeURI(s); } catch {}
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/(?:localhost)?/i, '').replace(/#.*$/, '');
    if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
  }
  return s;
};

/** Markdown 渲染：本地路径的图片/链接会换成 Bot 文件的地址并直接预览 */
export function Markdown({ text, deliveredPaths, streaming }: { text: string; deliveredPaths?: ReadonlyMap<string, string>; streaming?: boolean }) {
  const botId = useBotId();
  return (
    <div className={streaming ? 'prose-chat is-streaming' : 'prose-chat'}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => url}
        components={{
          table: ({ children }) => <div className="max-w-full overflow-x-auto"><table>{children}</table></div>,
          img: ({ src, alt }) => {
            const s = typeof src === 'string' && isLocalRef(src) ? decodeRef(src) : typeof src === 'string' ? src : '';
            if (!s) return null;
            const delivered = deliveredPaths?.get(s);
            if (botId && delivered && isLocalRef(s)) return <a href={mediaUrl(botId, delivered)} target="_blank" rel="noreferrer">{alt || s.split('/').pop()}</a>;
            if (isLocalRef(s) && botId) return <span className="my-1 block"><BotFile path={s} /></span>;
            return <span className="my-1 block"><MediaPreview src={s} name={alt || s} kind="image" /></span>;
          },
          a: ({ href, children }) => {
            const h = href && isLocalRef(href) ? decodeRef(href) : href ?? '';
            // 站内页面（简报里的「去处理」「查看」）
            if (/^\/(b|g|pages|results|audit|usage)(\/|\?|$)/.test(h)) return <Link href={h}>{children}</Link>;
            if (h && isLocalRef(h) && botId) {
              const k = kindOf(h);
              const delivered = deliveredPaths?.get(h);
              if (k === 'markdown') return <MarkdownFileLink botId={botId} path={delivered ?? h}>{children}</MarkdownFileLink>;
              // 本轮已有专门的「交付物」区域时，正文里的本地文件链接保持轻量链接，不再在行内展开大预览块
              if (k !== 'file' && !delivered && !(deliveredPaths && deliveredPaths.size > 0))
                return (
                  <span className="my-1 block">
                    <a href={mediaUrl(botId, h, true)} target="_blank" rel="noreferrer" className="mb-1 inline-block font-medium">{children}</a>
                    <BotFile path={h} />
                  </span>
                );
              return <a href={mediaUrl(botId, delivered ?? h, true)} target="_blank" rel="noreferrer">{children}</a>;
            }
            return <a href={h} target="_blank" rel="noreferrer">{children}</a>;
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
