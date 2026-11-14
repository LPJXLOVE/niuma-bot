'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { registerSW } from '@/lib/push';
import { MeContext } from './me';
import { api, botReady, globalEventsUrl, openEvents, relTime, type AppNotification, type AuthState, type BotOverview, type GroupInfo, type SessionUser } from '@/lib/api';
import { TeamSwitcher } from './team-switcher';
import { Inbox } from './inbox';
import { Avatar } from './avatar';
import { ChipIcon, FolderIcon, GridIcon, KeyIcon, PlusIcon, SearchIcon, XIcon } from './icons';

export function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  // 登录页不显示侧栏
  if (path.startsWith('/login')) return <>{children}</>;
  return <AppShell>{children}</AppShell>;
}

/** 先确认登录，再渲染应用（避免未登录时发出一堆请求、页面闪一下） */
function AppShell({ children }: { children: React.ReactNode }) {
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
  if (offline) return <div className="flex h-dvh items-center justify-center p-6 text-center text-muted">无法连接 OpenBot 服务，请确认后端已启动后刷新页面。</div>;
  if (!auth?.user) return <div className="flex h-dvh items-center justify-center"><span className="size-6 animate-spin rounded-full border-2 border-line border-t-accent" /></div>;
  return <SignedInShell me={auth.user} auth={auth}>{children}</SignedInShell>;
}

