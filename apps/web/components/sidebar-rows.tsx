'use client';
import Link from 'next/link';
import { useState } from 'react';
import type { useRouter } from 'next/navigation';
import { api, botHref, botReady, groupTopicHref, relTime, type BotOverview, type GroupInfo } from '@/lib/api';
import { useDraftMatch } from '@/lib/drafts';
import { getLocale, translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { Avatar } from './avatar';
import type { useDeleteConfirmation } from './delete-confirmation';
import { useLongPress, type MenuItem } from './context-menu';
import { ArchiveIcon, BellIcon, BellOffIcon, CheckIcon, ChevronDownIcon, ClockIcon, CopyIcon, GearIcon, ListIcon, MonitorIcon, MoreIcon, PinIcon, PlusIcon, ShareIcon, StarIcon, StopIcon, TrashIcon } from './icons';
import { copyText } from './tool-card';

export interface SidebarPrefs { pinned: string[]; muted: string[]; archived: string[] }
type Router = ReturnType<typeof useRouter>;
interface Ctx { prefs: SidebarPrefs; setPref: (id: string, patch: Partial<Record<'pinned' | 'muted' | 'archived', boolean>>) => void; router: Router; reload: () => void; notice: (t: string) => void; confirmDelete: ReturnType<typeof useDeleteConfirmation>; locale?: Locale }

const ic = (el: React.ReactNode) => el;

/** Bot 的右键菜单 */
export function botMenu(b: BotOverview, x: Ctx): MenuItem[] {
  const loc = x.locale ?? getLocale();
  const tr = (key: keyof typeof shellMessages & string, vars?: Record<string, string | number>) =>
    translate(shellMessages, key, vars, loc);
  const pinned = x.prefs.pinned.includes(b.id);
  const muted = x.prefs.muted.includes(b.id);
  const archived = x.prefs.archived.includes(b.id);
  const go = (path: string) => x.router.push(path);
  return [
    { label: tr('sidebar.newChat'), icon: ic(<PlusIcon className="size-4" />), hint: '⌘⇧O', onClick: () => go(`/b/${b.id}?new=1`) },
    ...(b.busy && b.lastConversationId
      ? [{
          label: tr('sidebar.stopTask'),
          icon: ic(<StopIcon className="size-3" />),
          onClick: async () => {
            const d = await api<{ activeRun: { id: string } | null }>(`/api/conversations/${b.lastConversationId}`).catch(() => null);
            if (d?.activeRun) await api(`/api/runs/${d.activeRun.id}/cancel`, { method: 'POST' }).catch(() => {});
            x.notice(tr('sidebar.stoppedBot', { name: b.name }));
            x.reload();
          },
        } as MenuItem]
      : []),
    { label: tr('sidebar.openCloudScreen'), icon: ic(<MonitorIcon className="size-4" />), onClick: () => go(`/b/${b.id}?screen=1`) },
    'sep',
    { label: pinned ? tr('sidebar.unpin') : tr('sidebar.pin'), icon: ic(<PinIcon className="size-4" />), onClick: () => x.setPref(b.id, { pinned: !pinned }) },
    { label: muted ? tr('sidebar.unmute') : tr('sidebar.mute'), icon: ic(muted ? <BellIcon className="size-4" /> : <BellOffIcon className="size-4" />), onClick: () => x.setPref(b.id, { muted: !muted }) },
    ...(b.unread > 0 ? [{ label: tr('sidebar.markRead'), icon: ic(<CheckIcon className="size-4" />), onClick: () => api('/api/notifications/read', { method: 'POST', body: { botId: b.id } }).then(x.reload) } as MenuItem] : []),
    { label: archived ? tr('sidebar.unarchive') : tr('sidebar.archive'), icon: ic(<ArchiveIcon className="size-4" />), onClick: () => x.setPref(b.id, { archived: !archived }) },
    'sep',
    ...(!b.isPrimary ? [{ label: tr('sidebar.setPrimary'), icon: ic(<StarIcon className="size-4" />), onClick: () => api(`/api/bots/${b.id}`, { method: 'PATCH', body: { isPrimary: true } }).then(() => { x.notice(tr('sidebar.nowPrimary', { name: b.name })); x.reload(); }) } as MenuItem] : []),
    { label: tr('sidebar.settings'), icon: ic(<GearIcon className="size-4" />), onClick: () => go(`/b/${b.id}?settings=基本设置`) },
    { label: tr('sidebar.routines'), icon: ic(<ClockIcon className="size-4" />), onClick: () => go(`/b/${b.id}?settings=定时任务`) },
    { label: tr('sidebar.memories'), icon: ic(<ListIcon className="size-4" />), onClick: () => go(`/b/${b.id}?settings=记忆`) },
    'sep',
    {
      label: tr('sidebar.duplicateBot'),
      icon: ic(<CopyIcon className="size-4" />),
      onClick: async () => {
        const name = prompt(tr('sidebar.duplicatePrompt'), tr('sidebar.copySuffix', { name: b.name }));
        if (!name) return;
        const r = await api<{ botId: string }>(`/api/bots/${b.id}/duplicate`, { method: 'POST', body: { name } });
        x.reload();
        go(`/b/${r.botId}?settings=基本设置`);
      },
    },
    {
      label: tr('sidebar.copyShareLink'),
      icon: ic(<ShareIcon className="size-4" />),
      onClick: async () => {
        const r = await api<{ path: string }>(`/api/bots/${b.id}/share-template`, { method: 'POST', body: {} });
        const { API_URL } = await import('@/lib/api');
        await copyText(`${API_URL || window.location.origin}${r.path}`).catch(() => {});
        x.notice(tr('sidebar.shareLinkCopied'));
      },
    },
    {
      label: tr('sidebar.delete'),
      icon: ic(<TrashIcon className="size-4" />),
      danger: true,
      onClick: async () => {
        if (!await x.confirmDelete({ title: tr('sidebar.deleteBotTitle', { name: b.name }), description: tr('sidebar.deleteBotDesc') })) return;
        await api(`/api/bots/${b.id}`, { method: 'DELETE' });
        x.reload();
        if (window.location.pathname.startsWith(`/b/${b.id}`)) go('/');
      },
    },
  ];
}

/** 群聊的右键菜单 */
export function groupMenu(g: GroupInfo, x: Ctx): MenuItem[] {
  const loc = x.locale ?? getLocale();
  const tr = (key: keyof typeof shellMessages & string, vars?: Record<string, string | number>) =>
    translate(shellMessages, key, vars, loc);
  const pinned = x.prefs.pinned.includes(g.id);
  const muted = x.prefs.muted.includes(g.id);
  const archived = x.prefs.archived.includes(g.id);
  return [
    { label: tr('sidebar.newTopic'), icon: ic(<PlusIcon className="size-4" />), onClick: () => x.router.push(`/g/${g.id}?newTopic=1`) },
    'sep',
    { label: pinned ? tr('sidebar.unpin') : tr('sidebar.pin'), icon: ic(<PinIcon className="size-4" />), onClick: () => x.setPref(g.id, { pinned: !pinned }) },
    { label: muted ? tr('sidebar.unmute') : tr('sidebar.mute'), icon: ic(muted ? <BellIcon className="size-4" /> : <BellOffIcon className="size-4" />), onClick: () => x.setPref(g.id, { muted: !muted }) },
    { label: tr('sidebar.markRead'), icon: ic(<CheckIcon className="size-4" />), onClick: () => api('/api/notifications/read', { method: 'POST', body: { conversationId: g.id } }).then(x.reload) },
    { label: archived ? tr('sidebar.unarchive') : tr('sidebar.archive'), icon: ic(<ArchiveIcon className="size-4" />), onClick: () => x.setPref(g.id, { archived: !archived }) },
    'sep',
    {
      label: tr('sidebar.deleteGroup'),
      icon: ic(<TrashIcon className="size-4" />),
      danger: true,
      onClick: async () => {
        if (!await x.confirmDelete({ title: tr('sidebar.deleteGroupTitle', { title: g.title }), description: tr('sidebar.deleteGroupDesc') })) return;
        await api(`/api/conversations/${g.id}`, { method: 'DELETE' });
        x.reload();
        if (window.location.pathname.startsWith(`/g/${g.id}`)) x.router.push('/');
      },
    },
  ];
}

/** 悬停时显示的「⋯」按钮（不知道可以右键的人也能找到菜单） */
function MoreButton({ onOpen }: { onOpen: (x: number, y: number) => void }) {
  const t = useMessages(shellMessages);
  return (
    <button
      type="button"
      aria-label={t('sidebar.moreActions')}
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
  const { locale } = useI18n();
  const t = useMessages(shellMessages);
  const press = useLongPress(openMenu);
  const muted = prefs.muted.includes(b.id);
  const pinned = prefs.pinned.includes(b.id);
  const draftMatch = useDraftMatch([
    b.lastConversationId ? `conv:${b.lastConversationId}` : null,
    `bot:${b.id}:new`,
  ], b.id);
  const draft = draftMatch.text;
  const targetHref =
    b.busy && b.activeConversationId
      ? botHref(b)
      : draftMatch.key === `bot:${b.id}:new`
        ? `/b/${b.id}?new=1`
        : draftMatch.key?.startsWith('conv:')
          ? `/b/${b.id}?c=${encodeURIComponent(draftMatch.key.slice(5))}`
          : botHref(b);
  return (
    <div className="group relative" onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY); }} {...press}>
      <Link
        href={targetHref}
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
        <Avatar id={b.id} emoji={b.avatar} size={44} busy={b.busy} animated working={b.busy && !b.waiting} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5">
            <span className="truncate font-medium">{b.name}</span>
            {b.isPrimary && <span className="shrink-0 rounded-full bg-accent-soft px-1.5 text-[10px] font-medium text-accent">{t('sidebar.primaryBadge')}</span>}
            {pinned && <PinIcon className="size-3 shrink-0 self-center text-muted" />}
            {muted && <BellOffIcon className="size-3 shrink-0 self-center text-muted" />}
            <span className="ml-auto shrink-0 text-[11px] text-muted md:group-hover:invisible">{b.lastConversationId ? relTime(b.lastActivityAt, locale) : ''}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className={`flex min-w-0 flex-1 items-center gap-1.5 text-[13px] ${b.waiting ? 'font-medium text-warn' : b.busy ? 'font-medium text-accent' : 'text-muted'}`}>
              {b.busy && !b.waiting && (
                <span className="relative flex size-2 shrink-0" aria-hidden="true">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-accent opacity-60" />
                  <span className="relative inline-flex size-2 rounded-full bg-accent" />
                </span>
              )}
              <span className="truncate">
                {b.waiting ? (
                  t('sidebar.waitingApproval')
                ) : b.busy ? (
                  t('sidebar.working')
                ) : draft ? (
                  <>
                    <span className="mr-1 font-medium text-err">{t('sidebar.draftPrefix')}</span>
                    {draft}
                  </>
                ) : (
                  b.preview || (b.groupTitle ? t('sidebar.inGroup', { title: b.groupTitle }) : null) || (botReady(b) ? t('sidebar.noMessages') : t('sidebar.noModelWarning'))
                )}
              </span>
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

export function GroupRow({
  g,
  active,
  activeTopicId,
  prefs,
  openMenu,
}: {
  g: GroupInfo;
  active: boolean;
  activeTopicId?: string | null;
  prefs: SidebarPrefs;
  openMenu: (x: number, y: number) => void;
}) {
  const { locale } = useI18n();
  const t = useMessages(shellMessages);
  const press = useLongPress(openMenu);
  const muted = prefs.muted.includes(g.id);
  const pinned = prefs.pinned.includes(g.id);
  const topics = Array.isArray(g.topics) ? g.topics : [];
  const hasMultipleTopics = topics.length > 1;
  // 默认折叠保持侧栏清爽；点击期次计数胶囊按需展开/收起
  const [expanded, setExpanded] = useState(false);
  const showTree = expanded && hasMultipleTopics;
  const visibleTopics = topics.slice(0, 6);
  const groupDraftMatch = useDraftMatch([
    g.latestTopicId ? `conv:${g.latestTopicId}` : null,
    `conv:${g.id}`,
    ...topics.map((topic) => `conv:${topic.id}`),
  ]);
  const groupDraft = groupDraftMatch.text;
  const draftTopicId = groupDraftMatch.key?.startsWith('conv:') ? groupDraftMatch.key.slice(5) : null;
  const targetHref = groupTopicHref(g.id, topics.find((t) => t.busy)?.id ?? draftTopicId ?? g.latestTopicId);

  return (
    <div className="space-y-0.5">
      <div className="group relative" onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY); }} {...press}>
        <Link
          href={targetHref}
          className={`flex items-center gap-3 rounded-xl px-2.5 py-2 transition select-none ${hasMultipleTopics ? 'pr-24 md:pr-14' : 'pr-14 md:pr-2.5'} ${active && !showTree ? 'bg-active' : active ? 'bg-active/60' : 'hover:bg-hover'}`}
        >
          <span className="relative size-11 shrink-0">
            {g.members.slice(0, 3).map((m, i) => (
              <span key={m.id} className="absolute rounded-full ring-2 ring-sidebar" style={{ left: [0, 18, 9][i], top: [0, 4, 20][i] }}>
                <Avatar id={m.id} emoji={m.avatar} size={24} working={g.busy} />
              </span>
            ))}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate font-medium">{g.title}</span>
              {pinned && <PinIcon className="size-3 shrink-0 self-center text-muted" />}
              {muted && <BellOffIcon className="size-3 shrink-0 self-center text-muted" />}
              {!hasMultipleTopics && <span className="ml-auto shrink-0 text-[11px] text-muted md:group-hover:invisible">{relTime(g.updatedAt, locale)}</span>}
            </span>
            <span className={`flex items-center gap-1.5 text-[13px] ${g.busy ? 'font-medium text-accent' : 'text-muted'}`}>
              {g.busy && (
                <span className="relative flex size-2 shrink-0" aria-hidden="true">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-accent opacity-60" />
                  <span className="relative inline-flex size-2 rounded-full bg-accent" />
                </span>
              )}
              <span className="truncate">
                {g.busy ? (
                  t('sidebar.discussing')
                ) : groupDraft ? (
                  <>
                    <span className="mr-1 font-medium text-err">{t('sidebar.draftPrefix')}</span>
                    {groupDraft}
                  </>
                ) : (
                  g.preview || t('sidebar.botCount', { count: g.members.length })
                )}
              </span>
            </span>
          </span>
        </Link>
        {hasMultipleTopics && (
          <button
            type="button"
            aria-label={expanded ? t('sidebar.collapseTopics') : t('sidebar.expandTopics')}
            aria-expanded={expanded}
            onClick={(e) => {
              e.stopPropagation();
              setExpanded((v) => !v);
            }}
            className="absolute top-1/2 right-13 inline-flex -translate-y-1/2 cursor-pointer items-center gap-0.5 rounded-full bg-hover px-1.5 py-0.5 text-[10px] font-normal text-muted transition hover:text-fg md:right-2 md:group-hover:right-9 md:group-focus-within:right-9"
          >
            <span className="tabular-nums">{g.topicCount ?? topics.length}</span>
            <ChevronDownIcon className={`size-2.5 transition ${expanded ? 'rotate-180' : ''}`} />
          </button>
        )}
        <MoreButton onOpen={openMenu} />
      </div>

      {showTree && (
        <div className="ml-5 space-y-0.5 border-l border-line/80 pl-2.5 pb-1">
          {visibleTopics.map((topic) => {
            const isCur = active && (activeTopicId ? activeTopicId === topic.id : topic.isRoot);
            return (
              <Link
                key={topic.id}
                href={groupTopicHref(g.id, topic.id)}
                className={`flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs transition ${
                  isCur ? 'bg-active font-medium text-fg' : 'text-muted hover:bg-hover hover:text-fg'
                }`}
              >
                <span className={`size-1.5 shrink-0 rounded-full ${topic.busy ? 'animate-pulse bg-accent' : isCur ? 'bg-accent/70' : 'bg-line'}`} />
                <span className="min-w-0 flex-1 truncate">{topic.isRoot ? t('sidebar.mainTopic') : topic.title}</span>
                {topic.taskTotal > 0 && (
                  <span className="shrink-0 rounded-full bg-panel px-1.5 text-[10px] tabular-nums text-muted">
                    {topic.taskDone}/{topic.taskTotal}
                  </span>
                )}
              </Link>
            );
          })}
          {topics.length > visibleTopics.length && (
            <Link href={targetHref} className="block rounded-lg px-2 py-1 text-[11px] text-muted hover:bg-hover hover:text-fg">
              {t('sidebar.moreTopics', { count: topics.length - visibleTopics.length })}
            </Link>
          )}
          <Link
            href={`/g/${g.id}?newTopic=1`}
            className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-accent/90 transition hover:bg-accent-soft/60 hover:text-accent"
          >
            <PlusIcon className="size-3 shrink-0" />
            <span>{t('sidebar.newTopicShort')}</span>
          </Link>
        </div>
      )}
    </div>
  );
}
