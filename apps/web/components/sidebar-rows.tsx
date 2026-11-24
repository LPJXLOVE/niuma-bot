'use client';
import Link from 'next/link';
import type { useRouter } from 'next/navigation';
import { api, botReady, relTime, type BotOverview, type GroupInfo } from '@/lib/api';
import { Avatar } from './avatar';
import type { useDeleteConfirmation } from './delete-confirmation';
import { useLongPress, type MenuItem } from './context-menu';
import { ArchiveIcon, BellIcon, BellOffIcon, CheckIcon, ClockIcon, CopyIcon, GearIcon, ListIcon, MonitorIcon, MoreIcon, PinIcon, PlusIcon, ShareIcon, StarIcon, StopIcon, TrashIcon } from './icons';
import { copyText } from './tool-card';

export interface SidebarPrefs { pinned: string[]; muted: string[]; archived: string[] }
type Router = ReturnType<typeof useRouter>;
interface Ctx { prefs: SidebarPrefs; setPref: (id: string, patch: Partial<Record<'pinned' | 'muted' | 'archived', boolean>>) => void; router: Router; reload: () => void; notice: (t: string) => void; confirmDelete: ReturnType<typeof useDeleteConfirmation> }

const ic = (el: React.ReactNode) => el;

/** Bot 的右键菜单 */
export function botMenu(b: BotOverview, x: Ctx): MenuItem[] {
  const pinned = x.prefs.pinned.includes(b.id);
  const muted = x.prefs.muted.includes(b.id);
  const archived = x.prefs.archived.includes(b.id);
  const go = (path: string) => x.router.push(path);
  return [
    { label: '新对话', icon: ic(<PlusIcon className="size-4" />), hint: '⌘⇧O', onClick: () => go(`/b/${b.id}?new=1`) },
    ...(b.busy && b.lastConversationId
      ? [{
          label: '停止当前任务',
          icon: ic(<StopIcon className="size-3" />),
          onClick: async () => {
            const d = await api<{ activeRun: { id: string } | null }>(`/api/conversations/${b.lastConversationId}`).catch(() => null);
            if (d?.activeRun) await api(`/api/runs/${d.activeRun.id}/cancel`, { method: 'POST' }).catch(() => {});
            x.notice(`已让「${b.name}」停止`);
            x.reload();
          },
        } as MenuItem]
      : []),
    { label: '打开云电脑画面', icon: ic(<MonitorIcon className="size-4" />), onClick: () => go(`/b/${b.id}?screen=1`) },
    'sep',
    { label: pinned ? '取消置顶' : '置顶', icon: ic(<PinIcon className="size-4" />), onClick: () => x.setPref(b.id, { pinned: !pinned }) },
    { label: muted ? '取消免打扰' : '免打扰', icon: ic(muted ? <BellIcon className="size-4" /> : <BellOffIcon className="size-4" />), onClick: () => x.setPref(b.id, { muted: !muted }) },
    ...(b.unread > 0 ? [{ label: '标为已读', icon: ic(<CheckIcon className="size-4" />), onClick: () => api('/api/notifications/read', { method: 'POST', body: { botId: b.id } }).then(x.reload) } as MenuItem] : []),
    { label: archived ? '取消归档' : '归档', icon: ic(<ArchiveIcon className="size-4" />), onClick: () => x.setPref(b.id, { archived: !archived }) },
    'sep',
    ...(!b.isPrimary ? [{ label: '设为主 Bot', icon: ic(<StarIcon className="size-4" />), onClick: () => api(`/api/bots/${b.id}`, { method: 'PATCH', body: { isPrimary: true } }).then(() => { x.notice(`「${b.name}」现在是主 Bot`); x.reload(); }) } as MenuItem] : []),
    { label: '设置', icon: ic(<GearIcon className="size-4" />), onClick: () => go(`/b/${b.id}?settings=基本设置`) },
    { label: '定时任务', icon: ic(<ClockIcon className="size-4" />), onClick: () => go(`/b/${b.id}?settings=定时任务`) },
    { label: '记忆', icon: ic(<ListIcon className="size-4" />), onClick: () => go(`/b/${b.id}?settings=记忆`) },
    'sep',
    {
      label: '复制 Bot',
      icon: ic(<CopyIcon className="size-4" />),
      onClick: async () => {
        const name = prompt('新 Bot 的名字（设置、技能、定时任务一起复制，不含对话和记忆）：', `${b.name}（副本）`);
        if (!name) return;
        const r = await api<{ botId: string }>(`/api/bots/${b.id}/duplicate`, { method: 'POST', body: { name } });
        x.reload();
        go(`/b/${r.botId}?settings=基本设置`);
      },
    },
    {
      label: '复制分享链接',
      icon: ic(<ShareIcon className="size-4" />),
      onClick: async () => {
        const r = await api<{ path: string }>(`/api/bots/${b.id}/share-template`, { method: 'POST', body: {} });
        const { API_URL } = await import('@/lib/api');
        await copyText(`${API_URL || window.location.origin}${r.path}`).catch(() => {});
        x.notice('已复制模板分享链接（不含密钥和记忆）');
      },
    },
    {
      label: '删除',
      icon: ic(<TrashIcon className="size-4" />),
      danger: true,
      onClick: async () => {
        if (!await x.confirmDelete({ title: `删除「${b.name}」？`, description: '它的对话、记忆、技能和定时任务都会删除，无法恢复。' })) return;
        await api(`/api/bots/${b.id}`, { method: 'DELETE' });
        x.reload();
        if (window.location.pathname.startsWith(`/b/${b.id}`)) go('/');
      },
    },
  ];
}

