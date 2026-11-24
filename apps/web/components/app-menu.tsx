'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, TEAM_ROLE_LABEL, type AuthState, type SessionUser } from '@/lib/api';
import { ChartIcon, ChevronDownIcon, ChipIcon, CommandIcon, FolderIcon, GridIcon, KeyIcon, ListIcon, LogoutIcon, MoreIcon, PlugIcon, UserIcon, UsersIcon, FlowIcon } from './icons';

interface Item { href: string; label: string; icon: ReactNode; match?: string[]; adminOnly?: boolean }
const GROUPS: { title: string; items: Item[] }[] = [
  { title: '工作', items: [
    { href: '/inbox', label: '待我处理', icon: <ListIcon className="size-4" /> },
    { href: '/results', label: '成果', icon: <GridIcon className="size-4" />, match: ['/results', '/pages'] },
    { href: '/factories', label: '流水线', icon: <FlowIcon className="size-4" /> },
    { href: '/files', label: '云电脑文件', icon: <FolderIcon className="size-4" /> },
  ] },
  { title: '能力', items: [
    { href: '/models', label: '模型与服务', icon: <ChipIcon className="size-4" /> },
    { href: '/connectors', label: '连接器', icon: <PlugIcon className="size-4" /> },
    { href: '/vault', label: '凭据保险箱', icon: <KeyIcon className="size-4" /> },
  ] },
  { title: '团队', items: [
    { href: '/team', label: '团队设置', icon: <UsersIcon className="size-4" /> },
    { href: '/usage', label: '用量统计', icon: <ChartIcon className="size-4" /> },
    { href: '/audit', label: '审计日志', icon: <ListIcon className="size-4" />, adminOnly: true },
  ] },
];

/** 侧栏左下角：账号入口，点开是分组的功能菜单（向上弹出） */
export function AppMenu({ me, auth, mobile = false }: { me: SessionUser; auth: AuthState; mobile?: boolean }) {
  const path = usePathname();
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
              <div key={g.title} className="border-b border-line pb-1 mb-1 last:mb-0 last:border-0 last:pb-0">
                <div className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium text-muted">{g.title}</div>
                {items.map((it) => (
                  <Link key={it.href} href={it.href} role="menuitem" className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm transition hover:bg-hover ${active(it) ? 'bg-active font-medium' : ''}`}>
                    <span className="text-muted">{it.icon}</span>
                    {it.label}
                  </Link>
                ))}
              </div>
            );
          })}
          <div>
            <div className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium text-muted">账号</div>
            <Link href="/account" role="menuitem" className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm transition hover:bg-hover ${path.startsWith('/account') ? 'bg-active font-medium' : ''}`}>
              <span className="text-muted"><UserIcon className="size-4" /></span>
              账号设置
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
              <span className="flex-1">快捷对话</span>
              {!mobile && <kbd className="rounded bg-code px-1.5 font-mono text-[11px] text-muted">{mac ? '⌘K' : 'Ctrl K'}</kbd>}
            </button>
            <button
              role="menuitem"
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm text-err transition hover:bg-err/10"
              onClick={async () => {
                await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
                window.location.href = '/login';
              }}
            >
              <LogoutIcon className="size-4" />
              退出登录
            </button>
          </div>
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
          <MoreIcon className="size-5" /> 更多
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
          <div className="truncate text-xs text-muted">{auth.team?.name ?? '我的团队'} · {TEAM_ROLE_LABEL[me.teamRole]}</div>
        </div>
        <ChevronDownIcon className={`size-4 shrink-0 text-muted transition ${open ? '' : 'rotate-180'}`} />
      </button>}
    </div>
  );
}
