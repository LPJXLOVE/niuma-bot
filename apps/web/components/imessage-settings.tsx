'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, type Bot } from '@/lib/api';

interface ImState {
  supported: boolean; readable: boolean; reason: string | null; enabled: boolean; defaultBotId: string | null;
  links: { handle: string; email: string; mine: boolean }[];
}

/** 团队设置里的 iMessage：用手机给 Bot 发消息（只在 macOS 上，需要「完全磁盘访问权限」） */
export function ImessageSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const [st, setSt] = useState<ImState | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [code, setCode] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<ImState>('/api/imessage').then(setSt).catch(() => setSt(null)), []);
  useEffect(() => { load(); api<Bot[]>('/api/bots').then(setBots).catch(() => {}); }, [load]);
  if (!st) return null;
  if (!st.supported) return embedded ? <p className="text-sm text-muted">只能在 macOS 上使用。</p> : null;
  const save = (body: Partial<ImState>) => api('/api/imessage', { method: 'PUT', body: { enabled: st.enabled, defaultBotId: st.defaultBotId, ...body } }).then(load).catch((e) => setErr(e.message));
  const mine = st.links.find((l) => l.mine);

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          {!embedded && <div className="font-medium">iMessage</div>}
          <div className="text-xs text-muted">结果和审批请求发回手机，回复「允许」「拒绝」即可</div>
        </div>
        {isAdmin && (
          <label className="flex shrink-0 items-center gap-2 text-sm">
            <input type="checkbox" checked={st.enabled} onChange={(e) => save({ enabled: e.target.checked })} />
            开启
          </label>
        )}
      </div>
      {!st.readable && <p className="rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn">{st.reason}</p>}
      {st.enabled && (
        <>
          {isAdmin && (
            <label className="block text-sm">
              <span className="label">和谁对话</span>
              <select className="input" value={st.defaultBotId ?? ''} onChange={(e) => save({ defaultBotId: e.target.value || null })}>
                <option value="">主 Bot</option>
                {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
          )}
          <div className="text-sm">
            {mine ? (
              <span className="text-muted">已绑定你的 {mine.handle}</span>
            ) : code ? (
              <span>用你的手机给这台 Mac 的 iMessage 账号发：<code className="rounded bg-code px-1.5 py-0.5 font-mono">link {code}</code>（10 分钟内有效）</span>
            ) : (
              <button className="btn" onClick={async () => setCode((await api<{ code: string }>('/api/imessage/link-code', { method: 'POST' })).code)}>绑定我的手机</button>
            )}
          </div>
          <p className="text-xs text-muted">建议给这台 Mac 的「信息」登录一个单独的 Apple ID 作为 Bot 的账号。没绑定的号码发来的消息会被忽略。</p>
        </>
      )}
      {err && <div className="text-sm text-err">{err}</div>}
    </div>
  );
}
