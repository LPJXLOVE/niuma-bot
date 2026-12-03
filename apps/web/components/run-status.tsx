'use client';
import { useEffect, useState, type ReactNode } from 'react';
import { toolLabel } from '@/lib/api';
import { usedSkills } from '@/lib/activity';
import { getLocale, translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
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
  /** 临时状态提示（如模型网络重连、自动切换备用模型） */
  statusText?: string;
}

type Doing = { kind: string; name?: string; input?: unknown; output?: unknown; isError?: boolean; pending?: boolean };

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 3600 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/** 现在在做什么（按优先级：停止中 > 等你确认 > 排队 > 正在执行的工具 > 思考 > 其他） */
export function liveDoing(steps: Doing[], info: RunInfo = {}, replying = false, locale: Locale = getLocale()): ReactNode {
  const tc = (key: keyof typeof chatMessages & string, vars?: Record<string, string | number>) => translate(chatMessages, key, vars, locale);
  const last = steps.at(-1);
  if (info.stopping) return tc('run.stopping');
  if (info.waitingForInput) return <span className="text-warn">{tc('run.waitingInput')}</span>;
  if (info.waiting) return <span className="text-warn">{tc('run.waitingConfirm', { what: info.waiting })}</span>;
  if (info.queued) return info.queueReason ? tc('run.queuedReason', { reason: info.queueReason }) : tc('run.queued');
  if (info.statusText) return <span className="text-warn">{info.statusText}</span>;
  // 回复正在一个字一个字出来：过程里最后一步还是上一个工具，不能说成「正在想下一步」
  if (replying && !(last?.kind === 'tool' && last.pending)) return tc('run.replying');
  if (!last) return tc('run.preparing');
  if (last.kind === 'tool' && last.pending) {
    const detail = shortenPaths(summarize(last.name ?? '', last.input as any, locale) ?? '');
    return (
      <>
        {tc('run.doingTool', { action: toolLabel(last.name ?? '', locale) })}
        {detail && <span className="ml-1.5 font-mono text-xs opacity-80">{detail}</span>}
      </>
    );
  }
  if (last.kind === 'reasoning') return tc('run.thinking');
  // 只在这一刻提一句，不标红：中途出错后换办法是常态
  if (last.kind === 'tool' && failureOf(last.output, last.isError, locale)) return tc('run.retryingAfterError');
  return tc('run.planningNext');
}

/** 任务已经跑了多久（每秒刷新） */
export function Elapsed({ startedAt }: { startedAt?: string }) {
  const tc = useMessages(chatMessages);
  const [start] = useState(() => (startedAt && Number.isFinite(Date.parse(startedAt)) ? Date.parse(startedAt) : Date.now()));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="shrink-0 tabular-nums" title={tc('run.elapsedTitle')}>{clock(now - start)}</span>;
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
  const { locale } = useI18n();
  const activeSkills = usedSkills(steps.filter((s) => s.kind === 'tool' && s.name).map((s) => ({ name: s.name!, input: s.input })));
  return (
    <div className="flex max-w-full items-center gap-2 py-1 pl-1.5 text-[13px] text-muted" role="status" aria-live="polite">
      <RunAvatar info={info} />
      <span className="min-w-0 truncate">{liveDoing(steps, info, false, locale)}</span>
      {activeSkills.length > 0 && (
        <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[11px] font-medium text-accent">
          {activeSkills.slice(0, 2).join(' · ')}
        </span>
      )}
      <Elapsed startedAt={info.startedAt} />
    </div>
  );
}

type PlanItem = { text: string; status: 'done' | 'active' | 'pending' | 'failed' };

/** 提取本轮显式计划（Niuma Bot update_plan / Claude Code TodoWrite / Codex todo_list） */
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

/** 长任务真实进度（消息流内）：仅在 Bot 汇报显式计划（update_plan / TodoWrite / todo_list）时展示业务里程碑，不伪造工具阶段 */
export function RunProgress({ steps, info, onInspect }: { steps: Doing[]; info?: RunInfo; onInspect?: () => void }) {
  const tc = useMessages(chatMessages);
  const paused = !!(info?.waiting || info?.waitingForInput);
  const plan = extractPlan(steps);
  if (!plan || plan.length === 0) return null;

  const done = plan.filter((p) => p.status === 'done').length;
  const pct = Math.round((done / plan.length) * 100);
  return (
    <div className="mt-1 ml-9 max-w-[min(640px,90%)] space-y-1 text-xs" aria-label={tc('run.progressAria')}>
      <button
        type="button"
        onClick={onInspect}
        title={tc('run.inspectStepsTitle')}
        className="flex cursor-pointer items-center gap-2 text-[11px] text-muted tabular-nums transition hover:text-fg"
      >
        <span>{tc('run.progressCount', { done, total: plan.length })}</span>
        <span className="h-1 w-24 overflow-hidden rounded-full bg-hover">
          <span className={`block h-full rounded-full transition-all ${paused ? 'bg-warn' : 'bg-accent'}`} style={{ width: `${pct}%` }} />
        </span>
        {paused && <span className="text-warn">{tc('run.waitingConfirmShort')}</span>}
      </button>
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
