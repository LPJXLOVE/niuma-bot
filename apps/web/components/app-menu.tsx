'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, teamRoleLabel, type AuthState, type SessionUser } from '@/lib/api';
import { useBranding } from '@/lib/branding';
import { useI18n, useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { ChartIcon, ChevronDownIcon, ChipIcon, CommandIcon, GridIcon, ListIcon, LogoutIcon, MonitorIcon, MoreIcon, UserIcon, UsersIcon } from './icons';

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || '';

type ShellKey = keyof typeof shellMessages & string;
interface Item { href: string; labelKey: ShellKey; icon: ReactNode; match?: string[]; adminOnly?: boolean }
const GROUPS: { titleKey: ShellKey; items: Item[] }[] = [
  { titleKey: 'menu.space', items: [
    { href: '/inbox', labelKey: 'menu.inbox', icon: <ListIcon className="size-4" /> },
    { href: '/results', labelKey: 'menu.assets', icon: <GridIcon className="size-4" />, match: ['/results', '/pages', '/files'] },
  ] },
  { titleKey: 'menu.settingsCenter', items: [
    { href: '/models', labelKey: 'menu.modelsAndCaps', icon: <ChipIcon className="size-4" />, match: ['/models', '/connectors', '/vault'] },
    { href: '/mobile', labelKey: 'settings.mobile', icon: <MonitorIcon className="size-4" /> },
    { href: '/usage', labelKey: 'menu.usage', icon: <ChartIcon className="size-4" /> },
    { href: '/team', labelKey: 'menu.teamAndSecurity', icon: <UsersIcon className="size-4" />, match: ['/team', '/audit'] },
  ] },
];

/** 侧栏左下角：账号入口，点开是分组的功能菜单（向上弹出） */
export function AppMenu({ me, auth, mobile = false }: { me: SessionUser; auth: AuthState; mobile?: boolean }) {
  const path = usePathname();
  const { locale } = useI18n();
  const t = useMessages(shellMessages);
  const { branding } = useBranding();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const isAdmin = me.teamRole === 'owner' || me.teamRole === 'admin';
  // 换页面时收起；Esc 收起
  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onDown = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
    };
  }, [open]);
  const active = (it: Item) => (it.match ?? [it.href]).some((m) => path.startsWith(m));
  const visible = (it: Item) => (!it.adminOnly || isAdmin) && (!mobile || (it.href !== '/inbox' && it.href !== '/results'));
  const inMenu = GROUPS.some((g) => g.items.some((it) => visible(it) && active(it))) || path.startsWith('/account');
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

  return (
    <div ref={ref} className={mobile ? 'min-w-0' : 'relative border-t border-line px-2 py-2'}>
      {open && (
        <div role="menu" className="absolute right-2 bottom-full left-2 z-30 mb-1 max-h-[min(70dvh,calc(var(--app-visible-height,100dvh)-4rem))] overflow-y-auto overscroll-contain rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
          {GROUPS.map((g) => {
            const items = g.items.filter(visible);
            return (
              <div key={g.titleKey} className="border-b border-line pb-1 mb-1 last:mb-0 last:border-0 last:pb-0">
                <div className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium text-muted">{t(g.titleKey)}</div>
                {items.map((it) => (
                  <Link key={it.href} href={it.href} role="menuitem" className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm transition hover:bg-hover ${active(it) ? 'bg-active font-medium' : ''}`}>
                    <span className="text-muted">{it.icon}</span>
                    {t(it.labelKey)}
                  </Link>
                ))}
              </div>
            );
          })}
          <div>
            <div className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium text-muted">{t('menu.accountSection')}</div>
            <Link href="/account" role="menuitem" className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm transition hover:bg-hover ${path.startsWith('/account') ? 'bg-active font-medium' : ''}`}>
              <span className="text-muted"><UserIcon className="size-4" /></span>
              {t('menu.accountSettings')}
            </Link>
            <button
              role="menuitem"
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm transition hover:bg-hover"
              onClick={() => {
                setOpen(false);
                window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, ctrlKey: !mac }));
              }}
            >
              <span className="text-muted"><CommandIcon className="size-4" /></span>
              <span className="flex-1">{t('menu.quickChat')}</span>
              {!mobile && <kbd className="rounded bg-code px-1.5 font-mono text-[11px] text-muted">{mac ? '⌘K' : 'Ctrl K'}</kbd>}
            </button>
            {branding.supportUrl && (
              <a
                href={branding.supportUrl}
                target="_blank"
                rel="noopener noreferrer"
                role="menuitem"
                className="flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm transition hover:bg-hover"
              >
                <span className="text-muted"><MoreIcon className="size-4" /></span>
                {locale === 'zh-CN' ? '帮助与支持' : 'Help & Support'}
              </a>
            )}
            <button
              role="menuitem"
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm text-err transition hover:bg-err/10"
              onClick={async () => {
                await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
                window.location.href = '/login';
              }}
            >
              <LogoutIcon className="size-4" />
              {t('menu.logout')}
            </button>
          </div>
          {(!branding.hidePoweredBy || APP_VERSION) && (
            <div className="mt-1 flex items-center justify-between border-t border-line px-2.5 pt-1.5 pb-0.5 text-[10px] text-muted">
              <span>{branding.hidePoweredBy ? '' : 'Powered by Niuma Bot · AGPL-3.0'}</span>
              {APP_VERSION && <span className="font-mono">v{APP_VERSION}</span>}
            </div>
          )}
        </div>
      )}
      {mobile ? (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-haspopup="menu"
          aria-expanded={open}
          className={`mobile-tab w-full ${open || inMenu ? 'text-accent' : 'text-muted'}`}
        >
          <MoreIcon className="size-5" /> {t('menu.more')}
        </button>
      ) : <button
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition hover:bg-hover ${open || inMenu ? 'bg-active' : ''}`}
      >
        <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-sm font-medium text-white uppercase">{me.email[0]}</div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{me.email}</div>
          <div className="truncate text-xs text-muted">{auth.team?.name ?? t('menu.myTeam')} · {teamRoleLabel(me.teamRole, locale)}</div>
        </div>
        <ChevronDownIcon className={`size-4 shrink-0 text-muted transition ${open ? '' : 'rotate-180'}`} />
      </button>}
    </div>
  );
}
