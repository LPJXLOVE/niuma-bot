'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';
import { Dialog } from './dialog';

interface Draft { name: string; description: string; content: string; steps: number }

/** 录制按钮：开始后用户在云电脑里操作，停止后生成技能草稿，确认后存到 Bot */
export function RecordSkill({ botId, onStart, onSaved }: { botId: string; onStart: () => void; onSaved?: () => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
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
        <button className="flex shrink-0 items-center gap-1.5 rounded-full bg-err/10 px-2.5 py-1 text-xs font-medium text-err" onClick={stop} disabled={busy} title={m('recordSkill.stopTitle')}>
          <span className="size-2 animate-pulse rounded-full bg-err" />
          {m('recordSkill.stopLabel', { time: mmss })}
        </button>
      ) : (
        <button className="flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-xs text-muted hover:bg-hover" onClick={start} disabled={busy} title={m('recordSkill.startTitle')}>
          <span className="size-2 rounded-full bg-err" />
          <span className="@max-[640px]:hidden">{m('recordSkill.startLabel')}</span>
        </button>
      )}
      {!draft && err && <span className="max-w-40 truncate text-xs text-err" title={err}>{err}</span>}
      {draft && (
        <Dialog title={m('recordSkill.dialogTitle')}
          description={m('recordSkill.dialogDesc', { steps: draft.steps })}
          className="max-w-2xl"
          busy={busy}
          onClose={() => { setDraft(null); setErr(null); }}
          footer={<>
            <button className="btn" disabled={busy} onClick={() => { setDraft(null); setErr(null); }}>{m('recordSkill.discard')}</button>
            <button className="btn-primary" onClick={save} disabled={busy || !draft.name.trim()}>{busy ? t('saving') : m('recordSkill.saveBtn')}</button>
          </>}
        >
          <fieldset className="grid gap-3" disabled={busy}>
            <label className="text-sm">{m('recordSkill.nameLabel')}
              <input className="input mt-1 w-full" data-dialog-focus value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label className="text-sm">{m('recordSkill.whenLabel')}
              <input className="input mt-1 w-full" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </label>
            <label className="flex min-h-0 flex-1 flex-col text-sm">{m('recordSkill.stepsLabel')}
              <textarea className="input mt-1 min-h-64 flex-1 font-mono text-xs" value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} />
            </label>
            {err && <p role="alert" className="text-sm text-err">{err}</p>}
          </fieldset>
        </Dialog>
      )}
    </>
  );
}
