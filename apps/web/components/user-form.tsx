'use client';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { api, type UserForm, type UserFormValues } from '@/lib/api';

const statusLabel = { approved: '已提交', denied: '已取消', expired: '已过期' };
const panel = 'w-full max-w-[min(560px,100%)] rounded-2xl border border-line bg-panel p-3.5';
const control = 'w-full rounded-lg border border-line bg-bg px-2.5 py-2 text-sm text-fg focus-visible:outline-2 focus-visible:outline-accent';

function displayValue(field: UserForm['fields'][number], value: string | boolean | string[] | undefined) {
  if (value === undefined) return '';
  if (field.type === 'checkbox') return value ? '已勾选' : '未勾选';
  const labelOf = (v: string) => (field.type === 'select' || field.type === 'multiselect' ? field.options.find((option) => option.value === v)?.label : undefined) ?? v;
  if (Array.isArray(value)) return value.map(labelOf).join('、');
  if (field.type === 'select') return labelOf(String(value));
  return String(value);
}

/** 带说明文字、可多选、或允许「其他」的选择题（Claude Code 的提问）：每个选项一行，比一排小按钮更能看清说明 */
function ChoiceField({ field, value, title, error, describedBy, disabled, onChange }: {
  field: Extract<UserForm['fields'][number], { type: 'select' | 'multiselect' }>;
  value: string | boolean | string[] | undefined; title: React.ReactNode; error: string; describedBy?: string; disabled?: boolean;
  onChange: (value: string | string[]) => void;
}) {
  const multi = field.type === 'multiselect';
  const known = new Set(field.options.map((option) => option.value));
  const picked: string[] = multi ? (Array.isArray(value) ? value : []) : typeof value === 'string' && value ? [value] : [];
  const otherValue = picked.find((item) => !known.has(item)) ?? '';
  const [otherOpen, setOtherOpen] = useState(!!otherValue);
  const otherOn = otherOpen || !!otherValue;
  const row = 'flex cursor-pointer items-start gap-2 rounded-lg border border-line px-3 py-2 hover:bg-hover has-[:checked]:border-accent has-[:checked]:bg-accent-soft';

  function pick(optionValue: string) {
    if (multi) onChange(picked.includes(optionValue) ? picked.filter((item) => item !== optionValue) : [...picked, optionValue]);
    else { setOtherOpen(false); onChange(optionValue); }
  }
  function setOther(text: string) {
    if (multi) onChange([...picked.filter((item) => known.has(item)), ...(text.trim() ? [text] : [])]);
    else onChange(text);
  }
  function toggleOther() {
    if (multi && otherOn) { setOtherOpen(false); onChange(picked.filter((item) => known.has(item))); return; }
    setOtherOpen(true);
    if (!multi) onChange(otherValue); // 单选：选「其他」就取消已选的选项，等用户写
  }
  return (
    <fieldset className="min-w-0" disabled={disabled} aria-describedby={describedBy} aria-invalid={!!error}>
      <legend className="mb-1.5 text-sm font-medium [overflow-wrap:anywhere]">
        {field.hint && <span className="mr-1.5 rounded bg-active px-1.5 py-0.5 text-xs font-normal text-muted">{field.hint}</span>}
        {title}{multi && <span className="ml-1 text-xs font-normal text-muted">（可多选）</span>}
      </legend>
      <div className="grid gap-1.5">
        {field.options.map((option) => (
          <label key={option.value} className={row}>
            <input type={multi ? 'checkbox' : 'radio'} name={field.id} className="mt-1 accent-accent" checked={picked.includes(option.value)} onChange={() => pick(option.value)} />
            <span className="min-w-0">
              <span className="block text-sm [overflow-wrap:anywhere]">{option.label}</span>
              {option.description && <span className="mt-0.5 block text-xs text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">{option.description}</span>}
            </span>
          </label>
        ))}
        {field.allowOther && (
          <div className={row}>
            <label className="flex cursor-pointer items-start gap-2">
              <input type={multi ? 'checkbox' : 'radio'} name={field.id} className="mt-1 accent-accent" checked={otherOn} onChange={toggleOther} />
              <span className="text-sm">其他</span>
            </label>
            {otherOn && <input className={`${control} min-w-0 flex-1`} type="text" maxLength={300} autoFocus placeholder="写下你的想法" aria-label="其他选项的内容" value={otherValue} onChange={(event) => setOther(event.target.value)} />}
          </div>
        )}
      </div>
    </fieldset>
  );
}

