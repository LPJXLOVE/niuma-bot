'use client';
import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isLocalRef, kindOf, mediaUrl } from '@/lib/api';
import { BotFile, MediaPreview, useBotId } from './media';
import { MarkdownFileLink } from './markdown-preview';

/** Markdown 渲染：本地路径的图片/链接会换成 Bot 文件的地址并直接预览 */
export function Markdown({ text }: { text: string }) {
  const botId = useBotId();
  return (
    <div className="prose-chat">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => url}
        components={{
          img: ({ src, alt }) => {
            const s = typeof src === 'string' ? src : '';
            if (!s) return null;
            if (isLocalRef(s) && botId) return <span className="my-1 block"><BotFile path={s} /></span>;
            return <span className="my-1 block"><MediaPreview src={s} name={alt || s} kind="image" /></span>;
          },
          a: ({ href, children }) => {
            const h = href ?? '';
            // 站内页面（简报里的「去处理」「查看」）
            if (/^\/(b|g|pages|results|audit|usage)(\/|\?|$)/.test(h)) return <Link href={h}>{children}</Link>;
            if (h && isLocalRef(h) && botId) {
              const k = kindOf(h);
              if (k === 'markdown') return <MarkdownFileLink botId={botId} path={h}>{children}</MarkdownFileLink>;
              if (k !== 'file')
                return (
                  <span className="my-1 block">
                    <a href={mediaUrl(botId, h, true)} target="_blank" rel="noreferrer" className="mb-1 inline-block font-medium">{children}</a>
                    <BotFile path={h} />
                  </span>
                );
              return <a href={mediaUrl(botId, h, true)} target="_blank" rel="noreferrer">{children}</a>;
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
