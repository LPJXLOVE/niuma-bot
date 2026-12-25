'use client';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { registerSW } from '@/lib/push';
import { MeContext, TeamIdContext } from './me';
import { api, botHref, botReady, globalEventsUrl, openEvents, relTime, type AppNotification, type AuthState, type BotOverview, type GroupInfo, type SessionUser } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { TeamSwitcher } from './team-switcher';
import { Inbox } from './inbox';
import { Avatar } from './avatar';
import { QuickChat } from './quick-chat';
import { ContextMenu, type MenuState } from './context-menu';
import { DeleteConfirmationProvider, useDeleteConfirmation } from './delete-confirmation';
import { BotRow, botMenu, GroupRow, groupMenu, type SidebarPrefs } from './sidebar-rows';
import { AppMenu } from './app-menu';
import { isSettingsPath, SettingsNav } from './settings-nav';
import { BackIcon, GridIcon, GroupChatIcon, ListIcon, PlusIcon, SearchIcon, XIcon } from './icons';

function SidebarGroupList({
  groups,
  activeGroupPath,
  prefs,
  openMenu,
}: {
  groups: GroupInfo[];
  activeGroupPath?: string;
  prefs: SidebarPrefs;
  openMenu: (g: GroupInfo, x: number, y: number) => void;
}) {
  const sp = useSearchParams();
  const topicParam = sp.get('t');
  return (
    <>
      {groups.map((g) => {
        const isDirectTopicRoute = !!(activeGroupPath && g.topics?.some((t) => t.id === activeGroupPath));
        const active = g.id === activeGroupPath || isDirectTopicRoute;
        const activeTopicId = active ? (topicParam || activeGroupPath || g.id) : null;
        return (
          <GroupRow
            key={g.id}
            g={g}
            active={active}
            activeTopicId={activeTopicId}
            prefs={prefs}
            openMenu={(x, y) => openMenu(g, x, y)}
          />
        );
      })}
    </>
  );
}

export function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  // 登录页不显示侧栏
  if (path.startsWith('/login')) return <>{children}</>;
  return <AppShell>{children}</AppShell>;
}

/** 先确认登录，再渲染应用（避免未登录时发出一堆请求、页面闪一下） */
function AppShell({ children }: { children: React.ReactNode }) {
  const t = useMessages(shellMessages);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    api<AuthState>('/api/auth/state')
      .then(async (s) => {
        if (!s.user) return void (window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
        // 从系统通知点进来：带着 ?team=，先切到那个团队
        const u = new URL(window.location.href);
        const team = u.searchParams.get('team');
        if (team !== null) {
          u.searchParams.delete('team');
          if (team && team !== s.team?.id && s.teams?.some((t) => t.id === team)) {
            await api('/api/teams/switch', { method: 'POST', body: { teamId: team } }).catch(() => {});
            return void window.location.replace(u.href);
          }
          window.history.replaceState(null, '', u.href);
        }
        setAuth(s);
        registerSW();
      })
      .catch(() => setOffline(true));
  }, []);
  if (offline) return <div className="flex h-dvh items-center justify-center p-6 text-center text-muted">{t('shell.serviceOffline')}</div>;
  if (!auth?.user) return <div className="flex h-dvh items-center justify-center"><span className="size-6 animate-spin rounded-full border-2 border-line border-t-accent" /></div>;
  return <DeleteConfirmationProvider><SignedInShell me={auth.user} auth={auth}>{children}</SignedInShell></DeleteConfirmationProvider>;
}

