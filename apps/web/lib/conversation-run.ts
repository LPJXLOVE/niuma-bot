'use client';

import { useEffect, useEffectEvent, useState } from 'react';
import type { LiveSeg } from '@/components/turn';
import { eventsUrl, openEvents, type Approval, type ApprovalEvidence, type ConversationDetail, type Followup } from './api';

type Progress =
  | { type: 'text-delta' | 'reasoning-delta'; runId: string; text: string }
  | { type: 'tool-call'; runId: string; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool-result'; runId: string; toolCallId: string; output: unknown; isError?: boolean };

type RunChange<T extends string> = { type: T; runId: string; botId?: string; createdAt?: string; reason?: string };

type Event = Progress
  | { type: 'run-snapshot'; activeRun: ConversationDetail['activeRun']; pendingApprovals: Approval[]; events: Progress[]; followups?: Followup[] }
  | RunChange<'run-start'> | RunChange<'run-queued'>
  | { type: 'run-status'; runId: string; status?: string | null }
  | { type: 'run-end'; runId: string }
  | { type: 'approval-request'; runId: string; approvalId: string; toolName: string; input: unknown; reason?: string; proposedRule?: string; proposedReplaces?: string; evidence?: ApprovalEvidence }
  | { type: 'approval-resolved'; runId: string; approvalId: string }
  | { type: 'conversation-updated' }
  | { type: 'followups'; items: Followup[] };

function append(live: LiveSeg[], event: Progress): LiveSeg[] {
  if (event.type === 'text-delta' || event.type === 'reasoning-delta') {
    const kind = event.type === 'text-delta' ? 'text' : 'reasoning';
    const last = live.at(-1);
    return last?.kind === kind
      ? [...live.slice(0, -1), { kind, text: last.text + event.text }]
      : [...live, { kind, text: event.text }];
  }
  if (event.type === 'tool-call') {
    return live.some((step) => step.kind === 'tool' && step.id === event.toolCallId)
      ? live.map((step) => step.kind === 'tool' && step.id === event.toolCallId ? { ...step, input: event.input } : step)
      : [...live, { kind: 'tool', id: event.toolCallId, name: event.toolName, input: event.input, done: false }];
  }
  if (event.type === 'tool-result') {
    return live.map((step) => step.kind === 'tool' && step.id === event.toolCallId
      ? { ...step, output: event.output, isError: event.isError, done: true } : step);
  }
  return live;
}

const empty = { run: null, live: [], approvals: [], conversationId: null, synced: false, followups: null } as {
  run: ConversationDetail['activeRun']; live: LiveSeg[]; approvals: Approval[]; conversationId: string | null; synced: boolean;
  /** 追加消息（收到事件后才有；之前用对话详情里的） */ followups: Followup[] | null;
};

/** 运行状态只由同一条事件流更新，历史消息请求不会覆盖新事件。 */
export function useConversationRun(id: string | null, onEvent: (event: Event) => void) {
  const [state, setState] = useState(empty);
  const notify = useEffectEvent((sourceId: string, event: Event) => {
    if (sourceId === id) onEvent(event);
  });

  useEffect(() => {
    if (!id) return;
    const source = openEvents(eventsUrl(id));
    const reset = { ...empty, conversationId: id };
    setState(reset);
    source.onmessage = ({ data }) => {
      const event: Event = JSON.parse(data);
      setState((current) => {
        if (event.type === 'run-snapshot') {
          return { ...reset, followups: event.followups ?? current.followups, synced: true, run: event.activeRun, live: event.events.reduce<LiveSeg[]>(append, []), approvals: event.pendingApprovals };
        }
        if (event.type === 'run-start' || event.type === 'run-queued') {
          const run = { id: event.runId, botId: event.botId, createdAt: event.createdAt, status: event.type === 'run-queued' ? 'queued' : 'running', reason: event.type === 'run-queued' ? event.reason : undefined };
          if (current.run?.id !== event.runId) return { ...reset, followups: current.followups, synced: true, run };
          // 排队中又收到一次（带上了排队原因）：更新原因
          return event.type === 'run-start' || event.reason ? { ...current, run } : current;
        }
        if (event.type === 'conversation-updated') return current;
        if (event.type === 'followups') return { ...current, followups: event.items };
        if (event.type === 'run-end') return current.run?.id === event.runId ? { ...reset, followups: current.followups, synced: true } : current;
        if (event.type === 'approval-resolved') return { ...current, approvals: current.approvals.filter((a) => a.id !== event.approvalId) };
        if (!('runId' in event) || current.run?.id !== event.runId) return current;
        if (event.type === 'run-status') {
          return { ...current, run: current.run ? { ...current.run, statusText: event.status || undefined } as any : current.run };
        }
        if (event.type === 'approval-request') {
          if (current.approvals.some((a) => a.id === event.approvalId)) return current;
          const { approvalId: id, runId, toolName, input, reason, proposedRule, proposedReplaces, evidence } = event;
          return { ...current, approvals: [...current.approvals, { id, runId, toolName, input, reason, proposedRule, proposedReplaces, evidence, status: 'pending' }] };
        }
        // 收到新的正文/工具进展时清除临时重连提示
        const nextRun = (current.run as any)?.statusText ? { ...current.run, statusText: undefined } as any : current.run;
        return { ...current, run: nextRun, live: append(current.live, event) };
      });
      notify(id, event);
    };
    return () => { source.onmessage = null; source.close(); };
  }, [id]);

  const visible = id === state.conversationId ? state : empty;
  return { ...visible, dismissApproval: (approvalId: string) => setState((current) => current.conversationId === id
    ? { ...current, approvals: current.approvals.filter((approval) => approval.id !== approvalId) } : current) };
}
