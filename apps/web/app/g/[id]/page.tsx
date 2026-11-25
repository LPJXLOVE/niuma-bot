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
import { BackIcon, ChevronDownIcon, EditIcon, GearIcon, ListIcon, PlusIcon, StarIcon, TrashIcon } from '@/components/icons';
import { LearnedStrip, type Feedback, type LearnedMemory } from '@/components/learning';
import { MessageList, ThreadSkeleton, UserBubble, type Speaker } from '@/components/messages';
import { RunLine, type RunInfo } from '@/components/run-status';
import { ApprovalCard } from '@/components/approval-card';
import { JumpToLatest, liveSteps, Turn, useStickToBottom } from '@/components/turn';
import {
  api,
  ENGINE_LABEL,
  groupTopicHref,
  refreshSidebar,
  relTime,
  toolLabel,
  type Approval,
  type Attachment,
  type Bot,
  type ConversationDetail,
  type GroupTopic,
  type GroupTopicsResponse,
} from '@/lib/api';
import { BotContext } from '@/components/media';
import { GroupWorkspace, type WorkspaceTab } from '@/components/group-board';
import { useConversationRun } from '@/lib/conversation-run';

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
  const [d, setD] = useState<ConversationDetail | null>(null);
  const [feedback, setFeedback] = useState<Record<string, Feedback>>({});
  const [learned, setLearned] = useState<LearnedMemory[]>([]);
  const [topicsData, setTopicsData] = useState<GroupTopicsResponse | null>(null);
  const [topicMenuOpen, setTopicMenuOpen] = useState(false);
  const [newTopicOpen, setNewTopicOpen] = useState(!!openNewTopic);
  const [renamingTopicId, setRenamingTopicId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [dismissedLongHint, setDismissedLongHint] = useState<Set<string>>(() => new Set());
  const [pending, setPending] = useState<{ text: string; attachments: Attachment[]; previews: Record<string, string> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  // 初次进入时只在拥有足够空间的宽屏展开右侧群聊工作区。
  const [workspaceOpen, setWorkspaceOpen] = useState<boolean | null>(null);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('board');
  // 群聊里任何成员发布的 Canvas 都在右侧打开（和单聊一样）
  const [canvasId, setCanvasId] = useState<string | null>(null);
  const openCanvas = useCallback((cid: string) => { setCanvasId(cid); }, []);
  const canvasCtx = useMemo(() => ({ openId: canvasId, open: openCanvas }), [canvasId, openCanvas]);
  const [boardKey, setBoardKey] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const addFilesRef = useRef<((files: File[]) => void) | null>(null);
  const fillRef = useRef<((text: string, mode: 'replace' | 'quote' | 'append') => void) | null>(null);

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
  }, [id, load]);

  useEffect(() => {
    void loadTopics();
  }, [loadTopics, boardKey]);

  // 规范化子话题 URL：如果直接访问 /g/<topicId>，自动归正到 /g/<rootId>?t=<topicId>，保证侧栏高亮和通知已读一致
  useEffect(() => {
    if (d?.isTopic && d.rootGroupId && routeGroupId !== d.rootGroupId) {
      router.replace(groupTopicHref(d.rootGroupId, d.id));
    }
  }, [d?.id, d?.isTopic, d?.rootGroupId, routeGroupId, router]);

  // 通过侧栏「＋ 新开一期」（?newTopic=1）进来时打开弹窗并清理 URL 参数
  useEffect(() => {
    if (!openNewTopic) return;
    setNewTopicOpen(true);
    router.replace(groupTopicHref(routeGroupId, id === routeGroupId ? null : id));
  }, [openNewTopic, routeGroupId, id, router]);

  const { run: streamedRun, synced, live, approvals, dismissApproval } = useConversationRun(id, (event) => {
    if (['run-snapshot', 'run-start', 'run-end', 'tool-result'].includes(event.type)) setBoardKey((key) => key + 1);
    if (['run-snapshot', 'conversation-updated', 'run-queued', 'run-end'].includes(event.type)) load().catch((e) => setError(e.message));
    if (event.type === 'run-end') refreshSidebar();
  });
  const run = synced ? streamedRun : d?.activeRun;
  const runId = run?.id ?? null;
  const activeForms = d?.userForms?.filter((form) => form.runId === runId) ?? [];
  const activeSecretRequests = d?.secretRequests?.filter((req) => req.runId === runId) ?? [];
  const liveBot = run?.botId ?? null;

  const { hasNew, toBottom } = useStickToBottom(scroller, [d, live, approvals, pending], id);

  const members = d?.groupMembers ?? [];
  const speakers = useMemo(() => new Map<string, Speaker>(members.map((m) => [m.id, m])), [members]);
  const lb = liveBot ? speakers.get(liveBot) : undefined;
  const runInfo: RunInfo = { bot: lb, avatarSize: 22, startedAt: run?.createdAt, queued: run?.status === 'queued', waitingForInput: activeForms.some((form) => form.status === 'pending'), waiting: approvals[0] ? toolLabel(approvals[0].toolName) : null };

  const rootGroupId = d?.rootGroupId ?? topicsData?.rootGroupId ?? routeGroupId;
  const groupTitle = d?.rootGroupTitle ?? topicsData?.rootTitle ?? d?.title ?? '';
  const topics = topicsData?.topics ?? [];
  const currentTopic = topics.find((t) => t.id === id);
  const currentTopicLabel = currentTopic ? (currentTopic.isRoot ? '综合（主话题）' : currentTopic.title) : d?.isTopic ? d.title : '综合（主话题）';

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
    const ok = await confirmDelete({ title: `删除话题「${topic.title}」？`, description: '这个话题里的消息和看板会一起删除，不影响群内其他期次。' });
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

  async function decide(a: Approval, decision: 'approve' | 'deny' | 'always') {
    await api(`/api/approvals/${a.id}`, { method: 'POST', body: { decision } }).catch((e) => setError(e.message));
    dismissApproval(a.id);
  }

  if (error && !d) return (
    <div className="p-4">
      <Link href="/" className="icon-btn size-11 md:hidden" aria-label="返回"><BackIcon /></Link>
      <p className="p-2 text-err">{error}</p>
    </div>
  );

  const openWorkspaceTab = (t: WorkspaceTab) => {
    setCanvasId(null);
    setWorkspaceTab(t);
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
        <Link href="/" className="icon-btn pointer-events-auto max-md:size-11 md:hidden" aria-label="返回"><BackIcon /></Link>
        {d && (
          <div className="pointer-events-auto relative flex min-w-0 flex-1 items-center justify-center">
            <button
              type="button"
              aria-label="切换期次或话题"
              aria-expanded={topicMenuOpen}
              onClick={() => { setTopicMenuOpen((v) => !v); setSettings(false); setRenamingTopicId(null); }}
              className="flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-full border border-line bg-panel py-1 pr-2.5 pl-1.5 shadow-soft transition hover:bg-hover md:min-h-9 md:pr-3"
            >
              <span className="hidden shrink-0 -space-x-2 min-[360px]:flex [&>span:nth-child(n+3)]:hidden md:[&>span:nth-child(n+3)]:block">
                {members.slice(0, 4).map((m) => <span key={m.id} className="rounded-full ring-2 ring-panel"><Avatar id={m.id} emoji={m.avatar} size={24} /></span>)}
              </span>
              <span className="truncate font-medium">{groupTitle}</span>
              {(topicsData?.project ?? d.groupProject)?.mode === 'relay' && (
                <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent" title="顺序接力模式：按成员顺序自动逐棒推进">
                  接力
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
                    <span className="text-xs font-medium text-muted">群内期次 / 话题（按最近活跃）</span>
                    <button
                      type="button"
                      onClick={() => { setTopicMenuOpen(false); setNewTopicOpen(true); }}
                      className="inline-flex cursor-pointer items-center gap-0.5 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent hover:brightness-95"
                    >
                      <PlusIcon className="size-3" /> 新开一期
                    </button>
                  </div>
                  <div className="max-h-72 space-y-0.5 overflow-y-auto">
                    {(topics.length ? topics : [{ id: rootGroupId, title: groupTitle, isRoot: true, goal: '', taskDone: 0, taskTotal: 0, messageCount: d.messages.length, busy: !!runId, preview: '', createdAt: d.updatedAt, updatedAt: d.updatedAt }]).map((t) => {
                      const active = t.id === id;
                      const isRenaming = renamingTopicId === t.id;
                      return (
                        <div key={t.id} className={`group/topic flex items-center gap-1 rounded-xl px-2 py-1.5 transition ${active ? 'bg-active' : 'hover:bg-hover'}`}>
                          {isRenaming ? (
                            <input
                              autoFocus
                              className="input h-7 flex-1 text-xs"
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onBlur={() => void saveTopicTitle(t)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void saveTopicTitle(t);
                                if (e.key === 'Escape') setRenamingTopicId(null);
                              }}
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => switchTopic(t.id)}
                              className="min-w-0 flex-1 cursor-pointer text-left"
                            >
                              <div className="flex items-center gap-1.5">
                                {t.busy && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" />}
                                <span className={`truncate text-[13px] ${active ? 'font-semibold text-fg' : 'text-fg/90'}`}>
                                  {t.isRoot ? '综合（主话题）' : t.title}
                                </span>
                                {t.taskTotal > 0 && (
                                  <span className="shrink-0 rounded-full bg-panel px-1.5 text-[10px] tabular-nums text-muted">
                                    {t.taskDone}/{t.taskTotal}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted">
                                <span className="min-w-0 flex-1 truncate">{t.goal || t.preview || '暂无消息'}</span>
                                <span className="shrink-0">{relTime(t.updatedAt)}</span>
                              </div>
                            </button>
                          )}
                          {!t.isRoot && !isRenaming && (
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover/topic:opacity-100 max-md:opacity-100">
                              <button
                                type="button"
                                aria-label={`重命名话题 ${t.title}`}
                                title="重命名话题"
                                onClick={() => { setRenamingTopicId(t.id); setRenameDraft(t.title); }}
                                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-panel hover:text-fg"
                              >
                                <EditIcon className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label={`删除话题 ${t.title}`}
                                title="删除话题"
                                onClick={() => void removeTopic(t)}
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
              title="新开一期话题"
              aria-label="新开一期话题"
              onClick={() => { setNewTopicOpen(true); setTopicMenuOpen(false); setSettings(false); }}
            >
              <PlusIcon className="size-4" />
            </button>
          )}
          {d && (
            <button
              type="button"
              className={`icon-btn max-md:size-11 ${!canvasId && (workspaceOpen === null ? 'lg:bg-active' : workspaceOpen ? 'bg-active' : '')}`}
              title="群聊看板与工作区"
              aria-label="群聊看板"
              aria-expanded={canvasId ? false : workspaceOpen ?? undefined}
              onClick={() => {
                if (canvasId) {
                  setCanvasId(null);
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
          <button type="button" className="icon-btn max-md:size-11" title="群聊设置" aria-label="群聊设置" onClick={() => { setSettings(!settings); setTopicMenuOpen(false); }}>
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
              <div className="flex -space-x-3">{members.map((m) => <span key={m.id} className="rounded-full ring-4 ring-bg"><Avatar id={m.id} emoji={m.avatar} size={56} /></span>)}</div>
              <div className="mt-3 text-xl font-semibold">{d.isTopic ? d.title : groupTitle}</div>
              {d.isTopic && <div className="mt-0.5 text-xs text-muted">所属群聊：{groupTitle}（已自动继承产线项目设定与成员分工）</div>}
              <p className="mt-1.5 max-w-md text-muted">
                直接发消息由「{members[0]?.name}」统筹回答；用 <b>@名字</b> 点名某个成员（可以点多个，依次发言）。成员之间会在需要时互相交接。
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => fillRef.current?.('请先明确这一期的目标，拆解任务分工并更新到看板。', 'replace')}
                  className="cursor-pointer rounded-full border border-line bg-panel px-3 py-1.5 text-xs text-muted transition hover:bg-hover hover:text-fg"
                >
                  制定目标并分工
                </button>
                <button
                  type="button"
                  onClick={() => setNewTopicOpen(true)}
                  className="cursor-pointer rounded-full border border-line bg-panel px-3 py-1.5 text-xs text-muted transition hover:bg-hover hover:text-fg"
                >
                  ＋ 新开一期话题
                </button>
                <button
                  type="button"
                  onClick={() => openWorkspaceTab('routines')}
                  className="cursor-pointer rounded-full border border-line bg-panel px-3 py-1.5 text-xs text-muted transition hover:bg-hover hover:text-fg"
                >
                  配置定时例会
                </button>
                <button
                  type="button"
                  onClick={() => openWorkspaceTab('members')}
                  className="cursor-pointer rounded-full border border-line bg-panel px-3 py-1.5 text-xs text-muted transition hover:bg-hover hover:text-fg"
                >
                  查看成员与职责
                </button>
              </div>
            </div>
          )}
          {d && (() => {
            const lastBotMsg = [...d.messages].reverse().find((m) => m.role === 'assistant');
            const failedMember = lastBotMsg?.authorBotId ? members.find((m) => m.id === lastBotMsg.authorBotId) : undefined;
            const prefix = failedMember && failedMember.id !== members[0]?.id ? `@${failedMember.name} ` : '';
            return (
              <MessageList
                messages={d.messages.filter((message) => !runId || message.runId !== runId || message.role === 'user')}
                userForms={d.userForms}
                workdirSnapshots={d.workdirSnapshots}
                secretRequests={d.secretRequests}
                runStats={d.runStats}
                speakers={speakers}
                authors={d.authors}
                feedback={feedback}
                onResume={!runId ? (prompt) => send(`${prefix}${prompt}`) : undefined}
                onRetry={!runId ? () => {
                  if (prefix) {
                    send(`${prefix}请重新尝试并完成上一轮因中断未完成的任务。`);
                    return;
                  }
                  const last = [...d.messages].reverse().find((m) => m.role === 'user');
                  const c = last?.content.content;
                  const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : '';
                  if (t.trim()) send(t.trim());
                } : undefined}
                onFormFallbackSend={(text) => send(text)}
              />
            );
          })()}
          {d && !runId && <LearnedStrip items={learned} showBot onChange={() => void load()} />}
          {pending && <UserBubble text={pending.text} attachments={pending.attachments} localPreviews={pending.previews} />}
          {(live.length > 0 || activeForms.length > 0 || activeSecretRequests.length > 0) && (
            <BotContext.Provider value={liveBot}>
              <div className="space-y-1.5">
                {lb && <div className="flex items-center gap-1.5 pt-1 text-xs font-medium text-muted"><Avatar id={lb.id} emoji={lb.avatar} size={20} /> {lb.name}</div>}
                <Turn userForms={activeForms} secretRequests={activeSecretRequests} steps={liveSteps(live)} live={!!runId} streaming={!!runId} runInfo={runInfo} onFormFallbackSend={(text) => send(text)} />
              </div>
            </BotContext.Provider>
          )}
          {approvals.map((a) => <ApprovalCard key={a.id} a={a} who={lb?.name ?? 'Bot'} onDecide={(decision) => decide(a, decision)} />)}
          {(!!runId || !!pending) && approvals.length === 0 && live.length === 0 && activeForms.length === 0 && activeSecretRequests.length === 0 && (
            <RunLine info={runInfo} />
          )}
          {error && <div className="mx-auto w-fit rounded-full bg-err/10 px-3 py-1.5 text-sm text-err">{error}</div>}
          <JumpToLatest show={hasNew} onClick={toBottom} />
        </div>
      </div>

      {(() => {
        const msgCount = d ? d.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length : 0;
        if (!d || msgCount < 40 || dismissedLongHint.has(d.id)) return null;
        return (
          <div className="mx-auto mb-1.5 flex w-full max-w-3xl items-center justify-between gap-2 px-4">
            <div className="flex w-full items-center justify-between gap-2 rounded-xl border border-warn/30 bg-warn-soft/60 px-3 py-1.5 text-xs text-fg">
              <span className="truncate text-muted">
                当前话题已有 <strong className="font-medium text-fg tabular-nums">{msgCount}</strong> 条消息，上下文较长，建议新开一期以节省 Token
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => { setNewTopicOpen(true); setTopicMenuOpen(false); setSettings(false); }}
                  className="font-medium text-accent hover:underline"
                >
                  新开一期 →
                </button>
                <button
                  type="button"
                  aria-label="关闭提醒"
                  onClick={() => setDismissedLongHint((prev) => new Set(prev).add(d.id))}
                  className="text-muted hover:text-fg"
                >
                  ×
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      <Composer
        name={d ? `${d.isTopic ? d.title : groupTitle}（@ 点名成员）` : ''}
        disabled={!d}
        running={!!runId}
        onSend={send}
        onStop={() => runId && api(`/api/runs/${runId}/cancel`, { method: 'POST' })}
        skills={[]}
        addFilesRef={addFilesRef}
        fillRef={fillRef}
        mentions={members}
        queueWhileRunning
      />
    </div>
    {workspaceOpen !== false && !canvasId && d && (
      <>
        {workspaceOpen === true && (
          <button type="button" className="fixed inset-0 z-30 bg-black/35 lg:hidden" onClick={() => setWorkspaceOpen(false)} aria-label="关闭工作区背景" />
        )}
        <div className={`mobile-panel fixed inset-y-0 right-0 z-40 w-full max-w-[420px] border-l border-line shadow-soft lg:static lg:z-auto lg:w-[372px] lg:shrink-0 lg:shadow-none xl:w-[400px] ${workspaceOpen === null ? 'hidden lg:block' : ''}`}>
          <GroupWorkspace
            groupId={id}
            rootGroupId={rootGroupId}
            project={topicsData ? topicsData.project : (d.groupProject ?? null)}
            members={members}
            liveBotId={liveBot}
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
  const [title, setTitle] = useState(`第 ${nextIndex} 期`);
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
      setErr(e?.message ?? '创建失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title="新开一期 / 新话题"
      className="max-w-md"
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" disabled={saving} onClick={onClose}>取消</button>
          <button type="button" className="btn-primary" disabled={saving || !title.trim()} onClick={() => void submit()}>
            {saving ? '创建中…' : '创建并进入'}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-xs text-muted">
          新话题自动继承本群成员与「产线项目设定」（共享目录、SOP、API 说明），同时拥有干净的对话上下文、独立看板和交付物列表。
        </p>
        <label className="block">
          <span className="label">期次 / 话题名称</span>
          <input
            data-dialog-focus
            className="input"
            placeholder="例如：第 2 期 · MCP 实战教程"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && title.trim()) void submit(); }}
          />
        </label>
        <label className="block">
          <span className="label">本期目标（可选）</span>
          <input className="input" placeholder="写入本期看板的目标" value={goal} onChange={(e) => setGoal(e.target.value)} />
        </label>
        <label className="block">
          <span className="label">开场指令（可选，填写后会立即启动协作）</span>
          <textarea className="input min-h-[72px] resize-y" placeholder="例如：制作新的一期，先核对选题并更新看板" value={openingMessage} onChange={(e) => setOpeningMessage(e.target.value)} />
        </label>
        {err && <div className="text-xs text-err">{err}</div>}
      </div>
    </Dialog>
  );
}

function GroupSettings({ rootGroupId, rootTitle, detail, onClose, onChanged, onDeleted }: { rootGroupId: string; rootTitle: string; detail: ConversationDetail; onClose: () => void; onChanged: () => void; onDeleted: () => void }) {
  const confirmDelete = useDeleteConfirmation();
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
          <span className="label">群聊名称</span>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="label mb-0">成员（{sel.length}/6，至少 2 个）</span>
            <span className="text-[11px] text-muted">{isRelay ? '按此顺序逐棒接力' : '协调者负责统筹'}</span>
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
                      <span className="block truncate text-[11px] text-muted">{ENGINE_LABEL[b.engine]}</span>
                    </span>
                  </label>
                  {checked && (
                    <div className="flex shrink-0 items-center gap-1">
                      {isRelay ? (
                        <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">第 {idx + 1} 棒</span>
                      ) : isCoord ? (
                        <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">协调者</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setCoordinator(b.id)}
                          className="inline-flex cursor-pointer items-center gap-0.5 rounded-full border border-line bg-panel px-2 py-0.5 text-[10px] text-muted transition hover:bg-hover hover:text-fg"
                        >
                          <StarIcon className="size-2.5" /> 协调者
                        </button>
                      )}
                      {sel.length > 1 && (
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            aria-label={`上移 ${b.name}`}
                            title="上移顺序"
                            disabled={idx === 0}
                            onClick={() => moveMember(b.id, -1)}
                            className="flex size-5 items-center justify-center rounded border border-line text-[10px] text-muted transition hover:bg-panel hover:text-fg disabled:opacity-30"
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            aria-label={`下移 ${b.name}`}
                            title="下移顺序"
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
            {saving ? '保存中…' : '保存'}
          </button>
          <button
            type="button"
            className="btn text-xs"
            disabled={tplSaved}
            title="把当前群的模式、SOP、工作目录、成员与定时任务保存为可复用产线模板"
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
            {tplSaved ? '已存模板 ✓' : '存为模板'}
          </button>
          <button
            type="button"
            className="btn-danger"
            onClick={async () => {
              if (await confirmDelete({ title: '删除整个群聊？', description: '全部话题消息、看板和群聊定时任务都会一起删除。' })) {
                await api(`/api/conversations/${rootGroupId}`, { method: 'DELETE' });
                onDeleted();
              }
            }}
          >
            删除
          </button>
        </div>
      </div>
    </>
  );
}
