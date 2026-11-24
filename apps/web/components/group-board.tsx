'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, kindOf, type BoardState, type BoardTask } from '@/lib/api';
import { Avatar } from './avatar';
import { XIcon } from './icons';

const STATUS: Record<BoardTask['status'], { label: string; cls: string }> = {
  todo: { label: '待办', cls: 'bg-hover text-muted' },
  doing: { label: '进行中', cls: 'bg-accent-soft text-accent' },
  done: { label: '完成', cls: 'bg-ok/15 text-ok' },
  blocked: { label: '受阻', cls: 'bg-warn-soft text-warn' },
};
const ORDER: BoardTask['status'][] = ['todo', 'doing', 'done', 'blocked'];

/** 群聊看板：目标、任务、并行任务进度、共享产出 */
export function GroupBoard({ groupId, members, refreshKey, onClose }: { groupId: string; members: { id: string; name: string; avatar: string }[]; refreshKey: number; onClose: () => void }) {
  const [s, setS] = useState<BoardState | null>(null);
  const [error, setError] = useState(false);
  const [goal, setGoal] = useState('');
  const [newTask, setNewTask] = useState('');
  const load = useCallback(async () => {
    try {
      const x = await api<BoardState>(`/api/groups/${groupId}/board`);
      setS(x);
      setGoal(x.board.goal ?? '');
      setError(false);
    } catch {
      setError(true);
    }
  }, [groupId]);
  useEffect(() => { load(); }, [load, refreshKey]);
  const who = (id?: string | null) => members.find((m) => m.id === id);

  async function save(patch: Partial<BoardState['board']>) {
    await api(`/api/groups/${groupId}/board`, { method: 'PATCH', body: patch });
    load();
  }

  const tasks = s?.board.tasks ?? [];
  const running = s?.fanouts.filter((f) => !f.completedAt) ?? [];

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-4">
        <span className="font-semibold">群聊看板</span>
        <span className="text-xs text-muted">大家共享的工作区</span>
        <button className="icon-btn ml-auto max-md:size-11" onClick={onClose} aria-label="关闭看板"><XIcon /></button>
      </div>
      {error && <p role="status" className="px-4 py-3 text-sm text-err">无法加载看板。<button className="ml-2 text-accent" onClick={load}>重试</button></p>}
      {!s && !error && <p role="status" className="p-4 text-sm text-muted">加载中…</p>}
      {s && (
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-sm">
        <section>
          <div className="label">目标</div>
          <textarea
            className="input min-h-[60px] resize-none"
            placeholder="这个群要完成什么？Bot 也会帮你写"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onBlur={() => goal !== (s.board.goal ?? '') && save({ goal })}
          />
        </section>

        <section>
          <div className="label">任务（{tasks.filter((t) => t.status === 'done').length}/{tasks.length}）</div>
          <div className="space-y-1.5">
            {tasks.map((t) => {
              const o = who(t.owner);
              return (
                <div key={t.id} className="rounded-xl border border-line bg-panel p-2.5">
                  <div className="flex items-start gap-2">
                    <button
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS[t.status].cls}`}
                      title="点击切换状态"
                      onClick={() => save({ tasks: tasks.map((x) => (x.id === t.id ? { ...x, status: ORDER[(ORDER.indexOf(x.status) + 1) % ORDER.length] } : x)) })}
                    >
                      {STATUS[t.status].label}
                    </button>
                    <span className="min-w-0 flex-1 leading-5">{t.title}</span>
                    {o && <span title={o.name}><Avatar id={o.id} emoji={o.avatar} size={20} /></span>}
                  </div>
                  {t.result && <div className="mt-1.5 line-clamp-3 text-xs text-muted">{t.result}</div>}
                </div>
              );
            })}
            <div className="flex gap-1.5">
              <input className="input py-1.5" placeholder="添加任务" value={newTask} onChange={(e) => setNewTask(e.target.value)} onKeyDown={(e) => {
                if (e.key === 'Enter' && newTask.trim() && !e.nativeEvent.isComposing) {
                  save({ tasks: [...tasks, { id: Math.random().toString(36).slice(2, 8), title: newTask.trim(), status: 'todo', updatedAt: new Date().toISOString() }] });
                  setNewTask('');
                }
              }} />
            </div>
          </div>
        </section>

        {s.fanouts.length > 0 && (
          <section>
            <div className="label">并行任务{running.length ? `（${running.length} 组进行中）` : ''}</div>
            <div className="space-y-2">
              {s.fanouts.slice(0, 5).map((f) => (
                <div key={f.id} className="rounded-xl border border-line bg-panel p-2.5">
                  <div className="mb-1.5 text-xs text-muted">{who(f.askerBotId)?.name ?? '成员'} 分派 · {f.completedAt ? '已汇总' : '进行中'}</div>
                  {f.tasks.map((t) => {
                    const o = who(t.botId);
                    return (
                      <Link key={t.threadId} href={`/b/${t.botId}?c=${t.threadId}`} className="flex items-center gap-2 rounded-lg px-1 py-1 hover:bg-hover">
                        {o && <Avatar id={o.id} emoji={o.avatar} size={18} />}
                        <span className="min-w-0 flex-1 truncate text-xs">{t.task}</span>
                        <span className={`shrink-0 text-[11px] ${t.status === 'running' ? 'animate-pulse text-accent' : t.status === 'failed' ? 'text-err' : 'text-ok'}`}>
                          {t.status === 'running' ? '进行中' : t.status === 'failed' ? '失败' : '完成'}
                        </span>
                      </Link>
                    );
                  })}
                </div>
              ))}
            </div>
          </section>
        )}

        <section>
          <div className="label">共享产出</div>
          {s.outputs.length === 0 && <div className="text-xs text-muted">成员在群里和子线程里产出的文件、网页会出现在这里。</div>}
          <div className="space-y-1">
            {s.outputs.map((o) => {
              const b = who(o.botId);
              const href = o.kind === 'page' ? `/pages/${o.id}` : `/results`;
              return (
                <Link key={o.id} href={href} className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-hover">
                  <span className="w-4 text-center">{o.kind === 'page' ? '📄' : kindOf(o.mediaType || o.path || '') === 'image' ? '🖼️' : '📎'}</span>
                  <span className="min-w-0 flex-1 truncate text-xs">{o.title}</span>
                  {b && <Avatar id={b.id} emoji={b.avatar} size={16} />}
                </Link>
              );
            })}
          </div>
        </section>
      </div>
      )}
    </div>
  );
}