function SignedInShell({ children, me, auth }: { children: React.ReactNode; me: SessionUser; auth: AuthState }) {
  const { locale, t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const confirmDelete = useDeleteConfirmation();
  const path = usePathname();
  const [bots, setBots] = useState<BotOverview[] | null>(null);
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [newMenu, setNewMenu] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [incoming, setIncoming] = useState<AppNotification | null>(null);
  const router = useRouter();
  // 置顶、免打扰、归档（按人保存）
  const [prefs, setPrefs] = useState<SidebarPrefs>({ pinned: [], muted: [], archived: [] });
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [inboxCount, setInboxCount] = useState(0);
  const [activeRunCount, setActiveRunCount] = useState(0);
  const shellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const shell = shellRef.current;
    const viewport = window.visualViewport;
    if (!shell || !viewport) return;
    // Safari 的软键盘只会缩小可见视口，聊天输入框要跟随它。
    const resize = () => {
      if (viewport.scale !== 1) return;
      shell.style.setProperty('--app-visible-height', `${viewport.height}px`);
      shell.style.setProperty('--app-visible-top', `${viewport.offsetTop}px`);
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
    };
  }, []);
  useEffect(() => { api<SidebarPrefs>('/api/sidebar-prefs').then(setPrefs).catch(() => {}); }, []);
  const notice = useCallback((t: string) => { setToast(t); setTimeout(() => setToast(null), 2500); }, []);

  const refreshId = useRef(0);
  const load = useCallback(() => {
    const request = ++refreshId.current;
    api<BotOverview[]>('/api/bots/overview')
      .then((b) => { if (request === refreshId.current) { setBots(b); setOffline(false); } })
      .catch(() => { if (request === refreshId.current) setOffline(true); });
    api<GroupInfo[]>('/api/groups').then((g) => { if (request === refreshId.current) setGroups(g); }).catch(() => {});
    api<{ counts?: { total?: number }; activeRuns?: unknown[] }>('/api/inbox')
      .then((r) => {
        if (request === refreshId.current) {
          setInboxCount(r?.counts?.total ?? 0);
          setActiveRunCount(r?.activeRuns?.length ?? 0);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleLoad = () => {
      if (reloadTimer) return;
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        load();
      }, 250);
    };
    // 实时：通知和 Bot 状态变化；轮询只作为兜底
    const es = openEvents(globalEventsUrl());
    // Pub/sub 不回放断线期间的事件，重连时读取一次数据库状态，并通知打开中的聊天页同步历史列表。
    es.onopen = () => {
      scheduleLoad();
      window.dispatchEvent(new CustomEvent('openbot:team-event', { detail: { type: 'reconnect' } }));
    };
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === 'notification') setIncoming(e.notification);
      // 别处（这个页面、其他标签页、其他设备）标了已读：红点跟着刷新
      if (e.type === 'notifications-read') window.dispatchEvent(new Event('openbot:notifications-read'));
      if (e.type === 'bots-changed' || e.type === 'groups-changed') {
        window.dispatchEvent(new CustomEvent('openbot:team-event', { detail: e }));
      }
      scheduleLoad();
    };
    const t = setInterval(load, 60_000);
    const visible = () => { if (document.visibilityState === 'visible') scheduleLoad(); };
    window.addEventListener('focus', scheduleLoad);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('openbot:refresh', scheduleLoad);
    return () => {
      ++refreshId.current;
      if (reloadTimer) clearTimeout(reloadTimer);
      es.close(); clearInterval(t);
      window.removeEventListener('focus', scheduleLoad);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('openbot:refresh', scheduleLoad);
    };
  }, [load]);

  const activeBot = path.match(/^\/b\/([^/]+)/)?.[1];
  const activeGroup = path.match(/^\/g\/([^/]+)/)?.[1];
  const q = query?.toLowerCase() ?? '';
  // 置顶的在前（按置顶的先后），其余保持原来的顺序（最近活动）；归档的收到最下面
  const order = (id: string) => { const i = prefs.pinned.indexOf(id); return i < 0 ? Infinity : i; };
  const sortPinned = <T extends { id: string }>(l: T[]) => [...l].sort((a, b) => order(a.id) - order(b.id));
  const matchedBots = (bots ?? []).filter((b) => !q || b.name.toLowerCase().includes(q) || b.preview.toLowerCase().includes(q));
  const filtered = bots ? sortPinned(matchedBots.filter((b) => !prefs.archived.includes(b.id))) : undefined;
  const matchedGroups = groups.filter((g) => !q || g.title.toLowerCase().includes(q));
  const shownGroups = sortPinned(matchedGroups.filter((g) => !prefs.archived.includes(g.id)));
  const archivedBots = matchedBots.filter((b) => prefs.archived.includes(b.id));
  const archivedGroups = matchedGroups.filter((g) => prefs.archived.includes(g.id));
  const setPref = useCallback(async (id: string, patch: Partial<Record<'pinned' | 'muted' | 'archived', boolean>>) => {
    try {
      setPrefs(await api<SidebarPrefs>('/api/sidebar-prefs', { method: 'POST', body: { id, ...patch } }));
      if (patch.archived) notice(t('shell.archivedNotice'));
    } catch (e: any) {
      notice(e.message);
    }
  }, [notice, t]);
  const ctx = { prefs, setPref, router, reload: load, notice, confirmDelete, locale };

  // 快捷键：Ctrl+1～9 切换到侧栏里的第几个 Bot；⌘⇧O（Ctrl+Shift+O）给当前 Bot 开新对话
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog:modal')) return;
      const target = e.target as HTMLElement | null;
      if (e.ctrlKey && !e.metaKey && !e.altKey && /^Digit[1-9]$/.test(e.code)) {
        const b = filtered?.[Number(e.code.slice(5)) - 1];
        if (b) {
          e.preventDefault();
          router.push(botHref(b));
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'o' && !target?.closest?.('[role=dialog]')) {
        e.preventDefault();
        const current = path.match(/^\/b\/([^/]+)/)?.[1] ?? filtered?.[0]?.id;
        if (current) router.push(`/b/${current}?new=1`);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [filtered, path, router]);
  // 手机上：首页只显示侧栏，其他页面只显示内容
  const isHome = path === '/';
  const isChat = /^\/(b|g)\/[^/]+$/.test(path);

  return (
    <div ref={shellRef} className={`app-shell flex min-h-0 flex-col md:flex-row ${isHome ? 'bg-sidebar' : ''}`}>
      <aside className={`${isHome ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-1 flex-col bg-sidebar md:flex md:w-[300px] md:shrink-0 md:flex-none md:border-r md:border-line`}>
        <div className="flex h-14 shrink-0 items-center gap-1 px-3">
          {query === null ? (
            <>
              <TeamSwitcher auth={auth} />
              <div className="ml-auto flex gap-0.5">
                <Suspense><Inbox incoming={incoming} pendingCount={inboxCount} /></Suspense>
                <button className="icon-btn max-md:size-11" onClick={() => setQuery('')} aria-label={tc('search')}><SearchIcon /></button>
                <div className="relative">
                  <button className="icon-btn max-md:size-11" onClick={() => setNewMenu(!newMenu)} title={t('shell.new')} aria-label={t('shell.new')} aria-expanded={newMenu}><PlusIcon /></button>
                  {newMenu && (
                    <>
                      <div className="fixed inset-0 z-30" onClick={() => setNewMenu(false)} />
                      <div className="absolute top-10 right-0 z-40 w-40 rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
                        <Link href="/new" onClick={() => setNewMenu(false)} className="flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">
                          <PlusIcon aria-hidden="true" className="size-4 shrink-0 text-muted" />{t('shell.newBot')}
                        </Link>
                        <Link href="/groups/new" onClick={() => setNewMenu(false)} className="flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">
                          <GroupChatIcon className="size-[18px] shrink-0 text-accent" />{t('shell.newGroup')}
                        </Link>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center gap-1 rounded-full bg-hover px-3 py-1.5">
              <SearchIcon className="size-4 text-muted" />
              <input autoFocus className="min-w-0 flex-1 bg-transparent outline-none" placeholder={t('shell.searchPlaceholder')} value={query} onChange={(e) => setQuery(e.target.value)} />
              <button onClick={() => setQuery(null)} aria-label={t('shell.closeSearch')} className="text-muted"><XIcon className="size-4" /></button>
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
          {offline && <div className="m-2 rounded-xl bg-warn-soft px-3 py-2 text-sm text-warn">{t('shell.backendOffline')}</div>}
          {isHome && filtered?.length === 0 && shownGroups.length === 0 && (
            <p className="px-3 py-8 text-center text-sm text-muted md:hidden">{q ? t('shell.noMatchingChats') : t('shell.noChatsYet')}</p>
          )}
          {!q && (
            <Link
              href="/inbox"
              aria-current={path.startsWith('/inbox') ? 'page' : undefined}
              className={`mb-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs font-medium transition ${
                path.startsWith('/inbox')
                  ? 'bg-active text-fg'
                  : inboxCount > 0
                    ? 'bg-warn-soft/80 text-warn hover:brightness-95'
                    : activeRunCount > 0
                      ? 'bg-accent-soft/60 text-accent hover:bg-accent-soft'
                      : 'text-fg/85 hover:bg-hover'
              }`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <ListIcon className="size-4 shrink-0" />
                <span className="truncate">{t('shell.commandCenter')}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                {activeRunCount > 0 && (
                  <span className="flex items-center gap-1 rounded-full bg-ok/15 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-ok">
                    <span className="size-1.5 animate-pulse rounded-full bg-ok" />
                    {t('shell.runningCount', { count: activeRunCount })}
                  </span>
                )}
                {inboxCount > 0 && (
                  <span className="rounded-full bg-warn-soft px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-warn">
                    {inboxCount > 99 ? '99+' : inboxCount}
                  </span>
                )}
              </span>
            </Link>
          )}
          {shownGroups.length > 0 && (
            <>
              <div className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-muted">{t('shell.groups')}</div>
              <Suspense
                fallback={shownGroups.map((g) => (
                  <GroupRow key={g.id} g={g} active={g.id === activeGroup} prefs={prefs} openMenu={(x, y) => setMenu({ x, y, items: groupMenu(g, ctx) })} />
                ))}
              >
                <SidebarGroupList
                  groups={shownGroups}
                  activeGroupPath={activeGroup}
                  prefs={prefs}
                  openMenu={(g, x, y) => setMenu({ x, y, items: groupMenu(g, ctx) })}
                />
              </Suspense>
              <div className="px-2.5 pt-3 pb-1 text-[11px] font-medium text-muted">{t('shell.bots')}</div>
            </>
          )}
          {filtered?.map((b) => (
            <BotRow key={b.id} b={b} active={b.id === activeBot} prefs={prefs} openMenu={(x, y) => setMenu({ x, y, items: botMenu(b, ctx) })} />
          ))}
          {archivedBots.length + archivedGroups.length > 0 && (
            <div className="pt-2">
              <button className="flex w-full items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-muted hover:text-fg" onClick={() => setShowArchived(!showArchived)}>
                <span className={`transition ${showArchived ? 'rotate-90' : ''}`}>›</span>
                {t('shell.archivedCount', { count: archivedBots.length + archivedGroups.length })}
              </button>
              {showArchived && (
                <div className="opacity-80">
                  {archivedGroups.map((g) => <GroupRow key={g.id} g={g} active={g.id === activeGroup} prefs={prefs} openMenu={(x, y) => setMenu({ x, y, items: groupMenu(g, ctx) })} />)}
                  {archivedBots.map((b) => <BotRow key={b.id} b={b} active={b.id === activeBot} prefs={prefs} openMenu={(x, y) => setMenu({ x, y, items: botMenu(b, ctx) })} />)}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="hidden md:contents"><AppMenu me={me} auth={auth} /></div>
      </aside>

      <main className={`${isHome ? 'hidden md:flex' : 'flex'} relative min-h-0 min-w-0 flex-1 flex-col bg-bg`}>
        <SettingsNav isAdmin={me.teamRole === 'owner' || me.teamRole === 'admin'} />
        <MeContext.Provider value={me.id}>
          <TeamIdContext.Provider value={auth.team?.id ?? 'openbot'}>{children}</TeamIdContext.Provider>
        </MeContext.Provider>
      </main>
      {!isChat && (
        <nav aria-label={t('shell.mainNav')} className="app-bottom-inset relative z-20 grid shrink-0 grid-cols-4 border-t border-line bg-panel px-2 md:hidden">
          <MobileTab href="/" active={isHome} icon={<GroupChatIcon className="size-5" />}>{t('shell.tabChats')}</MobileTab>
          <MobileTab href="/inbox" active={path === '/inbox'} icon={<ListIcon className="size-5" />} count={inboxCount}>{t('shell.tabInbox')}</MobileTab>
          <MobileTab href="/results" active={path === '/results' || path.startsWith('/pages/')} icon={<GridIcon className="size-5" />}>{t('shell.tabResults')}</MobileTab>
          <AppMenu me={me} auth={auth} mobile />
        </nav>
      )}
      <QuickChat bots={bots} groups={groups} />
      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
      {toast && <div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full bg-fg px-4 py-2 text-sm text-bg shadow-soft">{toast}</div>}
    </div>
  );
}

function MobileTab({ href, active, icon, count = 0, children }: { href: string; active: boolean; icon: React.ReactNode; count?: number; children: React.ReactNode }) {
  return (
    <Link href={href} aria-current={active ? 'page' : undefined} className={`mobile-tab ${active ? 'text-accent' : 'text-muted'}`}>
      <span className="relative">
        {icon}
        {count > 0 && <span className="absolute -top-1 -right-3 rounded-full bg-warn-soft px-1 text-[10px] font-semibold text-warn">{count > 99 ? '99+' : count}</span>}
      </span>
      {children}
    </Link>
  );
}

/** 子页面通用的顶部栏（模型、文件、设置等） */
export function PageHeader({ title, back = '/', right }: { title: React.ReactNode; back?: string; right?: React.ReactNode }) {
  const path = usePathname();
  const { t: tc } = useI18n();
  const inSettings = isSettingsPath(path);
  if (inSettings && !right) {
    return (
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3 md:hidden">
        <Link href={back} className="icon-btn size-11" aria-label={tc('back')}><BackIcon /></Link>
        <div className="min-w-0 flex-1 truncate font-semibold">{title}</div>
      </header>
    );
  }
  return (
    <header className={`flex shrink-0 items-center gap-2 border-b border-line px-3 ${inSettings ? 'h-14 md:h-11 md:border-b-0 md:px-4 md:pt-2' : 'h-14'}`}>
      <Link href={back} className="icon-btn size-11 md:hidden" aria-label={tc('back')}><BackIcon /></Link>
      <div className={`min-w-0 flex-1 truncate font-semibold ${inSettings ? 'md:sr-only' : ''}`}>{title}</div>
      {right}
    </header>
  );
}
