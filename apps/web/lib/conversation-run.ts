'use client';

import { useEffect, useEffectEvent, useState } from 'react';
import type { LiveSeg } from '@/components/turn';
import { eventsUrl, openEvents, type Approval, type ApprovalEvidence, type ConversationDetail, type Followup } from './api';

type Progress =
  | { type: 'text-delta' | 'reasoning-delta'; runId: string; text: string }
  | { type: 'tool-call'; runId: string; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool-result'; runId: string; toolCallId: string; output: unknown; isError?: boolean };

type RunChange<T extends string> = { type: T; runId: string; botId?: string; createdAt?: string; reason?: string };

type ActiveRun = NonNullable<ConversationDetail['activeRun']>;

type Event = Progress
  | { type: 'run-snapshot'; activeRun: ConversationDetail['activeRun']; activeRuns?: ActiveRun[]; pendingApprovals: Approval[]; events: Progress[]; followups?: Followup[] }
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

type RunStreamState = {
  runs: ActiveRun[];
  liveByRun: Record<string, LiveSeg[]>;
  approvals: Approval[];
  conversationId: string | null;
  synced: boolean;
  /** 追加消息（收到事件后才有；之前用对话详情里的） */
  followups: Followup[] | null;
};

const empty: RunStreamState = { runs: [], liveByRun: {}, approvals: [], conversationId: null, synced: false, followups: null };

/** 运行状态只由同一条事件流更新，历史消息请求不会覆盖新事件；支持群聊多 Bot 并行流。 */
export function useConversationRun(id: string | null, onEvent: (event: Event) => void) {
  const [state, setState] = useState<RunStreamState>(empty);
  const notify = useEffectEvent((sourceId: string, event: Event) => {
    if (sourceId === id) onEvent(event);
  });

  useEffect(() => {
    if (!id) return;
    const source = openEvents(eventsUrl(id));
    const reset: RunStreamState = { ...empty, conversationId: id };
    setState(reset);
    source.onmessage = ({ data }) => {
      const event: Event = JSON.parse(data);
      setState((current) => {
        if (event.type === 'run-snapshot') {
          const runs = event.activeRuns ?? (event.activeRun ? [event.activeRun] : []);
          const liveByRun: Record<string, LiveSeg[]> = {};
          for (const e of event.events) {
            liveByRun[e.runId] = append(liveByRun[e.runId] ?? [], e);
          }
          return { ...reset, followups: event.followups ?? current.followups, synced: true, runs, liveByRun, approvals: event.pendingApprovals };
        }
        if (event.type === 'run-start' || event.type === 'run-queued') {
          const incoming: ActiveRun = {
            id: event.runId,
            botId: event.botId,
            createdAt: event.createdAt,
            status: event.type === 'run-queued' ? 'queued' : 'running',
            reason: event.type === 'run-queued' ? event.reason : undefined,
          };
          const idx = current.runs.findIndex((r) => r.id === event.runId);
          if (idx < 0) {
            return {
              ...current,
              synced: true,
              runs: [...current.runs, incoming],
              liveByRun: { ...current.liveByRun, [event.runId]: current.liveByRun[event.runId] ?? [] },
            };
          }
          // 排队中又收到一次（带上了排队原因）或转为 running：更新对应 run
          if (event.type === 'run-start' || event.reason) {
            const nextRuns = current.runs.map((r, i) => (i === idx ? { ...r, ...incoming } : r));
            return { ...current, runs: nextRuns };
          }
          return current;
        }
        if (event.type === 'conversation-updated') return current;
        if (event.type === 'followups') return { ...current, followups: event.items };
        if (event.type === 'run-end') {
          if (!current.runs.some((r) => r.id === event.runId)) return current;
          const nextRuns = current.runs.filter((r) => r.id !== event.runId);
          const nextLive = { ...current.liveByRun };
          delete nextLive[event.runId];
          const nextApprovals = current.approvals.filter((a) => a.runId !== event.runId);
          return { ...current, synced: true, runs: nextRuns, liveByRun: nextLive, approvals: nextApprovals };
        }
        if (event.type === 'approval-resolved') return { ...current, approvals: current.approvals.filter((a) => a.id !== event.approvalId) };
        if (!('runId' in event) || !current.runs.some((r) => r.id === event.runId)) return current;
        if (event.type === 'run-status') {
          return {
            ...current,
            runs: current.runs.map((r) => (r.id === event.runId ? { ...r, statusText: event.status || undefined } : r)),
          };
        }
        if (event.type === 'approval-request') {
          if (current.approvals.some((a) => a.id === event.approvalId)) return current;
          const { approvalId: aid, runId, toolName, input, reason, proposedRule, proposedReplaces, evidence } = event;
          return { ...current, approvals: [...current.approvals, { id: aid, runId, toolName, input, reason, proposedRule, proposedReplaces, evidence, status: 'pending' }] };
        }
        // 收到新的正文/工具进展时清除对应 run 的临时重连提示
        const nextRuns = current.runs.map((r) => (r.id === event.runId && r.statusText ? { ...r, statusText: undefined } : r));
        return {
          ...current,
          runs: nextRuns,
          liveByRun: { ...current.liveByRun, [event.runId]: append(current.liveByRun[event.runId] ?? [], event) },
        };
      });
      notify(id, event);
    };
    return () => { source.onmessage = null; source.close(); };
  }, [id]);

  const visible = id === state.conversationId ? state : empty;
  const run = visible.runs[0] ?? null;
  const live = run ? (visible.liveByRun[run.id] ?? []) : [];
  return {
    ...visible,
    run,
    live,
    dismissApproval: (approvalId: string) => setState((current) => current.conversationId === id
      ? { ...current, approvals: current.approvals.filter((approval) => approval.id !== approvalId) } : current),
  };
}
