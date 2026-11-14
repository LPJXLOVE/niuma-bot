'use client';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { Composer } from '@/components/composer';
import { BackIcon, GearIcon } from '@/components/icons';
import { BotBubble, MessageList, Reasoning, TypingDots, UserBubble, type Speaker } from '@/components/messages';
import { ToolCard } from '@/components/tool-card';
import { api, eventsUrl, openEvents, refreshSidebar, toolLabel, type Approval, type Attachment, type Bot, type ConversationDetail } from '@/lib/api';
import { BotContext } from '@/components/media';
import { GroupBoard } from '@/components/group-board';

type LiveSeg = { kind: 'text'; text: string } | { kind: 'reasoning'; text: string } | { kind: 'tool'; id: string; name: string; input: unknown; output?: unknown; isError?: boolean; done: boolean };

/** 群聊：多个 Bot 和你在同一个对话里 */
export default function GroupChatPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [d, setD] = useState<ConversationDetail | null>(null);
  const [live, setLive] = useState<LiveSeg[]>([]);
  const [liveBot, setLiveBot] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [pending, setPending] = useState<{ text: string; attachments: Attachment[]; previews: Record<string, string> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const [boardOpen, setBoardOpen] = useState(true);
  const [boardKey, setBoardKey] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const addFilesRef = useRef<((files: File[]) => void) | null>(null);

  const load = useCallback(async () => {
    const x = await api<ConversationDetail>(`/api/conversations/${id}`);
    setD(x);
    setApprovals(x.pendingApprovals);
    setRunId(x.activeRun?.id ?? null);
    // 打开页面时已经有人在发言：从任务信息里知道是谁
    if ((x.activeRun as any)?.botId) setLiveBot((x.activeRun as any).botId);
  }, [id]);

  useEffect(() => {
    load().catch((e) => setError(e.message));
    api('/api/notifications/read', { method: 'POST', body: { conversationId: id } }).then(refreshSidebar).catch(() => {});
    const es = openEvents(eventsUrl(id));
    es.onmessage = (msg) => {
      const e = JSON.parse(msg.data);
      if (e.type === 'run-start' || e.type === 'run-end' || e.type === 'tool-result') setBoardKey((k) => k + 1);
      if (e.type === 'conversation-updated') load();
      if (e.type === 'run-start') {
        setRunId(e.runId);
        setLiveBot(e.botId ?? null);
        // 新的发言者开始前，把上一位的完整消息刷新出来
        load().then(() => setLive([]));
      } else if (e.type === 'text-delta' || e.type === 'reasoning-delta') {
        const kind = e.type === 'text-delta' ? 'text' : 'reasoning';
        setLive((s) => {
          const last = s.at(-1);
          if (last && last.kind === kind) return [...s.slice(0, -1), { ...last, text: (last as any).text + e.text }];
          return [...s, { kind, text: e.text } as LiveSeg];
        });
      } else if (e.type === 'tool-call') setLive((s) => [...s, { kind: 'tool', id: e.toolCallId, name: e.toolName, input: e.input, done: false }]);
      else if (e.type === 'tool-result') setLive((s) => s.map((x) => (x.kind === 'tool' && x.id === e.toolCallId ? { ...x, output: e.output, isError: e.isError, done: true } : x)));
      else if (e.type === 'approval-request') setApprovals((a) => (a.some((x) => x.id === e.approvalId) ? a : [...a, { id: e.approvalId, runId: e.runId, toolName: e.toolName, input: e.input, status: 'pending', reason: e.reason }]));
      else if (e.type === 'approval-resolved') setApprovals((a) => a.filter((x) => x.id !== e.approvalId));
      else if (e.type === 'run-end') {
        setRunId(null);
        setPending(null);
        load().then(() => setLive([]));
        refreshSidebar();
      }
    };
    return () => es.close();
  }, [id, load]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  }, [d, live, approvals, pending]);

  const members = d?.groupMembers ?? [];
  const speakers = useMemo(() => new Map<string, Speaker>(members.map((m) => [m.id, m])), [members]);
  const lb = liveBot ? speakers.get(liveBot) : undefined;

  async function send(text: string, attachments: Attachment[] = [], previews: Record<string, string> = {}, opts: { interrupt?: boolean } = {}) {
    setError(null);
    // Bot 发言中：消息会排队，服务器会立即把它写进群里
    if (!runId) setPending({ text, attachments, previews });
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
    setApprovals((list) => list.filter((x) => x.id !== a.id));
  }

  if (error && !d) return <div className="p-6 text-err">{error}</div>;
  return (
    <div className="flex h-full min-h-0">
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <header className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-16 items-center justify-between bg-gradient-to-b from-bg via-bg/90 to-transparent px-3">
        <Link href="/" className="icon-btn pointer-events-auto md:invisible" aria-label="返回"><BackIcon /></Link>
        {d && (
          <button onClick={() => setSettings(!settings)} className="pointer-events-auto absolute left-1/2 flex max-w-[60%] -translate-x-1/2 items-center gap-2 rounded-full border border-line bg-panel py-1 pr-3.5 pl-1.5 shadow-soft transition hover:bg-hover">
            <span className="flex -space-x-2">
              {members.slice(0, 4).map((m) => <span key={m.id} className="rounded-full ring-2 ring-panel"><Avatar id={m.id} emoji={m.avatar} size={24} /></span>)}
            </span>
            <span className="truncate font-medium">{d.title}</span>
            <span className="shrink-0 text-xs text-muted">{members.length}</span>
          </button>
        )}
        <div className="pointer-events-auto flex gap-0.5">
          <button className={`icon-btn hidden md:inline-flex ${boardOpen ? 'bg-active' : ''}`} title="群聊看板" onClick={() => setBoardOpen(!boardOpen)}>📋</button>
          <button className="icon-btn" title="群聊设置" onClick={() => setSettings(!settings)}><GearIcon /></button>
        </div>
        {settings && d && <GroupSettings detail={d} onClose={() => setSettings(false)} onChanged={() => { load(); refreshSidebar(); }} onDeleted={() => { refreshSidebar(); router.push('/'); }} />}
      </header>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-2.5 px-4 pt-20 pb-6">
          {d && d.messages.length === 0 && !pending && (
            <div className="flex flex-col items-center pt-[8vh] pb-6 text-center">
              <div className="flex -space-x-3">{members.map((m) => <span key={m.id} className="rounded-full ring-4 ring-bg"><Avatar id={m.id} emoji={m.avatar} size={56} /></span>)}</div>
              <div className="mt-3 text-xl font-semibold">{d.title}</div>
              <p className="mt-1 max-w-md text-muted">
                直接发消息由「{members[0]?.name}」统筹回答；用 <b>@名字</b> 点名某个成员（可以点多个，依次发言）。成员之间会在需要时互相交接。
              </p>
            </div>
          )}
          {d && <MessageList messages={d.messages} speakers={speakers} authors={d.authors} />}
          {pending && <UserBubble text={pending.text} attachments={pending.attachments} localPreviews={pending.previews} />}
          {live.length > 0 && (
            <BotContext.Provider value={liveBot}>
              <div className="space-y-1.5">
                {lb && <div className="flex items-center gap-1.5 pt-1 text-xs font-medium text-muted"><Avatar id={lb.id} emoji={lb.avatar} size={20} /> {lb.name}</div>}
                {live.map((s, i) =>
                  s.kind === 'text' ? <BotBubble key={i} text={s.text} streaming={i === live.length - 1 && !!runId} /> : s.kind === 'reasoning' ? <Reasoning key={i} text={s.text} /> : <ToolCard key={i} name={s.name} input={s.input} output={s.output} isError={s.isError} pending={!s.done} />,
                )}
              </div>
            </BotContext.Provider>
          )}
          {approvals.map((a) => (
            <div key={a.id} className="max-w-[min(560px,90%)] rounded-[20px] rounded-bl-md border border-warn/30 bg-warn-soft p-3.5">
              <div className="font-medium">{lb?.name ?? 'Bot'} 想要{toolLabel(a.toolName)}</div>
              {a.reason && <div className="mt-1 text-xs text-warn">为什么需要确认：{a.reason}</div>}
              <pre className="mt-2 max-h-40 overflow-auto rounded-xl bg-panel/70 p-2.5 font-mono text-xs whitespace-pre-wrap">{JSON.stringify(a.input, null, 2)}</pre>
              <div className="mt-3 flex flex-wrap gap-2">
                <button className="btn-primary" onClick={() => decide(a, 'approve')}>允许</button>
                <button className="btn" onClick={() => decide(a, 'always')}>始终允许</button>
                <button className="btn-danger" onClick={() => decide(a, 'deny')}>拒绝</button>
              </div>
            </div>
          ))}
          {runId && approvals.length === 0 && (live.length === 0 || live.at(-1)!.kind === 'tool') && (
            <div className="flex items-end gap-2">{lb && <Avatar id={lb.id} emoji={lb.avatar} size={22} />}<TypingDots /></div>
          )}
          {error && <div className="mx-auto w-fit rounded-full bg-err/10 px-3 py-1.5 text-sm text-err">{error}</div>}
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
        mentions={members}
        queueWhileRunning
      />
    </div>
    {boardOpen && d && (
      <div className="hidden w-[340px] shrink-0 border-l border-line md:block">
        <GroupBoard groupId={id} members={members} refreshKey={boardKey} onClose={() => setBoardOpen(false)} />
      </div>
    )}
    </div>
  );
}

