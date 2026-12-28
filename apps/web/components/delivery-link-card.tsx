'use client';

export interface DeliveryLinkItem {
  id?: string;
  title?: string;
  url: string;
  description?: string;
}

interface PlatformMeta {
  label: string;
  badgeClass: string;
  iconClass: string;
}

function detectPlatform(url: string): { host: string; displayPath: string; platform: PlatformMeta } {
  let host = '';
  let displayPath = url;
  try {
    const u = new URL(url);
    host = u.hostname.replace(/^www\./, '').toLowerCase();
    const cleanPath = (u.pathname === '/' ? '' : u.pathname).replace(/\/$/, '');
    displayPath = `${host}${cleanPath}`.slice(0, 64);
  } catch {
    // keep raw url
  }

  if (host.includes('bilibili.com') || host === 'b23.tv') {
    return { host, displayPath, platform: { label: 'B站', badgeClass: 'bg-sky-500/10 text-sky-600 dark:text-sky-400', iconClass: 'bg-sky-500/10 text-sky-600 dark:text-sky-400' } };
  }
  if (host.includes('douyin.com') || host.includes('iesdouyin.com')) {
    return { host, displayPath, platform: { label: '抖音', badgeClass: 'bg-zinc-900/10 text-fg dark:bg-white/10', iconClass: 'bg-zinc-900/10 text-fg dark:bg-white/10' } };
  }
  if (host.includes('xiaohongshu.com') || host === 'xhslink.com') {
    return { host, displayPath, platform: { label: '小红书', badgeClass: 'bg-rose-500/10 text-rose-600 dark:text-rose-400', iconClass: 'bg-rose-500/10 text-rose-600 dark:text-rose-400' } };
  }
  if (host.includes('weixin.qq.com') || host.includes('wechat.com')) {
    return { host, displayPath, platform: { label: '微信', badgeClass: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400', iconClass: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' } };
  }
  if (host.includes('github.com')) {
    return { host, displayPath, platform: { label: 'GitHub', badgeClass: 'bg-zinc-500/12 text-fg', iconClass: 'bg-zinc-500/12 text-fg' } };
  }
  if (host.includes('feishu.cn') || host.includes('larksuite.com')) {
    return { host, displayPath, platform: { label: '飞书', badgeClass: 'bg-blue-500/10 text-blue-600 dark:text-blue-400', iconClass: 'bg-blue-500/10 text-blue-600 dark:text-blue-400' } };
  }
  if (host.includes('notion.so') || host.includes('notion.site')) {
    return { host, displayPath, platform: { label: 'Notion', badgeClass: 'bg-zinc-500/12 text-fg', iconClass: 'bg-zinc-500/12 text-fg' } };
  }
  return { host, displayPath, platform: { label: host || '外链', badgeClass: 'bg-accent-soft text-accent', iconClass: 'bg-accent-soft text-accent' } };
}

export function DeliveryLinkCard({ link }: { link: DeliveryLinkItem }) {
  const { displayPath, platform } = detectPlatform(link.url);
  return (
    <a
      href={link.url}
      target="_blank"
      rel="noopener noreferrer"
      title={link.url}
      className="group flex min-w-0 items-start gap-2.5 rounded-xl border border-line/80 bg-panel/90 px-3 py-2.5 text-left shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition duration-150 hover:border-accent/45 hover:bg-hover/40"
    >
      <span className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg ${platform.iconClass}`}>
        <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </svg>
      </span>
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex items-center justify-between gap-2">
          <span className="truncate text-[13px] font-medium leading-snug text-fg group-hover:text-accent">
            {link.title || displayPath}
          </span>
          <svg
            className="size-3.5 shrink-0 text-muted/70 transition duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-accent"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M7 17 17 7" />
            <path d="M7 7h10v10" />
          </svg>
        </span>
        {link.description && (
          <span className="block truncate text-[11px] leading-normal text-muted">
            {link.description}
          </span>
        )}
        <span className="flex items-center gap-1.5 text-[11px] text-muted/85">
          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium leading-none ${platform.badgeClass}`}>
            {platform.label}
          </span>
          <span className="truncate font-mono text-[10.5px] opacity-80">{displayPath}</span>
        </span>
      </span>
    </a>
  );
}

export function DeliveryLinksGrid({ links }: { links: DeliveryLinkItem[] }) {
  if (!links.length) return null;
  return (
    <div className={links.length === 1 ? 'max-w-[440px]' : 'grid grid-cols-1 gap-2 sm:grid-cols-2'}>
      {links.map((link) => (
        <DeliveryLinkCard key={link.url} link={link} />
      ))}
    </div>
  );
}
