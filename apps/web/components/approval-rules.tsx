'use client';
import { useState } from 'react';
import { api, toolLabel, type ApprovalRule } from '@/lib/api';

const TOOLS = ['bash', 'write_file', 'browser_click', 'browser_type', 'browser_select', 'browser_upload', 'browser_fill_secret', 'Bash', 'Write', 'Edit', '*'];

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
