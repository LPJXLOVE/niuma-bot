'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { BackIcon, EditIcon, FolderIcon, GearIcon, HistoryIcon, MonitorIcon, PlusIcon, SearchIcon, SendIcon, StopIcon, TrashIcon, XIcon } from '@/components/icons';
import { CanvasContext, CanvasPanel } from '@/components/canvas-panel';
import { LiveView } from '@/components/live-view';
import { BotSettings } from '@/components/bot-settings';
import { BotContext } from '@/components/media';
import { Composer } from '@/components/composer';
import { EngineOverrideBar, EngineSwitcherDialog } from '@/components/engine-switcher';
import { ConversationLibrary } from '@/components/conversation-library';
import { CloudCopiesProvider } from '@/components/cloud-artifacts';
import { Markdown } from '@/components/markdown';
import { PreviewConversationContext } from '@/components/markdown-preview';
import { MessageList, ThreadSkeleton, UserBubble } from '@/components/messages';
import { RunLine, type RunInfo } from '@/components/run-status';
import { FailedSend, FollowupList } from '@/components/followups';
import { ApprovalCard } from '@/components/approval-card';
import { JumpToLatest, liveSteps, Turn, useStickToBottom } from '@/components/turn';
import { LearnedStrip, type Feedback, type LearnedMemory } from '@/components/learning';
import { api, botReady, ENGINE_LABEL, groupTopicHref, kindOf, mediaUrl, MEMORY_KIND_LABEL, refreshSidebar, uploadFiles, type Artifact, type Attachment, relTime, toolLabel, type Approval, type Bot, type Conversation, type ConversationDetail, type GroupInfo, type MemoryKind, type Skill } from '@/lib/api';
import { dedupeArtifacts, isProcessArtifact } from '@/lib/artifact-view';
import { useConversationRun } from '@/lib/conversation-run';

export default function Page() {
  return (
    <Suspense>
      <BotChatRoute />
    </Suspense>
  );
}

function BotChatRoute() {
  const { id: botId } = useParams<{ id: string }>();
  return <BotChatPage key={botId} botId={botId} />;
}

function focusHistorySearch(input: HTMLInputElement | null) {
  if (input && window.matchMedia('(pointer: fine)').matches) input.focus();
}

/** 搜索结果里把关键词标出来 */
function HitText({ text, q }: { text: string; q: string }) {
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0 || !q) return <>{text}</>;
  return <>{text.slice(0, i)}<mark className="rounded bg-warn-soft px-0.5 text-fg">{text.slice(i, i + q.length)}</mark>{text.slice(i + q.length)}</>;
}

