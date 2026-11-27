'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';

/** 资产库双视图切换：成果视图 ↔ 云电脑文件 */
export function AssetTabs() {
  const path = usePathname();
  const t = useMessages(shellMessages);
  const isFiles = path.startsWith('/files');
  return (
    <div role="tablist" aria-label={t('assets.viewLabel')} className="inline-flex items-center rounded-full border border-line bg-bg p-0.5 text-xs">
      <Link
        href="/results"
        role="tab"
        aria-selected={!isFiles}
        className={`rounded-full px-3 py-1 transition ${!isFiles ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
      >
        {t('assets.resultsView')}
      </Link>
      <Link
        href="/files"
        role="tab"
        aria-selected={isFiles}
        className={`rounded-full px-3 py-1 transition ${isFiles ? 'bg-panel font-medium text-fg shadow-xs' : 'text-muted hover:text-fg'}`}
      >
        {t('assets.cloudFiles')}
      </Link>
    </div>
  );
}
