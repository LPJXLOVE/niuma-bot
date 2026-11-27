'use client';
import Link from 'next/link';
import { useEffect, useId, useState } from 'react';
import { api, toolLabel } from '@/lib/api';
import { translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';
import { Avatar } from './avatar';
import { StopIcon } from './icons';
import { summarize } from './tool-card';

interface Brief {
  id: string; conversationId: string; botId: string; botName: string; avatar: string;
  status: 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
  createdAt: string; finishedAt: string | null;
  waitingForInput?: boolean;
  waitingApproval: { id: string; toolName: string; input?: unknown; reason?: string | null } | null;
  lastTool: { name: string; input: unknown } | null;
}

const LABEL_KEY = { queued: 'delegation.queued', running: 'delegation.running', waiting_approval: 'delegation.waitingApproval' } as const;
const TONE = { queued: 'text-muted', running: 'text-accent', waiting_approval: 'text-warn' } as const;
const isActive = (status: Brief['status']): status is keyof typeof LABEL_KEY => Object.hasOwn(LABEL_KEY, status);

function elapsed(from: string, to: string | null, locale: Locale) {
  const s = Math.max(0, Math.round(((to ? new Date(to).getTime() : Date.now()) - new Date(from).getTime()) / 1000));
  if (s < 60) return translate(chatMessages, 'delegation.elapsedSec', { s }, locale);
  if (s < 3600) return translate(chatMessages, 'delegation.elapsedMinSec', { m: Math.floor(s / 60), s: s % 60 }, locale);
  return translate(chatMessages, 'delegation.elapsedHourMin', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) }, locale);
}

export function DelegationToggle({ open, controls, onClick }: { open: boolean; controls: string; onClick: () => void }) {
  const { t } = useI18n();
  const tc = useMessages(chatMessages);
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      className="shrink-0 whitespace-nowrap rounded-sm px-1 py-1 text-xs text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent"
      onClick={onClick}
    >
      {open ? t('collapse') : tc('delegation.expandTask')}
    </button>
  );
}

/**
 * 委派出去的任务：在原对话里实时看到对方在干什么（排队 / 正在做哪一步 / 等批准 / 完成），
 * 可以直接停止或点进去看。
 */
export function DelegationCard({ runId, botId, conversationId, name, task, onOpenTask }: { runId?: string; botId: string; conversationId: string; name?: string; task?: string; onOpenTask?: () => void }) {
  const { locale, isEn } = useI18n();
  const tc = useMessages(chatMessages);
  const [brief, setBrief] = useState<Brief | null>(null);
  const [, tick] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  const taskId = useId();

  useEffect(() => {
    if (!runId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = () => api<Brief>(`/api/runs/${runId}/brief`)
      .then((b) => {
        if (!alive) return;
        setBrief(b);
        if (isActive(b.status)) timer = setTimeout(load, 3000);
      })
      .catch(() => {});
    load();
    return () => { alive = false; clearTimeout(timer); };
  }, [runId]);

  // 进行中时每秒刷新一下用时
  useEffect(() => {
    if (!brief || !isActive(brief.status)) return;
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
      <div className="ml-6">
        <div className="flex items-center gap-1">
          <Link href={href} className="inline-flex items-center gap-1.5 py-1 text-xs text-accent hover:underline">
            {tc('delegation.assignedTo', { name: name ?? '' })}<span aria-hidden="true">→</span>
          </Link>
          {toggle}
        </div>
        {details}
      </div>
    );
  }
  if (!isActive(brief.status)) return null;
  const step = brief.waitingApproval
    ? tc('delegation.needsApprovalStep', { action: toolLabel(brief.waitingApproval.toolName, locale) })
    : brief.status === 'running' && brief.lastTool
      ? `${toolLabel(brief.lastTool.name, locale)} ${summarize(brief.lastTool.name, brief.lastTool.input, locale) ?? ''}`.trim()
      : '';
  const approval = brief.waitingApproval;
  const decide = async (decision: 'approve' | 'deny') => {
    if (!approval) return;
    setDeciding(true);
    await api(`/api/approvals/${approval.id}`, { method: 'POST', body: { decision } }).catch(() => {});
    setBrief(await api<Brief>(`/api/runs/${brief.id}/brief`).catch(() => brief));
    setDeciding(false);
  };
  const what = approval ? summarize(approval.toolName, approval.input as any, locale) : '';
  const colon = isEn ? ': ' : '：';
  return (
    <div className="ml-6 max-w-md border-l border-line">
    <div className="flex items-center gap-2.5 px-3 py-2">
      <Avatar id={brief.botId} emoji={brief.avatar} size={28} busy={brief.status === 'running'} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5 text-[13px]">
          <span className="truncate font-medium">{brief.botName}</span>
          <span className={`shrink-0 text-xs ${TONE[brief.status]}`}>{brief.waitingForInput ? tc('delegation.waitingInput') : tc(LABEL_KEY[brief.status])}</span>
          <span className="ml-auto shrink-0 text-[11px] text-muted tabular-nums">{elapsed(brief.createdAt, brief.finishedAt, locale)}</span>
        </div>
        {step && <div className={`truncate text-xs ${brief.waitingApproval ? 'text-warn' : 'text-muted'}`} title={step}>{step}</div>}
      </div>
      <button
          type="button"
          title={tc('delegation.stopTask')}
          aria-label={tc('delegation.stopTask')}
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
      <Link href={href} className="shrink-0 rounded-full px-2 py-1 text-xs text-accent hover:bg-hover">{tc('welcome.viewArrow')}</Link>
      {toggle}
    </div>
    {details}
    {approval && (
      // 子任务在等批准：不用点进去，就在这里处理
      <div className="border-t border-line px-3 py-2 text-xs">
        <div className="text-warn">{tc('delegation.wantsAction', { bot: brief.botName, action: toolLabel(approval.toolName, locale) })}{what ? `${colon}${what}` : ''}</div>
        {approval.reason && <div className="mt-0.5 text-muted">{approval.reason}</div>}
        <div className="mt-1.5 flex gap-1.5">
          <button type="button" disabled={deciding} className="rounded-full bg-accent px-3 py-1 text-white hover:brightness-95 disabled:opacity-50" onClick={() => decide('approve')}>{tc('delegation.approve')}</button>
          <button type="button" disabled={deciding} className="rounded-full border border-line px-3 py-1 hover:bg-hover disabled:opacity-50" onClick={() => decide('deny')}>{tc('delegation.deny')}</button>
        </div>
      </div>
    )}
    </div>
  );
}
