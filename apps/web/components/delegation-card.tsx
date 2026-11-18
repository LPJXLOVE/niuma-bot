'use client';
import Link from 'next/link';
import { useEffect, useId, useState } from 'react';
import { api, toolLabel } from '@/lib/api';
import { Avatar } from './avatar';
import { StopIcon } from './icons';
import { summarize } from './tool-card';

interface Brief {
  id: string; conversationId: string; botId: string; botName: string; avatar: string;
  status: 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
  error: string | null; createdAt: string; finishedAt: string | null;
  waitingApproval: { id: string; toolName: string; input?: unknown; reason?: string | null } | null;
  lastTool: { name: string; input: unknown } | null;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number | null };
}

/** 用量：「1.2 万 tokens · $0.03」 */
function usageText(u?: Brief['usage']) {
  if (!u) return '';
  const t = u.inputTokens + u.outputTokens;
  if (!t && !u.costUsd) return '';
  const tok = t >= 10_000 ? `${(t / 10_000).toFixed(1)} 万 tokens` : `${t} tokens`;
  return u.costUsd ? `${tok} · $${u.costUsd.toFixed(2)}` : tok;
}

const ACTIVE = new Set(['queued', 'running', 'waiting_approval']);
const LABEL: Record<Brief['status'], string> = { queued: '排队中', running: '正在做', waiting_approval: '等你批准', succeeded: '已完成', failed: '失败了', cancelled: '已停止' };
const TONE: Record<Brief['status'], string> = {
  queued: 'text-muted', running: 'text-accent', waiting_approval: 'text-warn', succeeded: 'text-ok', failed: 'text-err', cancelled: 'text-muted',
};

function elapsed(from: string, to: string | null) {
  const s = Math.max(0, Math.round(((to ? new Date(to).getTime() : Date.now()) - new Date(from).getTime()) / 1000));
  return s < 60 ? `${s} 秒` : s < 3600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

export function DelegationToggle({ open, controls, onClick }: { open: boolean; controls: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      className="shrink-0 whitespace-nowrap rounded-sm px-1 py-1 text-xs text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent"
      onClick={onClick}
    >
      {open ? '收起' : '展开任务'}
    </button>
  );
}

/**
 * 委派出去的任务：在原对话里实时看到对方在干什么（排队 / 正在做哪一步 / 等批准 / 完成），
 * 可以直接停止或点进去看。
 */
export function DelegationCard({ runId, botId, conversationId, name, task, onOpenTask }: { runId?: string; botId: string; conversationId: string; name?: string; task?: string; onOpenTask?: () => void }) {
  const [brief, setBrief] = useState<Brief | null>(null);
  const [, tick] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  const taskId = useId();
  const active = !brief || ACTIVE.has(brief.status);

  useEffect(() => {
    if (!runId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = () => api<Brief>(`/api/runs/${runId}/brief`)
      .then((b) => {
        if (!alive) return;
        setBrief(b);
        if (ACTIVE.has(b.status)) timer = setTimeout(load, 3000);
      })
      .catch(() => {});
    load();
    return () => { alive = false; clearTimeout(timer); };
  }, [runId]);

  // 进行中时每秒刷新一下用时
  useEffect(() => {
    if (!brief || !ACTIVE.has(brief.status)) return;
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [brief]);

  const href = `/b/${botId}?c=${conversationId}`;
  const toggle = task?.trim() ? <DelegationToggle open={taskOpen} controls={taskId} onClick={() => {
    if (!taskOpen) onOpenTask?.();
    setTaskOpen(!taskOpen);
  }} /> : null;
  const details = toggle && (
    <div id={taskId} hidden={!taskOpen} className="max-w-md border-t border-line px-3 py-2 text-[13px] whitespace-pre-wrap [overflow-wrap:anywhere]">
      {task?.trim()}
    </div>
  );
  if (!runId || !brief) {
    return (
      <div>
        <div className="flex items-center gap-1">
          <Link href={href} className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-panel px-2.5 py-1.5 text-xs text-accent hover:bg-hover">
            已交给 {name} <span aria-hidden="true">→</span>
          </Link>
          {toggle}
        </div>
        {details}
      </div>
    );
  }
  const step = brief.waitingApproval
    ? `${toolLabel(brief.waitingApproval.toolName)}，需要你批准`
    : brief.status === 'running' && brief.lastTool
      ? `${toolLabel(brief.lastTool.name)} ${summarize(brief.lastTool.name, brief.lastTool.input) ?? ''}`.trim()
      : brief.status === 'failed' ? (brief.error ?? '') : '';
  const approval = brief.waitingApproval;
  const decide = async (decision: 'approve' | 'deny') => {
    if (!approval) return;
    setDeciding(true);
    await api(`/api/approvals/${approval.id}`, { method: 'POST', body: { decision } }).catch(() => {});
    setBrief(await api<Brief>(`/api/runs/${brief.id}/brief`).catch(() => brief));
    setDeciding(false);
  };
  const used = !active ? usageText(brief.usage) : '';
  const what = approval ? summarize(approval.toolName, approval.input as any) : '';
  return (
    <div className="w-full max-w-md rounded-2xl border border-line bg-panel">
    <div className="flex items-center gap-2.5 px-3 py-2">
      <Avatar id={brief.botId} emoji={brief.avatar} size={28} busy={brief.status === 'running'} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5 text-[13px]">
          <span className="truncate font-medium">{brief.botName}</span>
          <span className={`shrink-0 text-xs ${TONE[brief.status]}`}>{LABEL[brief.status]}</span>
          <span className="ml-auto shrink-0 text-[11px] text-muted tabular-nums">{elapsed(brief.createdAt, brief.finishedAt)}</span>
        </div>
        {step && <div className={`truncate text-xs ${brief.waitingApproval ? 'text-warn' : brief.status === 'failed' ? 'text-err' : 'text-muted'}`} title={step}>{step}</div>}
      </div>
      {active && (
        <button
          type="button"
          title="停止这个任务"
          aria-label="停止这个任务"
          disabled={stopping}
          className="icon-btn size-7 shrink-0 text-muted hover:text-err"
          onClick={async () => {
            setStopping(true);
            await api(`/api/runs/${brief.id}/cancel`, { method: 'POST' }).catch(() => {});
            setBrief(await api<Brief>(`/api/runs/${brief.id}/brief`).catch(() => brief));
            setStopping(false);
          }}
        >
          <StopIcon className="size-3" />
        </button>
      )}
      <Link href={href} className="shrink-0 rounded-full px-2 py-1 text-xs text-accent hover:bg-hover">查看 →</Link>
      {toggle}
    </div>
    {details}
    {approval && (
      // 子任务在等批准：不用点进去，就在这里处理
      <div className="border-t border-line px-3 py-2 text-xs">
        <div className="text-warn">{brief.botName} 想{toolLabel(approval.toolName)}{what ? `：${what}` : ''}</div>
        {approval.reason && <div className="mt-0.5 text-muted">{approval.reason}</div>}
        <div className="mt-1.5 flex gap-1.5">
          <button type="button" disabled={deciding} className="rounded-full bg-accent px-3 py-1 text-white hover:brightness-95 disabled:opacity-50" onClick={() => decide('approve')}>批准</button>
          <button type="button" disabled={deciding} className="rounded-full border border-line px-3 py-1 hover:bg-hover disabled:opacity-50" onClick={() => decide('deny')}>拒绝</button>
        </div>
      </div>
    )}
    {used && <div className="border-t border-line px-3 py-1 text-[11px] text-muted">用量 {used}</div>}
    </div>
  );
}
