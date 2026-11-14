'use client';
import { useState } from 'react';
import type { LocalAgent } from '@/lib/api';

const CUSTOM = '__custom__';

/** Codex / Claude Code 的模型：从本机 Agent 的模型列表里选，也可以手动输入 */
export function AgentModelPicker({ agent, value, onChange }: { agent?: LocalAgent; value: string; onChange: (v: string) => void }) {
  const models = agent?.models ?? [];
  const known = !value || models.some((m) => m.id === value);
  const [custom, setCustom] = useState(!known);
  const selected = custom ? CUSTOM : value;
  const current = models.find((m) => m.id === value);

  return (
    <div className="space-y-1.5">
      <select
        className="input"
        value={selected}
        onChange={(e) => {
          if (e.target.value === CUSTOM) {
            setCustom(true);
            return;
          }
          setCustom(false);
          onChange(e.target.value);
        }}
      >
        <option value="">默认{agent?.defaultModel ? `（${agent.defaultModel}，跟随 ${agent.name} 自己的设置）` : `（跟随 ${agent?.name ?? '本机 Agent'} 自己的设置）`}</option>
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}{m.name !== m.id ? ` · ${m.id}` : ''}
          </option>
        ))}
        <option value={CUSTOM}>其他（手动输入模型名）…</option>
      </select>
      {custom && <input className="input font-mono" autoFocus placeholder="完整的模型名" value={value} onChange={(e) => onChange(e.target.value)} />}
      {!custom && current?.description && <p className="text-xs text-muted">{current.description}</p>}
      {agent && !models.length && <p className="text-xs text-muted">没有读到 {agent.name} 的模型列表，可以选“其他”手动输入。</p>}
    </div>
  );
}
