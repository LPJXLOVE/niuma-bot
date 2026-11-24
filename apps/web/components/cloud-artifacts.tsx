'use client';

import { createContext, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '@/lib/api';

export type CloudCopy = { botId: string; path: string; sourcePath: string };
export const cloudCopyKey = (botId: string, path: string) => JSON.stringify([botId, path]);

export const CloudCopiesContext = createContext<{
  copies: ReadonlyMap<string, CloudCopy>;
  upload?: (botId: string, path: string) => Promise<void>;
}>({ copies: new Map() });

export function CloudCopiesProvider({ conversationId, children }: { conversationId: string | null; children: ReactNode }) {
  const [remote, setRemote] = useState<{ id: string; copies: CloudCopy[] } | null>(null);
  const [uploaded, setUploaded] = useState<{ id: string; copies: CloudCopy[] } | null>(null);
  useEffect(() => {
    if (!conversationId) return;
    let active = true;
    api<CloudCopy[]>(`/api/conversations/${conversationId}/artifact-copies`).then((copies) => {
      if (active && Array.isArray(copies)) setRemote({ id: conversationId, copies });
    }).catch(() => {});
    return () => { active = false; };
  }, [conversationId]);

  const upload = useCallback(async (botId: string, path: string) => {
    if (!conversationId) return;
    const copy = await api<CloudCopy>(`/api/conversations/${conversationId}/artifact-copies`, { method: 'POST', body: { botId, path } });
    setUploaded((previous) => ({ id: conversationId, copies: [copy, ...(previous?.id === conversationId ? previous.copies : [])] }));
    window.dispatchEvent(new Event('openbot:artifacts'));
  }, [conversationId]);

  const value = useMemo(() => {
    const copies = new Map<string, CloudCopy>();
    const list = [...(uploaded?.id === conversationId ? uploaded.copies : []), ...(remote?.id === conversationId ? remote.copies : [])];
    for (const file of list) {
      const key = cloudCopyKey(file.botId, file.sourcePath);
      if (!copies.has(key)) copies.set(key, file);
    }
    return { copies, upload: conversationId ? upload : undefined };
  }, [conversationId, remote, uploaded, upload]);

  return <CloudCopiesContext.Provider value={value}>{children}</CloudCopiesContext.Provider>;
}

export function CloudUploadAction({ path, failure, upload }: { path: string; failure?: string; upload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(failure);

  return (
    <div className="flex max-w-[min(680px,95%)] flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line px-2.5 py-1.5 text-xs">
      <span className="min-w-0 max-w-full truncate font-medium" title={path}>{path.split('/').pop()}</span>
      <span className={error ? 'text-err' : 'text-muted'}>{error ? `云端交付失败 · ${error}` : '仅保存在本机'}</span>
      <button type="button" className="shrink-0 text-accent hover:underline disabled:opacity-50" disabled={busy} onClick={async () => {
        setBusy(true);
        try { await upload(); } catch (e) { setError(e instanceof Error ? e.message : '请稍后重试'); }
        finally { setBusy(false); }
      }}>{busy ? '正在上传…' : error ? '重试上传' : '上传到云电脑'}</button>
    </div>
  );
}