function GroupSettings({ detail, onClose, onChanged, onDeleted }: { detail: ConversationDetail; onClose: () => void; onChanged: () => void; onDeleted: () => void }) {
  const [title, setTitle] = useState(detail.title);
  const [bots, setBots] = useState<Bot[]>([]);
  const [sel, setSel] = useState<string[]>(detail.members ?? []);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Bot[]>('/api/bots').then(setBots); }, []);
  const toggle = (bid: string) => setSel((s) => (s.includes(bid) ? s.filter((x) => x !== bid) : [...s, bid]));

  async function save() {
    setErr(null);
    try {
      await api(`/api/groups/${detail.id}`, { method: 'PATCH', body: { title, botIds: sel } });
      onChanged();
      onClose();
    } catch (e: any) { setErr(e.message); }
  }

  return (
    <>
      <div className="pointer-events-auto fixed inset-0 z-30" onClick={onClose} />
      <div className="pointer-events-auto absolute top-14 left-1/2 z-40 w-80 max-w-[calc(100vw-24px)] -translate-x-1/2 space-y-3 rounded-2xl border border-line bg-panel p-4 shadow-soft">
        <label className="block"><span className="label">群聊名称</span><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <div>
          <span className="label">成员（2～6 个，第一个勾选的是协调者）</span>
          <div className="max-h-56 space-y-1 overflow-y-auto">
            {bots.map((b) => (
              <label key={b.id} className="flex items-center gap-2 rounded-xl px-2 py-1.5 hover:bg-hover">
                <input type="checkbox" checked={sel.includes(b.id)} onChange={() => toggle(b.id)} />
                <Avatar id={b.id} emoji={b.avatar} size={22} />
                <span className="flex-1 truncate text-sm">{b.name}</span>
                {sel[0] === b.id && <span className="rounded-full bg-accent-soft px-1.5 text-[10px] text-accent">协调者</span>}
              </label>
            ))}
          </div>
        </div>
        {err && <div className="text-xs text-err">{err}</div>}
        <div className="flex gap-2">
          <button className="btn-primary flex-1" onClick={save} disabled={sel.length < 2 || sel.length > 6 || !title.trim()}>保存</button>
          <button className="btn-danger" onClick={async () => { if (confirm('删除这个群聊和全部消息？')) { await api(`/api/conversations/${detail.id}`, { method: 'DELETE' }); onDeleted(); } }}>删除</button>
        </div>
      </div>
    </>
  );
}
