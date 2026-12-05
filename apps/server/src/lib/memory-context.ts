import type { ModelMessage } from 'ai';
import { createHash } from 'node:crypto';
import { isActive, renderMemories, splitMemories, type MemoryRow } from './memory.js';

/** Internal metadata, stored beside (never inside) the user's original content. */
export interface MemoryContextEvent {
  at: string;
  ownerUserId?: string | null;
  note: string;
  references: { id: string; hash: string }[];
  snapshot?: { signature: string; text: string; inlineIds: string[]; memoryIds: string[] };
}
export type ContextMessage = ModelMessage & { memoryContexts?: Record<string, MemoryContextEvent> };

export function makeMemoryContext(at: Date | string, note: string, memories: MemoryRow[], ownerUserId?: string | null): MemoryContextEvent {
  return { at: new Date(at).toISOString(), ...(ownerUserId !== undefined ? { ownerUserId } : {}), note, references: memories.map(m => ({ id: m.id, hash: memoryHash(m) })) };
}

const memoryHash = (m: MemoryRow) => createHash('sha256').update(JSON.stringify([m.content, m.title ?? null, m.kind ?? null])).digest('hex');

/** Reuse rendered memory while facts are unchanged. Telemetry and the wall clock never affect the signature. */
export function memorySnapshot(messages: ModelMessage[], botId: string, bot: MemoryRow[], team: MemoryRow[], user: MemoryRow[]) {
  const signature = createHash('sha256').update(JSON.stringify([bot, team, user].map(rows => rows.filter(m => isActive(m)).map(m => [m.id, memoryHash(m)]).sort((a, b) => a[0].localeCompare(b[0]))))).digest('hex');
  for (const message of [...messages].reverse()) {
    const prior = (message as ContextMessage).memoryContexts?.[botId]?.snapshot;
    if (prior?.signature === signature) return prior;
  }
  return { signature, text: renderMemories(bot, undefined, undefined, team, { userProfile: user }), inlineIds: splitMemories(bot).inline.map(m => m.id), memoryIds: [...bot, ...team, ...user].filter(m => isActive(m)).map(m => m.id) };
}

export function attachMemoryContext(messages: ModelMessage[], botId: string, event: MemoryContextEvent): ModelMessage[] {
  const anchor = messages.findLastIndex(m => m.role === 'user');
  return messages.map((m, i) => i === anchor ? { ...m, memoryContexts: { ...(m as ContextMessage).memoryContexts, [botId]: event } } : m);
}

/** Re-read live references before replay: deleted, expired, pending or changed facts cannot replay as current memory. */
export function validMemoryContext(event: MemoryContextEvent, current: MemoryRow[]): boolean {
  const live = new Map(current.filter(m => isActive(m)).map(m => [m.id, m]));
  return event.references.every(ref => {
    const row = live.get(ref.id);
    return row && memoryHash(row) === ref.hash;
  });
}

/** A still-valid recalled note already present in the transcript need not be injected again. */
export function deduplicateMemoryContext(event: MemoryContextEvent, messages: ModelMessage[], botId: string, current: MemoryRow[]): MemoryContextEvent {
  if (!event.note) return event;
  const present = messages.some(m => {
    const prior = (m as ContextMessage).memoryContexts?.[botId];
    return prior?.note === event.note && validMemoryContext(prior, current);
  });
  return present ? { ...event, note: '' } : event;
}

/** Separate system-context messages preserve user text, multipart attachments, and the preceding request prefix. */
export function replayMemoryContexts(messages: ModelMessage[], botId: string, current: MemoryRow[], ownerUserId?: string | null): ModelMessage[] {
  return messages.flatMap(raw => {
    const { memoryContexts, ...message } = raw as ContextMessage;
    const event = memoryContexts?.[botId];
    if (!event || raw.role !== 'user') return [message as ModelMessage];
    const note = (ownerUserId === undefined || event.ownerUserId === ownerUserId) && validMemoryContext(event, current) ? event.note : '';
    return [
      { role: 'system' as const, content: `## 本轮运行上下文\n当前时间：${event.at}（UTC；这是该轮消息发生时的时间）${note ? `\n\n${note}` : ''}` },
      message as ModelMessage,
    ];
  });
}

/** Short, role-labelled text for resolving "continue / that one". Tool output never supplies user intent. */
export function recentRecallContext(messages: { role: string; content: any }[]): string {
  return messages.filter(m => m.role === 'user' || m.role === 'assistant').slice(-6).map(m => {
    const value = m.content?.content ?? m.content;
    const text = typeof value === 'string' ? value : Array.isArray(value) ? value.filter(p => p?.type === 'text').map(p => p.text).join('\n') : '';
    return `${m.role === 'user' ? '用户' : '助理'}：${text.slice(-500)}`;
  }).join('\n').slice(-1600);
}
