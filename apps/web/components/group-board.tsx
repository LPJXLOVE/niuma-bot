'use client';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ENGINE_LABEL, kindOf, mediaUrl, type BoardState, type BoardTask, type Engine, type Routine } from '@/lib/api';
import { dedupeArtifacts, isProcessArtifact } from '@/lib/artifact-view';
import { Avatar } from './avatar';
import { useCanvas } from './canvas-panel';
import { ConversationLibrary } from './conversation-library';
import {
  AudioWaveIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  EditIcon,
  ExternalIcon,
  FileIcon,
  FolderIcon,
  ImageIcon,
  ListIcon,
  PlusIcon,
  StarIcon,
  TrashIcon,
  UsersIcon,
  VideoIcon,
  XIcon,
} from './icons';
import { MarkdownPreview } from './markdown-preview';
import { Lightbox } from './media';
import { RoutinesTab } from './routines';

export type GroupMemberInfo = {
  id: string;
  name: string;
  avatar: string;
  engine?: Engine;
  role?: string;
  ready?: boolean;
};

export type WorkspaceTab = 'board' | 'library' | 'routines' | 'members';

const STATUS: Record<BoardTask['status'], { label: string; cls: string }> = {
  todo: { label: '待办', cls: 'bg-hover text-muted' },
  doing: { label: '进行中', cls: 'bg-accent-soft text-accent' },
  done: { label: '完成', cls: 'bg-ok/15 text-ok' },
  blocked: { label: '受阻', cls: 'bg-warn-soft text-warn' },
};
const ORDER: BoardTask['status'][] = ['todo', 'doing', 'done', 'blocked'];

const TASK_FILTERS: { id: 'all' | BoardTask['status']; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'doing', label: '进行中' },
  { id: 'todo', label: '待办' },
  { id: 'blocked', label: '受阻' },
  { id: 'done', label: '完成' },
];

