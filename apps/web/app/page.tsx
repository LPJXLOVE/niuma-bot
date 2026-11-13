'use client';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Markdown } from '@/components/markdown';
import { AssistantBlock, MessageList, Reasoning, UserBubble } from '@/components/messages';
import { ToolCard } from '@/components/tool-card';
import { api, eventsUrl, toolLabel, type Approval, type Bot, type Conversation, type ConversationDetail, type Skill } from '@/lib/api';

type LiveSeg =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; output?: unknown; isError?: boolean; done: boolean };

export default function ChatPage() {
  const [bots, setBots] = useState<Bot[] | null>(null);
  const [botId, setBotId] = useState<string | null>(null);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [convId, setConvId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [live, setLive] = useState<LiveSeg[]>([]);
  const [pendingUser, setPendingUser] = useState<string | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [error, setError] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const bot = bots?.find((b) => b.id === botId) ?? null;

  useEffect(() => {
    api<Bot[]>('/api/bots')
      .then((list) => {
        setBots(list);
        const saved = (() => { try { return localStorage.getItem('openbot_bot'); } catch { return null; } })();
        setBotId(list.find((b) => b.id === saved)?.id ?? list[0]?.id ?? null);
      })
      .catch((e) => setError(`无法连接后端：${e.message}`));
  }, []);

  const loadConvs = useCallback(async (id: string) => setConvs(await api<Conversation[]>(`/api/conversations?botId=${id}`)), []);

  useEffect(() => {
    if (!botId) return;
    try { localStorage.setItem('openbot_bot', botId); } catch {}
    setConvId(null);
    setDetail(null);
    loadConvs(botId);
    api<Skill[]>(`/api/bots/${botId}/skills`).then(setSkills).catch(() => setSkills([]));
  }, [botId, loadConvs]);

  const loadDetail = useCallback(async (id: string) => {
    const d = await api<ConversationDetail>(`/api/conversations/${id}`);
    setDetail(d);
    setApprovals(d.pendingApprovals);
    setRunId(d.activeRun?.id ?? null);
    return d;
  }, []);

  // 选中对话 → 加载 + 订阅实时事件
  useEffect(() => {
    if (!convId) return;
    setLive([]);
    loadDetail(convId);
    const es = new EventSource(eventsUrl(convId));
    es.onmessage = (msg) => {
      const e = JSON.parse(msg.data);
      switch (e.type) {
        case 'run-start':
          setRunId(e.runId);
          setLive([]);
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
          setApprovals((a) => [...a, { id: e.approvalId, runId: e.runId, toolName: e.toolName, input: e.input, status: 'pending' }]);
          break;
        case 'approval-resolved':
          setApprovals((a) => a.filter((x) => x.id !== e.approvalId));
          break;
        case 'run-end':
          setRunId(null);
          setPendingUser(null);
          loadDetail(convId).then(() => setLive([]));
          if (botId) loadConvs(botId);
          break;
      }
    };
    return () => es.close();
  }, [convId, loadDetail, loadConvs, botId]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  }, [detail, live, approvals, pendingUser]);

  async function send(text: string) {
    if (!botId) return;
    setError(null);
    setPendingUser(text);
    try {
      const r = await api<{ conversationId: string; runId: string }>('/api/chat', { method: 'POST', body: { botId, conversationId: convId, text } });
      setRunId(r.runId);
      if (r.conversationId !== convId) {
        setConvId(r.conversationId);
        loadConvs(botId);
      } else {
        await loadDetail(r.conversationId);
      }
      setPendingUser(null);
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

  async function removeConv(id: string) {
    if (!confirm('删除这个对话？')) return;
    await api(`/api/conversations/${id}`, { method: 'DELETE' });
    if (id === convId) { setConvId(null); setDetail(null); }
    if (botId) loadConvs(botId);
  }

  if (bots && bots.length === 0) return <EmptyState />;

  return (
    <div className="flex h-full min-h-0">
      {/* 左栏：Bot + 对话列表 */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-line bg-panel md:flex">
        <div className="space-y-1 border-b border-line p-2">
          {bots?.map((b) => (
            <button key={b.id} onClick={() => setBotId(b.id)} className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left ${b.id === botId ? 'bg-accent-soft' : 'hover:bg-bg'}`}>
              <span className="text-lg">{b.avatar}</span>
              <span className="min-w-0 flex-1 truncate font-medium">{b.name}</span>
              {b.isPrimary && <span className="rounded bg-bg px-1 text-[10px] text-muted">主</span>}
            </button>
          ))}
        </div>
        <div className="p-2">
          <button className="btn w-full" onClick={() => { setConvId(null); setDetail(null); setLive([]); setApprovals([]); setRunId(null); }}>＋ 新对话</button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {convs.map((c) => (
            <div key={c.id} className={`group flex items-center rounded-lg ${c.id === convId ? 'bg-bg' : 'hover:bg-bg'}`}>
              <button onClick={() => setConvId(c.id)} className="min-w-0 flex-1 truncate px-2 py-1.5 text-left">{c.title}</button>
              <button onClick={() => removeConv(c.id)} className="hidden px-2 text-muted hover:text-err group-hover:block" aria-label="删除">×</button>
            </div>
          ))}
        </div>
      </aside>

      {/* 主区 */}
      <section className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-line bg-panel px-4 py-2.5">
          <select className="input w-auto md:hidden" value={botId ?? ''} onChange={(e) => setBotId(e.target.value)}>
            {bots?.map((b) => <option key={b.id} value={b.id}>{b.avatar} {b.name}</option>)}
          </select>
          <select className="input w-auto max-w-[45%] md:hidden" value={convId ?? ''} onChange={(e) => setConvId(e.target.value || null)}>
            <option value="">新对话</option>
            {convs.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
          </select>
          <div className="hidden min-w-0 flex-1 md:block">
            <div className="truncate font-semibold">{detail?.title ?? (bot ? `和 ${bot.name} 对话` : '')}</div>
          </div>
          {bot && (
            <Link href={`/bots/${bot.id}`} className="ml-auto truncate text-xs text-muted hover:text-accent">
              {bot.modelId ? `模型：${bot.modelId}` : '⚠️ 未配置模型'} · 设置
            </Link>
          )}
        </header>

        <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl space-y-4 px-4 py-6">
            {!convId && !pendingUser && bot && <Welcome bot={bot} onPick={send} />}
            {detail && <MessageList messages={detail.messages} />}
            {pendingUser && <UserBubble text={pendingUser} />}
            {live.length > 0 && (
              <AssistantBlock>
                {live.map((s, i) =>
                  s.kind === 'text' ? <Markdown key={i} text={s.text} /> : s.kind === 'reasoning' ? <Reasoning key={i} text={s.text} /> : (
                    <ToolCard key={i} name={s.name} input={s.input} output={s.output} isError={s.isError} pending={!s.done} />
                  ),
                )}
              </AssistantBlock>
            )}
            {approvals.map((a) => (
              <div key={a.id} className="rounded-xl border border-warn/40 bg-warn-soft p-3">
                <div className="mb-1 font-medium text-warn">需要你的确认：{toolLabel(a.toolName)}</div>
                <pre className="mb-2 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-code p-2 font-mono text-xs">{JSON.stringify(a.input, null, 2)}</pre>
                <div className="flex flex-wrap gap-2">
                  <button className="btn-primary" onClick={() => decide(a, 'approve')}>允许一次</button>
                  <button className="btn" onClick={() => decide(a, 'always')}>始终允许「{toolLabel(a.toolName)}」</button>
                  <button className="btn-danger" onClick={() => decide(a, 'deny')}>拒绝</button>
                </div>
              </div>
            ))}
            {runId && live.length === 0 && approvals.length === 0 && <div className="animate-pulse text-sm text-muted">{bot?.name} 正在处理…</div>}
            {error && <div className="rounded-lg border border-err/40 px-3 py-2 text-err">{error}</div>}
          </div>
        </div>

        <Composer disabled={!bot} running={!!runId} onSend={send} onStop={stop} skills={skills} />
      </section>
    </div>
  );
}

function Composer({ disabled, running, onSend, onStop, skills }: { disabled: boolean; running: boolean; onSend: (t: string) => void; onStop: () => void; skills: Skill[] }) {
  const [text, setText] = useState('');
  const slash = text.startsWith('/') && !text.includes(' ') ? skills.filter((s) => s.name.startsWith(text.slice(1))) : [];
  const submit = () => {
    const t = text.trim();
    if (!t || running) return;
    onSend(t);
    setText('');
  };
  return (
    <div className="border-t border-line bg-panel px-4 py-3">
      <div className="relative mx-auto max-w-3xl">
        {slash.length > 0 && (
          <div className="absolute bottom-full mb-2 w-full overflow-hidden rounded-lg border border-line bg-panel shadow">
            {slash.map((s) => (
              <button key={s.id} className="block w-full px-3 py-2 text-left hover:bg-bg" onClick={() => setText(`/${s.name} `)}>
                <span className="font-mono">/{s.name}</span> <span className="text-muted">{s.description}</span>
              </button>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <textarea
            className="input max-h-48 min-h-[44px] resize-none"
            rows={1}
            placeholder={disabled ? '请先创建 Bot' : '交代一个任务… （Enter 发送，Shift+Enter 换行，/ 调用技能）'}
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          {running ? (
            <button className="btn-danger h-[44px] shrink-0 whitespace-nowrap" onClick={onStop}>停止</button>
          ) : (
            <button className="btn-primary h-[44px] shrink-0 whitespace-nowrap" onClick={submit} disabled={disabled || !text.trim()}>发送</button>
          )}
        </div>
      </div>
    </div>
  );
}

function Welcome({ bot, onPick }: { bot: Bot; onPick: (t: string) => void }) {
  const ideas = ['打开 news.ycombinator.com，总结今天排名前 5 的帖子', '在云电脑里查看系统信息和磁盘空间', '记住：我偏好简洁的中文回答，结论放在最前面'];
  return (
    <div className="py-10 text-center">
      <div className="text-4xl">{bot.avatar}</div>
      <div className="mt-2 text-lg font-semibold">{bot.name}</div>
      <p className="mx-auto mt-1 max-w-md text-muted">{bot.role || '你的 AI 同事，能用云电脑上的终端和浏览器帮你把事情做完。'}</p>
      <div className="mx-auto mt-6 grid max-w-xl gap-2">
        {ideas.map((t) => (
          <button key={t} className="card px-3 py-2 text-left hover:border-accent" onClick={() => onPick(t)}>{t}</button>
        ))}
      </div>
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="card max-w-md p-6 text-center">
        <div className="text-3xl">👋</div>
        <h1 className="mt-2 text-lg font-semibold">欢迎使用 OpenBot</h1>
        <ol className="mt-3 space-y-1 text-left text-muted">
          <li>1. 在 <Link className="text-accent" href="/models">模型</Link> 页面添加一个模型服务商（OpenAI 兼容 / Anthropic / 本地 Ollama 都可以）</li>
          <li>2. 在 <Link className="text-accent" href="/bots">Bots</Link> 页面创建你的第一个 Bot 并选择模型</li>
          <li>3. 回到这里开始交代任务</li>
        </ol>
      </div>
    </div>
  );
}
