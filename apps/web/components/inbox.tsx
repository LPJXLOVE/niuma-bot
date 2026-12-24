'use client';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, notificationLink, relTime, type AppNotification, type Suggestion } from '@/lib/api';
import { getDesktopBridge, isDesktopNotifyEnabled } from '@/lib/desktop';
import { useI18n, useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { Avatar } from './avatar';
import { BellIcon, XIcon } from './icons';

const KIND = {
  done: { icon: '✅', color: 'text-ok' },
  failed: { icon: '⚠️', color: 'text-err' },
  approval: { icon: '🛡️', color: 'text-warn' },
  takeover: { icon: '🖐️', color: 'text-warn' },
  stalled: { icon: '🔁', color: 'text-warn' },
  suggestion: { icon: '💡', color: 'text-accent' },
} as const;

/** 主动建议：同类的事做了好几次，建议做成定时任务或技能。可以改时间再采纳 */
export function SuggestionCard({ s, onDone }: { s: Suggestion; onDone: (msg: string) => void }) {
  const { t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const router = useRouter();
  const [cron, setCron] = useState(s.payload.cron ?? '');
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="rounded-xl border border-dashed border-accent/40 bg-accent-soft/40 px-2.5 py-2 text-sm">
      <div className="flex items-center gap-1.5">
        <Avatar id={s.botId} emoji={s.botAvatar} size={20} />
        <span className="font-medium">{s.botName}</span>
        <span className="text-xs text-accent">
          {s.kind === 'patrol'
            ? t('inbox.patrolFound', { name: s.payload.routineName ?? '' })
            : s.kind === 'proactive'
              ? t('inbox.proactiveBadge', { bot: s.payload.targetBotName ?? s.botName })
              : s.kind === 'routine'
                ? t('inbox.suggestRoutine')
                : t('inbox.suggestSkill')}
        </span>
      </div>
      <div className="mt-1 font-medium">{s.title}</div>
      {s.reason && <div className="text-xs text-muted">{s.reason}</div>}
      <button className="mt-1 text-xs text-muted underline" onClick={() => setOpen(!open)}>{open ? tc('collapse') : t('inbox.viewDetails')}</button>
      {open && (
        <div className="mt-1 space-y-1 rounded-lg bg-panel p-2 text-xs">
          {s.kind === 'patrol' ? (
            <>
              <div className="text-muted">{t('inbox.patrolAction')}</div>
              <div className="whitespace-pre-wrap">{s.payload.action}</div>
              <div className="text-muted">{t('inbox.patrolHint')}</div>
            </>
          ) : s.kind === 'proactive' ? (
            <>
              <div className="text-muted">{t('inbox.proactiveAction')}</div>
              <div className="whitespace-pre-wrap">{s.payload.actionPrompt}</div>
              <div className="text-muted">{t('inbox.proactiveHint')}</div>
            </>
          ) : s.kind === 'routine' ? (
            <>
              <label className="flex items-center gap-1.5">{t('inbox.cronLabel')}<input className="input h-7 w-32 py-0 font-mono text-xs" value={cron} onChange={(e) => setCron(e.target.value)} /></label>
              <div className="whitespace-pre-wrap text-muted">{s.payload.prompt}</div>
            </>
          ) : (
            <div className="max-h-40 overflow-y-auto whitespace-pre-wrap text-muted">{t('inbox.skillLine', { name: s.payload.name ?? '', desc: s.payload.description ?? '' })}{'\n\n'}{s.payload.content}</div>
          )}
        </div>
      )}
      {err && <div className="mt-1 text-xs text-err">{err}</div>}
      <div className="mt-1.5 flex gap-1.5">
        <button className="btn-primary h-7 py-0 text-xs" onClick={async () => {
          try {
            if (s.kind === 'patrol') {
              const r = await api<{ conversationId: string }>(`/api/suggestions/${s.id}/accept`, { method: 'POST', body: {} });
              onDone(t('inbox.patrolStarted', { title: s.title }));
              router.push(`/b/${s.botId}?c=${r.conversationId}`);
              return;
            }
            if (s.kind === 'proactive') {
              const r = await api<{ botId: string; conversationId: string }>(`/api/suggestions/${s.id}/accept`, { method: 'POST', body: {} });
              onDone(t('inbox.proactiveStarted', { title: s.title }));
              router.push(`/b/${r.botId}?c=${r.conversationId}`);
              return;
            }
            await api(`/api/suggestions/${s.id}/accept`, { method: 'POST', body: s.kind === 'routine' ? { payload: { cron } } : {} });
            onDone(s.kind === 'routine' ? t('inbox.routineCreated', { name: s.payload.name ?? '' }) : t('inbox.skillSaved', { name: s.payload.name ?? '' }));
          } catch (e: any) { setErr(e.message); }
        }}>{s.kind === 'patrol' ? t('inbox.patrolGo') : s.kind === 'proactive' ? t('inbox.proactiveGo') : t('inbox.accept')}</button>
        <button className="btn h-7 py-0 text-xs" onClick={async () => { await api(`/api/suggestions/${s.id}/dismiss`, { method: 'POST' }); onDone(''); }}>{t('inbox.dismiss')}</button>
      </div>
    </div>
  );
}

/** 当前正在看的对话（用于判断是否需要弹通知；兼容群聊 ?t=<topicId> 子话题） */
function useViewing() {
  const path = usePathname();
  const params = useSearchParams();
  const group = path.match(/^\/g\/([^/]+)$/)?.[1] ?? null;
  return {
    botId: path.match(/^\/b\/([^/]+)$/)?.[1] ?? null,
    conversationId: group ? (params.get('t') || group) : params.get('c'),
  };
}

/** 侧栏的 🔔：未读角标 + 收件箱 + 实时提醒 */
export function Inbox({ incoming, pendingCount = 0 }: { incoming: AppNotification | null; pendingCount?: number }) {
  const router = useRouter();
  const { locale, t: tc } = useI18n();
  const t = useMessages(shellMessages);
  const viewing = useViewing();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AppNotification[]>([]);
  const [toasts, setToasts] = useState<AppNotification[]>([]);
  const [perm, setPerm] = useState<NotificationPermission | 'unsupported'>('default');
  const viewingRef = useRef(viewing);
  viewingRef.current = viewing;

  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [note, setNote] = useState('');
  const load = useCallback(() => {
    api<AppNotification[]>('/api/notifications').then(setItems).catch(() => {});
    api<Suggestion[]>('/api/suggestions').then(setSuggestions).catch(() => {});
  }, []);
  // 别处标了已读（对话页、其他标签页、其他设备）：重新拉取，红点不会残留
  useEffect(() => {
    window.addEventListener('openbot:notifications-read', load);
    return () => window.removeEventListener('openbot:notifications-read', load);
  }, [load]);
  // 切回这个标签页：正在看的对话里的通知算已读（切走时到达的那些）
  useEffect(() => {
    const onVisible = () => {
      const v = viewingRef.current;
      if (document.hidden || !document.hasFocus()) return;
      if (v.botId) api('/api/notifications/read', { method: 'POST', body: { botId: v.botId, directOnly: true } }).catch(() => {});
      else if (v.conversationId) api('/api/notifications/read', { method: 'POST', body: { conversationId: v.conversationId } }).catch(() => {});
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  useEffect(() => {
    load();
    setPerm(getDesktopBridge() ? 'granted' : typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  }, [load]);

  // 新通知到达
  useEffect(() => {
    if (!incoming) return;
    setItems((list) => [incoming, ...list.filter((x) => x.id !== incoming.id)].slice(0, 60));
    const v = viewingRef.current;
    const unfocused = document.hidden || !document.hasFocus();
    // 正在看这个对话（没有对话的通知：正在看这个 Bot）——包括失败，你已经在页面上看到了
    const watching = !unfocused && (incoming.conversationId ? v.conversationId === incoming.conversationId : v.botId === incoming.botId);
    if (watching) {
      // 直接标记已读，不打扰
      api('/api/notifications/read', { method: 'POST', body: { ids: [incoming.id] } }).then(load).catch(() => {});
      return;
    }
    if (unfocused) {
      const desktop = getDesktopBridge();
      const notifTitle = t('inbox.notifTitle', { bot: incoming.botName, title: incoming.title });
      if (desktop) {
        if (isDesktopNotifyEnabled()) {
          desktop.notify({
            title: notifTitle,
            body: incoming.body.slice(0, 120),
            link: notificationLink(incoming),
            tag: incoming.id,
          });
        }
      } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const n = new Notification(notifTitle, { body: incoming.body.slice(0, 120), tag: incoming.id, icon: '/logo.png' });
        n.onclick = () => {
          window.focus();
          router.push(notificationLink(incoming));
          n.close();
        };
      }
    }
    setToasts((list) => [incoming, ...list].slice(0, 3));
    setTimeout(() => setToasts((list) => list.filter((x) => x.id !== incoming.id)), incoming.kind === 'approval' || incoming.kind === 'takeover' || incoming.kind === 'stalled' ? 15000 : 6000);
  }, [incoming, load, router, t]);

  const unread = items.filter((n) => !n.read).length;

  useEffect(() => {
    const desktop = getDesktopBridge();
    if (!desktop) return;
    desktop.setBadgeCount(unread);
  }, [unread]);

  useEffect(() => {
    const desktop = getDesktopBridge();
    if (!desktop) return;
    return desktop.onNavigate((link) => router.push(link));
  }, [router]);

  async function openItem(n: AppNotification) {
    setOpen(false);
    setToasts((t) => t.filter((x) => x.id !== n.id));
    if (!n.read) api('/api/notifications/read', { method: 'POST', body: { ids: [n.id] } }).then(load).catch(() => {});
    router.push(notificationLink(n));
  }

  return (
    <>
      <div className="relative">
        <button className="icon-btn max-md:size-11" onClick={() => { setOpen(!open); if (!open) load(); }} aria-label={t('inbox.notifications')} aria-expanded={open}>
          <BellIcon />
          {unread > 0 && <span className="absolute top-0.5 right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-err px-1 text-[10px] font-semibold text-white">{unread > 99 ? '99+' : unread}</span>}
        </button>
        {open && (
          <>
            <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
            <div className="fixed inset-x-[max(0.75rem,env(safe-area-inset-left),env(safe-area-inset-right))] top-[calc(3.5rem+env(safe-area-inset-top))] z-40 flex max-h-[70dvh] flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-soft md:absolute md:inset-x-auto md:top-10 md:left-0 md:w-[340px]">
              <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
                <span className="font-semibold">{t('inbox.notifications')}</span>
                <div className="ml-auto flex items-center gap-3">
                  {unread > 0 && (
                    <button className="text-xs text-muted hover:text-fg" onClick={() => api('/api/notifications/read', { method: 'POST', body: { all: true } }).then(load)}>{t('inbox.markAllRead')}</button>
                  )}
                  <Link
                    href="/inbox"
                    onClick={() => setOpen(false)}
                    className="flex items-center gap-1 text-xs font-medium text-accent hover:underline"
                  >
                    {t('inbox.pendingForMe')}
                    {pendingCount > 0 && <span className="rounded-full bg-warn-soft px-1.5 py-0.5 text-[10px] font-semibold text-warn">{pendingCount}</span>}
                    <span>→</span>
                  </Link>
                </div>
              </div>
              {perm === 'default' && (
                <button
                  className="mx-3 mt-2 rounded-xl bg-accent-soft px-3 py-2 text-left text-sm text-accent"
                  onClick={async () => setPerm(await Notification.requestPermission())}
                >
                  {t('inbox.enableSysNotif')}
                </button>
              )}
              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {note && <div className="px-2.5 py-1.5 text-xs text-ok">✅ {note}</div>}
                {suggestions.length > 0 && (
                  <div className="space-y-1.5 px-1 pb-1.5">
                    {suggestions.map((s) => <SuggestionCard key={s.id} s={s} onDone={(m) => { setNote(m); load(); }} />)}
                  </div>
                )}
                {items.length === 0 && !suggestions.length && <div className="px-3 py-8 text-center text-sm text-muted">{t('inbox.noNotifications')}</div>}
                {items.map((n) => (
                  <button key={n.id} onClick={() => openItem(n)} className={`flex w-full gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-hover ${n.read ? 'opacity-60' : ''}`}>
                    <Avatar id={n.botId} emoji={n.botAvatar} size={32} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-1.5">
                        <span className="truncate text-sm font-medium">{n.botName}</span>
                        <span className={`shrink-0 text-xs ${KIND[n.kind].color}`}>{KIND[n.kind].icon} {n.title}</span>
                        <span className="ml-auto shrink-0 text-[11px] text-muted">{relTime(n.createdAt, locale)}</span>
                      </span>
                      {n.body && <span className="line-clamp-2 text-xs text-muted">{n.body}</span>}
                    </span>
                    {!n.read && <span className="mt-1.5 size-2 shrink-0 rounded-full bg-accent" />}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}
      </div>

      {/* 右上角的即时提醒：放在页头（h-14）下面，不挡页头右侧的按钮（例如云电脑画面的放大、关闭） */}
      <div className="pointer-events-none fixed top-[4.25rem] right-3 z-50 flex w-[340px] max-w-[calc(100vw-24px)] flex-col gap-2">
        {toasts.map((n) => (
          <div key={n.id} className="pointer-events-auto flex gap-2.5 rounded-2xl border border-line bg-panel p-3 shadow-soft">
            <Avatar id={n.botId} emoji={n.botAvatar} size={36} />
            <button className="min-w-0 flex-1 text-left" onClick={() => openItem(n)}>
              <div className="text-sm"><span className="font-medium">{n.botName}</span> <span className={KIND[n.kind].color}>{KIND[n.kind].icon} {n.title}</span></div>
              {n.body && <div className="line-clamp-2 text-xs text-muted">{n.body}</div>}
              {(n.kind === 'approval' || n.kind === 'takeover' || n.kind === 'stalled') && <div className="mt-1 text-xs font-medium text-accent">{t('inbox.goHandle')}</div>}
            </button>
            <button className="text-muted" onClick={() => setToasts((list) => list.filter((x) => x.id !== n.id))} aria-label={tc('close')}><XIcon className="size-4" /></button>
          </div>
        ))}
      </div>
    </>
  );
}

export { Link };
