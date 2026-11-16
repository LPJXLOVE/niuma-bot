'use client';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { toolLabel } from '@/lib/api';
import { ChevronIcon } from './icons';
import { BotBubble, Reasoning } from './messages';
import { failureOf, ToolCard, type FullSource } from './tool-card';

/**
 * 一轮回复 = 过程（中途的说明、思考、工具调用）+ 最终回复。
 * 过程默认折叠成一行摘要，最终回复用完整气泡；运行中时过程展开，只显示最近几步。
 */
export type Step =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; output?: unknown; isError?: boolean; pending?: boolean; full?: FullSource };

/** 实时事件里的片段（对话页、群聊页共用） */
export type LiveSeg =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; output?: unknown; isError?: boolean; done: boolean };

export const liveSteps = (segs: LiveSeg[]): Step[] => segs.map((s) => (s.kind === 'tool' ? { kind: 'tool', id: s.id, name: s.name, input: s.input, output: s.output, isError: s.isError, pending: !s.done } : s));

/** 最后一个工具调用 / 思考之后的文字是最终回复，前面的都算过程 */
export function splitFinal(steps: Step[]): { process: Step[]; final: Step[] } {
  let i = steps.length;
  while (i > 0 && steps[i - 1].kind === 'text') i--;
  return { process: steps.slice(0, i), final: steps.slice(i) };
}

/** 这些工具的产出（网页报告、审阅、委派）折叠时也要看得到 */
const KEEP_VISIBLE = new Set(['publish_page', 'request_review', 'delegate_task']);

function summary(process: Step[]) {
  const tools = process.filter((s): s is Extract<Step, { kind: 'tool' }> => s.kind === 'tool');
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(toolLabel(t.name), (counts.get(toolLabel(t.name)) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const parts = top.slice(0, 3).map(([k, n]) => (n > 1 ? `${k} ${n}` : k));
  if (top.length > 3) parts.push('…');
  const failed = tools.filter((t) => !t.pending && failureOf(t.output, t.isError)).length;
  return { steps: tools.length, parts, failed };
}

const duration = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : ms < 3600_000 ? `${Math.round(ms / 60_000)} 分钟` : `${(ms / 3600_000).toFixed(1)} 小时`);

function StepView({ s }: { s: Step }) {
  if (s.kind === 'reasoning') return <Reasoning text={s.text} />;
  if (s.kind === 'text') return s.text.trim() ? <div className="max-w-[min(680px,85%)] py-0.5 pl-1 text-[13px] whitespace-pre-wrap text-muted">{s.text.trim()}</div> : null;
  return <ToolCard name={s.name} input={s.input} output={s.output} isError={s.isError} pending={s.pending} full={s.full} />;
}

/** 运行中只显示最近这么多步 */
const LIVE_TAIL = 6;

export function Turn({ steps, live, durationMs, streaming }: { steps: Step[]; live?: boolean; durationMs?: number | null; streaming?: boolean }) {
  const { process, final } = splitFinal(steps);
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const meaningful = process.some((s) => s.kind !== 'text' || s.text.trim());
  const s = summary(process);
  const kept = process.filter((x): x is Extract<Step, { kind: 'tool' }> => x.kind === 'tool' && KEEP_VISIBLE.has(x.name) && !x.pending);
  const tail = live && !showAll ? process.slice(-LIVE_TAIL) : process;
  const hidden = process.length - tail.length;

  return (
    <div className="space-y-1.5">
      {meaningful &&
        (live ? (
          <div className="space-y-1 border-l-2 border-line pl-2.5">
            {hidden > 0 && (
              <button className="py-0.5 text-xs text-muted hover:text-fg" onClick={() => setShowAll(true)}>
                前面还有 {hidden} 步 ›
              </button>
            )}
            {tail.map((x, i) => <StepView key={i} s={x} />)}
          </div>
        ) : (
          <div>
            <button onClick={() => setOpen(!open)} className="group flex max-w-full items-center gap-1.5 rounded-full py-1 pr-2.5 pl-1.5 text-[13px] text-muted transition hover:bg-hover hover:text-fg" aria-expanded={open}>
              <ChevronIcon className={`size-3.5 shrink-0 transition ${open ? 'rotate-90' : ''}`} />
              <span className="shrink-0">{s.steps ? `${s.steps} 步` : '思考过程'}</span>
              {s.parts.length > 0 && <span className="truncate">· {s.parts.join('、')}</span>}
              {s.failed > 0 && <span className="shrink-0 text-err">· {s.failed} 步失败</span>}
              {durationMs ? <span className="shrink-0">· 用时 {duration(durationMs)}</span> : null}
            </button>
            {open && <div className="mt-1 space-y-1 border-l-2 border-line pl-2.5">{process.map((x, i) => <StepView key={i} s={x} />)}</div>}
          </div>
        ))}
      {!live && !open && kept.map((t) => <ToolCard key={t.id} name={t.name} input={t.input} output={t.output} isError={t.isError} extrasOnly />)}
      {final.map((x, i) => (x.kind === 'text' && x.text.trim() ? <BotBubble key={i} text={x.text} streaming={streaming && i === final.length - 1} /> : null))}
    </div>
  );
}

// ---------------- 滚动：在底部时跟随，翻上去看的时候不打扰 ----------------

/**
 * 内容更新时：如果原本就在底部，滚到最新；否则不动，返回 hasNew=true 显示「有新内容」按钮。
 * resetKey 变化（换了对话）时直接跳到底部。
 */
export function useStickToBottom(ref: RefObject<HTMLDivElement | null>, deps: unknown[], resetKey: unknown) {
  const atBottom = useRef(true);
  const [hasNew, setHasNew] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      if (atBottom.current) setHasNew(false);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [ref]);
  // 换对话：回到底部、跟随
  useLayoutEffect(() => {
    atBottom.current = true;
    setHasNew(false);
  }, [resetKey]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (atBottom.current) el.scrollTo({ top: el.scrollHeight });
    else setHasNew(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  const toBottom = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    atBottom.current = true;
    setHasNew(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [ref]);
  return { hasNew, toBottom };
}

export function JumpToLatest({ show, onClick }: { show: boolean; onClick: () => void }) {
  if (!show) return null;
  return (
    <div className="pointer-events-none sticky bottom-3 z-10 flex justify-center">
      <button className="pointer-events-auto btn shadow-soft" onClick={onClick}>
        <ChevronIcon className="size-3.5 rotate-90" /> 有新内容
      </button>
    </div>
  );
}
