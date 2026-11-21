'use client';
import { useEffect, useState } from 'react';
import { api, toolLabel, type ApprovalRule } from '@/lib/api';

// network：命令能访问的域名（pattern 写 github.com，含子域名）
const TOOLS = ['bash', 'network', 'write_file', 'browser_click', 'browser_type', 'browser_select', 'browser_upload', 'browser_fill_secret', 'Bash', 'Write', 'Edit', '*'];

/** 审批规则编辑器 + 试一试 */
export function ApprovalRules({ botId, rules, onChange }: { botId: string; rules: ApprovalRule[]; onChange: (r: ApprovalRule[]) => void }) {
  const [draft, setDraft] = useState<ApprovalRule>({ effect: 'allow', tool: 'bash', pattern: '' });
  const [probe, setProbe] = useState('git push origin main');
  const [result, setResult] = useState<{ action: string; reason: string } | null>(null);

  async function test() {
    setResult(await api(`/api/bots/${botId}/approval-check`, { method: 'POST', body: { tool: 'bash', input: { command: probe } } }));
  }

  return (
    <div className="mt-3 space-y-2">
      <div className="label" title="询问优先于允许；* 匹配任意字符，例如 git status *、*.example.com*">自定义规则</div>
      {rules.length === 0 && <div className="text-xs text-muted">暂无；在审批卡片上点「始终允许」会自动添加</div>}
      {rules.map((r, i) => (
        <div key={i} className="flex items-center gap-2 rounded-lg bg-hover px-2.5 py-1.5 text-sm">
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${r.effect === 'allow' ? 'bg-ok/15 text-ok' : 'bg-warn-soft text-warn'}`}>{r.effect === 'allow' ? '允许' : '询问'}</span>
          <span className="shrink-0">{r.tool === '*' ? '任何工具' : toolLabel(r.tool)}</span>
          <code className="min-w-0 flex-1 truncate text-xs">{r.pattern || '（全部）'}</code>
          <button className="text-xs text-err" onClick={() => onChange(rules.filter((_, j) => j !== i))}>删除</button>
        </div>
      ))}
      <div className="flex flex-wrap gap-1.5">
        <select className="input w-auto py-1 text-sm" value={draft.effect} onChange={(e) => setDraft({ ...draft, effect: e.target.value as ApprovalRule['effect'] })}>
          <option value="allow">允许</option>
          <option value="ask">询问</option>
        </select>
        <select className="input w-auto py-1 text-sm" value={draft.tool} onChange={(e) => setDraft({ ...draft, tool: e.target.value })}>
          {TOOLS.map((t) => <option key={t} value={t}>{t === '*' ? '任何工具' : `${toolLabel(t)}（${t}）`}</option>)}
        </select>
        <input className="input min-w-40 flex-1 py-1 font-mono text-sm" placeholder="匹配内容，如 npm run *（留空=全部）" value={draft.pattern} onChange={(e) => setDraft({ ...draft, pattern: e.target.value })} />
        <button className="btn text-sm" onClick={() => { onChange([...rules, { ...draft, pattern: draft.pattern?.trim() || undefined }]); setDraft({ ...draft, pattern: '' }); }}>添加</button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <span className="text-xs text-muted" title="按已保存的设置判断">试一试：</span>
        <input className="input min-w-40 flex-1 py-1 font-mono text-xs" value={probe} onChange={(e) => setProbe(e.target.value)} />
        <button className="btn text-xs" onClick={test}>判断</button>
        {result && (
          <span className={`text-xs ${result.action === 'allow' ? 'text-ok' : 'text-warn'}`}>{result.action === 'allow' ? '✓ 直接执行' : '? 需要确认'} · {result.reason}</span>
        )}
      </div>
    </div>
  );
}

/** 用大白话写的规则：智能模式下由分类器对照每一步操作判断（每条 ≤1000 字，每类最多 20 条） */
export function NaturalRules({ allow, block, onChange }: { allow: string[]; block: string[]; onChange: (next: { allowInstructions?: string[]; blockInstructions?: string[] }) => void }) {
  const [drafts, setDrafts] = useState({ allow: '', block: '' });
  const section = (kind: 'allow' | 'block', list: string[]) => {
    const key = kind === 'allow' ? 'allowInstructions' : 'blockInstructions';
    const add = () => {
      const t = drafts[kind].trim().slice(0, 1000);
      if (!t || list.length >= 20 || list.some((x) => x.toLowerCase() === t.toLowerCase())) return;
      onChange({ [key]: [...list, t] });
      setDrafts({ ...drafts, [kind]: '' });
    };
    return (
      <div className="space-y-1.5">
        <div className="label">{kind === 'allow' ? '允许（符合就不再询问）' : '禁止（符合就一定询问）'}</div>
        {list.length === 0 && <div className="text-xs text-muted">{kind === 'allow' ? '例如：允许把代码部署到 staging 环境' : '例如：任何涉及生产数据库的操作都要先问我'}</div>}
        {list.map((r, i) => (
          <div key={i} className="flex items-start gap-2 rounded-lg bg-hover px-2.5 py-1.5 text-sm">
            <span className="min-w-0 flex-1 break-words">{r}</span>
            <button className="shrink-0 text-xs text-err" onClick={() => onChange({ [key]: list.filter((_, j) => j !== i) })}>删除</button>
          </div>
        ))}
        <div className="flex gap-1.5">
          <input className="input min-w-0 flex-1 py-1 text-sm" maxLength={1000} placeholder="用一句话描述" value={drafts[kind]} onChange={(e) => setDrafts({ ...drafts, [kind]: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button className="btn text-sm" disabled={list.length >= 20} onClick={add}>添加</button>
        </div>
      </div>
    );
  };
  return (
    <div className="mt-4 space-y-3 border-t border-line pt-4">
      <div className="text-xs text-muted">用大白话写规则，智能模式会让模型对照每一步操作判断。读过网页等外部内容之后，允许规则不会放行不可逆或高风险的操作。</div>
      {section('allow', allow)}
      {section('block', block)}
    </div>
  );
}

interface ReasonStat { reason: string; total: number; approved: number; denied: number; expired: number; tools: string[] }
interface ApprovalStatsData { days: number; total: number; approved: number; denied: number; expired: number; pending: number; byReason: ReasonStat[]; alwaysApproved: ReasonStat[] }

/** 审批的效果：最近 30 天弹了多少卡片、批了多少；总是被批准的那几类单独提示（它们只是在打扰你） */
export function ApprovalStats({ botId }: { botId: string }) {
  const [s, setS] = useState<ApprovalStatsData | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    api<ApprovalStatsData>(`/api/bots/${botId}/approval-stats?days=30`).then(setS).catch(() => setS(null));
  }, [botId]);
  if (!s) return null;
  if (s.total === 0) return <p className="text-[11px] text-muted">近 {s.days} 天没有弹过审批卡片。</p>;
  const rate = Math.round((s.approved / s.total) * 100);
  return (
    <div className="space-y-1.5 rounded-lg bg-hover px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span>
          近 {s.days} 天弹了 <b className="tabular-nums">{s.total}</b> 张卡片，批准 <b className="tabular-nums">{rate}%</b>
          <span className="text-muted">（拒绝 {s.denied}{s.expired ? `，超时 ${s.expired}` : ''}）</span>
        </span>
        <button className="shrink-0 text-muted hover:text-fg" onClick={() => setOpen(!open)}>{open ? '收起' : '按原因看'}</button>
      </div>
      {s.alwaysApproved.length > 0 && (
        <div className="text-warn">
          这几类每次都被批准，卡片只是在打扰你，可以在下面加一条允许规则：
          <ul className="mt-0.5 list-disc pl-4">
            {s.alwaysApproved.slice(0, 5).map((r) => (
              <li key={r.reason}>{r.reason}<span className="text-muted">（{r.total} 次，{r.tools.slice(0, 3).map(toolLabel).join('、')}）</span></li>
            ))}
          </ul>
        </div>
      )}
      {open && (
        <table className="w-full text-[11px]">
          <tbody>
            {s.byReason.map((r) => (
              <tr key={r.reason} className="border-t border-line/60">
                <td className="py-1 pr-2">{r.reason}</td>
                <td className="py-1 text-right tabular-nums text-muted whitespace-nowrap">{r.approved}/{r.total} 批准{r.denied ? ` · 拒绝 ${r.denied}` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