function SignedInShell({ children, me, auth }: { children: React.ReactNode; me: SessionUser; auth: AuthState }) {
  const path = usePathname();
  const [bots, setBots] = useState<BotOverview[] | null>(null);
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [newMenu, setNewMenu] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [incoming, setIncoming] = useState<AppNotification | null>(null);

  const load = useCallback(() => {
    api<BotOverview[]>('/api/bots/overview')
      .then((b) => { setBots(b); setOffline(false); })
      .catch(() => setOffline(true));
    api<GroupInfo[]>('/api/groups').then(setGroups).catch(() => {});
  }, []);

  useEffect(() => {
    load();
    // 实时：通知和 Bot 状态变化；轮询只作为兜底
    const es = openEvents(globalEventsUrl());
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === 'notification') setIncoming(e.notification);
      load();
    };
    const t = setInterval(load, 60_000);
    window.addEventListener('openbot:refresh', load);
    return () => { es.close(); clearInterval(t); window.removeEventListener('openbot:refresh', load); };
  }, [load]);

  const activeBot = path.match(/^\/b\/([^/]+)/)?.[1];
  const activeGroup = path.match(/^\/g\/([^/]+)/)?.[1];
  const filtered = bots?.filter((b) => !query || b.name.toLowerCase().includes(query.toLowerCase()) || b.preview.toLowerCase().includes(query.toLowerCase()));
  // 手机上：首页只显示侧栏，其他页面只显示内容
  const isHome = path === '/';

  return (
    <div className="flex h-dvh">
      <aside className={`${isHome ? 'flex' : 'hidden'} w-full shrink-0 flex-col border-r border-line bg-sidebar md:flex md:w-[300px]`}>
        <div className="flex h-14 items-center gap-1 px-3">
          {query === null ? (
            <>
              <TeamSwitcher auth={auth} />
              <div className="ml-auto flex gap-0.5">
                <Suspense><Inbox incoming={incoming} /></Suspense>
                <button className="icon-btn" onClick={() => setQuery('')} aria-label="搜索"><SearchIcon /></button>
                <div className="relative">
                  <button className="icon-btn" onClick={() => setNewMenu(!newMenu)} aria-label="新建"><PlusIcon /></button>
                  {newMenu && (
                    <>
                      <div className="fixed inset-0 z-30" onClick={() => setNewMenu(false)} />
                      <div className="absolute top-10 right-0 z-40 w-40 rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
                        <Link href="/new" onClick={() => setNewMenu(false)} className="block rounded-xl px-3 py-2 text-sm hover:bg-hover">🤖 新建 Bot</Link>
                        <Link href="/groups/new" onClick={() => setNewMenu(false)} className="block rounded-xl px-3 py-2 text-sm hover:bg-hover">👥 新建群聊</Link>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center gap-1 rounded-full bg-hover px-3 py-1.5">
              <SearchIcon className="size-4 text-muted" />
              <input autoFocus className="min-w-0 flex-1 bg-transparent outline-none" placeholder="搜索 Bot 或消息" value={query} onChange={(e) => setQuery(e.target.value)} />
              <button onClick={() => setQuery(null)} aria-label="关闭搜索" className="text-muted"><XIcon className="size-4" /></button>
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {offline && <div className="m-2 rounded-xl bg-warn-soft px-3 py-2 text-sm text-warn">无法连接后端服务，请确认 API 已启动。</div>}
          {bots && bots.length === 0 && (
            <Link href="/new" className="m-2 block rounded-2xl border border-dashed border-line p-4 text-center text-muted hover:bg-hover">
              <div className="text-2xl">＋</div>创建你的第一个 Bot
            </Link>
          )}
          {groups.filter((g) => !query || g.title.toLowerCase().includes(query.toLowerCase())).length > 0 && (
            <>
              <div className="px-2.5 pt-1 pb-1 text-[11px] font-medium text-muted">群聊</div>
              {groups
                .filter((g) => !query || g.title.toLowerCase().includes(query.toLowerCase()))
                .map((g) => (
                  <Link key={g.id} href={`/g/${g.id}`} className={`flex items-center gap-3 rounded-xl px-2.5 py-2 transition ${g.id === activeGroup ? 'bg-active' : 'hover:bg-hover'}`}>
                    <span className="relative size-11 shrink-0">
                      {g.members.slice(0, 3).map((m, i) => (
                        <span key={m.id} className="absolute rounded-full ring-2 ring-sidebar" style={{ left: [0, 18, 9][i], top: [0, 4, 20][i] }}>
                          <Avatar id={m.id} emoji={m.avatar} size={24} />
                        </span>
                      ))}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2">
                        <span className="truncate font-medium">{g.title}</span>
                        <span className="ml-auto shrink-0 text-[11px] text-muted">{relTime(g.updatedAt)}</span>
                      </span>
                      <span className="block truncate text-[13px] text-muted">{g.busy ? '正在讨论…' : g.preview || `${g.members.length} 个 Bot`}</span>
                    </span>
                  </Link>
                ))}
              <div className="px-2.5 pt-3 pb-1 text-[11px] font-medium text-muted">Bot</div>
            </>
          )}
          {filtered?.map((b) => {
            const active = b.id === activeBot;
            return (
              <Link key={b.id} href={`/b/${b.id}`} className={`flex items-center gap-3 rounded-xl px-2.5 py-2 transition ${active ? 'bg-active' : 'hover:bg-hover'}`}>
                <Avatar id={b.id} emoji={b.avatar} size={44} busy={b.busy} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="truncate font-medium">{b.name}</span>
                    {b.isPrimary && <span className="shrink-0 rounded-full bg-accent-soft px-1.5 text-[10px] font-medium text-accent">主</span>}
                    <span className="ml-auto shrink-0 text-[11px] text-muted">{b.lastConversationId ? relTime(b.lastActivityAt) : ''}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className={`min-w-0 flex-1 truncate text-[13px] ${b.waiting ? 'font-medium text-warn' : 'text-muted'}`}>
                      {b.waiting ? '🛡️ 等待你批准' : b.busy ? '正在工作…' : b.preview || (botReady(b) ? '还没有消息' : '⚠️ 未配置模型')}
                    </span>
                    {b.unread > 0 && !active && <span className="flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-accent px-1.5 text-[11px] font-semibold text-white">{b.unread}</span>}
                  </div>
                </div>
              </Link>
            );
          })}
        </div>

        <div className="flex items-center gap-1 border-t border-line px-3 py-2.5">
          <Link href="/account" className={`flex min-w-0 flex-1 items-center gap-2 rounded-full px-1 py-0.5 transition hover:bg-hover ${path.startsWith('/account') ? 'bg-active' : ''}`} title="账号">
            <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-active text-xs uppercase">{me?.email[0] ?? '我'}</div>
            <span className="truncate text-sm">{me?.email ?? '我的团队'}</span>
          </Link>
          <Link href="/results" className={`icon-btn ${path.startsWith('/results') || path.startsWith('/pages') ? 'bg-active' : ''}`} title="成果"><GridIcon /></Link>
          <Link href="/models" className={`icon-btn ${path.startsWith('/models') ? 'bg-active' : ''}`} title="模型服务商"><ChipIcon /></Link>
          <Link href="/vault" className={`icon-btn ${path.startsWith('/vault') ? 'bg-active' : ''}`} title="凭据保险箱"><KeyIcon /></Link>
          <Link href="/files" className={`icon-btn ${path.startsWith('/files') ? 'bg-active' : ''}`} title="云电脑文件"><FolderIcon /></Link>
        </div>
      </aside>

      <main className={`${isHome ? 'hidden md:flex' : 'flex'} min-w-0 flex-1 flex-col`}><MeContext.Provider value={me.id}>{children}</MeContext.Provider></main>
    </div>
  );
}

/** 子页面通用的顶部栏（模型、文件、设置等） */
export function PageHeader({ title, back = '/', right }: { title: React.ReactNode; back?: string; right?: React.ReactNode }) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3">
      <Link href={back} className="icon-btn md:hidden" aria-label="返回">‹</Link>
      <div className="min-w-0 flex-1 truncate font-semibold">{title}</div>
      {right}
    </header>
  );
}
