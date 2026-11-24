'use client';
import { useDeleteConfirmation } from '@/components/delete-confirmation';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { Composer } from '@/components/composer';
import { CanvasContext, CanvasPanel } from '@/components/canvas-panel';
import { CloudCopiesProvider } from '@/components/cloud-artifacts';
import { PreviewConversationContext } from '@/components/markdown-preview';
import { BackIcon, GearIcon, ListIcon, StarIcon } from '@/components/icons';
import { MessageList, ThreadSkeleton, UserBubble, type Speaker } from '@/components/messages';
import { RunLine, type RunInfo } from '@/components/run-status';
import { ApprovalCard } from '@/components/approval-card';
import { JumpToLatest, liveSteps, Turn, useStickToBottom } from '@/components/turn';
import { api, ENGINE_LABEL, refreshSidebar, toolLabel, type Approval, type Attachment, type Bot, type ConversationDetail } from '@/lib/api';
import { BotContext } from '@/components/media';
import { GroupWorkspace, type WorkspaceTab } from '@/components/group-board';
import { useConversationRun } from '@/lib/conversation-run';

/** 群聊：多个 Bot 和你在同一个对话里 */
export default function GroupChatPage() {
  const { id } = useParams<{ id: string }>();
  return <GroupChat key={id} id={id} />;
}

