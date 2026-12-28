'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import { Dialog } from '@/components/dialog';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { Composer } from '@/components/composer';
import { CanvasContext, CanvasPanel } from '@/components/canvas-panel';
import { CloudCopiesProvider } from '@/components/cloud-artifacts';
import { PreviewConversationContext } from '@/components/markdown-preview';
import { BackIcon, ChevronDownIcon, EditIcon, GearIcon, ListIcon, MonitorIcon, PlusIcon, SmartphoneIcon, StarIcon, TrashIcon } from '@/components/icons';
import { LearnedStrip, type Feedback, type LearnedMemory } from '@/components/learning';
import { LiveView, type PickedElement } from '@/components/live-view';
import { MobileLiveView } from '@/components/mobile-live-view';
import { MessageList, ThreadSkeleton, UserBubble, type Speaker } from '@/components/messages';
import { RunLine, type RunInfo } from '@/components/run-status';
import { ApprovalCard, type ApprovalDecision } from '@/components/approval-card';
import { JumpToLatest, liveSteps, Turn, useStickToBottom } from '@/components/turn';
import {
  api,
  engineLabel,
  groupTopicHref,
  refreshSidebar,
  relTime,
  toolLabel,
  type Approval,
  type DecideOpts,
  type Attachment,
  type Bot,
  type ConversationDetail,
  type GroupTopic,
  type GroupTopicsResponse,
} from '@/lib/api';
import { BotContext } from '@/components/media';
import { GroupWorkspace, type WorkspaceTab } from '@/components/group-board';
import { useConversationRun } from '@/lib/conversation-run';
import { useI18n, useMessages } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { groupMessages } from '@/lib/i18n/locales/group';

/** 群聊：多个 Bot 和你在同一个协作空间里，支持按期次/话题独立推进 */
export default function GroupChatPage() {
  return (
    <Suspense fallback={<div className="p-6"><ThreadSkeleton /></div>}>
      <GroupChatRoute />
    </Suspense>
  );
}

function GroupChatRoute() {
  const { id } = useParams<{ id: string }>();
  const sp = useSearchParams();
  const activeId = sp.get('t') || id;
  const openNewTopic = sp.get('newTopic') === '1';
  return <GroupChat key={activeId} routeGroupId={id} id={activeId} openNewTopic={openNewTopic} />;
}

