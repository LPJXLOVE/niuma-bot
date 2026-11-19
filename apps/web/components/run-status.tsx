'use client';
import { useEffect, useState, type ReactNode } from 'react';
import { toolLabel } from '@/lib/api';
import { Avatar } from './avatar';
import { shortenPaths, summarize } from './tool-card';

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

type Doing = { kind: string; name?: string; input?: unknown; pending?: boolean };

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
