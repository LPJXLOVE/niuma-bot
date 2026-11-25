'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const SETTINGS_TABS = [
  { href: '/models', label: '模型与服务' },
  { href: '/connectors', label: '连接器' },
  { href: '/vault', label: '凭据保险箱' },
  { href: '/usage', label: '用量统计' },
  { href: '/team', label: '团队设置' },
  { href: '/audit', label: '审计日志', adminOnly: true },
  { href: '/account', label: '账号设置' },
] as const;

export function isSettingsPath(path: string): boolean {
  return SETTINGS_TABS.some((t) => path.startsWith(t.href));
}

/** 统一设置中心顶部导航条：仅在设置类路由下自动显示，让 7 个配置页形成一体体验 */
export function SettingsNav({ isAdmin }: { isAdmin: boolean }) {
  const path = usePathname();
  if (!isSettingsPath(path)) return null;

  return (
    <nav
      aria-label="设置中心导航"
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-panel/80 px-4 py-2 backdrop-blur-xs"
    >
      <span className="mr-1.5 shrink-0 text-[11px] font-medium text-muted">设置中心</span>
      {SETTINGS_TABS.filter((t) => !('adminOnly' in t && t.adminOnly) || isAdmin).map((t) => {
        const active = path.startsWith(t.href);
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={active ? 'page' : undefined}
            className={`shrink-0 rounded-full px-3 py-1 text-xs transition ${
              active ? 'bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-hover hover:text-fg'
            }`}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
