'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { api, botReady, globalEventsUrl, openEvents, relTime, type AppNotification, type BotOverview, type SessionUser } from '@/lib/api';
import { Inbox } from './inbox';
import { Avatar } from './avatar';
import { ChipIcon, FolderIcon, KeyIcon, PlusIcon, SearchIcon, XIcon } from './icons';

export function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  // 登录页不显示侧栏
  if (path.startsWith('/login')) return <>{children}</>;
  return <AppShell>{children}</AppShell>;
}

/** 先确认登录，再渲染应用（避免未登录时发出一堆请求、页面闪一下） */
function AppShell({ children }: { children: React.ReactNode }) {
  const [me, setMe] = useState<SessionUser | null>(null);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    api<{ user: SessionUser | null; needsSetup: boolean }>('/api/auth/state')
      .then((s) => {
        if (!s.user) window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
        else setMe(s.user);
      })
      .catch(() => setOffline(true));
  }, []);
  if (offline) return <div className="flex h-dvh items-center justify-center p-6 text-center text-muted">无法连接 OpenBot 服务，请确认后端已启动后刷新页面。</div>;
  if (!me) return <div className="flex h-dvh items-center justify-center"><span className="size-6 animate-spin rounded-full border-2 border-line border-t-accent" /></div>;
  return <SignedInShell me={me}>{children}</SignedInShell>;
}

function SignedInShell({ children, me }: { children: React.ReactNode; me: SessionUser }) {
  const path = usePathname();
  const [bots, setBots] = useState<BotOverview[] | null>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [incoming, setIncoming] = useState<AppNotification | null>(null);

  const load = useCallback(() => {
    api<BotOverview[]>('/api/bots/overview')
      .then((b) => { setBots(b); setOffline(false); })
      .catch(() => setOffline(true));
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
  const filtered = bots?.filter((b) => !query || b.name.toLowerCase().includes(query.toLowerCase()) || b.preview.toLowerCase().includes(query.toLowerCase()));
  // 手机上：首页只显示侧栏，其他页面只显示内容
  const isHome = path === '/';

  return (
    <div className="flex h-dvh">
      <aside className={`${isHome ? 'flex' : 'hidden'} w-full shrink-0 flex-col border-r border-line bg-sidebar md:flex md:w-[300px]`}>
        <div className="flex h-14 items-center gap-1 px-3">
          {query === null ? (
            <>
              <Link href="/" className="flex items-center gap-2 px-1.5 font-semibold tracking-tight">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/logo.png" alt="" className="size-7 rounded-lg" />
                OpenBot
              </Link>
              <div className="ml-auto flex gap-0.5">
                <Suspense><Inbox incoming={incoming} /></Suspense>
                <button className="icon-btn" onClick={() => setQuery('')} aria-label="搜索"><SearchIcon /></button>
                <Link className="icon-btn" href="/new" aria-label="新建 Bot"><PlusIcon /></Link>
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
          <Link href="/models" className={`icon-btn ${path.startsWith('/models') ? 'bg-active' : ''}`} title="模型服务商"><ChipIcon /></Link>
          <Link href="/vault" className={`icon-btn ${path.startsWith('/vault') ? 'bg-active' : ''}`} title="凭据保险箱"><KeyIcon /></Link>
          <Link href="/files" className={`icon-btn ${path.startsWith('/files') ? 'bg-active' : ''}`} title="云电脑文件"><FolderIcon /></Link>
        </div>
      </aside>

      <main className={`${isHome ? 'hidden md:flex' : 'flex'} min-w-0 flex-1 flex-col`}>{children}</main>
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
