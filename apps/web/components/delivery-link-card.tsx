'use client';

export interface DeliveryLinkItem {
  id?: string;
  title?: string;
  url: string;
  description?: string;
}

function siteLabel(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    if (host.includes('bilibili.com') || host === 'b23.tv') return 'B站';
    if (host.includes('douyin.com') || host.includes('iesdouyin.com')) return '抖音';
    if (host.includes('xiaohongshu.com') || host === 'xhslink.com') return '小红书';
    if (host.includes('weixin.qq.com') || host.includes('wechat.com')) return '微信';
    if (host.includes('github.com')) return 'GitHub';
    if (host.includes('feishu.cn') || host.includes('larksuite.com')) return '飞书';
    if (host.includes('notion.so') || host.includes('notion.site')) return 'Notion';
    return host;
  } catch {
    return '';
  }
}

export function DeliveryLinkCard({ link }: { link: DeliveryLinkItem }) {
  const site = siteLabel(link.url);
  const tooltip = [link.description, link.url].filter(Boolean).join('\n');
  return (
    <a
      href={link.url}
      target="_blank"
      rel="noopener noreferrer"
      title={tooltip}
      className="group inline-flex max-w-full items-center gap-2 rounded-xl border border-line/80 bg-panel px-3 py-1.5 text-xs transition hover:border-accent/45 hover:bg-hover/40"
    >
      <svg className="size-3.5 shrink-0 text-muted transition group-hover:text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
      </svg>
      <span className="truncate font-medium text-fg group-hover:text-accent">{link.title || site || link.url}</span>
      {site && link.title && <span className="shrink-0 text-[11px] text-muted">{site}</span>}
      <svg className="size-3 shrink-0 text-muted/60 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M7 17 17 7" />
        <path d="M7 7h10v10" />
      </svg>
    </a>
  );
}

export function DeliveryLinksGrid({ links }: { links: DeliveryLinkItem[] }) {
  if (!links.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {links.map((link) => (
        <DeliveryLinkCard key={link.url} link={link} />
      ))}
    </div>
  );
}
