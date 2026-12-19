'use client';
import { useEffect, useState } from 'react';

const DRAFT_STORAGE_PREFIX = 'openbot:draft:';
const DRAFT_EVENT = 'openbot:draft-change';

export function readDraft(key?: string): string {
  if (!key || typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(DRAFT_STORAGE_PREFIX + key) ?? '';
  } catch {
    return '';
  }
}

export function writeDraft(key: string | undefined, value: string) {
  if (!key || typeof window === 'undefined') return;
  try {
    if (value) window.localStorage.setItem(DRAFT_STORAGE_PREFIX + key, value);
    else window.localStorage.removeItem(DRAFT_STORAGE_PREFIX + key);
    window.dispatchEvent(new Event(DRAFT_EVENT));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export const NEW_CONVERSATION_SENTINEL = '__new__';

export interface DraftMatch {
  text: string;
  key: string | null;
}

function resolveFirstDraft(keys: string[]): DraftMatch {
  for (const key of keys) {
    const raw = readDraft(key).trim();
    if (raw) return { text: raw.replace(/\s+/g, ' '), key };
  }
  return { text: '', key: null };
}

/** 监听一组草稿 key，返回首个非空单行草稿预览及命中的 key（SSR 安全） */
export function useDraftMatch(keys: (string | null | undefined)[], botIdForSession?: string): DraftMatch {
  const normalized = keys.filter((k): k is string => !!k);
  const dep = normalized.join('\0');
  const [match, setMatch] = useState<DraftMatch>({ text: '', key: null });

  useEffect(() => {
    const baseList = dep ? dep.split('\0') : [];
    const sync = () => {
      const sessionConvId = botIdForSession ? getLastBotConversationId(botIdForSession) : null;
      const sessionKey =
        sessionConvId === NEW_CONVERSATION_SENTINEL && botIdForSession
          ? `bot:${botIdForSession}:new`
          : sessionConvId
            ? `conv:${sessionConvId}`
            : null;
      const list = sessionKey ? [sessionKey, ...baseList] : baseList;
      setMatch(resolveFirstDraft(list));
    };
    sync();
    const onStorage = (ev: StorageEvent) => {
      if (!ev.key || ev.key.startsWith(DRAFT_STORAGE_PREFIX)) sync();
    };
    window.addEventListener(DRAFT_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(DRAFT_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, [dep, botIdForSession]);

  return match;
}

/** 监听一组草稿 key，返回首个非空单行草稿预览（SSR 安全） */
export function useDraftPreview(keys: (string | null | undefined)[], botIdForSession?: string): string {
  return useDraftMatch(keys, botIdForSession).text;
}

/** 获取该 Bot 在当前标签页记忆的会话 ID（或 NEW_CONVERSATION_SENTINEL） */
export function getLastBotConversationId(botId: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(`openbot:conversation:${botId}`);
  } catch {
    return null;
  }
}

/** 记忆该 Bot 在当前标签页查看的会话（或新对话占位符），并通知侧栏同步草稿目标 */
export function setLastBotConversationId(botId: string, value: string | null) {
  if (typeof window === 'undefined') return;
  try {
    const key = `openbot:conversation:${botId}`;
    if (value) window.sessionStorage.setItem(key, value);
    else window.sessionStorage.removeItem(key);
    window.dispatchEvent(new Event(DRAFT_EVENT));
  } catch {
    // Ignore storage errors
  }
}