function GroupChat({ id }: { id: string }) {
  const router = useRouter();
  const [d, setD] = useState<ConversationDetail | null>(null);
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
    if (request === detailRequest.current) setD(detail);
  }, [id]);

  useEffect(() => {
    load().catch((e) => setError(e.message));
    if (!document.hidden) api('/api/notifications/read', { method: 'POST', body: { conversationId: id } }).then(refreshSidebar).catch(() => {});
  }, [id, load]);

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
      <header className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-16 items-center justify-between bg-gradient-to-b from-bg via-bg/90 to-transparent px-3">
        <Link href="/" className="icon-btn pointer-events-auto max-md:size-11 md:invisible" aria-label="返回"><BackIcon /></Link>
        {d && (
          <button type="button" onClick={() => setSettings(!settings)} className="pointer-events-auto mx-1 flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-full border border-line bg-panel py-1 pr-2.5 pl-1.5 shadow-soft transition hover:bg-hover md:absolute md:left-1/2 md:min-h-0 md:max-w-[58%] md:-translate-x-1/2 md:pr-3.5">
            <span className="hidden shrink-0 -space-x-2 min-[360px]:flex [&>span:nth-child(n+3)]:hidden md:[&>span:nth-child(n+3)]:block">
              {members.slice(0, 4).map((m) => <span key={m.id} className="rounded-full ring-2 ring-panel"><Avatar id={m.id} emoji={m.avatar} size={24} /></span>)}
            </span>
            <span className="truncate font-medium">{d.title}</span>
            <span className="shrink-0 text-xs text-muted">{members.length}</span>
          </button>
        )}
        <div className="pointer-events-auto flex items-center gap-0.5 rounded-full border border-line bg-panel/90 p-0.5 shadow-soft backdrop-blur-xs">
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
          <button type="button" className="icon-btn max-md:size-11" title="群聊设置" aria-label="群聊设置" onClick={() => setSettings(!settings)}>
            <GearIcon />
          </button>
        </div>
        {settings && d && (
          <GroupSettings
            detail={d}
            onClose={() => setSettings(false)}
            onChanged={() => { load(); refreshSidebar(); setBoardKey((k) => k + 1); }}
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
              <div className="mt-3 text-xl font-semibold">{d.title}</div>
              <p className="mt-1 max-w-md text-muted">
                直接发消息由「{members[0]?.name}」统筹回答；用 <b>@名字</b> 点名某个成员（可以点多个，依次发言）。成员之间会在需要时互相交接。
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => fillRef.current?.('请先明确这个群的目标，拆解任务分工并更新到看板。', 'replace')}
                  className="cursor-pointer rounded-full border border-line bg-panel px-3 py-1.5 text-xs text-muted transition hover:bg-hover hover:text-fg"
                >
                  制定目标并分工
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
          {d && <MessageList messages={d.messages.filter((message) => !runId || message.runId !== runId || message.role === 'user')} userForms={d.userForms} workdirSnapshots={d.workdirSnapshots} secretRequests={d.secretRequests} speakers={speakers} authors={d.authors} />}
          {pending && <UserBubble text={pending.text} attachments={pending.attachments} localPreviews={pending.previews} />}
          {(live.length > 0 || activeForms.length > 0 || activeSecretRequests.length > 0) && (
            <BotContext.Provider value={liveBot}>
              <div className="space-y-1.5">
                {lb && <div className="flex items-center gap-1.5 pt-1 text-xs font-medium text-muted"><Avatar id={lb.id} emoji={lb.avatar} size={20} /> {lb.name}</div>}
                <Turn userForms={activeForms} secretRequests={activeSecretRequests} steps={liveSteps(live)} live={!!runId} streaming={!!runId} runInfo={runInfo} />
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

      <Composer
        name={d ? `${d.title}（@ 点名成员）` : ''}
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
            members={members}
            liveBotId={liveBot}
            refreshKey={boardKey}
            tab={workspaceTab}
            onTabChange={setWorkspaceTab}
            onClose={() => setWorkspaceOpen(false)}
            onMention={mentionInComposer}
            onRun={() => { load().catch(() => {}); }}
            onMembersChanged={() => { load().catch(() => {}); refreshSidebar(); setBoardKey((k) => k + 1); }}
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
    </CanvasContext.Provider>
      </CloudCopiesProvider>
    </PreviewConversationContext.Provider>
  );
}

function GroupSettings({ detail, onClose, onChanged, onDeleted }: { detail: ConversationDetail; onClose: () => void; onChanged: () => void; onDeleted: () => void }) {
  const confirmDelete = useDeleteConfirmation();
  const [title, setTitle] = useState(detail.title);
  const [bots, setBots] = useState<Bot[]>([]);
  const [sel, setSel] = useState<string[]>(detail.members ?? []);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { api<Bot[]>('/api/bots').then(setBots); }, []);
  const toggle = (bid: string) => setSel((s) => (s.includes(bid) ? s.filter((x) => x !== bid) : s.length >= 6 ? s : [...s, bid]));
  const setCoordinator = (bid: string) => setSel((s) => [bid, ...s.filter((x) => x !== bid)]);

  async function save() {
    setErr(null);
    setSaving(true);
    try {
      await api(`/api/groups/${detail.id}`, { method: 'PATCH', body: { title, botIds: sel } });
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
            <span className="text-[11px] text-muted">协调者负责统筹</span>
          </div>
          <div className="max-h-60 space-y-1 overflow-y-auto">
            {bots.map((b) => {
              const checked = sel.includes(b.id);
              const isCoord = sel[0] === b.id;
              return (
                <div key={b.id} className="flex items-center gap-2 rounded-xl px-2 py-1.5 hover:bg-hover">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                    <input type="checkbox" checked={checked} onChange={() => toggle(b.id)} />
                    <Avatar id={b.id} emoji={b.avatar} size={24} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{b.name}</span>
                      <span className="block truncate text-[11px] text-muted">{ENGINE_LABEL[b.engine]}</span>
                    </span>
                  </label>
                  {isCoord ? (
                    <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">协调者</span>
                  ) : checked ? (
                    <button
                      type="button"
                      onClick={() => setCoordinator(b.id)}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-full border border-line bg-panel px-2 py-0.5 text-[10px] text-muted transition hover:bg-hover hover:text-fg"
                    >
                      <StarIcon className="size-2.5" /> 设为协调者
                    </button>
                  ) : null}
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
            className="btn-danger"
            onClick={async () => {
              if (await confirmDelete({ title: '删除这个群聊？', description: '全部聊天消息和群聊定时任务会一起删除。' })) {
                await api(`/api/conversations/${detail.id}`, { method: 'DELETE' });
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
