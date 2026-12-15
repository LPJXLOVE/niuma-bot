'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';

const SETTINGS_TABS = [
  { href: '/models', labelKey: 'settings.models' },
  { href: '/connectors', labelKey: 'settings.connectors' },
  { href: '/mobile', labelKey: 'settings.mobile' },
  { href: '/vault', labelKey: 'settings.vault' },
  { href: '/usage', labelKey: 'settings.usage' },
  { href: '/team', labelKey: 'settings.team' },
  { href: '/market', labelKey: 'settings.market' },
  { href: '/audit', labelKey: 'settings.audit', adminOnly: true },
  { href: '/account', labelKey: 'settings.account' },
] as const;

export function isSettingsPath(path: string): boolean {
  return SETTINGS_TABS.some((t) => path.startsWith(t.href));
}

/** 统一设置中心顶部导航条：仅在设置类路由下自动显示，让 7 个配置页形成一体体验 */
export function SettingsNav({ isAdmin }: { isAdmin: boolean }) {
  const path = usePathname();
  const t = useMessages(shellMessages);
  if (!isSettingsPath(path)) return null;

  return (
    <nav
      aria-label={t('settings.navLabel')}
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-panel/80 px-4 py-2 backdrop-blur-xs"
    >
      <span className="mr-1.5 shrink-0 text-[11px] font-medium text-muted">{t('settings.title')}</span>
      {SETTINGS_TABS.filter((tab) => !('adminOnly' in tab && tab.adminOnly) || isAdmin).map((tab) => {
        const active = path.startsWith(tab.href);
        return (
          <div key={tab.href} className="flex shrink-0 items-center gap-1">
            {tab.href === '/usage' && <span className="mx-1 h-3.5 w-px bg-line" aria-hidden="true" />}
            <Link
              href={tab.href}
              aria-current={active ? 'page' : undefined}
              className={`shrink-0 rounded-full px-3 py-1 text-xs transition ${
                active ? 'bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-hover hover:text-fg'
              }`}
            >
              {t(tab.labelKey)}
            </Link>
          </div>
        );
      })}
    </nav>
  );
}
