'use client';
import { useEffect, useState, type ReactNode } from 'react';
import { isInternalNoise } from '@/lib/activity';
import { toolLabel } from '@/lib/api';
import { Avatar } from './avatar';
import { failureOf, shortenPaths, summarize } from './tool-card';

/** 运行中的状态信息：直接显示在对话里正在进行的那一行，不再单独占输入框上方的一条 */
export interface RunInfo {
  bot?: { id: string; avatar: string } | null;
  avatarSize?: number;
  startedAt?: string;
  queued?: boolean;
  queueReason?: string;
  stopping?: boolean;
  /** 在等用户确认什么（工具名 / 「接管云电脑」） */
  waiting?: string | null;
  waitingForInput?: boolean;
}

type Doing = { kind: string; name?: string; input?: unknown; output?: unknown; isError?: boolean; pending?: boolean };

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 3600 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/** 现在在做什么（按优先级：停止中 > 等你确认 > 排队 > 正在执行的工具 > 思考 > 其他） */
export function liveDoing(steps: Doing[], info: RunInfo = {}): ReactNode {
  const last = steps.at(-1);
  if (info.stopping) return '正在停止…';
  if (info.waitingForInput) return <span className="text-warn">等待补充信息</span>;
  if (info.waiting) return <span className="text-warn">等你确认：{info.waiting}</span>;
  if (info.queued) return info.queueReason ? `排队中：${info.queueReason}` : '排队中…';
  if (!last) return '准备中…';
  if (last.kind === 'tool' && last.pending) {
    const detail = shortenPaths(summarize(last.name ?? '', last.input as any) ?? '');
    return (
      <>
        正在{toolLabel(last.name ?? '')}
        {detail && <span className="ml-1.5 font-mono text-xs opacity-80">{detail}</span>}
      </>
    );
  }
  if (last.kind === 'reasoning') return '正在思考…';
  return '正在想下一步';
}

/** 任务已经跑了多久（每秒刷新） */
export function Elapsed({ startedAt }: { startedAt?: string }) {
  const [start] = useState(() => (startedAt && Number.isFinite(Date.parse(startedAt)) ? Date.parse(startedAt) : Date.now()));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="shrink-0 tabular-nums" title="任务已用时间">{clock(now - start)}</span>;
}

export function RunAvatar({ info }: { info?: RunInfo }) {
  const working = !info?.waiting && !info?.waitingForInput && !info?.queued && !info?.stopping;
  return (
    <span aria-hidden="true" className="shrink-0">
      <Avatar id={info?.bot?.id ?? 'run'} emoji={info?.bot?.avatar ?? 'img:bot-teal'} size={info?.avatarSize ?? 28} working={working} />
    </span>
  );
}

/** 还没有任何过程内容时（排队、刚启动）单独显示的一行 */
export function RunLine({ steps = [], info }: { steps?: Doing[]; info: RunInfo }) {
  return (
    <div className="flex max-w-full items-center gap-2 py-1 pl-1.5 text-[13px] text-muted" role="status" aria-live="polite">
      <RunAvatar info={info} />
      <span className="min-w-0 truncate">{liveDoing(steps, info)}</span>
      <Elapsed startedAt={info.startedAt} />
    </div>
  );
}

type PlanItem = { text: string; status: 'done' | 'active' | 'pending' | 'failed' };

/** 提取本轮显式计划（OpenBot update_plan / Claude Code TodoWrite / Codex todo_list） */
export function extractPlan(steps: Doing[]): PlanItem[] | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.kind !== 'tool') continue;
    const inp = (s.input ?? {}) as any;
    if (s.name === 'update_plan' && Array.isArray(inp.items) && inp.items.length) {
      return inp.items
        .filter((t: any) => typeof t?.title === 'string' && t.title.trim())
        .map((t: any) => ({
          text: String(t.title).trim(),
          status: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'active' : t.status === 'failed' ? 'failed' : 'pending',
        }));
    }
    if (s.name === 'TodoWrite' && Array.isArray(inp.todos) && inp.todos.length) {
      return inp.todos
        .filter((t: any) => typeof t?.content === 'string' && t.content.trim())
        .map((t: any) => ({
          text: String(t.content).trim(),
          status: t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'active' : 'pending',
        }));
    }
    if (s.name === 'todo_list' && Array.isArray(inp.items) && inp.items.length) {
      let seenActive = false;
      return inp.items
        .filter((t: any) => typeof t?.text === 'string' && t.text.trim())
        .map((t: any) => {
          if (t.completed) return { text: String(t.text).trim(), status: 'done' as const };
          if (!seenActive) { seenActive = true; return { text: String(t.text).trim(), status: 'active' as const }; }
          return { text: String(t.text).trim(), status: 'pending' as const };
        });
    }
  }
  return null;
}

