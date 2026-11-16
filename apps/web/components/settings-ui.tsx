'use client';
import type { ReactNode } from 'react';

/** 设置页通用的小控件：分组卡片、表单项、开关、单选卡片 */

export function Section({ title, desc, children, tone }: { title: string; desc?: ReactNode; children: ReactNode; tone?: 'danger' }) {
  return (
    <section className={`card p-4 sm:p-5 ${tone === 'danger' ? 'border-err/30' : ''}`}>
      <h2 className={`font-semibold ${tone === 'danger' ? 'text-err' : ''}`}>{title}</h2>
      {desc && <p className="mt-0.5 text-xs text-muted">{desc}</p>}
      <div className="mt-4 space-y-4">{children}</div>
    </section>
  );
}

export function Field({ label, hint, children, className = '' }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={`block ${className}`}>
      <span className="label">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}
    </label>
  );
}

export function Toggle({ checked, onChange, title, desc }: { checked: boolean; onChange: (v: boolean) => void; title: string; desc?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <div className="text-sm font-medium">{title}</div>
        {desc && <div className="mt-0.5 text-xs text-muted">{desc}</div>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        onClick={() => onChange(!checked)}
        className={`relative mt-0.5 h-6 w-10 shrink-0 rounded-full transition ${checked ? 'bg-accent' : 'bg-active'}`}
      >
        <span className={`absolute top-0.5 left-0.5 size-5 rounded-full bg-white shadow-sm transition ${checked ? 'translate-x-4' : ''}`} />
      </button>
    </div>
  );
}

/** 一组单选卡片 */
export function Choice<T extends string>({ value, onChange, options, compact }: { value: T; onChange: (v: T) => void; options: { value: T; title: string; desc?: string; disabled?: boolean }[]; compact?: boolean }) {
  return (
    // compact：手机上也排成一行，说明只在宽屏显示
    <div role="radiogroup" className={`grid gap-2 ${compact ? 'grid-cols-3' : 'sm:grid-cols-3'}`}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          disabled={o.disabled}
          onClick={() => onChange(o.value)}
          className={`min-w-0 rounded-xl border px-3 py-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${value === o.value ? 'border-accent bg-accent-soft' : 'border-line hover:bg-hover'}`}
        >
          <div className="flex items-center gap-2 text-sm font-medium">
            <span className={`grid size-3.5 shrink-0 place-items-center rounded-full border ${value === o.value ? 'border-accent' : 'border-muted/60'}`}>
              {value === o.value && <span className="size-1.5 rounded-full bg-accent" />}
            </span>
            <span className="truncate">{o.title}</span>
          </div>
          {o.desc && <div className={`mt-1 text-xs leading-relaxed text-muted ${compact ? 'hidden truncate sm:block' : ''}`}>{o.desc}</div>}
        </button>
      ))}
    </div>
  );
}


/** 只有开关本身（列表行里用） */
export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      onClick={() => onChange(!checked)}
      className={`relative h-5 w-8 shrink-0 rounded-full transition ${checked ? 'bg-accent' : 'bg-active'}`}
    >
      <span className={`absolute top-0.5 left-0.5 size-4 rounded-full bg-white shadow-sm transition ${checked ? 'translate-x-3' : ''}`} />
    </button>
  );
}

/** 分段选择（一行几个短选项） */
export function Segmented<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: { value: T; label: string }[] }) {
  return (
    <div role="radiogroup" className="flex w-fit max-w-full gap-1 overflow-x-auto rounded-full bg-hover p-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`shrink-0 rounded-full px-3 py-1 text-sm transition ${value === o.value ? 'bg-panel font-medium shadow-soft' : 'text-muted hover:text-fg'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
