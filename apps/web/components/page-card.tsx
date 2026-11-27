'use client';
import Link from 'next/link';
import { pageViewUrl } from '@/lib/api';
import { useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { ExternalIcon } from './icons';

/** 网页报告的预览卡片：缩小显示首屏，点击打开完整页面 */
export function PageCard({ id, title, version }: { id: string; title: string; version?: number }) {
  const tc = useMessages(chatMessages);
  return (
    <Link href={`/pages/${id}`} className="group block w-full max-w-md overflow-hidden rounded-2xl border border-line bg-panel transition hover:shadow-soft">
      <div className="relative h-44 overflow-hidden border-b border-line bg-white">
        {/* 沙箱：不同源、不能访问 Niuma Bot */}
        <iframe
          src={pageViewUrl(id)}
          sandbox="allow-scripts"
          title={title}
          loading="lazy"
          tabIndex={-1}
          className="pointer-events-none absolute top-0 left-0 h-[352px] w-[200%] origin-top-left scale-50 border-0"
        />
      </div>
      <div className="flex items-center gap-2 px-3 py-2.5">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-sm">📄</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{title}</span>
          <span className="block text-[11px] text-muted">{tc('pageCard.webReport')}{version && version > 1 ? tc('canvas.chipVersion', { v: version }) : ''}</span>
        </span>
        <ExternalIcon className="size-4 text-muted transition group-hover:text-accent" />
      </div>
    </Link>
  );
}
