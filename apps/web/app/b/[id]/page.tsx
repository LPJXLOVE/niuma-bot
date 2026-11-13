'use client';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { BackIcon, EditIcon, FolderIcon, GearIcon, HistoryIcon, MonitorIcon, PlusIcon, SendIcon, StopIcon, TrashIcon, XIcon } from '@/components/icons';
import { LiveView } from '@/components/live-view';
import { BotContext, FileChip } from '@/components/media';
import { BotBubble, MessageList, Reasoning, TypingDots, UserBubble } from '@/components/messages';
import { ToolCard } from '@/components/tool-card';
import { api, botReady, ENGINE_LABEL, eventsUrl, openEvents, kindOf, refreshSidebar, uploadFiles, type Attachment, relTime, toolLabel, type Approval, type Bot, type Conversation, type ConversationDetail, type Skill } from '@/lib/api';

type LiveSeg =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; output?: unknown; isError?: boolean; done: boolean };

export default function Page() {
  return (
    <Suspense>
      <BotChatPage />
    </Suspense>
  );
}

function BotChatPage() {
  const { id: botId } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const wantConv = searchParams.get('c');
  const [bot, setBot] = useState<Bot | null>(null);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [convId, setConvId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [live, setLive] = useState<LiveSeg[]>([]);
  const [pendingUser, setPendingUser] = useState<{ text: string; attachments: Attachment[]; previews: Record<string, string> } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [screen, setScreen] = useState<{ open: boolean; control: boolean }>({ open: false, control: false });
  const addFilesRef = useRef<((files: File[]) => void) | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [ready, setReady] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  const loadConvs = useCallback(async () => {
    const list = await api<Conversation[]>(`/api/conversations?botId=${botId}`);
    setConvs(list);
    return list;
  }, [botId]);

  // 打开 Bot：默认进入它最近的对话（像聊天软件一样一个 Bot 一条主线）
  useEffect(() => {
    setReady(false);
    setDetail(null);
    setConvId(null);
    setLive([]);
    setApprovals([]);
    setRunId(null);
    setError(null);
    api<Bot>(`/api/bots/${botId}`).then(setBot).catch((e) => setError(e.message));
    api<Skill[]>(`/api/bots/${botId}/skills`).then(setSkills).catch(() => setSkills([]));
    loadConvs()
      .then((list) => setConvId(wantConv && list.some((c) => c.id === wantConv) ? wantConv : (list[0]?.id ?? null)))
      .finally(() => setReady(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, loadConvs]);

  // 从通知点进来：切到对应对话
  useEffect(() => {
    if (wantConv && ready && wantConv !== convId) setConvId(wantConv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantConv]);

  // 正在看的对话：把它的通知标记为已读；地址栏同步 ?c=
  useEffect(() => {
    if (!convId) return;
    api('/api/notifications/read', { method: 'POST', body: { conversationId: convId } }).then(refreshSidebar).catch(() => {});
    if (searchParams.get('c') !== convId) router.replace(`/b/${botId}?c=${convId}`, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId, detail?.messages.length]);

  const loadDetail = useCallback(async (id: string) => {
    const d = await api<ConversationDetail>(`/api/conversations/${id}`);
    setDetail(d);
    setApprovals(d.pendingApprovals);
    setRunId(d.activeRun?.id ?? null);
  }, []);

  useEffect(() => {
    if (!convId) return;
    setLive([]);
    loadDetail(convId);
    const es = openEvents(eventsUrl(convId));
    es.onmessage = (msg) => {
      const e = JSON.parse(msg.data);
      switch (e.type) {
        case 'run-start':
          setRunId(e.runId);
          setLive([]);
          refreshSidebar();
          break;
        case 'text-delta':
        case 'reasoning-delta': {
          const kind = e.type === 'text-delta' ? 'text' : 'reasoning';
          setLive((s) => {
            const last = s[s.length - 1];
            if (last && last.kind === kind) return [...s.slice(0, -1), { ...last, text: last.text + e.text }];
            return [...s, { kind, text: e.text } as LiveSeg];
          });
          break;
        }
        case 'tool-call':
          setLive((s) => [...s, { kind: 'tool', id: e.toolCallId, name: e.toolName, input: e.input, done: false }]);
          break;
        case 'tool-result':
          setLive((s) => s.map((x) => (x.kind === 'tool' && x.id === e.toolCallId ? { ...x, output: e.output, isError: e.isError, done: true } : x)));
          break;
        case 'approval-request':
          if (e.toolName === 'request_human_takeover') setScreen({ open: true, control: true });
          setApprovals((a) => (a.some((x) => x.id === e.approvalId) ? a : [...a, { id: e.approvalId, runId: e.runId, toolName: e.toolName, input: e.input, status: 'pending' }]));
          break;
        case 'approval-resolved':
          setApprovals((a) => a.filter((x) => x.id !== e.approvalId));
          break;
        case 'run-end':
          setRunId(null);
          setPendingUser(null);
          loadDetail(convId).then(() => setLive([]));
          loadConvs();
          refreshSidebar();
          break;
      }
    };
    return () => es.close();
  }, [convId, loadDetail, loadConvs]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  }, [detail, live, approvals, pendingUser]);

  async function send(text: string, attachments: Attachment[] = [], previews: Record<string, string> = {}) {
    setError(null);
    setPendingUser({ text, attachments, previews });
    try {
      const r = await api<{ conversationId: string; runId: string }>('/api/chat', { method: 'POST', body: { botId, conversationId: convId, text, attachments } });
      setRunId(r.runId);
      if (r.conversationId !== convId) {
        setConvId(r.conversationId);
        loadConvs();
      } else {
        await loadDetail(r.conversationId);
      }
      setPendingUser(null);
      refreshSidebar();
    } catch (e: any) {
      setPendingUser(null);
      setError(e.message);
    }
  }

  async function decide(a: Approval, decision: 'approve' | 'deny' | 'always') {
    try {
      await api(`/api/approvals/${a.id}`, { method: 'POST', body: { decision } });
      setApprovals((list) => list.filter((x) => x.id !== a.id));
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function stop() {
    if (runId) await api(`/api/runs/${runId}/cancel`, { method: 'POST' }).catch((e) => setError(e.message));
  }

  function newChat() {
    router.replace(`/b/${botId}`, { scroll: false });
    setConvId(null);
    setDetail(null);
    setLive([]);
    setApprovals([]);
    setRunId(null);
    setShowHistory(false);
  }

  async function removeConv(id: string) {
    if (!confirm('删除这个对话？')) return;
    await api(`/api/conversations/${id}`, { method: 'DELETE' });
    if (id === convId) newChat();
    loadConvs();
    refreshSidebar();
  }

  const empty = ready && !convId && !pendingUser;

  return (
    <BotContext.Provider value={botId}>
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
      {/* 顶部：居中的胶囊名片 */}
      <header className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-16 items-center justify-between bg-gradient-to-b from-bg via-bg/90 to-transparent px-3">
        <Link href="/" className="icon-btn pointer-events-auto md:invisible" aria-label="返回"><BackIcon /></Link>
        {bot && (
          <Link href={`/b/${botId}/settings`} className="pointer-events-auto absolute left-1/2 flex max-w-[55%] -translate-x-1/2 items-center gap-2 rounded-full border border-line bg-panel py-1 pr-3.5 pl-1 shadow-soft transition hover:bg-hover">
            <Avatar id={bot.id} emoji={bot.avatar} size={28} />
            <span className="truncate font-medium">{bot.name}</span>
            {bot.engine !== 'model' && <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 text-[10px] font-medium text-muted">{ENGINE_LABEL[bot.engine]}</span>}
          </Link>
        )}
        <div className="pointer-events-auto relative flex gap-0.5">
          {bot?.engine === 'model' && (
            <button className={`icon-btn ${screen.open ? 'bg-active' : ''}`} title="云电脑实时画面" onClick={() => setScreen((x) => ({ open: !x.open, control: false }))}><MonitorIcon /></button>
          )}
          <button className="icon-btn" title="历史对话" onClick={() => setShowHistory(!showHistory)}><HistoryIcon /></button>
          <button className="icon-btn" title="新对话" onClick={newChat}><EditIcon /></button>
          <Link className="icon-btn hidden sm:inline-flex" title="设置" href={`/b/${botId}/settings`}><GearIcon /></Link>
          {showHistory && (
            <>
              <div className="fixed inset-0" onClick={() => setShowHistory(false)} />
              <div className="absolute top-10 right-0 z-20 max-h-[60vh] w-72 overflow-y-auto rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
                <button className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left font-medium text-accent hover:bg-hover" onClick={newChat}>
                  <PlusIcon className="size-4" /> 新对话
                </button>
                {convs.length === 0 && <div className="px-3 py-2 text-sm text-muted">还没有对话</div>}
                {convs.map((c) => (
                  <div key={c.id} className={`group flex items-center rounded-xl ${c.id === convId ? 'bg-active' : 'hover:bg-hover'}`}>
                    <button className="min-w-0 flex-1 px-3 py-2 text-left" onClick={() => { setConvId(c.id); setShowHistory(false); }}>
                      <div className="truncate">{c.title}</div>
                      <div className="text-xs text-muted">{relTime(c.updatedAt)}</div>
                    </button>
                    <button className="icon-btn mr-1 opacity-0 group-hover:opacity-100" onClick={() => removeConv(c.id)} aria-label="删除"><TrashIcon className="size-4" /></button>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </header>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-2.5 px-4 pt-20 pb-6">
          {empty && bot && <Welcome bot={bot} onPick={(t) => send(t)} />}
          {detail && <MessageList messages={detail.messages} />}
          {pendingUser && <UserBubble text={pendingUser.text} attachments={pendingUser.attachments} localPreviews={pendingUser.previews} />}
          {live.length > 0 && (
            <div className="space-y-1.5">
              {live.map((s, i) =>
                s.kind === 'text' ? (
                  <BotBubble key={i} text={s.text} streaming={i === live.length - 1 && !!runId} />
                ) : s.kind === 'reasoning' ? (
                  <Reasoning key={i} text={s.text} />
                ) : (
                  <ToolCard key={i} name={s.name} input={s.input} output={s.output} isError={s.isError} pending={!s.done} />
                ),
              )}
            </div>
          )}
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
            <div key={a.id} className="max-w-[min(560px,90%)] rounded-[20px] rounded-bl-md border border-warn/30 bg-warn-soft p-3.5">
              <div className="font-medium">{bot?.name} 想要{toolLabel(a.toolName)}</div>
              <pre className="mt-2 max-h-40 overflow-auto rounded-xl bg-panel/70 p-2.5 font-mono text-xs whitespace-pre-wrap">{JSON.stringify(a.input, null, 2)}</pre>
              <div className="mt-3 flex flex-wrap gap-2">
                <button className="btn-primary" onClick={() => decide(a, 'approve')}>允许</button>
                <button className="btn" onClick={() => decide(a, 'always')}>始终允许</button>
                <button className="btn-danger" onClick={() => decide(a, 'deny')}>拒绝</button>
              </div>
            </div>
            ),
          )}
          {runId && approvals.length === 0 && (live.length === 0 || live[live.length - 1].kind === 'tool') && <TypingDots />}
          {error && <div className="mx-auto w-fit rounded-full bg-err/10 px-3 py-1.5 text-sm text-err">{error}</div>}
        </div>
      </div>

      <Composer name={bot?.name ?? ''} disabled={!bot} running={!!runId} onSend={send} onStop={stop} skills={skills} addFilesRef={addFilesRef} />
    </div>
    {screen.open && (
      <div className="fixed inset-0 z-40 md:static md:z-auto md:w-[min(46vw,720px)] md:shrink-0 md:border-l md:border-line">
        <LiveView
          onClose={() => setScreen({ open: false, control: false })}
          control={screen.control}
          onControlChange={(control) => setScreen((x) => ({ ...x, control }))}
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
    </div>
    </BotContext.Provider>
  );
}

interface PendingFile { key: string; file: File; preview?: string; status: 'uploading' | 'done' | 'error'; att?: Attachment; error?: string }

function Composer({ name, disabled, running, onSend, onStop, skills, addFilesRef }: {
  name: string; disabled: boolean; running: boolean;
  onSend: (t: string, atts: Attachment[], previews: Record<string, string>) => void;
  onStop: () => void; skills: Skill[]; addFilesRef: React.RefObject<((files: File[]) => void) | null>;
}) {
  const [text, setText] = useState('');
  const [menu, setMenu] = useState(false);
  const [files, setFiles] = useState<PendingFile[]>([]);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const slash = text.startsWith('/') && !text.includes(' ') ? skills.filter((s) => s.name.startsWith(text.slice(1))) : [];

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  // 选中文件后立即上传
  const addFiles = (list: File[]) => {
    const items: PendingFile[] = list.slice(0, 10).map((file) => ({
      key: `${file.name}-${file.size}-${Math.random()}`,
      file,
      preview: file.type.startsWith('image/') || file.type.startsWith('video/') ? URL.createObjectURL(file) : undefined,
      status: 'uploading',
    }));
    setFiles((f) => [...f, ...items].slice(0, 10));
    for (const it of items) {
      uploadFiles([it.file])
        .then(([att]) => setFiles((f) => f.map((x) => (x.key === it.key ? { ...x, status: 'done', att } : x))))
        .catch((e) => setFiles((f) => f.map((x) => (x.key === it.key ? { ...x, status: 'error', error: e.message } : x))));
    }
  };
  addFilesRef.current = addFiles;

  const uploading = files.some((f) => f.status === 'uploading');
  const ready = files.filter((f) => f.status === 'done' && f.att);
  const canSend = !disabled && !running && !uploading && (!!text.trim() || ready.length > 0);

  const submit = () => {
    if (!canSend) return;
    const previews = Object.fromEntries(ready.filter((f) => f.preview).map((f) => [f.att!.id, f.preview!]));
    onSend(text.trim(), ready.map((f) => f.att!), previews);
    setText('');
    setFiles([]);
  };

  return (
    <div className="px-4 pb-4">
      <div className="relative mx-auto max-w-3xl">
        {(menu || slash.length > 0) && (
          <>
            {menu && <div className="fixed inset-0 z-10" onClick={() => setMenu(false)} />}
            <div className="absolute bottom-full z-20 mb-2 w-full max-w-sm overflow-hidden rounded-2xl border border-line bg-panel p-1.5 shadow-soft">
              {menu && (
                <button className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left hover:bg-hover" onClick={() => { setMenu(false); fileInput.current?.click(); }}>
                  <FolderIcon className="size-4" /> 上传图片、视频或文件
                </button>
              )}
              {(menu ? skills : slash).length > 0 && <div className="px-3 pt-2 pb-1 text-xs text-muted">技能</div>}
              {(menu ? skills : slash).map((s) => (
                <button key={s.id} className="block w-full rounded-xl px-3 py-2 text-left hover:bg-hover" onClick={() => { setText(`/${s.name} `); setMenu(false); ref.current?.focus(); }}>
                  <span className="font-mono">/{s.name}</span> <span className="text-sm text-muted">{s.description}</span>
                </button>
              ))}
            </div>
          </>
        )}
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) addFiles([...e.target.files]); e.target.value = ''; }} />
        <div className="rounded-[26px] border border-line bg-panel p-1.5 shadow-soft transition focus-within:border-accent/50">
          {files.length > 0 && (
            <div className="flex gap-2 overflow-x-auto px-1.5 pt-1.5 pb-1">
              {files.map((f) => (
                <div key={f.key} className="relative shrink-0">
                  {f.preview && kindOf(f.file.type) === 'image' ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={f.preview} alt="" className="size-16 rounded-xl border border-line object-cover" />
                  ) : f.preview && kindOf(f.file.type) === 'video' ? (
                    <video src={f.preview} className="size-16 rounded-xl border border-line bg-black object-cover" muted />
                  ) : (
                    <FileChip name={f.file.name} note={f.status === 'error' ? f.error : undefined} size={f.file.size} />
                  )}
                  {f.status === 'uploading' && <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-panel/60"><span className="size-4 animate-spin rounded-full border-2 border-muted/40 border-t-accent" /></div>}
                  {f.status === 'error' && <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-err/20 text-xs font-medium text-err" title={f.error}>失败</div>}
                  <button className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full bg-fg text-bg shadow" onClick={() => setFiles((x) => x.filter((y) => y.key !== f.key))} aria-label="移除"><XIcon className="size-3" /></button>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-end gap-1.5">
            <button className="icon-btn size-9" title="添加附件或技能" disabled={disabled} onClick={() => setMenu(!menu)}><PlusIcon /></button>
            <textarea
              ref={ref}
              className="max-h-[200px] min-h-9 flex-1 resize-none bg-transparent py-2 leading-5 outline-none placeholder:text-muted"
              rows={1}
              placeholder={disabled ? '' : `给 ${name} 发消息`}
              value={text}
              disabled={disabled}
              onChange={(e) => setText(e.target.value)}
              onPaste={(e) => {
                const pasted = [...e.clipboardData.files];
                if (pasted.length) { e.preventDefault(); addFiles(pasted); }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            {running ? (
              <button className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-fg text-bg transition hover:opacity-80" onClick={onStop} title="停止"><StopIcon /></button>
            ) : (
              <button className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-accent text-white transition hover:brightness-95 disabled:cursor-default disabled:bg-active disabled:text-muted" onClick={submit} disabled={!canSend} title={uploading ? '附件上传中…' : '发送'}><SendIcon /></button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function Welcome({ bot, onPick }: { bot: Bot; onPick: (t: string) => void }) {
  const ideas = ['打开 news.ycombinator.com，总结今天排名前 5 的帖子', '在云电脑里查看系统信息和磁盘空间', '记住：我偏好简洁的中文回答，结论放在最前面'];
  return (
    <div className="flex flex-col items-center pt-[8vh] pb-6 text-center">
      <Avatar id={bot.id} emoji={bot.avatar} size={72} />
      <div className="mt-3 text-xl font-semibold">{bot.name}</div>
      <p className="mt-1 max-w-md text-muted">{bot.role ? bot.role.slice(0, 80) + (bot.role.length > 80 ? '…' : '') : '能用云电脑上的终端和浏览器帮你把事情做完。'}</p>
      {!botReady(bot) && (
        <Link href={`/b/${bot.id}/settings`} className="mt-3 rounded-full bg-warn-soft px-3 py-1 text-sm text-warn">⚠️ 还没有选择模型，点此设置</Link>
      )}
      <div className="mt-8 flex max-w-xl flex-wrap justify-center gap-2">
        {ideas.map((t) => (
          <button key={t} className="rounded-full border border-line px-3.5 py-1.5 text-sm transition hover:bg-hover" onClick={() => onPick(t)}>{t}</button>
        ))}
      </div>
    </div>
  );
}
