'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

interface Draft { name: string; description: string; content: string; steps: number }

/** 录制按钮：开始后用户在云电脑里操作，停止后生成技能草稿，确认后存到 Bot */
export function RecordSkill({ botId, onStart, onSaved }: { botId: string; onStart: () => void; onSaved?: () => void }) {
  const [rec, setRec] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // 打开时同步状态（比如刷新了页面，录制还在进行）
  useEffect(() => {
    api<{ recording: boolean; elapsedMs: number }>('/api/sandbox/recording').then((r) => { setRec(r.recording); setElapsed(r.elapsedMs); }).catch(() => {});
  }, []);
  useEffect(() => {
    if (!rec) return;
    const t = setInterval(() => setElapsed((e) => e + 1000), 1000);
    return () => clearInterval(t);
  }, [rec]);

  const start = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api('/api/sandbox/recording/start', { method: 'POST' });
      setRec(true);
      setElapsed(0);
      onStart();
    } catch (e: any) {
      setErr(e.message);
    }
    setBusy(false);
  };
  const stop = async () => {
    setBusy(true);
    try {
      const d = await api<Draft>('/api/sandbox/recording/stop', { method: 'POST', body: {} });
      setRec(false);
      setDraft(d);
    } catch (e: any) {
      setErr(e.message);
    }
    setBusy(false);
  };
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      await api(`/api/bots/${botId}/skills`, { method: 'POST', body: { name: draft.name, description: draft.description, content: draft.content } });
      setDraft(null);
      onSaved?.();
    } catch (e: any) {
      setErr(e.message);
    }
    setBusy(false);
  };
  const mmss = `${Math.floor(elapsed / 60000)}:${String(Math.floor(elapsed / 1000) % 60).padStart(2, '0')}`;

  return (
    <>
      {rec ? (
        <button className="flex shrink-0 items-center gap-1.5 rounded-full bg-err/10 px-2.5 py-1 text-xs font-medium text-err" onClick={stop} disabled={busy} title="停止录制并生成技能">
          <span className="size-2 animate-pulse rounded-full bg-err" />
          {mmss} 停止
        </button>
      ) : (
        <button className="flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-xs text-muted hover:bg-hover" onClick={start} disabled={busy} title="录一段操作，教会 Bot 做这件事">
          <span className="size-2 rounded-full bg-err" />
          录制
        </button>
      )}
      {err && <span className="max-w-40 truncate text-xs text-err" title={err}>{err}</span>}
      {draft && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setDraft(null)}>
          <div className="flex max-h-[90vh] w-full max-w-2xl flex-col gap-3 rounded-2xl bg-panel p-5 shadow-soft" onClick={(e) => e.stopPropagation()}>
            <div>
              <h2 className="text-lg font-semibold">把这段操作存成技能</h2>
              <p className="text-sm text-muted">录到 {draft.steps} 个步骤。密码等敏感输入没有保存内容，Bot 执行时会从保险库取。确认步骤后保存，Bot 以后就能照着做。</p>
            </div>
            <label className="text-sm">名称
              <input className="input mt-1 w-full" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label className="text-sm">什么时候用
              <input className="input mt-1 w-full" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </label>
            <label className="flex min-h-0 flex-1 flex-col text-sm">步骤（可以修改）
              <textarea className="input mt-1 min-h-64 flex-1 font-mono text-xs" value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} />
            </label>
            <div className="flex justify-end gap-2">
              <button className="btn" onClick={() => setDraft(null)}>放弃</button>
              <button className="btn-primary" onClick={save} disabled={busy || !draft.name.trim()}>保存技能</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