/** 群聊的右键菜单 */
export function groupMenu(g: GroupInfo, x: Ctx): MenuItem[] {
  const pinned = x.prefs.pinned.includes(g.id);
  const muted = x.prefs.muted.includes(g.id);
  const archived = x.prefs.archived.includes(g.id);
  return [
    { label: pinned ? '取消置顶' : '置顶', icon: ic(<PinIcon className="size-4" />), onClick: () => x.setPref(g.id, { pinned: !pinned }) },
    { label: muted ? '取消免打扰' : '免打扰', icon: ic(muted ? <BellIcon className="size-4" /> : <BellOffIcon className="size-4" />), onClick: () => x.setPref(g.id, { muted: !muted }) },
    { label: '标为已读', icon: ic(<CheckIcon className="size-4" />), onClick: () => api('/api/notifications/read', { method: 'POST', body: { conversationId: g.id } }).then(x.reload) },
    { label: archived ? '取消归档' : '归档', icon: ic(<ArchiveIcon className="size-4" />), onClick: () => x.setPref(g.id, { archived: !archived }) },
    'sep',
    {
      label: '删除群聊',
      icon: ic(<TrashIcon className="size-4" />),
      danger: true,
      onClick: async () => {
        if (!await x.confirmDelete({ title: `删除群聊「${g.title}」？`, description: '聊天记录会一起删除。' })) return;
        await api(`/api/conversations/${g.id}`, { method: 'DELETE' });
        x.reload();
        if (window.location.pathname.startsWith(`/g/${g.id}`)) x.router.push('/');
      },
    },
  ];
}

/** 悬停时显示的「⋯」按钮（不知道可以右键的人也能找到菜单） */
function MoreButton({ onOpen }: { onOpen: (x: number, y: number) => void }) {
  return (
    <button
      type="button"
      aria-label="更多操作"
      className="absolute top-1/2 right-1.5 flex size-11 md:hidden md:size-7 -translate-y-1/2 items-center justify-center rounded-full bg-panel text-muted shadow-sm md:group-hover:flex md:group-focus-within:flex hover:text-fg"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        onOpen(r.left, r.bottom + 4);
      }}
    >
      <MoreIcon className="size-4" />
    </button>
  );
}