const PHASE_OF = (name: string): string | null => {
  if (/^(web_search|search_web|web_fetch|WebSearch|WebFetch|read_file|cloud_read_file|Read|Grep|Glob|LS|list_files|cloud_list_files|recall)$/.test(name)) return '调研查阅';
  if (/^(write_file|cloud_write_file|Write|Edit|MultiEdit|edit_file|edit_files|NotebookEdit)$/.test(name)) return '编写制作';
  if (/^(bash|Bash|cloud_bash|run_command|manage_task|schedule)$/.test(name)) return '运行验证';
  if (/^browser_/.test(name)) return '网页操作';
  if (/^(deliver_files|copy_from_cloud|copy_to_cloud|publish_page|canvas_write|canvas_edit)$/.test(name)) return '打包交付';
  if (/^(delegate_task|ask_members|cloud_task|Task|Agent|invoke_subagent|run_workflow)$/.test(name)) return '协作执行';
  return null;
};

/** 长任务阶段进度条（消息流内）：优先展示显式计划，否则按工具类别归纳阶段时间线；支持失败/等待高亮与点击展开 */
export function RunProgress({ steps, info, onInspect }: { steps: Doing[]; info?: RunInfo; onInspect?: () => void }) {
  const paused = !!(info?.waiting || info?.waitingForInput);
  const plan = extractPlan(steps);
  if (plan && plan.length > 0) {
    const done = plan.filter((p) => p.status === 'done').length;
    const pct = Math.round((done / plan.length) * 100);
    return (
      <div className="mt-1 ml-7 max-w-[min(640px,90%)] space-y-1 text-xs" aria-label="任务进度">
        <div className="flex items-center gap-2 text-[11px] text-muted tabular-nums">
          <span>进度 {done}/{plan.length}</span>
          <span className="h-1 w-24 overflow-hidden rounded-full bg-hover">
            <span className={`block h-full rounded-full transition-all ${paused ? 'bg-warn' : 'bg-accent'}`} style={{ width: `${pct}%` }} />
          </span>
          {paused && <span className="text-warn">等待确认</span>}
        </div>
        <div className="space-y-0.5">
          {plan.map((item, i) => (
            <div
              key={i}
              className={`flex items-center gap-1.5 ${
                item.status === 'done'
                  ? 'text-muted line-through opacity-75'
                  : item.status === 'failed'
                    ? 'font-medium text-err'
                    : item.status === 'active'
                      ? paused ? 'font-medium text-warn' : 'font-medium text-fg'
                      : 'text-muted'
              }`}
            >
              <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                {item.status === 'done' ? '✓' : item.status === 'failed' ? '✕' : item.status === 'active' ? <span className={`size-1.5 rounded-full ${paused ? 'bg-warn' : 'animate-pulse bg-accent'}`} /> : '○'}
              </span>
              <span className="min-w-0 truncate">{item.text}</span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  const tools = steps.filter((s) => s.kind === 'tool' && s.name && !isInternalNoise(s));
  if (tools.length < 2) return null;
  const phases: { label: string; count: number; failed: number }[] = [];
  let lastPhaseIdx = -1;
  for (let i = 0; i < tools.length; i++) {
    const t = tools[i];
    const label = PHASE_OF(t.name ?? '');
    if (!label) continue;
    const isFail = !t.pending && !!failureOf(t.output, t.isError);
    let idx = phases.findIndex((p) => p.label === label);
    if (idx >= 0) {
      phases[idx].count++;
      if (isFail) phases[idx].failed++;
    } else {
      idx = phases.length;
      phases.push({ label, count: 1, failed: isFail ? 1 : 0 });
    }
    lastPhaseIdx = idx;
  }
  if (phases.length < 2) return null;
  const lastActiveIdx = lastPhaseIdx >= 0 ? lastPhaseIdx : phases.length - 1;
  return (
    <div className="mt-1 ml-9 flex flex-wrap items-center gap-y-1 text-[11px]" aria-label="阶段进度">
      {phases.map((p, i) => {
        const isCurrent = i === lastActiveIdx;
        const tone = isCurrent
          ? paused
            ? 'rounded-full bg-warn-soft px-2 py-0.5 font-medium text-warn'
            : p.failed > 0
              ? 'rounded-full bg-err/10 px-2 py-0.5 font-medium text-err'
              : 'rounded-full bg-accent-soft px-2 py-0.5 font-medium text-accent'
          : p.failed > 0
            ? 'rounded-full px-1.5 py-0.5 text-err/85 hover:bg-hover'
            : 'rounded-full px-1.5 py-0.5 text-muted/80 hover:bg-hover hover:text-fg';
        return (
          <span key={p.label} className="inline-flex items-center">
            {i > 0 && <span className="mx-1 h-px w-2.5 bg-line" aria-hidden="true" />}
            <button
              type="button"
              onClick={onInspect}
              title={`${p.label}（${p.count} 步）· 点击展开详情`}
              className={`inline-flex cursor-pointer items-center gap-1 transition ${tone}`}
            >
              {isCurrent ? (
                <span className={`size-1.5 rounded-full ${paused ? 'bg-warn' : p.failed > 0 ? 'bg-err' : 'animate-pulse bg-accent'}`} />
              ) : (
                <span className="text-[10px] opacity-70">{p.failed > 0 ? '!' : '✓'}</span>
              )}
              <span>{p.label}</span>
              {p.failed > 0 && <span className="tabular-nums opacity-85">· {p.failed} 失败</span>}
            </button>
          </span>
        );
      })}
    </div>
  );
}
