'use client';
import { useCallback, useEffect, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { ImageLimit } from '@/components/image-limit';
import { PageHeader } from '@/components/shell';
import { fmtTokens, UsageChart, type DayUsage } from '@/components/usage-chart';
import { api, ENGINE_LABEL, type AuthState, type Engine, type Provider } from '@/lib/api';

interface Usage {
  days: number;
  totals: { runs: number; succeeded: number; failed: number; inputTokens: number; outputTokens: number; costUsd: number | null };
  daily: DayUsage[];
  byBot: { id: string; name: string; avatar: string; engine: Engine; runs: number; failed: number; inputTokens: number; outputTokens: number; costUsd: number | null }[];
  month: { usedTokens: number; limit: number | null };
  images?: { count: number; costUsd: number | null; daily: Record<string, number>; byBot: Record<string, { count: number; costUsd: number | null }>; tests: number };
}

export default function UsagePage() {
  const [days, setDays] = useState(30);
  const [u, setU] = useState<Usage | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [hasImageModels, setHasImageModels] = useState(false);
  useEffect(() => { api<Provider[]>('/api/providers').then((l) => setHasImageModels(l.some((p) => p.kind !== 'anthropic' && (p.imageModels ?? []).length > 0))).catch(() => {}); }, []);
  const load = useCallback(() => api<Usage>(`/api/usage?days=${days}`).then(setU), [days]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { api<AuthState>('/api/auth/state').then((a) => setIsAdmin(a.team?.role === 'owner' || a.team?.role === 'admin')); }, []);

  const t = u?.totals;
  const rate = t && t.runs ? Math.round((t.succeeded / t.runs) * 100) : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title="用量统计"
        right={
          <div className="flex gap-0.5 rounded-full bg-hover p-0.5 text-xs">
            {[7, 30, 90].map((d) => (
              <button key={d} onClick={() => setDays(d)} className={`rounded-full px-2.5 py-1 ${days === d ? 'bg-panel font-medium shadow-soft' : 'text-muted'}`}>{d} 天</button>
            ))}
          </div>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl space-y-4 px-4 py-6">
          {t && (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="任务" value={t.runs.toLocaleString()} sub={rate === null ? '还没有任务' : `成功率 ${rate}% · 失败 ${t.failed}`} />
              <Stat label="输入 token" value={fmtTokens(t.inputTokens)} sub={t.inputTokens.toLocaleString()} />
              <Stat label="输出 token" value={fmtTokens(t.outputTokens)} sub={t.outputTokens.toLocaleString()} />
              <Stat label="费用（本机 Agent 上报）" value={t.costUsd === null ? '—' : `$${t.costUsd.toFixed(2)}`} sub="模型 API 的费用以服务商账单为准" />
            </div>
          )}

          {u && <Quota month={u.month} isAdmin={isAdmin} onSaved={load} />}

          {(hasImageModels || !!u?.images?.count) && <ImageLimit isAdmin={isAdmin} onSaved={load} />}

          {!!u?.images?.count && (
            <div className="card flex flex-wrap items-center gap-x-6 gap-y-1 p-4">
              <div><div className="text-xs text-muted">图片生成（近 {u.days} 天）</div><div className="text-2xl font-semibold tabular-nums">{u.images.count} <span className="text-sm font-normal text-muted">张</span></div></div>
              <div className="text-sm text-muted">
                {u.images.costUsd === null ? <>没有填单张估价，所以不显示花费（在 <a className="underline" href="/models?tab=image">模型 · 图片模型</a> 里填）</> : <>估算花费 <b className="text-fg">${u.images.costUsd.toFixed(2)}</b>（按你填的单张价格，以服务商账单为准）</>}
                {u.images.tests > 0 && <> · 其中设置页试生成 {u.images.tests} 张</>}
              </div>
            </div>
          )}

          <div className="card p-4">
            <div className="mb-3 font-medium">每日 token 用量</div>
            {u ? <UsageChart data={u.daily} /> : <div className="h-56" />}
          </div>

          <div className="card overflow-hidden">
            <div className="px-4 pt-4 pb-2 font-medium">按 Bot</div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead className="text-xs text-muted">
                  <tr>
                    <th className="px-4 py-2 text-left font-medium">Bot</th>
                    <th className="px-3 py-2 text-right font-medium">任务</th>
                    <th className="px-3 py-2 text-right font-medium">失败</th>
                    <th className="px-3 py-2 text-right font-medium">输入</th>
                    <th className="px-3 py-2 text-right font-medium">输出</th>
                    {!!u?.images?.count && <th className="px-3 py-2 text-right font-medium">图片</th>}
                    <th className="px-4 py-2 text-right font-medium">费用</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {u?.byBot.map((b) => (
                    <tr key={b.id}>
                      <td className="px-4 py-2">
                        <span className="flex items-center gap-2">
                          <Avatar id={b.id} emoji={b.avatar} size={24} />
                          <span className="truncate">{b.name}</span>
                          <span className="shrink-0 rounded-full bg-hover px-1.5 text-[10px] text-muted">{ENGINE_LABEL[b.engine]}</span>
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{b.runs}</td>
                      <td className={`px-3 py-2 text-right tabular-nums ${b.failed ? 'text-err' : 'text-muted'}`}>{b.failed}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmtTokens(b.inputTokens)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmtTokens(b.outputTokens)}</td>
                      {!!u?.images?.count && <td className="px-3 py-2 text-right tabular-nums">{u.images.byBot[b.id]?.count ?? 0}</td>}
                      <td className="px-4 py-2 text-right tabular-nums text-muted">{b.costUsd === null ? '—' : `$${b.costUsd.toFixed(2)}`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="card p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {sub && <div className="mt-0.5 truncate text-xs text-muted">{sub}</div>}
    </div>
  );
}

/** 本月额度：进度条 + 管理员可修改 */
function Quota({ month, isAdmin, onSaved }: { month: Usage['month']; isAdmin: boolean; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(month.limit ? String(month.limit) : '');
  const [err, setErr] = useState<string | null>(null);
  const pct = month.limit ? Math.min(100, (month.usedTokens / month.limit) * 100) : 0;
  const level = pct >= 100 ? 'bg-err' : pct >= 80 ? 'bg-warn' : 'bg-accent';

  async function save(limit: number | null) {
    setErr(null);
    try {
      await api('/api/settings/limits', { method: 'PUT', body: { monthlyTokens: limit } });
      setEditing(false);
      onSaved();
    } catch (e: any) { setErr(e.message); }
  }

  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-medium">本月用量</span>
        <span className="text-sm tabular-nums">{month.usedTokens.toLocaleString()}{month.limit ? ` / ${month.limit.toLocaleString()} token` : ' token'}</span>
        {!month.limit && <span className="text-xs text-muted">· 未设置额度</span>}
        {pct >= 100 && <span className="text-xs font-medium text-err">⚠️ 已达上限，新任务会被拒绝</span>}
        {pct >= 80 && pct < 100 && <span className="text-xs font-medium text-warn">⚠️ 已用 {Math.round(pct)}%</span>}
        {isAdmin && !editing && <button className="ml-auto text-xs text-accent" onClick={() => setEditing(true)}>{month.limit ? '修改额度' : '设置额度'}</button>}
      </div>
      {month.limit && (
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-hover" role="meter" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
          <div className={`h-full rounded-full ${level}`} style={{ width: `${Math.max(pct, 1)}%` }} />
        </div>
      )}
      {editing && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input className="input w-48 tabular-nums" inputMode="numeric" placeholder="例如 5000000" value={val} onChange={(e) => setVal(e.target.value.replace(/\D/g, ''))} />
          <span className="text-xs text-muted">token / 月</span>
          <button className="btn-primary" disabled={!val} onClick={() => save(Number(val))}>保存</button>
          {month.limit && <button className="btn" onClick={() => save(null)}>取消额度</button>}
          <button className="btn" onClick={() => setEditing(false)}>取消</button>
          {err && <span className="text-xs text-err">{err}</span>}
        </div>
      )}
    </div>
  );
}
