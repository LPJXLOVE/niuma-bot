'use client';
import { useState } from 'react';
import { useMessages } from '@/lib/i18n';
import { botSettingsMessages } from '@/lib/i18n/locales/bot-settings';

const CUSTOM = '__custom__';

/** API 模型：从服务商的模型列表里选，也可以手动输入（用 select 而不是 datalist——datalist 有值时只会显示匹配项） */
export function ModelPicker({ models, value, onChange }: { models: string[]; value: string; onChange: (v: string) => void }) {
  const m = useMessages(botSettingsMessages);
  const [custom, setCustom] = useState(false);
  const showCustom = custom || (!!value && !models.includes(value));

  return (
    <div className="space-y-1.5">
      <select
        className="input font-mono"
        value={showCustom ? CUSTOM : value}
        onChange={(e) => {
          if (e.target.value === CUSTOM) {
            setCustom(true);
            return;
          }
          setCustom(false);
          onChange(e.target.value);
        }}
      >
        {!value && !showCustom && <option value="">{m('modelPicker.select')}</option>}
        {models.map((item) => (
          <option key={item} value={item}>{item}</option>
        ))}
        <option value={CUSTOM}>{m('modelPicker.customOpt')}</option>
      </select>
      {showCustom && <input className="input font-mono" autoFocus placeholder={m('modelPicker.customPlaceholder')} value={value} onChange={(e) => onChange(e.target.value)} />}
    </div>
  );
}