function BotChatPage({ botId }: { botId: string }) {
  const confirmDelete = useDeleteConfirmation();
  const searchParams = useSearchParams();
  const router = useRouter();
  const wantConv = searchParams.get('c');
  const draftRef = useRef<string | null>(null);
  const lastConversationKey = `openbot:conversation:${botId}`;
  const [bot, setBot] = useState<Bot | null>(null);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [convId, setConvId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  // 刚发出、服务器还没确认的消息；发送失败时留在原处（error），可以重试
  const [pendingUser, setPendingUser] = useState<{ text: string; attachments: Attachment[]; previews: Record<string, string>; error?: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [screen, setScreen] = useState<{ open: boolean; control: boolean }>({ open: false, control: false });
  const addFilesRef = useRef<((files: File[]) => void) | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [enginePickerOpen, setEnginePickerOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  // 对话旁边的 Canvas：Bot 发布后自动打开，也可以点聊天里的卡片打开
  const [canvasId, setCanvasId] = useState<string | null>(null);
  const openCanvas = useCallback((id: string) => { setCanvasId(id); setLibraryOpen(false); setScreen((x) => (x.open ? { open: false, control: false } : x)); }, []);
  const canvasCtx = useMemo(() => ({ openId: canvasId, open: openCanvas }), [canvasId, openCanvas]);
  useEffect(() => { setCanvasId(null); }, [convId]);
  // Bot 设置：在对话右侧的面板里打开（和 Canvas、云电脑画面、资料库互斥）
  const [settings, setSettings] = useState<{ open: boolean; tab?: string }>({ open: false });
  const openSettings = useCallback((tab?: string) => {
    setCanvasId(null); setLibraryOpen(false); setShowHistory(false);
    setScreen((x) => (x.open ? { open: false, control: false } : x));
    setSettings({ open: true, tab });
  }, []);
  const closeSettings = useCallback(() => setSettings({ open: false }), []);
  // 换了 Bot：设置面板跟着关掉
  useEffect(() => { setSettings({ open: false }); }, [botId]);
  // Canvas、云电脑画面占用右侧时，设置面板让位
  useEffect(() => { if (canvasId || screen.open) setSettings((s) => (s.open ? { open: false } : s)); }, [canvasId, screen.open]);
  // ?settings=记忆：从侧栏菜单、新建 Bot、模型页等直接打开设置的某个页签
  const wantSettings = searchParams.get('settings');
  useEffect(() => {
    if (!wantSettings) return;
    openSettings(wantSettings);
    const rest = new URLSearchParams(window.location.search);
    rest.delete('settings');
    router.replace(`/b/${botId}${rest.size ? `?${rest}` : ''}`, { scroll: false });
  }, [wantSettings, botId, openSettings, router]);
  const [ready, setReady] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  // 单聊里可以 @队友 或连接器
  const [teammates, setTeammates] = useState<Bot[]>([]);
  const [connectorNames, setConnectorNames] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    api<{ connectors: { id: string; name: string; status: string }[] }>('/api/connectors').then((r) => setConnectorNames(r.connectors.filter((c) => c.status === 'connected'))).catch(() => {});
    api<Bot[]>('/api/bots').then((rows) => setTeammates(rows.filter((row) => row.id !== botId && botReady(row)))).catch(() => {});
  }, [botId]);

  const loadConvs = useCallback(async () => {
    const list = await api<Conversation[]>(`/api/conversations?botId=${botId}`);
    setConvs(list);
    return list;
  }, [botId]);

  // 打开 Bot：恢复上次查看的对话，首次打开优先显示进行中的任务
  useEffect(() => {
    setReady(false);
    setDetail(null);
    setConvId(null);
    setError(null);
    api<Bot>(`/api/bots/${botId}`).then(setBot).catch((e) => setError(e.message));
    api<Skill[]>(`/api/bots/${botId}/skills`).then(setSkills).catch(() => setSkills([]));
    // ?new=1：直接开新对话（侧栏右键菜单、⌘⇧O）；?screen=1：打开云电脑画面
    const wantNew = searchParams.get('new') === '1';
    const draft = searchParams.get('draft');
    if (draft) draftRef.current = draft;
    if (searchParams.get('screen') === '1') setScreen({ open: true, control: false });
    loadConvs()
      .then((list) => {
        if (wantNew) {
          setConvId(null);
          router.replace(`/b/${botId}`, { scroll: false });
        } else {
          const last = sessionStorage.getItem(lastConversationKey);
          // 默认进普通对话（问答对话要从链接或历史里点进去）
          const direct = list.filter((c) => c.kind !== 'exchange');
          setConvId(wantConv ?? list.find((c) => c.id === last)?.id ?? direct.find((c) => c.active)?.id ?? direct[0]?.id ?? null);
        }
      })
      .catch((e) => setError(e.message))
      .finally(() => setReady(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, loadConvs]);

  // ?draft=：试运行技能时预填输入框（只用一次）
  useEffect(() => {
    if (!ready || !draftRef.current) return;
    const t = setTimeout(() => {
      const d = draftRef.current;
      draftRef.current = null;
      if (d) fillRef.current?.(d, 'replace');
    }, 100);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  // 已经在这个 Bot 的页面上，又从菜单 / 快捷键要新对话或实时画面
  useEffect(() => {
    if (!ready) return;
    if (searchParams.get('draft') && !draftRef.current) draftRef.current = searchParams.get('draft');
    if (searchParams.get('new') === '1') {
      newChat();
    }
    if (searchParams.get('draft')) {
      router.replace(searchParams.get('new') === '1' ? `/b/${botId}` : convId ? `/b/${botId}?c=${convId}` : `/b/${botId}`, { scroll: false });
    }
    if (searchParams.get('screen') === '1') {
      setScreen({ open: true, control: false });
      router.replace(convId ? `/b/${botId}?c=${convId}` : `/b/${botId}`, { scroll: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // 从通知点进来：切到对应对话
  useEffect(() => {
    if (wantConv && ready && wantConv !== convId) setConvId(wantConv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantConv]);

  // 记住当前对话并同步地址栏。
  useEffect(() => {
    if (convId) sessionStorage.setItem(lastConversationKey, convId);
    if (convId && searchParams.get('c') !== convId) router.replace(`/b/${botId}?c=${convId}`, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId]);

  useEffect(() => {
    // 切到别的标签页时不算看过：红点留着，切回来时再清（见收件箱）
    if (!convId || document.hidden) return;
    api('/api/notifications/read', { method: 'POST', body: { conversationId: convId } }).then(refreshSidebar).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId, detail?.messages.length]);

  const [feedback, setFeedback] = useState<Record<string, Feedback>>({});
  const [learned, setLearned] = useState<LearnedMemory[]>([]);
  const viewing = useRef<string | null>(null);
  const detailRequest = useRef(0);
  const loadDetail = useCallback(async (id: string) => {
    const request = ++detailRequest.current;
    const d = await api<ConversationDetail>(`/api/conversations/${id}`);
    if (viewing.current !== id || detailRequest.current !== request) return;
    // 群聊（比如从通知点进来）：去群聊页面
    if (d.kind === 'group') {
      window.location.replace(`/g/${id}`);
      return;
    }
    if (d.botId !== botId) throw new Error('对话不属于这个 Bot');
    setDetail(d);
    // 反馈和学到的东西：不影响主流程，失败就不显示
    api<Feedback[]>(`/api/conversations/${id}/feedback`).then((fb) => { if (viewing.current === id && detailRequest.current === request) setFeedback(Object.fromEntries(fb.map((f) => [f.messageId, f]))); }).catch(() => {});
    api<LearnedMemory[]>(`/api/conversations/${id}/learned`).then((items) => { if (viewing.current === id && detailRequest.current === request) setLearned(items); }).catch(() => {});
  }, [botId]);

  useEffect(() => {
    viewing.current = convId;
    setPendingUser(null);
    setSubmitting(false);
    setLearned([]);
    if (convId) loadDetail(convId).catch((e) => { if (viewing.current === convId) setError(e.message); });
    return () => { viewing.current = null; };
  }, [convId, loadDetail]);

  const { run: streamedRun, synced, live, approvals, dismissApproval, followups: streamedFollowups } = useConversationRun(convId, (event) => {
    if (event.type === 'approval-request' && event.toolName === 'request_human_takeover') setScreen({ open: true, control: true });
    if (convId && ['run-snapshot', 'conversation-updated', 'run-queued', 'run-end'].includes(event.type)) {
      loadDetail(convId).catch((e) => { if (viewing.current === convId) setError(e.message); });
    }
    if (event.type === 'run-queued' || event.type === 'run-start' || event.type === 'run-end') refreshSidebar();
  });
  const currentDetail = detail?.id === convId ? detail : null;
  const followups = streamedFollowups ?? currentDetail?.followups ?? [];
  const run = synced ? streamedRun : currentDetail?.activeRun;
  const runId = run?.id ?? null;
  const activeForms = currentDetail?.userForms?.filter((form) => form.runId === runId) ?? [];
  const activeSecretRequests = currentDetail?.secretRequests?.filter((req) => req.runId === runId) ?? [];
  const canDelegate = bot && (!bot.enabledTools || bot.enabledTools.includes('delegate_task'));
  const mentions = [
    ...(canDelegate ? teammates.map(({ id, name, avatar, role }) => ({ id, name, avatar, description: role })) : []),
    ...(bot && bot.engine !== 'codex' ? connectorNames.filter((c) => !bot.agentConfig?.connectors || bot.agentConfig.connectors.includes(c.id)).map((c) => ({ id: c.id, name: c.name, avatar: '🔌', description: '连接器' })) : []),
  ];

  // 在底部时跟着新内容走；翻上去看的时候不拽回来，显示「有新内容」
  const { hasNew, toBottom } = useStickToBottom(scroller, [detail, live, approvals, pendingUser, followups], convId);

  async function send(text: string, attachments: Attachment[] = [], previews: Record<string, string> = {}, opts: { interrupt?: boolean } = {}) {
    setError(null);
    // 正在编辑之前的消息：改写那条，之后的内容重新生成
    if (editing && convId) {
      const target = editing;
      setEditing(null);
      setSubmitting(true);
      try {
        await api(`/api/conversations/${convId}/edit`, { method: 'POST', body: { messageId: target.id, text } });
        await loadDetail(convId);
        toBottom();
      } catch (e: any) {
        setError(e.message);
      } finally {
        setSubmitting(false);
      }
      if (attachments.length) setError('编辑消息时不能添加新附件，原来的附件已保留');
      return;
    }
    setSubmitting(true);
    setPendingUser({ text, attachments, previews });
    toBottom();
    try {
      const r = await api<{ conversationId: string; runId: string; queued?: boolean }>('/api/chat', { method: 'POST', body: { botId, conversationId: convId, text, attachments, interrupt: !!opts.interrupt } });
      refreshSidebar();
      if (viewing.current !== convId) return;
      if (r.conversationId !== convId) {
        setConvId(r.conversationId);
        loadConvs().catch(() => {});
      } else if (!r.queued) {
        await loadDetail(r.conversationId);
      }
      // 追加消息：由事件流里的列表显示
      setPendingUser(null);
    } catch (e: any) {
      // 没发出去：消息留在原处，标「未发送」，可以重试或改了再发
      const reason = /failed to fetch|networkerror|load failed|network request failed/i.test(e?.message ?? '') ? '连不上服务器' : (e?.message || '网络错误');
      if (viewing.current === convId) setPendingUser({ text, attachments, previews, error: reason });
    } finally {
      if (viewing.current === convId) setSubmitting(false);
    }
  }

  async function decide(a: Approval, decision: 'approve' | 'deny' | 'always') {
    try {
      await api(`/api/approvals/${a.id}`, { method: 'POST', body: { decision } });
      dismissApproval(a.id);
    } catch (e: any) {
      setError(e.message);
    }
  }

  // 历史对话搜索（按内容）
  const [historyQuery, setHistoryQuery] = useState('');
  const [hits, setHits] = useState<{ conversationId: string; title: string; snippet: string; createdAt: string }[] | null>(null);
  useEffect(() => {
    const q = historyQuery.trim();
    if (!q) return setHits(null);
    setHits(null);
    const t = setTimeout(() => {
      api<typeof hits>(`/api/conversations/search?botId=${botId}&q=${encodeURIComponent(q)}`).then((r) => setHits((r ?? []).filter((h: any) => h.kind === 'direct'))).catch(() => setHits([]));
    }, 250);
    return () => clearTimeout(t);
  }, [historyQuery, botId]);
  useEffect(() => {
    if (!showHistory) {
      setHistoryQuery('');
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowHistory(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showHistory]);

  const groupedConvs = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();
    const yesterdayMs = todayMs - 86_400_000;
    const weekMs = todayMs - 7 * 86_400_000;
    const buckets: Record<string, Conversation[]> = { 今天: [], 昨天: [], '近 7 天': [], 更早: [] };
    for (const c of convs) {
      const t = new Date(c.updatedAt).getTime();
      if (t >= todayMs) buckets['今天'].push(c);
      else if (t >= yesterdayMs) buckets['昨天'].push(c);
      else if (t >= weekMs) buckets['近 7 天'].push(c);
      else buckets['更早'].push(c);
    }
    return Object.entries(buckets).filter(([, items]) => items.length > 0);
  }, [convs]);

  const fillRef = useRef<((text: string, mode: 'replace' | 'quote' | 'append') => void) | null>(null);
  const [editing, setEditing] = useState<{ id: string } | null>(null);
  useEffect(() => setEditing(null), [convId]);
  // 两个 Bot 之间的问答记录：只读（不能重新生成、编辑、往里发消息）
  const isExchange = currentDetail?.kind === 'exchange';
  const canRewrite = bot?.engine === 'model' && !runId && !isExchange;

  async function regenerate() {
    if (!convId) return;
    setError(null);
    try {
      await api<{ runId: string }>(`/api/conversations/${convId}/regenerate`, { method: 'POST' });
      await loadDetail(convId);
      toBottom();
    } catch (e: any) {
      setError(e.message);
    }
  }

  // 不在这个标签页时，标签标题告诉你 Bot 的情况：正在做 / 等你批准 / 做完了
  const titleBase = useRef<string | null>(null);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (!bot) return;
    if (titleBase.current === null) titleBase.current = document.title;
    const set = () => {
      if (!document.hidden) {
        document.title = titleBase.current ?? document.title;
        wasRunning.current = !!runId;
        return;
      }
      if (approvals.length) document.title = `🛡️ ${bot.name} 等你批准`;
      else if (runId) document.title = `⏳ ${bot.name} 正在做…`;
      else if (wasRunning.current) document.title = `✅ ${bot.name} 做完了`;
    };
    set();
    if (runId) wasRunning.current = true;
    document.addEventListener('visibilitychange', set);
    return () => document.removeEventListener('visibilitychange', set);
  }, [bot, runId, approvals.length]);
  useEffect(() => () => { if (titleBase.current) document.title = titleBase.current; }, []);

  // 派出去的任务还在做：定时刷新，做完了提示条自动消失
  useEffect(() => {
    if (!convId || runId || !currentDetail?.activeDelegations?.length) return;
    const t = setInterval(() => loadDetail(convId).catch(() => {}), 8000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId, runId, currentDetail?.activeDelegations?.length]);

  // 停止：点了之后显示「正在停止…」，10 秒还没停下就恢复按钮，可以再点
  const [stopping, setStopping] = useState(false);
  const runInfo: RunInfo = { bot, startedAt: run?.createdAt, queued: run?.status === 'queued', queueReason: (run as any)?.reason, stopping, waitingForInput: activeForms.some((form) => form.status === 'pending'), waiting: approvals[0] ? (approvals[0].toolName === 'request_human_takeover' ? '接管云电脑' : toolLabel(approvals[0].toolName)) : null };
  useEffect(() => setStopping(false), [runId]);
  async function stop() {
    if (!runId) return;
    setStopping(true);
    await api(`/api/runs/${runId}/cancel`, { method: 'POST' }).catch((e) => { setError(e.message); setStopping(false); });
    setTimeout(() => setStopping(false), 10_000);
  }

  function newChat() {
    sessionStorage.removeItem(lastConversationKey);
    router.replace(`/b/${botId}`, { scroll: false });
    setConvId(null);
    setDetail(null);
    setShowHistory(false);
    setLibraryOpen(false);
  }

  async function removeConv(id: string) {
    if (!await confirmDelete({ title: '删除这个对话？' })) return;
    await api(`/api/conversations/${id}`, { method: 'DELETE' });
    if (id === convId) newChat();
    loadConvs();
    refreshSidebar();
  }

  const empty = ready && !convId && !pendingUser;

  return (
    <PreviewConversationContext.Provider value={convId}>
    <CloudCopiesProvider conversationId={convId}>
    <BotContext.Provider value={botId}>
    <CanvasContext.Provider value={canvasCtx}>
    <div className="flex h-full min-h-0">
    <div
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col"
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); setDragging(false); if (e.dataTransfer.files.length) addFilesRef.current?.([...e.dataTransfer.files]); }}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-3xl border-2 border-dashed border-accent bg-accent-soft/80 text-lg font-medium text-accent">
          松开即可添加附件
        </div>
      )}
      {/* 顶部：绝对居中的 Bot 名片（点击打开设置）+ 右上角精简胶囊工具组 */}
      <header className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-16 items-center justify-between bg-gradient-to-b from-bg via-bg/90 to-transparent px-2 md:px-3">
        <Link href="/" className="icon-btn pointer-events-auto max-md:size-11 md:invisible" aria-label="返回"><BackIcon /></Link>
        {bot && (
          <button
            type="button"
            aria-label="Bot 设置"
            onClick={() => (settings.open ? closeSettings() : openSettings())}
            className={`group pointer-events-auto relative mx-1 flex min-h-11 min-w-0 flex-1 items-center gap-1.5 md:min-h-0 md:flex-none md:gap-2 rounded-full border bg-panel/95 py-1 pr-3 pl-1 shadow-soft backdrop-blur-md transition hover:bg-hover md:absolute md:left-1/2 md:mx-0 md:max-w-[40%] md:-translate-x-1/2 ${settings.open ? 'border-accent/50' : 'border-line'}`}
            aria-expanded={settings.open}
          >
            <span className="hidden shrink-0 min-[360px]:block"><Avatar id={bot.id} emoji={bot.avatar} size={28} /></span>
            <span className="truncate text-sm font-medium">{bot.name}</span>
            {(() => {
              const activeEngine = currentDetail?.engineOverride?.engine ?? bot.engine;
              return activeEngine !== 'model' ? (
                <span className="hidden shrink-0 rounded-full bg-hover px-1.5 py-0.5 text-[10px] font-medium text-muted md:inline">
                  {ENGINE_LABEL[activeEngine]}
                </span>
              ) : null;
            })()}
            <GearIcon className={`size-3.5 shrink-0 transition ${settings.open ? 'text-accent' : 'text-muted/60 group-hover:text-fg'}`} />
            <span className="pointer-events-none absolute top-full left-1/2 z-30 mt-1.5 -translate-x-1/2 whitespace-nowrap rounded-lg bg-fg px-2 py-1 text-[11px] font-normal text-bg opacity-0 shadow-soft transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
              Bot 设置
            </span>
          </button>
        )}
        <div className="pointer-events-auto relative flex shrink-0 items-center">
          <div className="flex items-center gap-0.5 rounded-full border border-line/80 bg-panel/90 p-0.5 shadow-soft backdrop-blur-md">
            <HeaderIconBtn label="新对话" onClick={newChat}><EditIcon className="size-4" /></HeaderIconBtn>
            <HeaderIconBtn label="历史对话" active={showHistory} expanded={showHistory} onClick={() => setShowHistory(!showHistory)}><HistoryIcon className="size-4" /></HeaderIconBtn>
            {((bot && (bot.engine === 'model' || bot.agentConfig?.cloudComputer !== false)) || (currentDetail && !screen.open && !canvasId)) && (
              <span className="mx-0.5 h-4 w-px bg-line" aria-hidden="true" />
            )}
            {/* 本机 Codex / Claude Code / Antigravity 开了「可以使用云电脑」时，也能看它在云电脑里的操作 */}
            {bot && (bot.engine === 'model' || bot.agentConfig?.cloudComputer !== false) && (
              <HeaderIconBtn label="云电脑画面" active={screen.open} expanded={screen.open} alignRight={!(currentDetail && !screen.open && !canvasId)} onClick={() => { setCanvasId(null); closeSettings(); setScreen((x) => ({ open: !x.open, control: false })); }}><MonitorIcon className="size-4" /></HeaderIconBtn>
            )}
            {currentDetail && !screen.open && !canvasId && (
              <HeaderIconBtn label="资料库" active={libraryOpen} expanded={libraryOpen} alignRight onClick={() => { setLibraryOpen((open) => !open); setShowHistory(false); closeSettings(); }}><FolderIcon className="size-4" /></HeaderIconBtn>
            )}
          </div>
          {showHistory && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setShowHistory(false)} />
              <div className="absolute top-11 right-0 z-20 flex max-h-[calc(var(--app-visible-height,100dvh)*0.65)] w-80 max-w-[calc(100vw-1rem-env(safe-area-inset-left)-env(safe-area-inset-right))] flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-lg">
                <label className="flex shrink-0 items-center gap-2 border-b border-line/70 px-3 py-2.5">
                  <SearchIcon className="size-3.5 shrink-0 text-muted" />
                  <input
                    ref={focusHistorySearch}
                    className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted"
                    placeholder="搜索对话…"
                    value={historyQuery}
                    onChange={(e) => setHistoryQuery(e.target.value)}
                  />
                  {historyQuery && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      className="rounded-full p-0.5 text-muted hover:text-fg"
                      onClick={() => setHistoryQuery('')}
                    >
                      <XIcon className="size-3" />
                    </button>
                  )}
                </label>

                <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                  {historyQuery.trim() ? (
                    <div className="space-y-0.5">
                      {hits === null && <div className="px-3 py-4 text-center text-xs text-muted">搜索中…</div>}
                      {hits?.length === 0 && <div className="px-3 py-4 text-center text-xs text-muted">未找到「{historyQuery.trim()}」</div>}
                      {hits?.map((h) => (
                        <button
                          key={h.conversationId}
                          className={`block w-full rounded-xl px-2.5 py-2 text-left transition ${h.conversationId === convId ? 'bg-active' : 'hover:bg-hover'}`}
                          onClick={() => { setConvId(h.conversationId); setShowHistory(false); }}
                        >
                          <div className="truncate text-[13px] font-medium">{h.title}</div>
                          <div className="mt-0.5 line-clamp-1 text-[11px] text-muted"><HitText text={h.snippet} q={historyQuery.trim()} /></div>
                        </button>
                      ))}
                    </div>
                  ) : convs.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-muted">暂无历史对话</div>
                  ) : (
                    <div className="space-y-2 py-0.5">
                      {groupedConvs.map(([label, items]) => (
                        <div key={label} className="space-y-0.5">
                          <div className="px-2.5 py-0.5 text-[11px] text-muted/75">{label}</div>
                          {items.map((c) => {
                            const active = c.id === convId;
                            return (
                              <div
                                key={c.id}
                                className={`group/conv flex items-center rounded-xl transition ${active ? 'bg-active' : 'hover:bg-hover'}`}
                              >
                                <button
                                  type="button"
                                  className="flex min-w-0 flex-1 items-center gap-1.5 px-2.5 py-1.5 text-left"
                                  onClick={() => { setConvId(c.id); setShowHistory(false); }}
                                >
                                  <span className={`min-w-0 flex-1 truncate text-[13px] ${active ? 'font-medium text-fg' : 'text-fg/85'}`}>
                                    {c.title}
                                  </span>
                                  {c.kind === 'exchange' && (
                                    <span className="shrink-0 text-[10px] text-muted">问答</span>
                                  )}
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn mr-1 size-6 shrink-0 transition hover:text-err md:opacity-0 md:group-hover/conv:opacity-100 md:focus-visible:opacity-100"
                                  onClick={() => removeConv(c.id)}
                                  aria-label="删除对话"
                                  title="删除"
                                >
                                  <TrashIcon className="size-3.5" />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </header>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-2.5 px-4 pt-20 pb-6">
          {empty && bot && <Welcome bot={bot} onPick={(t) => send(t)} onSettings={(tab) => openSettings(tab)} />}
          {convId && !currentDetail && !pendingUser && !error && <ThreadSkeleton />}
          {currentDetail && <MessageList messages={currentDetail.messages.filter((message) => !runId || message.runId !== runId || message.role === 'user')} userForms={currentDetail.userForms} workdirSnapshots={currentDetail.workdirSnapshots} secretRequests={currentDetail.secretRequests} runStats={currentDetail.runStats} authors={currentDetail.authors} delegatedFrom={currentDetail.delegatedFrom} askedFrom={currentDetail.askedFrom} feedback={feedback}
            onRegenerate={canRewrite ? regenerate : undefined}
            onResume={!runId ? (prompt) => send(prompt) : undefined}
            onFormFallbackSend={(text) => send(text)}
            onRetry={!runId ? () => {
              // 本机 Agent：把上一条消息再发一次
              const last = [...currentDetail.messages].reverse().find((m) => m.role === 'user');
              const c = last?.content.content;
              const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') : '';
              if (t.trim()) send(t.trim());
            } : undefined}
            onEdit={canRewrite ? (id, text) => { setEditing({ id }); fillRef.current?.(text, 'replace'); } : undefined}
            onQuote={(text) => fillRef.current?.(text, 'quote')}
            editingId={editing?.id} />}
          {currentDetail && !runId && <LearnedStrip items={learned} onChange={() => convId && loadDetail(convId)} />}
          {pendingUser && !runId && (pendingUser.error
            ? <FailedSend {...pendingUser} error={pendingUser.error}
                onRetry={() => { const p = pendingUser; setPendingUser(null); send(p.text, p.attachments, p.previews); }}
                onEdit={() => { fillRef.current?.(pendingUser.text, 'replace'); setPendingUser(null); }}
                onDiscard={() => setPendingUser(null)} />
            : <UserBubble text={pendingUser.text} attachments={pendingUser.attachments} localPreviews={pendingUser.previews} />)}
          {(live.length > 0 || activeForms.length > 0 || activeSecretRequests.length > 0) && <Turn userForms={activeForms} secretRequests={activeSecretRequests} steps={liveSteps(live)} live={!!runId} streaming={!!runId} runInfo={runInfo} onFormFallbackSend={(text) => send(text)} />}
          {approvals.map((a) =>
            a.toolName === 'request_human_takeover' ? (
              <div key={a.id} className="max-w-[min(560px,90%)] rounded-[20px] rounded-bl-md border border-accent/40 bg-accent-soft p-3.5">
                <div className="font-medium">🖐️ {bot?.name} 需要你接管云电脑</div>
                <p className="mt-1 text-sm">{String((a.input as any)?.reason ?? '')}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button className="btn" onClick={() => setScreen({ open: true, control: true })}><MonitorIcon className="size-4" /> 打开实时画面</button>
                  <button className="btn-primary" onClick={() => { decide(a, 'approve'); setScreen((x) => ({ ...x, control: false })); }}>完成，交还给 Bot</button>
                  <button className="btn-danger" onClick={() => decide(a, 'deny')}>取消</button>
                </div>
              </div>
            ) : (
            <ApprovalCard key={a.id} a={a} who={bot?.name ?? 'Bot'} onDecide={(d) => decide(a, d)} />
            ),
          )}
          {(!!runId || submitting) && approvals.length === 0 && live.length === 0 && activeForms.length === 0 && activeSecretRequests.length === 0 && !pendingUser?.error && <RunLine info={runInfo} />}
          {convId && <FollowupList conversationId={convId} items={followups} steerable={bot?.engine === 'model'} />}
          {pendingUser && runId && (pendingUser.error
            ? <FailedSend {...pendingUser} error={pendingUser.error}
                onRetry={() => { const p = pendingUser; setPendingUser(null); send(p.text, p.attachments, p.previews); }}
                onEdit={() => { fillRef.current?.(pendingUser.text, 'replace'); setPendingUser(null); }}
                onDiscard={() => setPendingUser(null)} />
            : <div className="opacity-70"><UserBubble text={pendingUser.text} attachments={pendingUser.attachments} localPreviews={pendingUser.previews} /></div>)}
          {error && <div className="mx-auto w-fit rounded-full bg-err/10 px-3 py-1.5 text-sm text-err">{error}</div>}
          <JumpToLatest show={hasNew} onClick={toBottom} />
        </div>
      </div>

      {!runId && (currentDetail?.activeDelegations?.length ?? 0) > 0 && (
        <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-5 pb-1.5 text-[13px] text-muted" role="status">
          <span className="size-3 shrink-0 animate-spin rounded-full border-2 border-muted/40 border-t-accent" />
          <span className="min-w-0 flex-1 truncate">
            {[...new Set(currentDetail!.activeDelegations!.map((d) => d.botName))].join('、')} 还在做你派的任务
            {currentDetail!.activeDelegations!.some((d) => d.waitingForInput) && <span className="text-warn"> · 等待补充信息</span>}
            {currentDetail!.activeDelegations!.some((d) => d.status === 'waiting_approval' && !d.waitingForInput) && <span className="text-warn"> · 有任务在等你批准</span>}
          </span>
          {currentDetail!.activeDelegations!.slice(0, 2).map((d) => (
            <Link key={d.runId} href={`/b/${d.botId}?c=${d.conversationId}`} className="shrink-0 text-accent hover:underline">{currentDetail!.activeDelegations!.length > 1 ? d.botName : '查看'}</Link>
          ))}
          <button type="button" className="shrink-0 rounded-full px-2 py-0.5 hover:bg-hover hover:text-err" onClick={async () => {
            if (!convId) return;
            await api(`/api/conversations/${convId}/stop-delegations`, { method: 'POST' }).catch((e) => setError(e.message));
            loadDetail(convId).catch(() => {});
          }}>全部停止</button>
        </div>
      )}
      {isExchange ? (
        <div className="px-4 pb-5 text-center text-[13px] text-muted">
          这是两个 Bot 之间的问答记录，只能查看
          {currentDetail?.askedFrom && <> · <Link className="text-accent hover:underline" href={currentDetail.askedFrom.kind === 'group' ? `/g/${currentDetail.askedFrom.conversationId}` : `/b/${currentDetail.askedFrom.botId}?c=${currentDetail.askedFrom.conversationId}`}>回到提问的对话</Link></>}
          {' · '}<button type="button" className="text-accent hover:underline" onClick={newChat}>和 {bot?.name} 开新对话</button>
        </div>
      ) : (
        <>
          {convId && bot && currentDetail?.engineOverride && (
            <EngineOverrideBar
              conversationId={convId}
              bot={bot}
              override={currentDetail.engineOverride}
              disabled={!!runId || submitting}
              onOpenPicker={() => setEnginePickerOpen(true)}
              onChanged={() => loadDetail(convId).catch(() => {})}
            />
          )}
          <Composer
            name={bot?.name ?? ''}
            disabled={!bot || !ready}
            sending={submitting}
            running={!!runId}
            stopping={stopping}
            queueWhileRunning
            queueLabel="发送"
            runningHint={bot?.engine === 'model'
              ? `${bot.name} 还在做。现在发的消息会在它下一步时交给它，不用等它做完；点「打断」会停下当前任务，马上处理这条。`
              : `${bot?.name ?? 'Bot'} 还在做。本机 Agent 中途接不了新消息，这条会在它做完后马上处理；点「打断」会停下当前任务。`}
            onSend={send}
            onStop={stop}
            skills={skills}
            addFilesRef={addFilesRef}
            fillRef={fillRef}
            banner={editing ? { text: '编辑消息：发送后会从这条开始重新回答，后面的内容会被替换', onCancel: () => setEditing(null) } : null}
            mentions={mentions}
            mentionLabel="提及队友或连接器"
            onSwitchEngine={convId && bot && !runId && !submitting ? () => setEnginePickerOpen(true) : undefined}
            activeEngineLabel={
              bot
                ? ((currentDetail?.engineOverride?.engine ?? bot.engine) === 'model'
                    ? (currentDetail?.engineOverride?.modelId ?? bot.modelId ?? '模型 API')
                    : ENGINE_LABEL[currentDetail?.engineOverride?.engine ?? bot.engine])
                : undefined
            }
          />
          {convId && bot && (
            <EngineSwitcherDialog
              open={enginePickerOpen}
              onClose={() => setEnginePickerOpen(false)}
              conversationId={convId}
              bot={bot}
              override={currentDetail?.engineOverride}
              onChanged={() => loadDetail(convId).catch(() => {})}
            />
          )}
        </>
      )}
    </div>
    {libraryOpen && currentDetail && !screen.open && !canvasId && !settings.open && <ConversationLibrary key={currentDetail.id} conversationId={currentDetail.id} onClose={() => setLibraryOpen(false)} />}
    {screen.open && (
      <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(46vw,720px)] lg:shrink-0 lg:border-l lg:border-line">
        <LiveView
          onClose={() => setScreen({ open: false, control: false })}
          control={screen.control}
          onControlChange={(control) => setScreen((x) => ({ ...x, control }))}
          botId={botId}
          onSkillSaved={() => api<Skill[]>(`/api/bots/${botId}/skills`).then(setSkills).catch(() => {})}
          banner={approvals
            .filter((a) => a.toolName === 'request_human_takeover')
            .map((a) => (
              <div key={a.id} className="flex flex-wrap items-center gap-2 border-b border-line bg-accent-soft px-4 py-2.5 text-sm">
                <span className="min-w-0 flex-1">🖐️ {String((a.input as any)?.reason ?? '')}</span>
                <button className="btn-primary" onClick={() => { decide(a, 'approve'); setScreen((x) => ({ ...x, control: false })); }}>完成，交还给 Bot</button>
              </div>
            ))}
        />
      </div>
    )}
    {settings.open && !screen.open && !canvasId && (
      <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(46vw,640px)] lg:shrink-0 lg:border-l lg:border-line">
        <BotSettings key={botId} id={botId} initialTab={settings.tab} onClose={closeSettings} onUpdated={setBot} />
      </div>
    )}
    {canvasId && (
      <div className="mobile-panel fixed inset-0 z-40 lg:static lg:z-auto lg:w-[min(50vw,780px)] lg:shrink-0 lg:border-l lg:border-line">
        <CanvasPanel id={canvasId} onClose={() => setCanvasId(null)} busy={!!runId} onSend={(text) => { send(text); }} />
      </div>
    )}
    </div>
    </CanvasContext.Provider>
    </BotContext.Provider>
      </CloudCopiesProvider>
    </PreviewConversationContext.Provider>
  );
}

function HeaderIconBtn({
  label,
  active,
  expanded,
  alignRight,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  expanded?: boolean;
  alignRight?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-expanded={expanded}
      onClick={onClick}
      className={`group/tip icon-btn relative size-8 max-md:size-10 ${active ? 'bg-active text-fg' : ''}`}
    >
      {children}
      <span
        className={`pointer-events-none absolute top-full z-30 mt-1.5 whitespace-nowrap rounded-lg bg-fg px-2 py-1 text-[11px] font-normal text-bg opacity-0 shadow-soft transition-opacity duration-150 group-hover/tip:opacity-100 group-focus-visible/tip:opacity-100 ${alignRight ? 'right-0' : 'left-1/2 -translate-x-1/2'}`}
      >
        {label}
      </span>
    </button>
  );
}

interface WorkstationData {
  activeRuns: number;
  waitingApproval: boolean;
  tasks: {
    id: string;
    title: string;
    status: 'todo' | 'doing' | 'blocked';
    result?: string;
    updatedAt: string;
    conversationId: string;
    rootGroupId: string;
    groupTitle: string;
    topicTitle: string | null;
  }[];
  recentMemories: {
    id: string;
    title: string | null;
    content: string;
    kind: string | null;
    source: string;
    updatedAt: string;
  }[];
}

const WS_TASK_BADGE: Record<'todo' | 'doing' | 'blocked', { label: string; cls: string }> = {
  doing: { label: '进行中', cls: 'bg-accent-soft text-accent' },
  blocked: { label: '受阻', cls: 'bg-warn-soft text-warn' },
  todo: { label: '待办', cls: 'bg-hover text-muted' },
};

function Welcome({ bot, onPick, onSettings }: { bot: Bot; onPick: (t: string) => void; onSettings: (tab?: string) => void }) {
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [outputs, setOutputs] = useState<Artifact[]>([]);
  const [ws, setWs] = useState<WorkstationData | null>(null);
  const [roleOpen, setRoleOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    api<GroupInfo[]>('/api/groups')
      .then((list) => {
        if (alive && Array.isArray(list)) setGroups(list.filter((g) => g.members.some((m) => m.id === bot.id)));
      })
      .catch(() => {});
    api<Artifact[]>(`/api/artifacts?botId=${bot.id}&limit=16`)
      .then((list) => {
        if (alive && Array.isArray(list)) {
          setOutputs(dedupeArtifacts(list).filter((a) => !isProcessArtifact(a)).slice(0, 6));
        }
      })
      .catch(() => {});
    api<WorkstationData>(`/api/bots/${bot.id}/workstation`)
      .then((data) => {
        if (alive && data && Array.isArray(data.tasks)) setWs(data);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [bot.id]);

  const ideas = ['总结一篇网页文章的核心要点', '整理当前工作目录的文件清单', '记住：回复用简洁中文，结论在前'];
  const tasks = ws?.tasks ?? [];
  const recentMemories = Array.isArray(ws?.recentMemories) ? ws.recentMemories : [];

  return (
    <div className="flex flex-col items-center pt-[6vh] pb-6 text-center">
      <Avatar id={bot.id} emoji={bot.avatar} size={72} busy={(ws?.activeRuns ?? 0) > 0} />
      <div className="mt-3 flex items-center gap-2">
        <span className="text-xl font-semibold">{bot.name}</span>
        {ws && ws.activeRuns > 0 && (
          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${ws.waitingApproval ? 'bg-warn-soft text-warn' : 'bg-accent-soft text-accent'}`}>
            <span className={`size-1.5 animate-pulse rounded-full ${ws.waitingApproval ? 'bg-warn' : 'bg-accent'}`} />
            {ws.waitingApproval ? '等待你确认' : '正在工作'}
          </span>
        )}
      </div>
      <div className="mt-0.5 text-xs text-muted">{ENGINE_LABEL[bot.engine]}</div>
      {bot.role ? (() => {
        const plain = bot.role
          .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, '')
          .replace(/\*\*|__|~~|`/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        return roleOpen ? (
          <div className="mt-2.5 w-full max-w-lg rounded-2xl border border-line bg-panel p-3.5 text-left">
            <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-muted">
              <span>角色说明</span>
              <div className="flex items-center gap-2.5">
                <button type="button" onClick={() => onSettings('基本设置')} className="text-accent hover:underline">编辑</button>
                <button type="button" onClick={() => setRoleOpen(false)} className="hover:text-fg">收起</button>
              </div>
            </div>
            <div className="max-h-64 overflow-y-auto text-xs leading-relaxed text-fg/90">
              <Markdown text={bot.role} />
            </div>
          </div>
        ) : (
          <div className="mt-1.5 flex max-w-md flex-col items-center gap-1">
            <p className="line-clamp-2 text-sm leading-relaxed text-muted">{plain}</p>
            {(bot.role.length > 70 || bot.role.includes('\n')) && (
              <button type="button" onClick={() => setRoleOpen(true)} className="text-xs text-accent hover:underline">
                展开完整说明
              </button>
            )}
          </div>
        );
      })() : (
        <p className="mt-1.5 max-w-md text-sm text-muted">发送消息开始对话。</p>
      )}
      {!botReady(bot) && (
        <button type="button" onClick={() => onSettings()} className="mt-3 rounded-full bg-warn-soft px-3 py-1 text-sm text-warn">⚠️ 还没有选择模型，点此设置</button>
      )}

      {tasks.length > 0 && (
        <div className="mt-6 w-full max-w-xl text-left">
          <div className="mb-2 flex items-center justify-between text-xs font-medium text-muted">
            <span>手上待办（{tasks.length}）</span>
            <span className="font-normal">来自协作群看板分工</span>
          </div>
          <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
            {tasks.slice(0, 6).map((t) => {
              const badge = WS_TASK_BADGE[t.status];
              return (
                <Link
                  key={`${t.conversationId}:${t.id}`}
                  href={groupTopicHref(t.rootGroupId, t.conversationId)}
                  className="flex items-center gap-2.5 px-3 py-2.5 transition hover:bg-hover"
                >
                  <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}>{badge.label}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-fg">{t.title}</span>
                    <span className="block truncate text-[11px] text-muted">
                      {t.groupTitle}{t.topicTitle ? ` / ${t.topicTitle}` : ''} · {relTime(t.updatedAt)}
                    </span>
                  </span>
                  <span className="shrink-0 text-xs text-accent">查看 →</span>
                </Link>
              );
            })}
          </div>
        </div>
      )}

      {groups.length > 0 && (
        <div className="mt-5 w-full max-w-xl text-left">
          <div className="mb-2 text-xs font-medium text-muted">参与的协作群（{groups.length}）</div>
          <div className={`grid gap-2 ${groups.length > 1 ? 'sm:grid-cols-2' : 'grid-cols-1'}`}>
            {groups.map((g) => (
              <Link
                key={g.id}
                href={groupTopicHref(g.id, g.latestTopicId)}
                className="flex items-center gap-2.5 rounded-2xl border border-line bg-panel p-3 transition hover:bg-hover"
              >
                <span className="flex shrink-0 -space-x-2">
                  {g.members.slice(0, 3).map((m) => (
                    <span key={m.id} className="rounded-full ring-2 ring-panel">
                      <Avatar id={m.id} emoji={m.avatar} size={26} />
                    </span>
                  ))}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    {g.busy && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" />}
                    <span className="truncate text-sm font-medium">{g.title}</span>
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-muted">
                    {g.preview || `${g.members.length} 位成员`} · {relTime(g.updatedAt)}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-accent">进入 →</span>
              </Link>
            ))}
          </div>
        </div>
      )}

      {outputs.length > 0 && (
        <div className="mt-5 w-full max-w-xl text-left">
          <div className="mb-2 flex items-center justify-between text-xs font-medium text-muted">
            <span>最近交付</span>
            <Link href="/results" className="text-accent hover:underline">全部成果 →</Link>
          </div>
          <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
            {outputs.map((a) => {
              const href = a.kind === 'page' ? `/pages/${a.id}` : a.botId && a.path ? mediaUrl(a.botId, a.path, true) : '/results';
              const external = a.kind === 'file' && !!(a.botId && a.path);
              const content = (
                <>
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{a.title}</span>
                  <span className="shrink-0 text-xs text-muted">{relTime(a.updatedAt)}</span>
                </>
              );
              return external ? (
                <a key={a.id} href={href} download className="flex items-center gap-2 px-3 py-2 transition hover:bg-hover">
                  {content}
                </a>
              ) : (
                <Link key={a.id} href={href} className="flex items-center gap-2 px-3 py-2 transition hover:bg-hover">
                  {content}
                </Link>
              );
            })}
          </div>
        </div>
      )}

      {recentMemories.length > 0 && (
        <div className="mt-5 w-full max-w-xl text-left">
          <div className="mb-2 flex items-center justify-between text-xs font-medium text-muted">
            <span>最近记住的规矩</span>
            <button type="button" onClick={() => onSettings('记忆')} className="cursor-pointer text-accent hover:underline">管理记忆 →</button>
          </div>
          <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
            {recentMemories.slice(0, 4).map((m) => (
              <div key={m.id} className="flex items-baseline gap-2 px-3 py-2 text-xs">
                {m.kind && m.kind in MEMORY_KIND_LABEL && (
                  <span className="shrink-0 rounded bg-hover px-1.5 py-0.2 text-[10px] text-muted">
                    {MEMORY_KIND_LABEL[m.kind as MemoryKind]}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-fg/90">{m.title || m.content}</span>
                <span className="shrink-0 text-[11px] text-muted">{relTime(m.updatedAt)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mt-6 flex max-w-xl flex-wrap justify-center gap-2">
        {ideas.map((t) => (
          <button key={t} className="rounded-full border border-line px-3.5 py-1.5 text-sm transition hover:bg-hover" onClick={() => onPick(t)}>{t}</button>
        ))}
      </div>
    </div>
  );
}
