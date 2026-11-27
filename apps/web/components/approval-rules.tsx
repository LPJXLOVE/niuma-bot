'use client';
import { useState } from 'react';
import { api, toolLabel, type ApprovalRule } from '@/lib/api';
import { useI18n, useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';

// network：命令能访问的域名（pattern 写 github.com，含子域名）
const TOOLS = ['bash', 'network', 'write_file', 'browser_click', 'browser_type', 'browser_select', 'browser_upload', 'browser_fill_secret', 'Bash', 'Write', 'Edit', '*'];

/** 审批规则编辑器 + 试一试 */
export function ApprovalRules({ botId, rules, onChange }: { botId: string; rules: ApprovalRule[]; onChange: (r: ApprovalRule[]) => void }) {
  const { locale, t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [draft, setDraft] = useState<ApprovalRule>({ effect: 'allow', tool: 'bash', pattern: '' });
  const [probe, setProbe] = useState('git push origin main');
  const [result, setResult] = useState<{ action: string; reason: string } | null>(null);

  async function test() {
    setResult(await api(`/api/bots/${botId}/approval-check`, { method: 'POST', body: { tool: 'bash', input: { command: probe } } }));
  }

  return (
    <div className="mt-3 space-y-2">
      <div className="label" title={m('approval.titleHint')}>{m('approval.title')}</div>
      {rules.length === 0 && <div className="text-xs text-muted">{m('approval.empty')}</div>}
      {rules.map((r, i) => (
        <div key={i} className="flex items-center gap-2 rounded-lg bg-hover px-2.5 py-1.5 text-sm">
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${r.effect === 'allow' ? 'bg-ok/15 text-ok' : 'bg-warn-soft text-warn'}`}>{r.effect === 'allow' ? m('approval.allow') : m('approval.ask')}</span>
          <span className="shrink-0">{r.tool === '*' ? m('approval.anyTool') : toolLabel(r.tool, locale)}</span>
          <code className="min-w-0 flex-1 truncate text-xs">{r.pattern || m('approval.allPattern')}</code>
          <button className="text-xs text-err" onClick={() => onChange(rules.filter((_, j) => j !== i))}>{t('delete')}</button>
        </div>
      ))}
      <div className="flex flex-wrap gap-1.5">
        <select className="input w-auto py-1 text-sm" value={draft.effect} onChange={(e) => setDraft({ ...draft, effect: e.target.value as ApprovalRule['effect'] })}>
          <option value="allow">{m('approval.allow')}</option>
          <option value="ask">{m('approval.ask')}</option>
        </select>
        <select className="input w-auto py-1 text-sm" value={draft.tool} onChange={(e) => setDraft({ ...draft, tool: e.target.value })}>
          {TOOLS.map((tool) => <option key={tool} value={tool}>{tool === '*' ? m('approval.anyTool') : m('approval.toolWithId', { label: toolLabel(tool, locale), id: tool })}</option>)}
        </select>
        <input className="input min-w-40 flex-1 py-1 font-mono text-sm" placeholder={m('approval.patternPlaceholder')} value={draft.pattern} onChange={(e) => setDraft({ ...draft, pattern: e.target.value })} />
        <button className="btn text-sm" onClick={() => { onChange([...rules, { ...draft, pattern: draft.pattern?.trim() || undefined }]); setDraft({ ...draft, pattern: '' }); }}>{t('add')}</button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <span className="text-xs text-muted" title={m('approval.tryTitle')}>{m('approval.tryLabel')}</span>
        <input className="input min-w-40 flex-1 py-1 font-mono text-xs" value={probe} onChange={(e) => setProbe(e.target.value)} />
        <button className="btn text-xs" onClick={test}>{m('approval.checkBtn')}</button>
        {result && (
          <span className={`text-xs ${result.action === 'allow' ? 'text-ok' : 'text-warn'}`}>{result.action === 'allow' ? m('approval.resultAllow') : m('approval.resultAsk')} · {result.reason}</span>
        )}
      </div>
    </div>
  );
}

/** 用大白话写的规则：智能模式下由分类器对照每一步操作判断（每条 ≤1000 字，每类最多 20 条） */
export function NaturalRules({ allow, block, onChange }: { allow: string[]; block: string[]; onChange: (next: { allowInstructions?: string[]; blockInstructions?: string[] }) => void }) {
  const { t } = useI18n();
  const m = useMessages(botSettingsMessages);
  const [drafts, setDrafts] = useState({ allow: '', block: '' });
  const section = (kind: 'allow' | 'block', list: string[]) => {
    const key = kind === 'allow' ? 'allowInstructions' : 'blockInstructions';
    const add = () => {
      const txt = drafts[kind].trim().slice(0, 1000);
      if (!txt || list.length >= 20 || list.some((x) => x.toLowerCase() === txt.toLowerCase())) return;
      onChange({ [key]: [...list, txt] });
      setDrafts({ ...drafts, [kind]: '' });
    };
    return (
      <div className="space-y-1.5">
        <div className="label">{kind === 'allow' ? m('approval.naturalAllowTitle') : m('approval.naturalBlockTitle')}</div>
        {list.length === 0 && <div className="text-xs text-muted">{kind === 'allow' ? m('approval.naturalAllowExample') : m('approval.naturalBlockExample')}</div>}
        {list.map((r, i) => (
          <div key={i} className="flex items-start gap-2 rounded-lg bg-hover px-2.5 py-1.5 text-sm">
            <span className="min-w-0 flex-1 break-words">{r}</span>
            <button className="shrink-0 text-xs text-err" onClick={() => onChange({ [key]: list.filter((_, j) => j !== i) })}>{t('delete')}</button>
          </div>
        ))}
        <div className="flex gap-1.5">
          <input className="input min-w-0 flex-1 py-1 text-sm" maxLength={1000} placeholder={m('approval.naturalPlaceholder')} value={drafts[kind]} onChange={(e) => setDrafts({ ...drafts, [kind]: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button className="btn text-sm" disabled={list.length >= 20} onClick={add}>{t('add')}</button>
        </div>
      </div>
    );
  };
  return (
    <div className="mt-4 space-y-3 border-t border-line pt-4">
      <div className="text-xs text-muted">{m('approval.naturalIntro')}</div>
      {section('allow', allow)}
      {section('block', block)}
    </div>
  );
}