export function UserFormCard({ form }: { form: UserForm }) {
  const titleId = useId();
  const draftKey = `openbot:user-form:${form.id}`;
  const [values, setValues] = useState<UserFormValues>(() => Object.fromEntries(form.fields
    .flatMap((field) => ('defaultValue' in field && field.defaultValue !== undefined ? [[field.id, field.defaultValue] as const] : []))));
  const [sent, setSent] = useState<UserForm>();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const current = form.status === 'pending' ? sent ?? form : form;
  const pending = current.status === 'pending';

  useEffect(() => {
    try {
      if (!pending) {
        sessionStorage.removeItem(draftKey);
        return;
      }
      const raw = sessionStorage.getItem(draftKey);
      if (raw) setValues((defaults) => ({ ...defaults, ...JSON.parse(raw) }));
    } catch {
      // 浏览器禁用会话存储时仍可以填写和提交。
    }
  }, [draftKey, pending]);

  function change(id: string, value: string | boolean | string[]) {
    const next = { ...values, [id]: value };
    setValues(next);
    setFieldErrors((previous) => ({ ...previous, [id]: '' }));
    try { sessionStorage.setItem(draftKey, JSON.stringify(next)); } catch { /* 保留当前页面的输入 */ }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setFieldErrors({});
    try {
      setSent(await api<UserForm>(`/api/user-forms/${form.id}/submit`, { method: 'POST', body: { values } }));
    } catch (problem) {
      const e = problem as Error & { fields?: Record<string, string> };
      setError(e.message);
      setFieldErrors(e.fields ?? {});
    } finally {
      setBusy(false);
    }
  }

  if (current.status !== 'pending') {
    const details = current.fields.flatMap((field) => {
      const value = displayValue(field, current.values?.[field.id]);
      const inSummary = field.type !== 'textarea' && value.length <= 24 && !value.includes('\n');
      return value ? [{ id: field.id, label: field.label, value, inSummary }] : [];
    });
    const summary = details.filter((item) => item.inSummary).slice(0, 2).map((item) => item.value);
    return (
      <section className={panel} aria-labelledby={titleId}>
        <div className="flex items-baseline gap-2 text-sm">
          <span id={titleId} className="min-w-0 truncate font-medium" title={current.title}>{current.title}</span>
          <span className={`shrink-0 text-xs ${current.status === 'approved' ? 'text-ok' : 'text-muted'}`} role="status">{statusLabel[current.status]}</span>
          {summary.length > 0 && <span className="min-w-0 truncate text-xs text-muted">{summary.join(' · ')}</span>}
          {details.length > 0 && <button type="button" className="ml-auto shrink-0 text-xs text-accent hover:underline" aria-expanded={open} aria-controls={`${titleId}-values`} onClick={() => setOpen(!open)}>{open ? '收起' : '查看详情'}</button>}
        </div>
        {details.length > 0 && <dl id={`${titleId}-values`} hidden={!open} className="mt-2 space-y-1.5 border-t border-line pt-2 text-sm">
          {details.map((item) => <div key={item.id}>
            <dt className="text-xs text-muted">{item.label}</dt>
            <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{item.value}</dd>
          </div>)}
        </dl>}
      </section>
    );
  }

  const valueOf = (id: string) => Object.hasOwn(values, id) ? values[id] : undefined;
  const ready = form.fields.every((field) => {
    const value = valueOf(field.id);
    return !field.required || (field.type === 'checkbox' ? value === true : field.type === 'multiselect' ? Array.isArray(value) && value.length > 0 : typeof value === 'string' && value.trim() !== '');
  });
  return (
    <form className={panel} aria-labelledby={titleId} aria-busy={busy} onSubmit={submit}>
      <h3 id={titleId} className="text-sm font-semibold [overflow-wrap:anywhere]">{form.title}</h3>
      {form.description && <p className="mt-1 text-sm text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">{form.description}</p>}
      <fieldset disabled={busy} className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
        {form.fields.map((field) => {
          const id = `${titleId}-${field.id}`;
          const error = Object.hasOwn(fieldErrors, field.id) ? fieldErrors[field.id] : '';
          const props = {
            id, name: field.id, required: field.required,
            'aria-invalid': !!error, 'aria-describedby': error ? `${id}-error` : undefined,
          };
          const value = valueOf(field.id);
          const rich = (field.type === 'select' || field.type === 'multiselect') && (field.type === 'multiselect' || field.allowOther || field.options.some((option) => option.description));
          const selectButtons = !rich && field.type === 'select' && field.options.length <= 4;
          const title = <>{field.label}{field.required ? <span aria-hidden="true" className="ml-0.5 text-accent">*</span> : <span className="ml-1 text-xs font-normal text-muted">（选填）</span>}</>;
          return (
            <div key={field.id} className={`min-w-0 space-y-1 ${field.type === 'textarea' || rich ? 'sm:col-span-2' : ''}`}>
              {rich && (field.type === 'select' || field.type === 'multiselect') ? <ChoiceField field={field} value={value} title={title} error={error} describedBy={props['aria-describedby']} disabled={busy} onChange={(next) => change(field.id, next)} /> : selectButtons ? <fieldset aria-describedby={props['aria-describedby']} className="min-w-0">
                <legend className="mb-1 text-sm font-medium">{title}</legend>
                <div className="flex flex-wrap gap-1.5">
                  {field.options.map((option) => (
                    <label key={option.value} className="cursor-pointer">
                      <input type="radio" name={field.id} className="peer sr-only" required={field.required} aria-invalid={!!error} value={option.value} checked={value === option.value} onChange={() => change(field.id, option.value)} />
                      <span className="block rounded-lg border border-line px-2.5 py-1.5 text-sm [overflow-wrap:anywhere] hover:bg-hover peer-checked:border-accent peer-checked:bg-accent-soft peer-checked:text-accent peer-focus-visible:outline-2 peer-focus-visible:outline-accent">{option.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset> : field.type === 'checkbox' ? <label className="inline-flex items-center gap-2 text-sm font-medium">
                <input {...props} type="checkbox" className="size-4 accent-accent" checked={value === true} onChange={(event) => change(field.id, event.target.checked)} />
                <span>{title}</span>
              </label> : <>
                <label htmlFor={id} className="block text-sm font-medium">{title}</label>
                {field.type === 'textarea' ? <textarea {...props} className={control} rows={3} maxLength={2000} value={String(value ?? '')} onChange={(event) => change(field.id, event.target.value)} />
                  : field.type === 'select' ? <select {...props} className={control} value={String(value ?? '')} onChange={(event) => change(field.id, event.target.value)}>
                    <option value="">请选择</option>
                    {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                  : <input {...props} className={control} type="text" maxLength={300} value={String(value ?? '')} onChange={(event) => change(field.id, event.target.value)} />}
              </>}
              {error && <p id={`${id}-error`} className="text-xs text-err">{error}</p>}
            </div>
          );
        })}
      </fieldset>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {error && <p className="mr-auto text-xs text-err" role="alert">{error}</p>}
        <button type="submit" className="btn-primary disabled:cursor-not-allowed disabled:opacity-50" disabled={!ready || busy}>{busy ? '提交中…' : '提交并继续'}</button>
      </div>
    </form>
  );
}
