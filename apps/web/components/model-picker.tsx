'use client';
import { useState } from 'react';

const CUSTOM = '__custom__';

/** API 模型：从服务商的模型列表里选，也可以手动输入（用 select 而不是 datalist——datalist 有值时只会显示匹配项） */
export function ModelPicker({ models, value, onChange }: { models: string[]; value: string; onChange: (v: string) => void }) {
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
        {!value && !showCustom && <option value="">— 选择 —</option>}
        {models.map((m) => (
          <option key={m} value={m}>{m}</option>
        ))}
        <option value={CUSTOM}>其他（手动输入模型名）…</option>
      </select>
      {showCustom && <input className="input font-mono" autoFocus placeholder="完整的模型名" value={value} onChange={(e) => onChange(e.target.value)} />}
    </div>
  );
}
