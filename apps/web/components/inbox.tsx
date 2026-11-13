'use client';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, notificationLink, relTime, type AppNotification } from '@/lib/api';
import { Avatar } from './avatar';
import { BellIcon, XIcon } from './icons';

const KIND = {
  done: { icon: '✅', color: 'text-ok' },
  failed: { icon: '⚠️', color: 'text-err' },
  approval: { icon: '🛡️', color: 'text-warn' },
  takeover: { icon: '🖐️', color: 'text-warn' },
} as const;

/** 当前正在看的对话（用于判断是否需要弹通知） */
function useViewing() {
  const path = usePathname();
  const params = useSearchParams();
  return { botId: path.match(/^\/b\/([^/]+)$/)?.[1] ?? null, conversationId: params.get('c') };
}

/** 侧栏的 🔔：未读角标 + 收件箱 + 实时提醒 */
export function Inbox({ incoming }: { incoming: AppNotification | null }) {
  const router = useRouter();
  const viewing = useViewing();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AppNotification[]>([]);
  const [toasts, setToasts] = useState<AppNotification[]>([]);
  const [perm, setPerm] = useState<NotificationPermission | 'unsupported'>('default');
  const viewingRef = useRef(viewing);
  viewingRef.current = viewing;

  const load = useCallback(() => api<AppNotification[]>('/api/notifications').then(setItems).catch(() => {}), []);
  useEffect(() => {
    load();
    setPerm(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  }, [load]);

  // 新通知到达
  useEffect(() => {
    if (!incoming) return;
    setItems((list) => [incoming, ...list.filter((x) => x.id !== incoming.id)].slice(0, 60));
    const v = viewingRef.current;
    const watching = !document.hidden && v.botId === incoming.botId;
    if (watching && incoming.kind !== 'failed') {
      // 正在看这个 Bot：直接标记已读，不打扰
      api('/api/notifications/read', { method: 'POST', body: { ids: [incoming.id] } }).then(load).catch(() => {});
      return;
    }
    if (document.hidden && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      const n = new Notification(`${incoming.botName}：${incoming.title}`, { body: incoming.body.slice(0, 120), tag: incoming.id, icon: '/logo.png' });
      n.onclick = () => {
        window.focus();
        router.push(notificationLink(incoming));
        n.close();
      };
    }
    setToasts((t) => [incoming, ...t].slice(0, 3));
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== incoming.id)), incoming.kind === 'approval' || incoming.kind === 'takeover' ? 15000 : 6000);
  }, [incoming, load, router]);

  const unread = items.filter((n) => !n.read).length;

  async function openItem(n: AppNotification) {
    setOpen(false);
    setToasts((t) => t.filter((x) => x.id !== n.id));
    if (!n.read) api('/api/notifications/read', { method: 'POST', body: { ids: [n.id] } }).then(load).catch(() => {});
    router.push(notificationLink(n));
  }

  return (
    <>
      <div className="relative">
        <button className="icon-btn" onClick={() => { setOpen(!open); if (!open) load(); }} aria-label="通知">
          <BellIcon />
          {unread > 0 && <span className="absolute top-0.5 right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-err px-1 text-[10px] font-semibold text-white">{unread > 99 ? '99+' : unread}</span>}
        </button>
        {open && (
          <>
            <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
            <div className="absolute top-10 left-0 z-40 flex max-h-[70vh] w-[340px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-soft">
              <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
                <span className="font-semibold">通知</span>
                {unread > 0 && (
                  <button className="ml-auto text-xs text-accent" onClick={() => api('/api/notifications/read', { method: 'POST', body: { all: true } }).then(load)}>全部已读</button>
                )}
              </div>
              {perm === 'default' && (
                <button
                  className="mx-3 mt-2 rounded-xl bg-accent-soft px-3 py-2 text-left text-sm text-accent"
                  onClick={async () => setPerm(await Notification.requestPermission())}
                >
                  🔔 开启桌面通知：页面在后台时，任务完成或需要你批准也能收到提醒
                </button>
              )}
              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {items.length === 0 && <div className="px-3 py-8 text-center text-sm text-muted">还没有通知</div>}
                {items.map((n) => (
                  <button key={n.id} onClick={() => openItem(n)} className={`flex w-full gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-hover ${n.read ? 'opacity-60' : ''}`}>
                    <Avatar id={n.botId} emoji={n.botAvatar} size={32} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-1.5">
                        <span className="truncate text-sm font-medium">{n.botName}</span>
                        <span className={`shrink-0 text-xs ${KIND[n.kind].color}`}>{KIND[n.kind].icon} {n.title}</span>
                        <span className="ml-auto shrink-0 text-[11px] text-muted">{relTime(n.createdAt)}</span>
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

      {/* 右上角的即时提醒 */}
      <div className="pointer-events-none fixed top-3 right-3 z-50 flex w-[340px] max-w-[calc(100vw-24px)] flex-col gap-2">
        {toasts.map((n) => (
          <div key={n.id} className="pointer-events-auto flex gap-2.5 rounded-2xl border border-line bg-panel p-3 shadow-soft">
            <Avatar id={n.botId} emoji={n.botAvatar} size={36} />
            <button className="min-w-0 flex-1 text-left" onClick={() => openItem(n)}>
              <div className="text-sm"><span className="font-medium">{n.botName}</span> <span className={KIND[n.kind].color}>{KIND[n.kind].icon} {n.title}</span></div>
              {n.body && <div className="line-clamp-2 text-xs text-muted">{n.body}</div>}
              {(n.kind === 'approval' || n.kind === 'takeover') && <div className="mt-1 text-xs font-medium text-accent">去处理 →</div>}
            </button>
            <button className="text-muted" onClick={() => setToasts((t) => t.filter((x) => x.id !== n.id))} aria-label="关闭"><XIcon className="size-4" /></button>
          </div>
        ))}
      </div>
    </>
  );
}

export { Link };
