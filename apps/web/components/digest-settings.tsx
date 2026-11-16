'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

interface Digest { enabled: boolean; time: string; timezone: string; weekdaysOnly: boolean; conversationId: string | null; lastSentAt: string | null }

/** 团队设置：主 Bot 每日简报 */
export function DigestSettings({ isAdmin, embedded }: { isAdmin: boolean; embedded?: boolean }) {
  const [d, setD] = useState<Digest | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<{ botId: string; conversationId: string } | null>(null);
  const load = useCallback(() => api<Digest>('/api/settings/digest').then(setD).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);

  const save = async (patch: Partial<Digest>) => {
    if (!d) return;
    const next = { ...d, ...patch };
    setD(next);
    setMsg(null);
    try {
      await api('/api/settings/digest', { method: 'PUT', body: { enabled: next.enabled, time: next.time, timezone: next.timezone, weekdaysOnly: next.weekdaysOnly } });
      setMsg('✅ 已保存');
    } catch (e: any) {
      setMsg(`❌ ${e.message}`);
      load();
    }
  };
  const sendNow = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ botId: string; conversationId: string }>('/api/settings/digest/send', { method: 'POST' });
      setLast(r);
      setMsg('✅ 已发送');
      load();
    } catch (e: any) {
      setMsg(`❌ ${e.message}`);
    }
    setBusy(false);
  };

  if (!d) return null;
  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3 p-4'}>
      {!embedded && (
      <div>
        <div className="font-medium">📋 每日简报</div>
        <p className="mt-0.5 text-xs text-muted">主 Bot 每天定时汇总所有 Bot 做完了什么、哪里失败了、哪些事在等你确认，发到「每日简报」对话，同时进收件箱并推送到 Telegram。直接根据运行记录生成，不消耗模型用量。</p>
      </div>
      )}
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={!isAdmin} checked={d.enabled} onChange={(e) => save({ enabled: e.target.checked })} />
          开启
        </label>
        <label className="flex items-center gap-2">
          时间
          <input type="time" className="input w-28" disabled={!isAdmin} value={d.time} onChange={(e) => e.target.value && save({ time: e.target.value })} />
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" disabled={!isAdmin} checked={d.weekdaysOnly} onChange={(e) => save({ weekdaysOnly: e.target.checked })} />
          只在工作日
        </label>
        <span className="text-xs text-muted">时区 {d.timezone}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <button className="btn" onClick={sendNow} disabled={busy}>现在发一份</button>
        {(last || (d.conversationId && d.lastSentAt)) && <span className="text-xs text-muted">上次发送 {d.lastSentAt ? new Date(d.lastSentAt).toLocaleString() : ''}</span>}
        {last && <Link className="text-accent" href={`/b/${last.botId}?c=${last.conversationId}`}>查看简报 →</Link>}
        {msg && <span className="text-xs">{msg}</span>}
      </div>
    </div>
  );
}
