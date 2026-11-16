'use client';
import { useEffect, useState } from 'react';
import { toolLabel } from '@/lib/api';
import { summarize } from './tool-card';
import type { LiveSeg } from './turn';

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 3600 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * 运行中的状态条：现在在做什么、第几步、已经多久。放在输入框上方，往上翻看的时候也看得到。
 */
export function RunStatus({ runId, startedAt, live, waiting, who, queued, queueReason, stopping }: { runId: string | null; startedAt?: string; live: LiveSeg[]; waiting?: string | null; who?: string; queued?: boolean; queueReason?: string; stopping?: boolean }) {
  const [start, setStart] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!runId) return setStart(null);
    setStart(startedAt ? Date.parse(startedAt) : Date.now());
    setNow(Date.now());
  }, [runId, startedAt]);
  useEffect(() => {
    if (!runId) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [runId]);
  if (!runId) return null;

  const steps = live.filter((s) => s.kind === 'tool').length;
  const last = live[live.length - 1];
  let doing: React.ReactNode = queued ? (queueReason ? `排队中：${queueReason}` : '排队中…') : '准备中…';
  if (stopping) doing = '正在停止…';
  else if (waiting) doing = <span className="text-warn">等你确认：{waiting}</span>;
  else if (last?.kind === 'tool' && !last.done) {
    const detail = summarize(last.name, last.input as any);
    doing = (
      <>
        正在{toolLabel(last.name)}
        {detail && <span className="ml-1.5 truncate font-mono text-xs opacity-80">{detail}</span>}
      </>
    );
  } else if (last?.kind === 'reasoning') doing = '正在思考…';
  else if (last?.kind === 'text') doing = '正在回复…';
  else if (last?.kind === 'tool') doing = '正在想下一步…';

  return (
    <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-5 pb-1.5 text-[13px] text-muted" role="status" aria-live="polite">
      <span className={`size-3 shrink-0 rounded-full border-2 border-muted/40 border-t-accent ${waiting ? '' : 'animate-spin'}`} />
      {who && <span className="shrink-0 font-medium text-fg/80">{who}</span>}
      <span className="flex min-w-0 flex-1 items-center truncate">{doing}</span>
      {steps > 0 && <span className="shrink-0 tabular-nums">第 {steps} 步</span>}
      {start !== null && <span className="shrink-0 tabular-nums">{clock(now - start)}</span>}
    </div>
  );
}