export function BotRow({ b, active, prefs, openMenu }: { b: BotOverview; active: boolean; prefs: SidebarPrefs; openMenu: (x: number, y: number) => void }) {
  const press = useLongPress(openMenu);
  const muted = prefs.muted.includes(b.id);
  const pinned = prefs.pinned.includes(b.id);
  return (
    <div className="group relative" onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY); }} {...press}>
      <Link
        href={`/b/${b.id}`}
        aria-current={active ? 'page' : undefined}
        className={`sidebar-bot-row flex items-center gap-3 rounded-xl px-2.5 py-2 pr-14 transition select-none md:pr-2.5 ${active ? 'bg-active' : 'hover:bg-hover'}`}
        onPointerMove={(event) => {
          if (event.pointerType !== 'mouse') return;
          const row = event.currentTarget;
          const avatar = row.querySelector('.builtin-avatar-live');
          if (!avatar) return;
          const bounds = avatar.getBoundingClientRect();
          const x = (event.clientX - bounds.left) / bounds.width - 0.5;
          const y = (event.clientY - bounds.top) / bounds.height - 0.5;
          row.style.setProperty('--avatar-look-x', `${Math.max(-16, Math.min(16, x * 18))}%`);
          row.style.setProperty('--avatar-look-y', `${Math.max(-30, Math.min(30, y * 30))}%`);
        }}
        onPointerLeave={(event) => {
          event.currentTarget.style.removeProperty('--avatar-look-x');
          event.currentTarget.style.removeProperty('--avatar-look-y');
        }}
      >
        <Avatar id={b.id} emoji={b.avatar} size={44} busy={b.busy} animated />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5">
            <span className="truncate font-medium">{b.name}</span>
            {b.isPrimary && <span className="shrink-0 rounded-full bg-accent-soft px-1.5 text-[10px] font-medium text-accent">主</span>}
            {pinned && <PinIcon className="size-3 shrink-0 self-center text-muted" />}
            {muted && <BellOffIcon className="size-3 shrink-0 self-center text-muted" />}
            <span className="ml-auto shrink-0 text-[11px] text-muted md:group-hover:invisible">{b.lastConversationId ? relTime(b.lastActivityAt) : ''}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className={`min-w-0 flex-1 truncate text-[13px] ${b.waiting ? 'font-medium text-warn' : 'text-muted'}`}>
              {b.waiting ? '🛡️ 等待你批准' : b.busy ? '正在工作…' : b.preview || (botReady(b) ? '还没有消息' : '⚠️ 未配置模型')}
            </span>
            {b.unread > 0 && !active && (
              <span className={`flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold ${muted ? 'bg-active text-muted' : 'bg-accent text-white'}`}>{b.unread}</span>
            )}
          </div>
        </div>
      </Link>
      <MoreButton onOpen={openMenu} />
    </div>
  );
}

export function GroupRow({ g, active, prefs, openMenu }: { g: GroupInfo; active: boolean; prefs: SidebarPrefs; openMenu: (x: number, y: number) => void }) {
  const press = useLongPress(openMenu);
  const muted = prefs.muted.includes(g.id);
  const pinned = prefs.pinned.includes(g.id);
  return (
    <div className="group relative" onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY); }} {...press}>
      <Link href={`/g/${g.id}`} className={`flex items-center gap-3 rounded-xl px-2.5 py-2 pr-14 transition select-none md:pr-2.5 ${active ? 'bg-active' : 'hover:bg-hover'}`}>
        <span className="relative size-11 shrink-0">
          {g.members.slice(0, 3).map((m, i) => (
            <span key={m.id} className="absolute rounded-full ring-2 ring-sidebar" style={{ left: [0, 18, 9][i], top: [0, 4, 20][i] }}>
              <Avatar id={m.id} emoji={m.avatar} size={24} />
            </span>
          ))}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1.5">
            <span className="truncate font-medium">{g.title}</span>
            {pinned && <PinIcon className="size-3 shrink-0 self-center text-muted" />}
            {muted && <BellOffIcon className="size-3 shrink-0 self-center text-muted" />}
            <span className="ml-auto shrink-0 text-[11px] text-muted md:group-hover:invisible">{relTime(g.updatedAt)}</span>
          </span>
          <span className="block truncate text-[13px] text-muted">{g.busy ? '正在讨论…' : g.preview || `${g.members.length} 个 Bot`}</span>
        </span>
      </Link>
      <MoreButton onOpen={openMenu} />
    </div>
  );
}
