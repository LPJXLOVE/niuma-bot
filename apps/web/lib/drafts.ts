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

function resolveFirstDraft(keys: string[]): string {
  for (const key of keys) {
    const raw = readDraft(key).trim();
    if (raw) return raw.replace(/\s+/g, ' ');
  }
  return '';
}

/** 监听一组草稿 key，返回首个非空单行草稿预览（SSR 安全） */
export function useDraftPreview(keys: (string | null | undefined)[], botIdForSession?: string): string {
  const normalized = keys.filter((k): k is string => !!k);
  const dep = normalized.join('\0');
  const [preview, setPreview] = useState('');

  useEffect(() => {
    const baseList = dep ? dep.split('\0') : [];
    const sync = () => {
      const sessionConvId = botIdForSession ? getLastBotConversationId(botIdForSession) : null;
      const list = sessionConvId ? [`conv:${sessionConvId}`, ...baseList] : baseList;
      setPreview(resolveFirstDraft(list));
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

  return preview;
}

/** 获取该 Bot 在当前标签页记忆的会话 ID（若存在） */
export function getLastBotConversationId(botId: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(`openbot:conversation:${botId}`);
  } catch {
    return null;
  }
}
