'use client';
import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isLocalRef, kindOf, mediaUrl } from '@/lib/api';
import { BotFile, MediaPreview, useBotId } from './media';
import { HtmlFileLink } from './html-preview';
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

type HastNode = { tagName?: string; properties?: { href?: unknown; src?: unknown }; children?: HastNode[] };

/** 段落里包含图片或本地媒体预览卡片时，用 <div> 代替 <p> 避免 <div> 嵌套在 <p> 引发 HTML/hydration 报错 */
function hasBlockMedia(node: HastNode | undefined, botId: string | null, deliveredPaths?: ReadonlyMap<string, string>): boolean {
  if (!node?.children) return false;
  for (const child of node.children) {
    if (child.tagName === 'img') {
      const raw = typeof child.properties?.src === 'string' ? child.properties.src : '';
      const s = raw && isLocalRef(raw) ? decodeRef(raw) : raw;
      if (s && !(botId && deliveredPaths?.get(s) && isLocalRef(s))) return true;
    }
    if (child.tagName === 'a' && botId) {
      const raw = typeof child.properties?.href === 'string' ? child.properties.href : '';
      const h = raw && isLocalRef(raw) ? decodeRef(raw) : raw;
      if (h && isLocalRef(h)) {
        const k = kindOf(h);
        if (k !== 'file' && k !== 'markdown' && k !== 'html' && !deliveredPaths?.get(h) && !(deliveredPaths && deliveredPaths.size > 0)) {
          return true;
        }
      }
    }
    if (hasBlockMedia(child, botId, deliveredPaths)) return true;
  }
  return false;
}

/** 把回复里的 <remember>...</remember> 拆成「正文 + 已记住卡片」片段；流式输出中隐藏尚未闭合的 <remember>... */
function splitRememberBlocks(raw: string, streaming?: boolean): { kind: 'md' | 'remember'; content: string }[] {
  const input = streaming ? raw.replace(/<remember>[\s\S]*$/, '') : raw;
  const out: { kind: 'md' | 'remember'; content: string }[] = [];
  const re = /<remember>([\s\S]*?)<\/remember>/g;
  let last = 0;
  for (const m of input.matchAll(re)) {
    const idx = m.index ?? 0;
    const before = input.slice(last, idx).trim();
    if (before) out.push({ kind: 'md', content: before });
    const mem = m[1].trim();
    if (mem) out.push({ kind: 'remember', content: mem });
    last = idx + m[0].length;
  }
  const rest = input.slice(last).trim();
  if (rest) out.push({ kind: 'md', content: rest });
  return out.length ? out : [{ kind: 'md', content: input }];
}

/** Markdown 渲染：本地路径的图片/链接会换成 Bot 文件的地址并直接预览；<remember> 渲染为「已记住」卡片 */
export function Markdown({ text, deliveredPaths, streaming }: { text: string; deliveredPaths?: ReadonlyMap<string, string>; streaming?: boolean }) {
  const botId = useBotId();
  const blocks = text.includes('<remember>') ? splitRememberBlocks(text, streaming) : [{ kind: 'md' as const, content: text }];
  const renderMd = (md: string, key?: number) => (
    <ReactMarkdown
      key={key}
      remarkPlugins={[remarkGfm]}
      urlTransform={(url) => url}
      components={{
        p: ({ node, children }) =>
          hasBlockMedia(node as HastNode | undefined, botId, deliveredPaths)
            ? <div className="my-[0.45em]">{children}</div>
            : <p>{children}</p>,
        table: ({ children }) => <div className="max-w-full overflow-x-auto"><table>{children}</table></div>,
        img: ({ src, alt }) => {
          const s = typeof src === 'string' && isLocalRef(src) ? decodeRef(src) : typeof src === 'string' ? src : '';
          if (!s) return null;
          const delivered = deliveredPaths?.get(s);
          if (botId && delivered && isLocalRef(s)) return <a href={mediaUrl(botId, delivered)} target="_blank" rel="noreferrer">{alt || s.split('/').pop()}</a>;
          if (isLocalRef(s) && botId) return <div className="my-1.5"><BotFile path={s} /></div>;
          return <div className="my-1.5"><MediaPreview src={s} name={alt || s} kind="image" /></div>;
        },
        a: ({ href, children }) => {
          const h = href && isLocalRef(href) ? decodeRef(href) : href ?? '';
          // 站内页面（简报里的「去处理」「查看」）
          if (/^\/(b|g|pages|results|audit|usage)(\/|\?|$)/.test(h)) return <Link href={h}>{children}</Link>;
          if (h && isLocalRef(h) && botId) {
            const k = kindOf(h);
            const delivered = deliveredPaths?.get(h);
            if (k === 'markdown' || k === 'text') return <MarkdownFileLink botId={botId} path={delivered ?? h}>{children}</MarkdownFileLink>;
            if (k === 'html') return <HtmlFileLink botId={botId} path={delivered ?? h}>{children}</HtmlFileLink>;
            // 本轮已有专门的「交付物」区域时，正文里的本地文件链接保持轻量链接，不再在行内展开大预览块
            if (k !== 'file' && !delivered && !(deliveredPaths && deliveredPaths.size > 0))
              return (
                <div className="my-1.5">
                  <a href={mediaUrl(botId, h, true)} target="_blank" rel="noreferrer" className="mb-1 inline-block font-medium">{children}</a>
                  <BotFile path={h} />
                </div>
              );
            return <a href={mediaUrl(botId, delivered ?? h, true)} target="_blank" rel="noreferrer">{children}</a>;
          }
          return <a href={h} target="_blank" rel="noreferrer">{children}</a>;
        },
      }}
    >
      {md}
    </ReactMarkdown>
  );
  return (
    <div className={streaming ? 'prose-chat is-streaming' : 'prose-chat'}>
      {blocks.map((block, i) =>
        block.kind === 'remember' ? (
          <div key={i} className="my-2 flex items-start gap-2 rounded-xl border border-accent/20 bg-accent-soft/40 px-3 py-2 text-xs text-fg not-prose">
            <span className="mt-0.5 shrink-0 rounded-md bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">已记住</span>
            <span className="leading-relaxed">{block.content}</span>
          </div>
        ) : (
          renderMd(block.content, i)
        ),
      )}
    </div>
  );
}
