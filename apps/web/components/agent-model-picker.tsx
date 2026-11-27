'use client';
import { useState } from 'react';
import type { LocalAgent } from '@/lib/api';
import { useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';

const CUSTOM = '__custom__';

/** Codex / Claude Code 的模型：从本机 Agent 的模型列表里选，也可以手动输入 */
export function AgentModelPicker({ agent, value, onChange }: { agent?: LocalAgent; value: string; onChange: (v: string) => void }) {
  const m = useMessages(botSettingsMessages);
  const models = agent?.models ?? [];
  const known = !value || models.some((item) => item.id === value);
  const [custom, setCustom] = useState(!known);
  const selected = custom ? CUSTOM : value;
  const current = models.find((item) => item.id === value);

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
        <option value="">
          {agent?.defaultModel
            ? m('modelPicker.agentDefaultWithModel', { model: agent.defaultModel, name: agent.name })
            : m('modelPicker.agentDefault', { name: agent?.name ?? m('modelPicker.localAgentFallback') })}
        </option>
        {models.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}{item.name !== item.id ? ` · ${item.id}` : ''}
          </option>
        ))}
        <option value={CUSTOM}>{m('modelPicker.customOpt')}</option>
      </select>
      {custom && <input className="input font-mono" autoFocus placeholder={m('modelPicker.customPlaceholder')} value={value} onChange={(e) => onChange(e.target.value)} />}
      {!custom && current?.description && <p className="text-xs text-muted">{current.description}</p>}
      {agent && !models.length && <p className="text-xs text-muted">{m('modelPicker.agentNoModels', { name: agent.name })}</p>}
    </div>
  );
}
