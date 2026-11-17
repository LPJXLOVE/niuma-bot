'use client';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, relTime } from '@/lib/api';
import { Field, Section, Segmented, Toggle } from '@/components/settings-ui';

interface Config { enabled: boolean; everyMinutes: number; activeStart: string; activeEnd: string; timezone: string; checklist: string }
interface Beat { at: string; result: 'ok' | 'alert' | 'failed' | 'skipped'; note?: string; conversationId?: string }
interface View { config: Config; state: { conversationId?: string; lastAt?: string; history: Beat[] }; defaultChecklist: string; nextAt: string | null }

const EVERY = [15, 30, 60, 120, 240, 720, 1440];
const everyLabel = (m: number) => (m < 60 ? `${m} 分钟` : m < 1440 ? `${m / 60} 小时` : '每天');
const EXAMPLES = ['检查有没有未读的重要邮件', '看一下 GitHub 上有没有失败的 CI 或等我审阅的 PR', '打开我的网站，确认能正常访问', '看有没有等我决定、超过一天没处理的事项'];
const RESULT = { ok: { icon: '✓', text: '一切正常', cls: 'text-muted' }, alert: { icon: '⚠', text: '发现了事项', cls: 'text-warn' }, failed: { icon: '✗', text: '运行失败', cls: 'text-err' }, skipped: { icon: '–', text: '跳过', cls: 'text-muted' } } as const;

/** 心跳：Bot 定期醒来按清单巡检，没事保持安静，有事才告诉你 */
export function HeartbeatTab({ botId }: { botId: string }) {
  const [v, setV] = useState<View | null>(null);
  const [draft, setDraft] = useState<Config | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(() => api<View>(`/api/bots/${botId}/heartbeat`).then((r) => { setV(r); setDraft((d) => d ?? r.config); }).catch((e) => setMsg({ ok: false, text: e.message })), [botId]);
  useEffect(() => { load(); const t = setInterval(() => { if (!document.hidden) load(); }, 10_000); return () => clearInterval(t); }, [load]);

  if (!v || !draft) return <div className="p-4 text-sm text-muted">{msg?.text ?? '加载中…'}</div>;
  const dirty = JSON.stringify(draft) !== JSON.stringify(v.config);
  const set = (p: Partial<Config>) => setDraft({ ...draft, ...p });

  /** 不传 patch = 保存全部修改；只传部分（比如开关）时，输入框里还没保存的其他修改要保留 */
  async function save(patch?: Partial<Config>) {
    setBusy(true); setMsg(null);
    try {
      const r = await api<View>(`/api/bots/${botId}/heartbeat`, { method: 'PUT', body: patch ?? draft });
      setV(r); setDraft(patch ? (cur) => ({ ...(cur ?? r.config), ...patch }) : r.config);
      setMsg({ ok: true, text: '已保存' });
    } catch (e: any) { setMsg({ ok: false, text: e.message }); } finally { setBusy(false); }
  }
  async function runNow() {
    setBusy(true); setMsg(null);
    try {
      // 先保存没存的修改，再立即巡检一次
      if (dirty) await api(`/api/bots/${botId}/heartbeat`, { method: 'PUT', body: draft });
      await api(`/api/bots/${botId}/heartbeat/run`, { method: 'POST' });
      setMsg({ ok: true, text: '已开始巡检，几秒后在下面看结果' });
      setTimeout(load, 3000);
    } catch (e: any) { setMsg({ ok: false, text: e.message }); } finally { setBusy(false); }
  }

  return (
    <div className="space-y-5">
      <Section title="心跳" desc="Bot 定期醒来，按你写的清单自己检查一遍。一切正常就保持安静（不通知、聊天里不留记录）；有事才告诉你。">
        <Toggle checked={draft.enabled} onChange={(enabled) => { set({ enabled }); save({ enabled }); }} title="开启心跳" desc={v.config.enabled && v.nextAt ? `下次巡检：${new Date(v.nextAt).toLocaleString('zh-CN', { hour12: false })}` : '开启后，第一次巡检在一个间隔之后'} />
        <Field label="多久一次">
          <Segmented value={String(draft.everyMinutes)} onChange={(x) => set({ everyMinutes: Number(x) })} options={EVERY.map((m) => ({ value: String(m), label: everyLabel(m) }))} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="活跃时段开始"><input className="input" type="time" value={draft.activeStart} onChange={(e) => set({ activeStart: e.target.value })} /></Field>
          <Field label="结束"><input className="input" type="time" value={draft.activeEnd} onChange={(e) => set({ activeEnd: e.target.value })} /></Field>
          <Field label="时区"><input className="input" value={draft.timezone} onChange={(e) => set({ timezone: e.target.value })} /></Field>
        </div>
        <p className="-mt-2 text-xs text-muted">只在这个时间段内巡检（开始晚于结束表示跨午夜；两个时间一样表示全天）。</p>
        <Field label="巡检清单" hint={`每次心跳让 Bot 检查什么，一行一项。留空会用默认清单：${v.defaultChecklist}`}>
          <textarea className="input min-h-32 font-sans" value={draft.checklist} onChange={(e) => set({ checklist: e.target.value })} placeholder={'例如：\n检查有没有未读的重要邮件\n看一下 GitHub 上有没有失败的 CI'} />
        </Field>
        <div className="flex flex-wrap gap-1.5">
          {EXAMPLES.map((t) => (
            <button key={t} type="button" className="rounded-full border border-line px-2.5 py-1 text-xs text-muted transition hover:bg-hover hover:text-fg" onClick={() => set({ checklist: draft.checklist.trim() ? `${draft.checklist.trim()}\n${t}` : t })}>+ {t}</button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn-primary" onClick={() => save()} disabled={busy || !dirty}>保存</button>
          <button className="btn" onClick={runNow} disabled={busy} title="立即巡检一次，不看开关和活跃时段（会执行真实操作）">立即巡检一次</button>
          {msg && <span className={`text-sm ${msg.ok ? 'text-muted' : 'text-err'}`}>{msg.text}</span>}
        </div>
        <p className="text-xs text-muted">每次心跳都会调用一次模型，间隔越短越费额度。Bot 正在忙的时候这次心跳会跳过，不会打断你。你也可以直接对 Bot 说「以后每次巡检时帮我看看…」，它会自己改清单。</p>
      </Section>

      <Section title="最近的巡检" desc="最近 20 次。有事项的可以点进去看 Bot 说了什么；正常的不留聊天记录。">
        {v.state.history.length === 0 && <p className="text-sm text-muted">还没有巡检记录</p>}
        <ul className="divide-y divide-line">
          {v.state.history.map((b, i) => {
            const r = RESULT[b.result];
            const row = (
              <span className="flex items-start gap-3 py-2 text-sm">
                <span className={`w-4 shrink-0 text-center font-medium ${r.cls}`}>{r.icon}</span>
                <span className="min-w-0 flex-1"><span className={r.cls}>{r.text}</span>{b.note && <span className="line-clamp-2 block text-xs text-muted">{b.note}</span>}</span>
                <span className="shrink-0 text-xs text-muted">{relTime(b.at)}</span>
              </span>
            );
            return <li key={`${b.at}-${i}`}>{b.conversationId && b.result !== 'ok' ? <Link href={`/b/${botId}?c=${b.conversationId}`} className="block rounded-lg hover:bg-hover">{row}</Link> : row}</li>;
          })}
        </ul>
      </Section>
    </div>
  );
}