/** 群聊统一右侧工作区：看板 / 资料库 / 定时任务 / 成员 */
export function GroupWorkspace({
  groupId,
  members,
  liveBotId,
  refreshKey,
  tab,
  onTabChange,
  onClose,
  onMention,
  onRun,
  onMembersChanged,
  onOpenSettings,
}: {
  groupId: string;
  members: GroupMemberInfo[];
  liveBotId?: string | null;
  refreshKey: number;
  tab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  onClose: () => void;
  onMention?: (text: string) => void;
  onRun?: () => void;
  onMembersChanged?: () => void;
  onOpenSettings?: () => void;
}) {
  const [boardState, setBoardState] = useState<BoardState | null>(null);
  const [boardError, setBoardError] = useState(false);
  const [routineCount, setRoutineCount] = useState<number>(0);

  const loadBoard = useCallback(async () => {
    try {
      const x = await api<BoardState>(`/api/groups/${groupId}/board`);
      setBoardState(x);
      setBoardError(false);
    } catch {
      setBoardError(true);
    }
  }, [groupId]);

  const loadRoutineCount = useCallback(async () => {
    try {
      const list = await api<Routine[]>(`/api/groups/${groupId}/routines`);
      if (Array.isArray(list)) setRoutineCount(list.filter((r) => r.enabled).length);
    } catch {
      // 忽略静默统计错误
    }
  }, [groupId]);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard, refreshKey]);

  useEffect(() => {
    void loadRoutineCount();
  }, [loadRoutineCount, refreshKey, tab]);

  const tasks = boardState?.board.tasks ?? [];
  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const activeFanouts = boardState?.fanouts.filter((f) => !f.completedAt) ?? [];
  const busyInFanout = new Set(
    activeFanouts.flatMap((f) => f.tasks.filter((t) => t.status === 'running').map((t) => t.botId)),
  );
  const outputCount = boardState?.outputs.length ?? 0;

  const tabs: { id: WorkspaceTab; label: string; icon: React.ReactNode; badge?: string | number; pulse?: boolean }[] = [
    {
      id: 'board',
      label: '看板',
      icon: <ListIcon className="size-3.5" />,
      badge: tasks.length > 0 ? `${doneCount}/${tasks.length}` : undefined,
      pulse: activeFanouts.length > 0,
    },
    {
      id: 'library',
      label: '资料库',
      icon: <FolderIcon className="size-3.5" />,
      badge: outputCount > 0 ? outputCount : undefined,
    },
    {
      id: 'routines',
      label: '定时',
      icon: <ClockIcon className="size-3.5" />,
      badge: routineCount > 0 ? routineCount : undefined,
    },
    {
      id: 'members',
      label: '成员',
      icon: <UsersIcon className="size-3.5" />,
      badge: members.length > 0 ? members.length : undefined,
    },
  ];

  return (
    <aside aria-label="群聊工作区" className="flex h-full min-h-0 flex-col bg-panel">
      <div className="flex h-13 shrink-0 items-center gap-2 border-b border-line px-3.5">
        <span className="text-sm font-semibold">群聊工作区</span>
        {activeFanouts.length > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
            <span className="size-1.5 animate-pulse rounded-full bg-accent" />
            并行中
          </span>
        )}
        <button type="button" className="icon-btn ml-auto max-md:size-11" onClick={onClose} aria-label="关闭看板">
          <XIcon />
        </button>
      </div>

      <div role="tablist" aria-label="群聊工作区标签" className="grid shrink-0 grid-cols-4 border-b border-line px-2 pt-1">
        {tabs.map((item) => {
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onTabChange(item.id)}
              className={`relative flex cursor-pointer items-center justify-center gap-1 border-b-2 px-1 py-2 text-xs transition ${
                active ? 'border-accent font-medium text-accent' : 'border-transparent text-muted hover:text-fg'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.badge !== undefined && (
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10px] tabular-nums ${
                    active ? 'bg-accent-soft text-accent' : 'bg-hover text-muted'
                  }`}
                >
                  {item.badge}
                </span>
              )}
              {item.pulse && !item.badge && <span className="size-1.5 animate-pulse rounded-full bg-accent" />}
            </button>
          );
        })}
      </div>

      {tab === 'board' && (
        <GroupBoardContent
          groupId={groupId}
          members={members}
          state={boardState}
          error={boardError}
          onReload={loadBoard}
          onMention={onMention}
          onOpenLibrary={() => onTabChange('library')}
        />
      )}

      {tab === 'library' && <ConversationLibrary conversationId={groupId} embedded onClose={onClose} />}

      {tab === 'routines' && (
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <RoutinesTab
            groupId={groupId}
            onRun={() => {
              onRun?.();
              void loadRoutineCount();
            }}
          />
        </div>
      )}

      {tab === 'members' && (
        <GroupMembersTab
          groupId={groupId}
          members={members}
          liveBotId={liveBotId}
          busyInFanout={busyInFanout}
          onMention={onMention}
          onMembersChanged={onMembersChanged}
          onOpenSettings={onOpenSettings}
        />
      )}
    </aside>
  );
}