function GroupChat({ routeGroupId, id, openNewTopic }: { routeGroupId: string; id: string; openNewTopic?: boolean }) {
  const router = useRouter();
  const confirmDelete = useDeleteConfirmation();
  const { locale, t: tc } = useI18n();
  const t = useMessages(groupMessages);
  const tChat = useMessages(chatMessages);
  const [d, setD] = useState<ConversationDetail | null>(null);
  const [feedback, setFeedback] = useState<Record<string, Feedback>>({});
  const [learned, setLearned] = useState<LearnedMemory[]>([]);
  const [topicsData, setTopicsData] = useState<GroupTopicsResponse | null>(null);
  const [topicMenuOpen, setTopicMenuOpen] = useState(false);
  const [newTopicOpen, setNewTopicOpen] = useState(!!openNewTopic);
  const [renamingTopicId, setRenamingTopicId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [pending, setPending] = useState<{ text: string; attachments: Attachment[]; previews: Record<string, string> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  // 初次进入时只在拥有足够空间的宽屏展开右侧群聊工作区。
  const [workspaceOpen, setWorkspaceOpen] = useState<boolean | null>(null);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('board');
  // 群聊里任何成员发布的 Canvas 或云电脑画面都在右侧打开（和单聊一样，与工作区互斥）
  const [canvasId, setCanvasId] = useState<string | null>(null);
  const [screen, setScreen] = useState<{ open: boolean; control: boolean }>({ open: false, control: false });
  const [mobileScreen, setMobileScreen] = useState<{ open: boolean; control: boolean; deviceId?: string }>({ open: false, control: false });
  const [hasMobileDevices, setHasMobileDevices] = useState(false);
  useEffect(() => {
    api<{ id: string }[]>('/api/mobile/devices').then((list) => setHasMobileDevices(list.length > 0)).catch(() => {});
  }, []);
  const finishTakeover = useCallback(() => {
    const isDesktop = typeof window !== 'undefined' && window.matchMedia('(min-width: 64rem)').matches;
    setScreen((x) => (isDesktop ? { ...x, control: false } : { open: false, control: false }));
    setMobileScreen((x) => (isDesktop ? { ...x, control: false } : { open: false, control: false }));
  }, []);
  const openCanvas = useCallback((cid: string) => {
    setCanvasId(cid);
    setScreen((x) => (x.open ? { open: false, control: false } : x));
    setMobileScreen((x) => (x.open ? { open: false, control: false } : x));
  }, []);
  const canvasCtx = useMemo(() => ({ openId: canvasId, open: openCanvas }), [canvasId, openCanvas]);
  const [boardKey, setBoardKey] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const addFilesRef = useRef<((files: File[]) => void) | null>(null);
  const fillRef = useRef<((text: string, mode: 'replace' | 'quote' | 'append') => void) | null>(null);
  const [pickedElements, setPickedElements] = useState<PickedElement[]>([]);

  const detailRequest = useRef(0);
  const load = useCallback(async () => {
    const request = ++detailRequest.current;
    const detail = await api<ConversationDetail>(`/api/conversations/${id}`);
    if (request === detailRequest.current) {
      setD(detail);
      api<Feedback[]>(`/api/conversations/${id}/feedback`)
        .then((fb) => {
          if (detailRequest.current === request && Array.isArray(fb)) {
            setFeedback(Object.fromEntries(fb.map((f) => [f.messageId, f])));
          }
        })
        .catch(() => {});
      api<LearnedMemory[]>(`/api/conversations/${id}/learned`)
        .then((items) => {
          if (detailRequest.current === request && Array.isArray(items)) setLearned(items);
        })
        .catch(() => {});
    }
  }, [id]);

  const loadTopics = useCallback(async () => {
    try {
      const res = await api<GroupTopicsResponse>(`/api/groups/${routeGroupId}/topics`);
      if (Array.isArray(res?.topics)) setTopicsData(res);
    } catch {
      // 忽略静默错误（例如最小化的 mock 测试环境）
    }
  }, [routeGroupId]);

  useEffect(() => {
    load().catch((e) => setError(e.message));
    if (!document.hidden) api('/api/notifications/read', { method: 'POST', body: { conversationId: id } }).then(refreshSidebar).catch(() => {});
    return () => { ++detailRequest.current; };
  }, [id, load]);

  useEffect(() => {
    void loadTopics();
  }, [loadTopics, boardKey]);

  // 定时任务在群里新开话题时，通过 Shell 的全局 SSE 静默刷新话题列表（不打断当前查看）
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReload = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { void loadTopics(); }, 300);
    };
    const onTeamEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ type?: string }>).detail;
      if (detail?.type === 'reconnect' || detail?.type === 'groups-changed') scheduleReload();
    };
    window.addEventListener('openbot:team-event', onTeamEvent);
    window.addEventListener('focus', scheduleReload);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('openbot:team-event', onTeamEvent);
      window.removeEventListener('focus', scheduleReload);
    };
  }, [loadTopics]);

  // 规范化子话题 URL：如果直接访问 /g/<topicId>，自动归正到 /g/<rootId>?t=<topicId>，保证侧栏高亮和通知已读一致
  useEffect(() => {
    if (d?.isTopic && d.rootGroupId && routeGroupId !== d.rootGroupId && window.location.pathname === `/g/${routeGroupId}`) {
      router.replace(groupTopicHref(d.rootGroupId, d.id));
    }
  }, [d?.id, d?.isTopic, d?.rootGroupId, routeGroupId, router]);

  // 通过侧栏「＋ 新开一期」（?newTopic=1）进来时打开弹窗并清理 URL 参数
  useEffect(() => {
    if (!openNewTopic) return;
    setNewTopicOpen(true);
    if (window.location.pathname === `/g/${routeGroupId}`) {
      router.replace(groupTopicHref(routeGroupId, id === routeGroupId ? null : id));
    }
  }, [openNewTopic, routeGroupId, id, router]);

  const boardRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detailRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (boardRefreshTimer.current) clearTimeout(boardRefreshTimer.current);
    if (detailRefreshTimer.current) clearTimeout(detailRefreshTimer.current);
  }, []);

  const scheduleBoardRefresh = useCallback(() => {
    if (boardRefreshTimer.current) return;
    boardRefreshTimer.current = setTimeout(() => {
      boardRefreshTimer.current = null;
      setBoardKey((key) => key + 1);
    }, 400);
  }, []);

  const scheduleDetailRefresh = useCallback(() => {
    if (detailRefreshTimer.current) return;
    detailRefreshTimer.current = setTimeout(() => {
      detailRefreshTimer.current = null;
      load().catch((e) => setError(e.message));
    }, 200);
  }, [load]);

  const { runs: streamedRuns, liveByRun, synced, approvals, dismissApproval } = useConversationRun(id, (event) => {
    if (['run-snapshot', 'run-start', 'run-end', 'tool-result'].includes(event.type)) scheduleBoardRefresh();
    if (['run-snapshot', 'conversation-updated', 'run-queued', 'run-end'].includes(event.type)) scheduleDetailRefresh();
    if (event.type === 'approval-request' && event.toolName === 'request_human_takeover') {
      setCanvasId(null);
      setSettings(false);
      if ((event.input as any)?.target === 'mobile') {
        setScreen({ open: false, control: false });
        setMobileScreen({ open: true, control: true, deviceId: (event.input as any)?.deviceId });
      } else {
        setMobileScreen({ open: false, control: false });
        setScreen({ open: true, control: true });
      }
    }
    if (event.type === 'run-end') refreshSidebar();
  });
  const activeRuns = useMemo(
    () => (synced ? streamedRuns : (d?.activeRuns ?? (d?.activeRun ? [d.activeRun] : []))),
    [synced, streamedRuns, d?.activeRuns, d?.activeRun],
  );
  const activeRunIds = useMemo(() => new Set(activeRuns.map((r) => r.id)), [activeRuns]);
  const busyBotIds = useMemo(() => new Set(activeRuns.map((r) => r.botId).filter((x): x is string => !!x)), [activeRuns]);
  const runId = activeRuns[0]?.id ?? null;
  const liveBot = activeRuns[0]?.botId ?? null;

  const { hasNew, toBottom } = useStickToBottom(scroller, [d, liveByRun, activeRuns, approvals, pending], id);

  const members = d?.groupMembers ?? [];
  const speakers = useMemo(() => new Map<string, Speaker>(members.map((m) => [m.id, m])), [members]);
  const runInfoFor = (r: (typeof activeRuns)[number]): RunInfo => {
    const bot = r.botId ? speakers.get(r.botId) : undefined;
    const runApprovals = approvals.filter((a) => a.runId === r.id);
    const runForms = d?.userForms?.filter((form) => form.runId === r.id) ?? [];
    return {
      bot,
      avatarSize: 22,
      startedAt: r.createdAt,
      queued: r.status === 'queued',
      queueReason: r.reason,
      statusText: r.statusText,
      waitingForInput: runForms.some((form) => form.status === 'pending'),
      waiting: runApprovals[0] ? (runApprovals[0].toolName === 'request_human_takeover' ? tChat('page.takeoverCloud') : toolLabel(runApprovals[0].toolName, locale)) : null,
    };
  };

  const rootGroupId = d?.rootGroupId ?? topicsData?.rootGroupId ?? routeGroupId;
  const groupTitle = d?.rootGroupTitle ?? topicsData?.rootTitle ?? d?.title ?? '';
  const topics = topicsData?.topics ?? [];
  const currentTopic = topics.find((t) => t.id === id);
  const currentTopicLabel = currentTopic ? (currentTopic.isRoot ? t('chat.mainTopic') : currentTopic.title) : d?.isTopic ? d.title : t('chat.mainTopic');

  const switchTopic = (topicId: string) => {
    setTopicMenuOpen(false);
    setRenamingTopicId(null);
    if (topicId === id) return;
    router.push(groupTopicHref(rootGroupId, topicId));
  };

  const saveTopicTitle = async (topic: GroupTopic) => {
    const next = renameDraft.trim();
    setRenamingTopicId(null);
    if (!next || next === topic.title || topic.isRoot) return;
    await api(`/api/groups/${topic.id}`, { method: 'PATCH', body: { title: next } });
    await Promise.all([load(), loadTopics()]);
    refreshSidebar();
  };

  const removeTopic = async (topic: GroupTopic) => {
    if (topic.isRoot) return;
    const ok = await confirmDelete({ title: t('chat.deleteTopicTitle', { title: topic.title }), description: t('chat.deleteTopicDesc') });
    if (!ok) return;
    await api(`/api/conversations/${topic.id}`, { method: 'DELETE' });
    setTopicMenuOpen(false);
    await loadTopics();
    refreshSidebar();
    if (topic.id === id) router.push(`/g/${rootGroupId}`);
  };

  const mentionInComposer = useCallback((text: string) => {
    fillRef.current?.(text, 'append');
    if (!window.matchMedia('(min-width: 64rem)').matches) setWorkspaceOpen(false);
  }, []);

  async function send(text: string, attachments: Attachment[] = [], previews: Record<string, string> = {}, opts: { interrupt?: boolean } = {}) {
    setError(null);
    // Bot 发言中：消息会排队，服务器会立即把它写进群里
    if (!runId) setPending({ text, attachments, previews });
    toBottom();
    try {
      await api('/api/chat', { method: 'POST', body: { conversationId: id, text, attachments, interrupt: !!opts.interrupt } });
      await load();
      setPending(null);
    } catch (e: any) {
      setPending(null);
      setError(e.message);
    }
  }

  async function decide(a: Approval, decision: ApprovalDecision, opts: DecideOpts = {}) {
    // 没有权限处理（不是发起人、普通成员点了始终允许）时留着卡片，让有权限的人处理
    const ok = await api(`/api/approvals/${a.id}`, { method: 'POST', body: { decision, ...opts } }).then(() => true, (e) => (setError(e.message), false));
    if (ok) dismissApproval(a.id);
  }

  if (error && !d) return (
    <div className="p-4">
      <Link href="/" className="icon-btn size-11 md:hidden" aria-label={tc('back')}><BackIcon /></Link>
      <p className="p-2 text-err">{error}</p>
    </div>
  );

  const openWorkspaceTab = (tab: WorkspaceTab) => {
    setCanvasId(null);
    setWorkspaceTab(tab);
    setWorkspaceOpen(true);
    setSettings(false);
  };

  return (
    <PreviewConversationContext.Provider value={id}>
    <CloudCopiesProvider conversationId={id}>
    <CanvasContext.Provider value={canvasCtx}>
    <div className="flex h-full min-h-0">
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <header className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-16 items-center justify-between gap-2 bg-gradient-to-b from-bg via-bg/90 to-transparent px-3">
        <Link href="/" className="icon-btn pointer-events-auto max-md:size-11 md:hidden" aria-label={tc('back')}><BackIcon /></Link>
        {d && (
          <div className="pointer-events-auto relative flex min-w-0 flex-1 items-center justify-center">
            <button
              type="button"
              aria-label={t('chat.switchTopic')}
              aria-expanded={topicMenuOpen}
              onClick={() => { setTopicMenuOpen((v) => !v); setSettings(false); setRenamingTopicId(null); }}
              className="flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-full border border-line bg-panel py-1 pr-2.5 pl-1.5 shadow-soft transition hover:bg-hover md:min-h-9 md:pr-3"
            >
              <span className="hidden shrink-0 -space-x-2 min-[360px]:flex [&>span:nth-child(n+3)]:hidden md:[&>span:nth-child(n+3)]:block">
                {members.slice(0, 4).map((m) => <span key={m.id} className="rounded-full ring-2 ring-panel"><Avatar id={m.id} emoji={m.avatar} size={24} animated /></span>)}
              </span>
              <span className="truncate font-medium">{groupTitle}</span>
              {(topicsData?.project ?? d.groupProject)?.mode === 'relay' && (
                <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent" title={t('chat.relayTooltip')}>
                  {t('chat.relayBadge')}
                </span>
              )}
              {(topics.length > 1 || d.isTopic) && (
                <>
                  <span className="shrink-0 text-muted/50" aria-hidden="true">/</span>
                  <span className="max-w-[140px] truncate text-xs font-medium text-muted sm:max-w-[200px]">{currentTopicLabel}</span>
                </>
              )}
              {topics.length > 1 && <span className="shrink-0 rounded-full bg-hover px-1.5 text-[10px] tabular-nums text-muted">{topics.length}</span>}
              <ChevronDownIcon className={`size-3.5 shrink-0 text-muted transition ${topicMenuOpen ? 'rotate-180' : ''}`} />
            </button>
            {topicMenuOpen && (
              <>
                <div className="fixed inset-0 z-20" onClick={() => { setTopicMenuOpen(false); setRenamingTopicId(null); }} />
                <div className="absolute top-full left-1/2 z-30 mt-2 w-80 max-w-[calc(100vw-24px)] -translate-x-1/2 overflow-hidden rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
                  <div className="flex items-center justify-between px-2.5 py-1.5">
                    <span className="text-xs font-medium text-muted">{t('chat.topicsHeader')}</span>
                    <button
                      type="button"
                      onClick={() => { setTopicMenuOpen(false); setNewTopicOpen(true); }}
                      className="inline-flex cursor-pointer items-center gap-0.5 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent hover:brightness-95"
                    >
                      <PlusIcon className="size-3" /> {t('chat.newTopicShort')}
                    </button>
                  </div>
                  <div className="max-h-72 space-y-0.5 overflow-y-auto">
                    {(topics.length ? topics : [{ id: rootGroupId, title: groupTitle, isRoot: true, goal: '', taskDone: 0, taskTotal: 0, messageCount: d.messages.length, busy: !!runId, preview: '', createdAt: d.updatedAt, updatedAt: d.updatedAt }]).map((topic) => {
                      const active = topic.id === id;
                      const isRenaming = renamingTopicId === topic.id;
                      return (
                        <div key={topic.id} className={`group/topic flex items-center gap-1 rounded-xl px-2 py-1.5 transition ${active ? 'bg-active' : 'hover:bg-hover'}`}>
                          {isRenaming ? (
                            <input
                              autoFocus
                              className="input h-7 flex-1 text-xs"
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onBlur={() => void saveTopicTitle(topic)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void saveTopicTitle(topic);
                                if (e.key === 'Escape') setRenamingTopicId(null);
                              }}
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => switchTopic(topic.id)}
                              className="min-w-0 flex-1 cursor-pointer text-left"
                            >
                              <div className="flex items-center gap-1.5">
                                {topic.busy && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" />}
                                <span className={`truncate text-[13px] ${active ? 'font-semibold text-fg' : 'text-fg/90'}`}>
                                  {topic.isRoot ? t('chat.mainTopic') : topic.title}
                                </span>
                                {topic.taskTotal > 0 && (
                                  <span className="shrink-0 rounded-full bg-panel px-1.5 text-[10px] tabular-nums text-muted">
                                    {topic.taskDone}/{topic.taskTotal}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted">
                                <span className="min-w-0 flex-1 truncate">{topic.goal || topic.preview || t('chat.noMessages')}</span>
                                <span className="shrink-0">{relTime(topic.updatedAt, locale)}</span>
                              </div>
                            </button>
                          )}
                          {!topic.isRoot && !isRenaming && (
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover/topic:opacity-100 max-md:opacity-100">
                              <button
                                type="button"
                                aria-label={t('chat.renameTopicAria', { title: topic.title })}
                                title={t('chat.renameTopic')}
                                onClick={() => { setRenamingTopicId(topic.id); setRenameDraft(topic.title); }}
                                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-panel hover:text-fg"
                              >
                                <EditIcon className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label={t('chat.deleteTopicAria', { title: topic.title })}
                                title={t('chat.deleteTopic')}
                                onClick={() => void removeTopic(topic)}
                                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-panel hover:text-err"
                              >
                                <TrashIcon className="size-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
        <div className="pointer-events-auto flex items-center gap-0.5 rounded-full border border-line bg-panel/90 p-0.5 shadow-soft backdrop-blur-xs">
          {d && (
            <button
              type="button"
              className="icon-btn max-md:size-11"
              title={t('chat.newTopicAction')}
              aria-label={t('chat.newTopicAction')}
              onClick={() => { setNewTopicOpen(true); setTopicMenuOpen(false); setSettings(false); }}
            >
              <PlusIcon className="size-4" />
            </button>
          )}
          {d && (
            <button
              type="button"
              className={`icon-btn max-md:size-11 ${screen.open ? 'bg-active' : ''}`}
              title={tChat('page.cloudScreen')}
              aria-label={tChat('page.cloudScreen')}
              aria-expanded={screen.open}
              onClick={() => {
                setCanvasId(null);
                setSettings(false);
                setTopicMenuOpen(false);
                setScreen((x) => ({ open: !x.open, control: false }));
                setMobileScreen({ open: false, control: false });
              }}
            >
              <MonitorIcon className="size-4" />
            </button>
          )}
          {d && hasMobileDevices && (
            <button
              type="button"
              className={`icon-btn max-md:size-11 ${mobileScreen.open ? 'bg-active' : ''}`}
              title="手机画面"
              aria-label="手机画面"
              aria-expanded={mobileScreen.open}
              onClick={() => {
                setCanvasId(null);
                setSettings(false);
                setTopicMenuOpen(false);
                setScreen({ open: false, control: false });
                setMobileScreen((x) => ({ open: !x.open, control: false }));
              }}
            >
              <SmartphoneIcon className="size-4" />
            </button>
          )}
          {d && (
            <button
              type="button"
              className={`icon-btn max-md:size-11 ${!canvasId && !screen.open && !mobileScreen.open && (workspaceOpen === null ? 'lg:bg-active' : workspaceOpen ? 'bg-active' : '')}`}
              title={t('chat.workspaceTitle')}
              aria-label={t('chat.boardAria')}
              aria-expanded={canvasId || screen.open || mobileScreen.open ? false : workspaceOpen ?? undefined}
              onClick={() => {
                if (canvasId || screen.open || mobileScreen.open) {
                  setCanvasId(null);
                  setScreen({ open: false, control: false });
                  setMobileScreen({ open: false, control: false });
                  setWorkspaceOpen(true);
                  setSettings(false);
                  return;
                }
                const expanded = workspaceOpen ?? window.matchMedia('(min-width: 64rem)').matches;
                setWorkspaceOpen(!expanded);
                setSettings(false);
              }}
            >
              <ListIcon />
            </button>
          )}
          <button type="button" className="icon-btn max-md:size-11" title={t('chat.groupSettings')} aria-label={t('chat.groupSettings')} onClick={() => { setSettings(!settings); setTopicMenuOpen(false); }}>
            <GearIcon />
          </button>
        </div>
        {settings && d && (
          <GroupSettings
            rootGroupId={rootGroupId}
            rootTitle={groupTitle}
            detail={d}
            onClose={() => setSettings(false)}
            onChanged={() => { load(); loadTopics(); refreshSidebar(); setBoardKey((k) => k + 1); }}
            onDeleted={() => { refreshSidebar(); router.push('/'); }}
          />
        )}
      </header>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-2.5 px-4 pt-20 pb-6">
          {!d && !error && <ThreadSkeleton />}
          {d && d.messages.length === 0 && !pending && (
            <div className="flex flex-col items-center pt-[8vh] pb-6 text-center">
              <div className="flex -space-x-3">{members.map((m) => <span key={m.id} className="rounded-full ring-4 ring-bg"><Avatar id={m.id} emoji={m.avatar} size={56} animated /></span>)}</div>
              <div className="mt-3 text-xl font-semibold">{d.isTopic ? d.title : groupTitle}</div>
              {d.isTopic && <div className="mt-0.5 text-xs text-muted">{t('chat.topicBelongsTo', { title: groupTitle })}</div>}
              <p className="mt-1.5 max-w-md text-muted">
                {t('chat.emptyIntroBefore', { name: members[0]?.name ?? '' })}<b>{t('chat.emptyIntroMention')}</b>{t('chat.emptyIntroAfter')}
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => fillRef.current?.(t('chat.quickGoalPrompt'), 'replace')}
                  className="cursor-pointer rounded-full border border-line bg-panel px-3 py-1.5 text-xs text-muted transition hover:bg-hover hover:text-fg"
                >
                  {t('chat.quickGoal')}
                </button>
                <button
                  type="button"
                  onClick={() => setNewTopicOpen(true)}
                  className="cursor-pointer rounded-full border border-line bg-panel px-3 py-1.5 text-xs text-muted transition hover:bg-hover hover:text-fg"
                >
                  {t('chat.quickNewTopic')}
                </button>
                <button
                  type="button"
                  onClick={() => openWorkspaceTab('routines')}
                  className="cursor-pointer rounded-full border border-line bg-panel px-3 py-1.5 text-xs text-muted transition hover:bg-hover hover:text-fg"
                >
                  {t('chat.quickRoutines')}
                </button>
                <button
                  type="button"
                  onClick={() => openWorkspaceTab('members')}
                  className="cursor-pointer rounded-full border border-line bg-panel px-3 py-1.5 text-xs text-muted transition hover:bg-hover hover:text-fg"
                >
                  {t('chat.quickMembers')}
                </button>
              </div>
            </div>
          )}
          {d && (
            <MessageList
              messages={d.messages.filter((message) => !message.runId || !activeRunIds.has(message.runId) || message.role === 'user')}
              userForms={d.userForms}
              workdirSnapshots={d.workdirSnapshots}
              secretRequests={d.secretRequests}
              runStats={d.runStats}
              runArtifacts={d.runArtifacts}
              speakers={speakers}
              busyBotIds={busyBotIds}
              authors={d.authors}
              feedback={feedback}
              onResume={(prompt, target) => {
                if (target?.runId) {
                  setError(null);
                  void api(`/api/runs/${target.runId}/retry`, { method: 'POST', body: { prompt } })
                    .then(() => load())
                    .catch((e: any) => setError(e?.message ?? String(e)));
                  return;
                }
                const member = target?.botId ? members.find((m) => m.id === target.botId) : undefined;
                const prefix = member ? `@${member.name} ` : '';
                void send(`${prefix}${prompt}`);
              }}
              onRetry={(target) => {
                if (target?.runId) {
                  setError(null);
                  void api(`/api/runs/${target.runId}/retry`, { method: 'POST', body: {} })
                    .then(() => load())
                    .catch((e: any) => setError(e?.message ?? String(e)));
                  return;
                }
                const member = target?.botId ? members.find((m) => m.id === target.botId) : undefined;
                const prefix = member ? `@${member.name} ` : '';
                void send(`${prefix}${t('chat.retryPrompt')}`);
              }}
              onFormFallbackSend={(text) => send(text)}
            />
          )}
          {d && !runId && <LearnedStrip items={learned} showBot onChange={() => void load()} />}
          {pending && <UserBubble text={pending.text} attachments={pending.attachments} localPreviews={pending.previews} />}
          {activeRuns.map((active) => {
            const runLive = liveByRun[active.id] ?? [];
            const runForms = d?.userForms?.filter((form) => form.runId === active.id) ?? [];
            const runSecrets = d?.secretRequests?.filter((req) => req.runId === active.id) ?? [];
            const runApprovals = approvals.filter((a) => a.runId === active.id);
            const runBot = active.botId ? speakers.get(active.botId) : undefined;
            const info = runInfoFor(active);
            const hasLiveContent = runLive.length > 0 || runForms.length > 0 || runSecrets.length > 0;
            return (
              <BotContext.Provider key={active.id} value={active.botId ?? null}>
                <div className="space-y-1.5">
                  {hasLiveContent ? (
                    <>
                      {runBot && (
                        <div className="flex items-center gap-1.5 pt-1 text-xs font-medium text-muted">
                          <Avatar id={runBot.id} emoji={runBot.avatar} size={20} />
                          <span>{runBot.name}</span>
                          {activeRuns.length > 1 && (
                            <button
                              type="button"
                              onClick={() => void api(`/api/runs/${active.id}/cancel`, { method: 'POST' })}
                              className="ml-auto cursor-pointer rounded-full border border-line px-2 py-0.5 text-[11px] font-normal text-muted transition hover:bg-hover hover:text-fg"
                            >
                              {tc('stop')}
                            </button>
                          )}
                        </div>
                      )}
                      <Turn userForms={runForms} secretRequests={runSecrets} steps={liveSteps(runLive)} live streaming runInfo={info} onFormFallbackSend={(text) => send(text)} />
                    </>
                  ) : runApprovals.length === 0 ? (
                    <div className="flex items-center gap-2">
                      <div className="min-w-0 flex-1"><RunLine info={info} /></div>
                      {activeRuns.length > 1 && (
                        <button
                          type="button"
                          onClick={() => void api(`/api/runs/${active.id}/cancel`, { method: 'POST' })}
                          className="shrink-0 cursor-pointer rounded-full border border-line px-2 py-0.5 text-[11px] text-muted transition hover:bg-hover hover:text-fg"
                        >
                          {tc('stop')}
                        </button>
                      )}
                    </div>
                  ) : null}
                  {runApprovals.map((a) =>
                    a.toolName === 'request_human_takeover' ? (
                      <div key={a.id} className="space-y-3 rounded-2xl border border-accent/40 bg-accent-soft p-4">
                        <div className="font-medium">{tChat('page.takeoverTitle', { name: runBot?.name ?? 'Bot' })}</div>
                        <p className="text-sm">{String((a.input as any)?.reason ?? '')}</p>
                        <div className="flex flex-wrap gap-2">
                          {(a.input as any)?.target === 'mobile' ? (
                            <button className="btn" onClick={() => { setCanvasId(null); setSettings(false); setScreen({ open: false, control: false }); setMobileScreen({ open: true, control: true, deviceId: (a.input as any)?.deviceId }); }}><SmartphoneIcon className="size-4" /> 打开手机画面</button>
                          ) : (
                            <button className="btn" onClick={() => { setCanvasId(null); setSettings(false); setMobileScreen({ open: false, control: false }); setScreen({ open: true, control: true }); }}><MonitorIcon className="size-4" /> {tChat('page.openLiveView')}</button>
                          )}
                          <button className="btn-primary" onClick={() => { decide(a, 'approve'); finishTakeover(); }}>{tChat('page.handBackToBot')}</button>
                          <button className="btn-danger" onClick={() => decide(a, 'deny')}>{tc('cancel')}</button>
                        </div>
                      </div>
                    ) : (
                      <ApprovalCard key={a.id} a={a} who={runBot?.name ?? 'Bot'} onDecide={(decision, o) => decide(a, decision, o)} />
                    ),
                  )}
                </div>
              </BotContext.Provider>
            );
          })}
          {!activeRuns.length && !!pending && <RunLine info={{ avatarSize: 22 }} />}
          {d?.activeDelegations && d.activeDelegations.length > 0 && (
            <div className="space-y-1.5 rounded-2xl border border-line bg-sidebar/60 px-3 py-2 text-xs">
              <div className="flex items-center justify-between">
                <div className="text-[11px] font-medium text-muted">后台并行子任务（{d.activeDelegations.length}）</div>
                <button
                  type="button"
                  onClick={() => void api(`/api/groups/${id}/stop`, { method: 'POST' }).then(() => load())}
                  className="cursor-pointer rounded-full px-2 py-0.5 text-[11px] text-muted transition hover:bg-hover hover:text-fg"
                >
                  全部停止
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {d.activeDelegations.map((sub) => {
                  const sp = speakers.get(sub.botId);
                  return (
                    <div key={sub.runId} className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel py-1 pr-1.5 pl-2">
                      <span className="size-1.5 animate-pulse rounded-full bg-accent" />
                      {sp && <Avatar id={sp.id} emoji={sp.avatar} size={16} />}
                      <Link href={`/c/${sub.conversationId}`} className="font-medium text-fg hover:text-accent hover:underline">
                        {sub.botName}
                      </Link>
                      <span className="text-[11px] text-muted">
                        {sub.waitingForInput ? '等待回复' : sub.status === 'waiting_approval' ? '等待审批' : sub.status === 'queued' ? '排队中' : '运行中'}
                      </span>
                      <button
                        type="button"
                        onClick={() => void api(`/api/runs/${sub.runId}/cancel`, { method: 'POST' }).then(() => load())}
                        className="ml-0.5 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-muted transition hover:bg-hover hover:text-fg"
                      >
                        {tc('stop')}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {error && <div className="mx-auto w-fit rounded-full bg-err/10 px-3 py-1.5 text-sm text-err">{error}</div>}
          <JumpToLatest show={hasNew} onClick={toBottom} />
        </div>
      </div>

      <Composer
        name={d ? t('chat.composerName', { name: d.isTopic ? d.title : groupTitle }) : ''}
        draftKey={`conv:${id}`}
        disabled={!d}
        running={activeRuns.length > 0}
        isDraftBusy={(draft) => {
          const found: { id: string; at: number }[] = [];
          const used: [number, number][] = [];
          for (const m of [...members].sort((a, b) => b.name.length - a.name.length)) {
            const token = `@${m.name}`;
            let from = 0;
            while (from < draft.length) {
              const at = draft.indexOf(token, from);
              if (at < 0) break;
              const end = at + token.length;
              if (!used.some(([s, e]) => at < e && end > s)) {
                found.push({ id: m.id, at });
                used.push([at, end]);
                break;
              }
              from = at + 1;
            }
          }
          const targetId = found.sort((a, b) => a.at - b.at)[0]?.id ?? members[0]?.id;
          return Boolean(targetId && busyBotIds.has(targetId));
        }}
        onSend={send}
        onStop={() => { void api(`/api/groups/${id}/stop`, { method: 'POST' }).then(() => load()); }}
        skills={[]}
        addFilesRef={addFilesRef}
        fillRef={fillRef}
        pickedElements={pickedElements}
        onRemovePickedElement={(id) => setPickedElements((prev) => prev.filter((x) => x.id !== id))}
        onClearPickedElements={() => setPickedElements([])}
        mentions={members}
        queueWhileRunning
      />
    </div>
    {workspaceOpen !== false && !canvasId && !screen.open && !mobileScreen.open && d && (
      <>
        {workspaceOpen === true && (
          <button type="button" className="fixed inset-0 z-30 bg-black/35 lg:hidden" onClick={() => setWorkspaceOpen(false)} aria-label={t('chat.closeWorkspaceBackdrop')} />
        )}
        <div className={`mobile-panel fixed inset-y-0 right-0 z-40 w-full max-w-[420px] border-l border-line shadow-soft lg:static lg:z-auto lg:w-[372px] lg:shrink-0 lg:shadow-none xl:w-[400px] ${workspaceOpen === null ? 'hidden lg:block' : ''}`}>
          <GroupWorkspace
            groupId={id}
            rootGroupId={rootGroupId}
            project={topicsData ? topicsData.project : (d.groupProject ?? null)}
            members={members}
            liveBotId={liveBot}
            liveBotIds={busyBotIds}
            refreshKey={boardKey}
            tab={workspaceTab}
            onTabChange={setWorkspaceTab}
            onClose={() => setWorkspaceOpen(false)}
            onMention={mentionInComposer}
            onRun={() => { load().catch(() => {}); }}
            onMembersChanged={() => { load().catch(() => {}); loadTopics(); refreshSidebar(); setBoardKey((k) => k + 1); }}
            onProjectChanged={() => { load().catch(() => {}); loadTopics(); }}
            onOpenSettings={() => setSettings(true)}
          />
        </div>
      </>
    )}
    {screen.open && (
      <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(50vw,720px)] lg:shrink-0 lg:border-l lg:border-line">
        <LiveView
          onClose={() => setScreen({ open: false, control: false })}
          control={screen.control}
          onControlChange={(control) => setScreen((x) => ({ ...x, control }))}
          botId={liveBot ?? members[0]?.id}
          onPickElement={(el) => setPickedElements((prev) => [...prev.filter((x) => x.selector !== el.selector || x.x !== el.x || x.y !== el.y), el].slice(-6))}
          banner={approvals
            .filter((a) => a.toolName === 'request_human_takeover')
            .map((a) => (
              <div key={a.id} className="flex items-center justify-between gap-3 border-b border-line bg-accent-soft px-3 py-2 text-sm">
                <span>{String((a.input as any)?.reason ?? '')}</span>
                <button className="btn-primary" onClick={() => { decide(a, 'approve'); finishTakeover(); }}>{tChat('page.handBackToBot')}</button>
              </div>
            ))}
        />
      </div>
    )}
    {mobileScreen.open && (
      <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(36vw,420px)] lg:shrink-0 lg:border-l lg:border-line">
        <MobileLiveView
          initialDeviceId={mobileScreen.deviceId}
          onClose={() => setMobileScreen({ open: false, control: false })}
          control={mobileScreen.control}
          onControlChange={(control) => setMobileScreen((x) => ({ ...x, control }))}
          botId={liveBot ?? members[0]?.id}
          banner={approvals
            .filter((a) => a.toolName === 'request_human_takeover' && (a.input as any)?.target === 'mobile')
            .map((a) => (
              <div key={a.id} className="flex items-center justify-between gap-3 border-b border-line bg-accent-soft px-3 py-2 text-sm">
                <span>📱 {String((a.input as any)?.reason ?? '')}</span>
                <button className="btn-primary" onClick={() => { decide(a, 'approve'); finishTakeover(); }}>{tChat('page.handBackToBot')}</button>
              </div>
            ))}
        />
      </div>
    )}
    {canvasId && (
      <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(50vw,780px)] lg:shrink-0 lg:border-l lg:border-line">
        <CanvasPanel id={canvasId} onClose={() => setCanvasId(null)} busy={!!runId} onSend={(text) => { send(text); }} />
      </div>
    )}
    </div>
    {newTopicOpen && (
      <NewTopicDialog
        rootGroupId={rootGroupId}
        nextIndex={topics.length + 1}
        onClose={() => setNewTopicOpen(false)}
        onCreated={(topicId) => {
          setNewTopicOpen(false);
          refreshSidebar();
          router.push(`/g/${rootGroupId}?t=${topicId}`);
        }}
      />
    )}
    </CanvasContext.Provider>
      </CloudCopiesProvider>
    </PreviewConversationContext.Provider>
  );
}

function NewTopicDialog({
  rootGroupId,
  nextIndex,
  onClose,
  onCreated,
}: {
  rootGroupId: string;
  nextIndex: number;
  onClose: () => void;
  onCreated: (topicId: string) => void;
}) {
  const { t: tc } = useI18n();
  const t = useMessages(groupMessages);
  const [title, setTitle] = useState(() => t('chat.defaultTopicTitle', { n: nextIndex }));
  const [goal, setGoal] = useState('');
  const [openingMessage, setOpeningMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit() {
    if (!title.trim()) return;
    setSaving(true);
    setErr(null);
    try {
      const res = await api<{ topic: { id: string } }>(`/api/groups/${rootGroupId}/topics`, {
        method: 'POST',
        body: {
          title: title.trim(),
          ...(goal.trim() ? { goal: goal.trim() } : {}),
          ...(openingMessage.trim() ? { openingMessage: openingMessage.trim() } : {}),
        },
      });
      onCreated(res.topic.id);
    } catch (e: any) {
      setErr(e?.message ?? t('chat.createFailed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={t('chat.newTopicDialogTitle')}
      className="max-w-md"
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" disabled={saving} onClick={onClose}>{tc('cancel')}</button>
          <button type="button" className="btn-primary" disabled={saving || !title.trim()} onClick={() => void submit()}>
            {saving ? t('chat.creating') : t('chat.createAndEnter')}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-xs text-muted">
          {t('chat.newTopicDesc')}
        </p>
        <label className="block">
          <span className="label">{t('chat.topicNameLabel')}</span>
          <input
            data-dialog-focus
            className="input"
            placeholder={t('chat.topicNamePlaceholder')}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && title.trim()) void submit(); }}
          />
        </label>
        <label className="block">
          <span className="label">{t('chat.topicGoalLabel')}</span>
          <input className="input" placeholder={t('chat.topicGoalPlaceholder')} value={goal} onChange={(e) => setGoal(e.target.value)} />
        </label>
        <label className="block">
          <span className="label">{t('chat.openingMessageLabel')}</span>
          <textarea className="input min-h-[72px] resize-y" placeholder={t('chat.openingMessagePlaceholder')} value={openingMessage} onChange={(e) => setOpeningMessage(e.target.value)} />
        </label>
        {err && <div className="text-xs text-err">{err}</div>}
      </div>
    </Dialog>
  );
}

function GroupSettings({ rootGroupId, rootTitle, detail, onClose, onChanged, onDeleted }: { rootGroupId: string; rootTitle: string; detail: ConversationDetail; onClose: () => void; onChanged: () => void; onDeleted: () => void }) {
  const confirmDelete = useDeleteConfirmation();
  const { locale, t: tc } = useI18n();
  const t = useMessages(groupMessages);
  const tChat = useMessages(chatMessages);
  const [title, setTitle] = useState(rootTitle);
  const [bots, setBots] = useState<Bot[]>([]);
  const [sel, setSel] = useState<string[]>(detail.members ?? []);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tplSaved, setTplSaved] = useState(false);
  useEffect(() => { api<Bot[]>('/api/bots').then(setBots); }, []);
  const isRelay = detail.groupProject?.mode === 'relay';
  const toggle = (bid: string) => setSel((s) => (s.includes(bid) ? s.filter((x) => x !== bid) : s.length >= 6 ? s : [...s, bid]));
  const setCoordinator = (bid: string) => setSel((s) => [bid, ...s.filter((x) => x !== bid)]);
  const moveMember = (bid: string, delta: -1 | 1) =>
    setSel((s) => {
      const idx = s.indexOf(bid);
      const nextIdx = idx + delta;
      if (idx < 0 || nextIdx < 0 || nextIdx >= s.length) return s;
      const copy = [...s];
      [copy[idx], copy[nextIdx]] = [copy[nextIdx], copy[idx]];
      return copy;
    });
  const orderedBots = useMemo(() => {
    const byId = new Map(bots.map((b) => [b.id, b]));
    const selected = sel.map((id) => byId.get(id)).filter((b): b is Bot => !!b);
    const unselected = bots.filter((b) => !sel.includes(b.id));
    return [...selected, ...unselected];
  }, [bots, sel]);

  async function save() {
    setErr(null);
    setSaving(true);
    try {
      await api(`/api/groups/${rootGroupId}`, { method: 'PATCH', body: { title, botIds: sel } });
      onChanged();
      onClose();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="pointer-events-auto fixed inset-0 z-30" onClick={onClose} />
      <div className="pointer-events-auto absolute top-14 left-1/2 z-40 w-88 max-w-[calc(100vw-24px)] -translate-x-1/2 space-y-3 rounded-2xl border border-line bg-panel p-4 shadow-soft">
        <label className="block">
          <span className="label">{t('chat.groupNameLabel')}</span>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="label mb-0">{t('chat.membersCount', { count: sel.length })}</span>
            <span className="text-[11px] text-muted">{isRelay ? t('chat.relayOrderHint') : t('chat.coordinatorHint')}</span>
          </div>
          <div className="max-h-60 space-y-1 overflow-y-auto">
            {orderedBots.map((b) => {
              const idx = sel.indexOf(b.id);
              const checked = idx >= 0;
              const isCoord = idx === 0;
              return (
                <div key={b.id} className="flex items-center gap-1.5 rounded-xl px-2 py-1.5 hover:bg-hover">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                    <input type="checkbox" checked={checked} onChange={() => toggle(b.id)} />
                    <Avatar id={b.id} emoji={b.avatar} size={24} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{b.name}</span>
                      <span className="block truncate text-[11px] text-muted">{engineLabel(b.engine, locale)}</span>
                    </span>
                  </label>
                  {checked && (
                    <div className="flex shrink-0 items-center gap-1">
                      {isRelay ? (
                        <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">{t('chat.relayLeg', { n: idx + 1 })}</span>
                      ) : isCoord ? (
                        <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">{t('chat.coordinator')}</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setCoordinator(b.id)}
                          className="inline-flex cursor-pointer items-center gap-0.5 rounded-full border border-line bg-panel px-2 py-0.5 text-[10px] text-muted transition hover:bg-hover hover:text-fg"
                        >
                          <StarIcon className="size-2.5" /> {t('chat.coordinator')}
                        </button>
                      )}
                      {sel.length > 1 && (
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            aria-label={t('chat.moveUpAria', { name: b.name })}
                            title={t('chat.moveUpTitle')}
                            disabled={idx === 0}
                            onClick={() => moveMember(b.id, -1)}
                            className="flex size-5 items-center justify-center rounded border border-line text-[10px] text-muted transition hover:bg-panel hover:text-fg disabled:opacity-30"
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            aria-label={t('chat.moveDownAria', { name: b.name })}
                            title={t('chat.moveDownTitle')}
                            disabled={idx === sel.length - 1}
                            onClick={() => moveMember(b.id, 1)}
                            className="flex size-5 items-center justify-center rounded border border-line text-[10px] text-muted transition hover:bg-panel hover:text-fg disabled:opacity-30"
                          >
                            ↓
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        {err && <div className="text-xs text-err">{err}</div>}
        <div className="flex gap-2">
          <button type="button" className="btn-primary flex-1" onClick={() => void save()} disabled={saving || sel.length < 2 || sel.length > 6 || !title.trim()}>
            {saving ? tc('saving') : tc('save')}
          </button>
          <button
            type="button"
            className="btn text-xs"
            disabled={tplSaved}
            title={t('chat.saveTemplateTitle')}
            onClick={async () => {
              setErr(null);
              try {
                await api('/api/group-templates', { method: 'POST', body: { fromGroupId: rootGroupId } });
                setTplSaved(true);
              } catch (e: any) {
                setErr(e.message);
              }
            }}
          >
            {tplSaved ? t('chat.templateSaved') : t('chat.saveAsTemplate')}
          </button>
          <button
            type="button"
            className="btn-danger"
            onClick={async () => {
              if (await confirmDelete({ title: t('chat.deleteGroupTitle'), description: t('chat.deleteGroupDesc') })) {
                await api(`/api/conversations/${rootGroupId}`, { method: 'DELETE' });
                onDeleted();
              }
            }}
          >
            {tc('delete')}
          </button>
        </div>
      </div>
    </>
  );
}