/** 兼容旧引用 */
export function GroupBoard({
  groupId,
  members,
  refreshKey,
  onClose,
}: {
  groupId: string;
  members: GroupMemberInfo[];
  refreshKey: number;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<WorkspaceTab>('board');
  return (
    <GroupWorkspace
      groupId={groupId}
      members={members}
      refreshKey={refreshKey}
      tab={tab}
      onTabChange={setTab}
      onClose={onClose}
    />
  );
}

// ---------------- 看板主体 ----------------

function GroupBoardContent({
  groupId,
  members,
  state: s,
  error,
  onReload,
  onMention,
  onOpenLibrary,
}: {
  groupId: string;
  members: GroupMemberInfo[];
  state: BoardState | null;
  error: boolean;
  onReload: () => Promise<void>;
  onMention?: (text: string) => void;
  onOpenLibrary: () => void;
}) {
  const canvas = useCanvas();
  const [goal, setGoal] = useState('');
  const [notes, setNotes] = useState('');
  const [notesOpen, setNotesOpen] = useState(false);
  const [savedHint, setSavedHint] = useState<'goal' | 'notes' | null>(null);
  const goalFocused = useRef(false);
  const notesFocused = useRef(false);

  const [newTask, setNewTask] = useState('');
  const [newOwner, setNewOwner] = useState('');
  const [filter, setFilter] = useState<'all' | BoardTask['status']>('all');
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [expandedTaskIds, setExpandedTaskIds] = useState<Set<string>>(() => new Set());
  const [expandedThreads, setExpandedThreads] = useState<Set<string>>(() => new Set());
  const [previewMedia, setPreviewMedia] = useState<{ src: string; name: string; kind: 'image' | 'video' | 'audio'; downloadSrc: string } | null>(null);
  const [previewMd, setPreviewMd] = useState<{ name: string; src: string; downloadSrc: string; source: { botId: string; path: string } } | null>(null);

  useEffect(() => {
    if (!s) return;
    if (!goalFocused.current) setGoal(s.board.goal ?? '');
    if (!notesFocused.current) {
      const nextNotes = s.board.notes ?? '';
      setNotes(nextNotes);
      if (nextNotes.trim()) setNotesOpen(true);
    }
  }, [s]);

  const who = (id?: string | null) => members.find((m) => m.id === id);

  async function save(patch: Partial<BoardState['board']>, hint?: 'goal' | 'notes') {
    await api(`/api/groups/${groupId}/board`, { method: 'PATCH', body: patch });
    if (hint) {
      setSavedHint(hint);
      setTimeout(() => setSavedHint((cur) => (cur === hint ? null : cur)), 1600);
    }
    await onReload();
  }

  const tasks = s?.board.tasks ?? [];
  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const visibleTasks = filter === 'all' ? tasks : tasks.filter((t) => t.status === filter);
  const runningFanouts = s?.fanouts.filter((f) => !f.completedAt) ?? [];

  const addTask = async () => {
    const title = newTask.trim();
    if (!title) return;
    setNewTask('');
    await save({
      tasks: [
        ...tasks,
        {
          id: Math.random().toString(36).slice(2, 8),
          title,
          owner: newOwner || null,
          status: 'todo',
          updatedAt: new Date().toISOString(),
        },
      ],
    });
  };

  const commitTaskEdit = async (taskId: string) => {
    const title = editingTitle.trim();
    setEditingTaskId(null);
    if (!title) return;
    await save({
      tasks: tasks.map((x) => (x.id === taskId ? { ...x, title, updatedAt: new Date().toISOString() } : x)),
    });
  };

  const toggleSet = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const allOutputs = dedupeArtifacts(s?.outputs ?? []);
  const primaryOutputs = allOutputs.filter((o) => !isProcessArtifact(o));
  const processOutputs = allOutputs.filter((o) => isProcessArtifact(o));

  const renderOutputRow = (o: (typeof allOutputs)[number]) => {
    const b = who(o.botId);
    const k = o.kind === 'page' ? 'page' : kindOf(o.mediaType || o.path || o.title);
    const icon =
      k === 'page' ? (
        <ExternalIcon className="size-3.5 text-accent" />
      ) : k === 'image' ? (
        <ImageIcon className="size-3.5 text-muted" />
      ) : k === 'video' ? (
        <VideoIcon className="size-3.5 text-muted" />
      ) : k === 'audio' ? (
        <AudioWaveIcon className="size-3.5 text-accent" />
      ) : (
        <FileIcon className="size-3.5 text-muted" />
      );

    const inner = (
      <>
        <span className="flex size-5 shrink-0 items-center justify-center">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-xs">{o.title}</span>
        {b && <Avatar id={b.id} emoji={b.avatar} size={16} />}
      </>
    );

    if (o.kind === 'page') {
      if (o.canvas) {
        return (
          <button
            key={o.id}
            type="button"
            onClick={() => canvas.open(o.id)}
            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover"
          >
            {inner}
          </button>
        );
      }
      return (
        <Link key={o.id} href={`/pages/${o.id}`} className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-hover">
          {inner}
        </Link>
      );
    }

    if (o.botId && o.path && (k === 'image' || k === 'video' || k === 'audio')) {
      const src = mediaUrl(o.botId, o.path);
      const dl = mediaUrl(o.botId, o.path, true);
      return (
        <button
          key={o.id}
          type="button"
          onClick={() => setPreviewMedia({ src, name: o.title, kind: k, downloadSrc: dl })}
          className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover"
        >
          {inner}
        </button>
      );
    }

    if (o.botId && o.path && k === 'markdown') {
      const src = mediaUrl(o.botId, o.path);
      const dl = mediaUrl(o.botId, o.path, true);
      return (
        <button
          key={o.id}
          type="button"
          onClick={() => setPreviewMd({ name: o.title, src, downloadSrc: dl, source: { botId: o.botId!, path: o.path! } })}
          className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover"
        >
          {inner}
        </button>
      );
    }

    if (o.botId && o.path) {
      return (
        <a key={o.id} href={mediaUrl(o.botId, o.path, true)} download className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-hover">
          {inner}
        </a>
      );
    }

    return (
      <button key={o.id} type="button" onClick={onOpenLibrary} className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover">
        {inner}
      </button>
    );
  };

  if (error) {
    return (
      <p role="status" className="px-4 py-3 text-sm text-err">
        无法加载看板。
        <button type="button" className="ml-2 text-accent hover:underline" onClick={() => void onReload()}>
          重试
        </button>
      </p>
    );
  }
  if (!s) {
    return (
      <p role="status" className="p-4 text-sm text-muted">
        加载中…
      </p>
    );
  }

  return (
    <>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-sm">
        {/* 目标 */}
        <section>
          <div className="mb-1 flex items-center justify-between">
            <span className="label mb-0">目标</span>
            {savedHint === 'goal' && <span className="text-[11px] text-ok">已保存</span>}
          </div>
          <textarea
            className="input min-h-[78px] resize-y text-[13.5px]"
            placeholder="这个群要完成什么？Bot 也会帮你写"
            value={goal}
            onFocus={() => { goalFocused.current = true; }}
            onChange={(e) => setGoal(e.target.value)}
            onBlur={() => {
              goalFocused.current = false;
              if (goal !== (s.board.goal ?? '')) void save({ goal }, 'goal');
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.currentTarget.blur();
              }
            }}
          />
        </section>

        {/* 共享备注 / 共识 */}
        <section>
          <div className="mb-1 flex items-center justify-between">
            <button
              type="button"
              onClick={() => setNotesOpen((v) => !v)}
              className="flex cursor-pointer items-center gap-1 text-xs font-medium text-muted hover:text-fg"
              aria-expanded={notesOpen}
            >
              <span>共享备注与共识</span>
              <ChevronDownIcon className={`size-3.5 transition ${notesOpen ? 'rotate-180' : ''}`} />
            </button>
            {savedHint === 'notes' && <span className="text-[11px] text-ok">已保存</span>}
            {!notesOpen && notes.trim() && <span className="max-w-44 truncate text-[11px] text-muted/80">{notes.trim()}</span>}
          </div>
          {notesOpen && (
            <textarea
              className="input min-h-[72px] resize-y text-[13px] leading-relaxed"
              placeholder="记录群内共识、约束或阶段性结论，所有 Bot 都能看到"
              value={notes}
              onFocus={() => { notesFocused.current = true; }}
              onChange={(e) => setNotes(e.target.value)}
              onBlur={() => {
                notesFocused.current = false;
                if (notes !== (s.board.notes ?? '')) void save({ notes }, 'notes');
              }}
            />
          )}
        </section>

        {/* 任务 */}
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="label mb-0">
              任务（{doneCount}/{tasks.length}）
            </span>
            {doneCount > 0 && (
              <button
                type="button"
                className="cursor-pointer text-[11px] text-muted hover:text-fg"
                onClick={() => void save({ tasks: tasks.filter((x) => x.status !== 'done') })}
              >
                清理已完成
              </button>
            )}
          </div>

          {tasks.length > 0 && (
            <>
              <div className="h-1.5 overflow-hidden rounded-full bg-hover">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-300"
                  style={{ width: `${Math.round((doneCount / tasks.length) * 100)}%` }}
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {TASK_FILTERS.map((f) => {
                  const cnt = f.id === 'all' ? tasks.length : tasks.filter((t) => t.status === f.id).length;
                  if (f.id !== 'all' && cnt === 0) return null;
                  const active = filter === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setFilter(f.id)}
                      className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] transition ${
                        active ? 'bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-hover hover:text-fg'
                      }`}
                    >
                      {f.label} {cnt}
                    </button>
                  );
                })}
              </div>
            </>
          )}

          <div className="space-y-1.5">
            {visibleTasks.map((t) => {
              const o = who(t.owner);
              const editing = editingTaskId === t.id;
              const expanded = expandedTaskIds.has(t.id);
              return (
                <div key={t.id} className="group/task rounded-xl border border-line bg-sidebar/55 p-2.5 transition hover:border-line/90 hover:bg-sidebar">
                  <div className="flex items-start gap-2">
                    <button
                      type="button"
                      className={`mt-0.5 shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-medium transition hover:brightness-95 ${STATUS[t.status].cls}`}
                      title="点击切换状态"
                      onClick={() =>
                        void save({
                          tasks: tasks.map((x) =>
                            x.id === t.id
                              ? { ...x, status: ORDER[(ORDER.indexOf(x.status) + 1) % ORDER.length], updatedAt: new Date().toISOString() }
                              : x,
                          ),
                        })
                      }
                    >
                      {STATUS[t.status].label}
                    </button>

                    <div className="min-w-0 flex-1">
                      {editing ? (
                        <input
                          autoFocus
                          className="input h-7 px-2 py-0.5 text-[13px]"
                          value={editingTitle}
                          onChange={(e) => setEditingTitle(e.target.value)}
                          onBlur={() => void commitTaskEdit(t.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing) void commitTaskEdit(t.id);
                            if (e.key === 'Escape') setEditingTaskId(null);
                          }}
                        />
                      ) : (
                        <span
                          onDoubleClick={() => {
                            setEditingTaskId(t.id);
                            setEditingTitle(t.title);
                          }}
                          className={`block leading-5 text-[13.5px] ${t.status === 'done' ? 'text-muted line-through' : ''}`}
                        >
                          {t.title}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover/task:opacity-100 focus-within:opacity-100 max-md:opacity-100">
                      <button
                        type="button"
                        className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg"
                        title="编辑任务"
                        aria-label="编辑任务"
                        onClick={() => {
                          setEditingTaskId(t.id);
                          setEditingTitle(t.title);
                        }}
                      >
                        <EditIcon className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-hover hover:text-err"
                        title="删除任务"
                        aria-label="删除任务"
                        onClick={() => void save({ tasks: tasks.filter((x) => x.id !== t.id) })}
                      >
                        <TrashIcon className="size-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="mt-1.5 flex items-center gap-2">
                    <label className="inline-flex min-w-0 items-center gap-1 text-[11px] text-muted">
                      {o && <Avatar id={o.id} emoji={o.avatar} size={16} />}
                      <select
                        aria-label="指派负责人"
                        className="max-w-[120px] cursor-pointer truncate rounded-md bg-transparent py-0.5 text-[11px] text-muted outline-none hover:bg-hover hover:text-fg"
                        value={t.owner ?? ''}
                        onChange={(e) =>
                          void save({
                            tasks: tasks.map((x) =>
                              x.id === t.id ? { ...x, owner: e.target.value || null, updatedAt: new Date().toISOString() } : x,
                            ),
                          })
                        }
                      >
                        <option value="">未指派</option>
                        {members.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    {onMention && t.status !== 'done' && (
                      <button
                        type="button"
                        className="ml-auto cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-accent opacity-0 transition hover:bg-accent-soft group-hover/task:opacity-100 max-md:opacity-100"
                        onClick={() => onMention(o ? `@${o.name} 跟进一下「${t.title}」的进展` : `跟进一下「${t.title}」的进展`)}
                      >
                        {o ? `@${o.name} 跟进` : '在群里跟进'}
                      </button>
                    )}
                  </div>

                  {t.result && (
                    <button
                      type="button"
                      onClick={() => toggleSet(setExpandedTaskIds, t.id)}
                      className={`mt-1.5 block w-full cursor-pointer text-left text-xs text-muted hover:text-fg ${expanded ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}
                      title={expanded ? '点击收起' : '点击展开完整结果'}
                    >
                      {t.result}
                    </button>
                  )}
                </div>
              );
            })}

            <div className="flex items-center gap-1.5 pt-0.5">
              <input
                className="input h-9 min-w-0 flex-1 py-1.5 text-[13px]"
                placeholder="添加任务，回车创建"
                value={newTask}
                onChange={(e) => setNewTask(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newTask.trim() && !e.nativeEvent.isComposing) void addTask();
                }}
              />
              {members.length > 0 && (
                <select
                  aria-label="新任务负责人"
                  className="input h-9 w-24 shrink-0 px-2 py-1 text-xs"
                  value={newOwner}
                  onChange={(e) => setNewOwner(e.target.value)}
                >
                  <option value="">负责人</option>
                  {members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                disabled={!newTask.trim()}
                onClick={() => void addTask()}
                aria-label="添加任务"
                className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-accent text-white transition hover:brightness-95 disabled:cursor-default disabled:bg-active disabled:text-muted"
              >
                <PlusIcon className="size-4" />
              </button>
            </div>
          </div>
        </section>

        {/* 并行任务 */}
        {s.fanouts.length > 0 && (
          <section>
            <div className="label">并行任务{runningFanouts.length ? `（${runningFanouts.length} 组进行中）` : ''}</div>
            <div className="space-y-2">
              {s.fanouts.slice(0, 5).map((f) => (
                <div key={f.id} className="rounded-xl border border-line bg-sidebar/55 p-2.5">
                  <div className="mb-1.5 flex items-center justify-between text-xs text-muted">
                    <span>{who(f.askerBotId)?.name ?? '成员'} 分派</span>
                    <span className={f.completedAt ? 'text-ok' : 'text-accent'}>{f.completedAt ? '已汇总' : '进行中'}</span>
                  </div>
                  <div className="space-y-1">
                    {f.tasks.map((t) => {
                      const o = who(t.botId);
                      const open = expandedThreads.has(t.threadId);
                      return (
                        <div key={t.threadId} className="rounded-lg bg-panel/80 px-2 py-1.5">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => toggleSet(setExpandedThreads, t.threadId)}
                              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                            >
                              {o && <Avatar id={o.id} emoji={o.avatar} size={18} />}
                              <span className="min-w-0 flex-1 truncate text-xs font-medium">{t.task}</span>
                              <span
                                className={`shrink-0 text-[11px] ${
                                  t.status === 'running' ? 'animate-pulse text-accent' : t.status === 'failed' ? 'text-err' : 'text-ok'
                                }`}
                              >
                                {t.status === 'running' ? '进行中' : t.status === 'failed' ? '失败' : '完成'}
                              </span>
                            </button>
                            <Link
                              href={`/b/${t.botId}?c=${t.threadId}`}
                              title="打开完整子线程"
                              aria-label="打开完整子线程"
                              className="flex size-5 shrink-0 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
                            >
                              <ExternalIcon className="size-3" />
                            </Link>
                          </div>
                          {open && (
                            <div className="mt-1.5 border-t border-line/70 pt-1.5 text-xs text-muted whitespace-pre-wrap">
                              {t.result ? t.result.slice(0, 600) : t.status === 'running' ? '正在执行中…' : '暂无文字输出'}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 共享产出 */}
        <section>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="label mb-0">共享产出{primaryOutputs.length > 0 ? `（${primaryOutputs.length}）` : ''}</span>
            {allOutputs.length > 0 && (
              <button type="button" onClick={onOpenLibrary} className="cursor-pointer text-[11px] text-accent hover:underline">
                资料库全部 →
              </button>
            )}
          </div>
          {allOutputs.length === 0 && <div className="text-xs text-muted">成员在群里和子线程里产出的文件、网页会出现在这里。</div>}
          {primaryOutputs.length > 0 && <div className="space-y-1">{primaryOutputs.slice(0, 10).map(renderOutputRow)}</div>}
          {processOutputs.length > 0 && (
            <details className="mt-2 rounded-xl border border-line/70 bg-sidebar/40 px-2 py-1.5">
              <summary className="cursor-pointer text-[11px] font-medium text-muted hover:text-fg">
                过程与数据文件（{processOutputs.length}）
              </summary>
              <div className="mt-1 space-y-0.5">{processOutputs.slice(0, 10).map(renderOutputRow)}</div>
            </details>
          )}
        </section>
      </div>

      {previewMedia && (
        <Lightbox
          src={previewMedia.src}
          name={previewMedia.name}
          kind={previewMedia.kind}
          downloadSrc={previewMedia.downloadSrc}
          onClose={() => setPreviewMedia(null)}
        />
      )}
      {previewMd && (
        <MarkdownPreview
          name={previewMd.name}
          src={previewMd.src}
          downloadSrc={previewMd.downloadSrc}
          source={previewMd.source}
          onClose={() => setPreviewMd(null)}
        />
      )}
    </>
  );
}

// ---------------- 成员标签 ----------------

function GroupMembersTab({
  groupId,
  members,
  liveBotId,
  busyInFanout,
  onMention,
  onMembersChanged,
  onOpenSettings,
}: {
  groupId: string;
  members: GroupMemberInfo[];
  liveBotId?: string | null;
  busyInFanout: Set<string>;
  onMention?: (text: string) => void;
  onMembersChanged?: () => void;
  onOpenSettings?: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function makeCoordinator(botId: string) {
    setBusyId(botId);
    setError(null);
    try {
      const next = [botId, ...members.map((m) => m.id).filter((x) => x !== botId)];
      await api(`/api/groups/${groupId}`, { method: 'PATCH', body: { botIds: next } });
      onMembersChanged?.();
    } catch (e: any) {
      setError(e?.message ?? '切换协调者失败');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted">第一位成员是协调者：未 @ 点名时由它统筹分派。</p>
        {onOpenSettings && (
          <button type="button" onClick={onOpenSettings} className="shrink-0 cursor-pointer text-xs text-accent hover:underline">
            管理成员
          </button>
        )}
      </div>

      {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}

      <div className="space-y-2">
        {members.map((m, idx) => {
          const isCoord = idx === 0;
          const speaking = liveBotId === m.id;
          const runningSub = busyInFanout.has(m.id);
          const unready = m.ready === false;
          return (
            <div key={m.id} className="rounded-2xl border border-line bg-sidebar/50 p-3">
              <div className="flex items-start gap-2.5">
                <div className="relative shrink-0">
                  <Avatar id={m.id} emoji={m.avatar} size={34} />
                  {(speaking || runningSub) && (
                    <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-accent ring-2 ring-panel animate-pulse" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-medium">{m.name}</span>
                    {isCoord && <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">协调者</span>}
                    {speaking && <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">发言中</span>}
                    {!speaking && runningSub && <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">并行中</span>}
                    {unready && <span className="rounded-full bg-warn-soft px-1.5 py-0.5 text-[10px] font-medium text-warn">待配置模型</span>}
                  </div>
                  {m.engine && <div className="mt-0.5 text-[11px] text-muted">{ENGINE_LABEL[m.engine] ?? m.engine}</div>}
                  {m.role && <p className="mt-1 line-clamp-2 text-xs text-muted">{m.role}</p>}
                </div>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-line/60 pt-2 text-xs">
                {onMention && (
                  <button
                    type="button"
                    onClick={() => onMention(`@${m.name} `)}
                    className="cursor-pointer rounded-full bg-accent-soft px-2.5 py-1 font-medium text-accent transition hover:brightness-95"
                  >
                    @ 点名
                  </button>
                )}
                {!isCoord && (
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => void makeCoordinator(m.id)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-line bg-panel px-2.5 py-1 text-muted transition hover:bg-hover hover:text-fg disabled:opacity-50"
                  >
                    <StarIcon className="size-3" />
                    {busyId === m.id ? '切换中…' : '设为协调者'}
                  </button>
                )}
                <Link href={`/b/${m.id}`} className="ml-auto rounded-md px-1.5 py-1 text-muted hover:bg-hover hover:text-fg">
                  私聊
                </Link>
                {unready && (
                  <Link href={`/b/${m.id}?settings=基本设置`} className="rounded-md px-1.5 py-1 font-medium text-accent hover:underline">
                    去配置
                  </Link>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {members.length > 0 && (
        <div className="flex items-center gap-1.5 rounded-xl bg-code px-3 py-2 text-[11px] text-muted">
          <CheckIcon className="size-3.5 shrink-0 text-accent" />
          <span>支持同时 @ 多位成员，按顺序依次接力回答。</span>
        </div>
      )}
    </div>
  );
}
