'use client';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, type UserForm, type UserFormValues } from '@/lib/api';
import { translate, useI18n, useMessages, type Locale } from '@/lib/i18n';
import { chatMessages } from '@/lib/i18n/locales/chat';

const statusKey = { approved: 'form.status.approved', denied: 'form.status.denied', expired: 'form.status.expired' } as const;
const panel = 'w-full max-w-[min(560px,100%)] rounded-2xl border border-line bg-panel p-3.5';
const control = 'w-full rounded-lg border border-line bg-bg px-2.5 py-2 text-sm text-fg focus-visible:outline-2 focus-visible:outline-accent';

function displayValue(field: UserForm['fields'][number], value: string | boolean | string[] | undefined, locale: Locale) {
  if (value === undefined) return '';
  if (field.type === 'checkbox') return translate(chatMessages, value ? 'form.checked' : 'form.unchecked', undefined, locale);
  const labelOf = (v: string) => (field.type === 'select' || field.type === 'multiselect' ? field.options.find((option) => option.value === v)?.label : undefined) ?? v;
  if (Array.isArray(value)) return value.map(labelOf).join(locale === 'en' ? ', ' : '、');
  if (field.type === 'select') return labelOf(String(value));
  return String(value);
}

function formatRemaining(ms: number, locale: Locale): string {
  if (ms <= 0) return translate(chatMessages, 'form.status.expired', undefined, locale);
  if (ms < 60_000) return translate(chatMessages, 'form.remSec', { n: Math.max(1, Math.ceil(ms / 1000)) }, locale);
  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return translate(chatMessages, 'form.remMin', { n: mins }, locale);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem
    ? translate(chatMessages, 'form.remHourMin', { h: hrs, m: rem }, locale)
    : translate(chatMessages, 'form.remHour', { h: hrs }, locale);
}

function formatFallbackMessage(form: UserForm, values: UserFormValues, locale: Locale): string {
  const colon = locale === 'en' ? ': ' : '：';
  const lines = form.fields.flatMap((field) => {
    const v = displayValue(field, values[field.id], locale);
    return v ? [`- ${field.label}${colon}${v}`] : [];
  });
  return lines.length
    ? translate(chatMessages, 'form.fallbackFilled', { title: form.title, lines: lines.join('\n') }, locale)
    : translate(chatMessages, 'form.fallbackDefault', { title: form.title }, locale);
}

function defaultValuesFor(form: UserForm): UserFormValues {
  return Object.fromEntries(
    form.fields.flatMap((field) => ('defaultValue' in field && field.defaultValue !== undefined ? [[field.id, field.defaultValue] as const] : [])),
  );
}

function hasUserDraft(form: UserForm, values: UserFormValues): boolean {
  const defs = defaultValuesFor(form);
  return form.fields.some((field) => {
    const cur = values[field.id];
    const def = defs[field.id];
    if (cur === undefined || cur === '' || cur === false || (Array.isArray(cur) && cur.length === 0)) return false;
    return JSON.stringify(cur) !== JSON.stringify(def);
  });
}

/** 带说明文字、可多选、或允许「其他」的选择题（Claude Code 的提问）：每个选项一行，比一排小按钮更能看清说明 */
function ChoiceField({ field, value, title, error, describedBy, disabled, onChange }: {
  field: Extract<UserForm['fields'][number], { type: 'select' | 'multiselect' }>;
  value: string | boolean | string[] | undefined; title: React.ReactNode; error: string; describedBy?: string; disabled?: boolean;
  onChange: (value: string | string[]) => void;
}) {
  const tc = useMessages(chatMessages);
  const multi = field.type === 'multiselect';
  const allowOther = field.allowOther !== false;
  const known = new Set(field.options.map((option) => option.value));
  const picked: string[] = multi ? (Array.isArray(value) ? value : []) : typeof value === 'string' && value ? [value] : [];
  const otherValue = picked.find((item) => !known.has(item)) ?? '';
  const [otherOpen, setOtherOpen] = useState(!!otherValue);
  const otherInputRef = useRef<HTMLInputElement>(null);
  const otherOn = otherOpen || !!otherValue;
  const row = 'flex cursor-pointer items-start gap-2 rounded-lg border border-line px-3 py-2 hover:bg-hover has-[:checked]:border-accent has-[:checked]:bg-accent-soft';

  function pick(optionValue: string) {
    if (multi) onChange(picked.includes(optionValue) ? picked.filter((item) => item !== optionValue) : [...picked, optionValue]);
    else { setOtherOpen(false); onChange(optionValue); }
  }
  function setOther(text: string) {
    if (multi) onChange([...picked.filter((item) => known.has(item)), ...(text.length ? [text] : [])]);
    else onChange(text);
  }
  function toggleOther() {
    if (multi && otherOn) { setOtherOpen(false); onChange(picked.filter((item) => known.has(item))); return; }
    setOtherOpen(true);
    if (!multi) onChange(otherValue); // 单选：选「其他」就取消已选的选项，等用户写
    requestAnimationFrame(() => otherInputRef.current?.focus());
  }
  return (
    <fieldset className="min-w-0" disabled={disabled} aria-describedby={describedBy} aria-invalid={!!error}>
      <legend className="mb-1.5 text-sm font-medium [overflow-wrap:anywhere]">
        {field.hint && <span className="mr-1.5 rounded bg-active px-1.5 py-0.5 text-xs font-normal text-muted">{field.hint}</span>}
        {title}{multi && <span className="ml-1 text-xs font-normal text-muted">{tc('form.multiHint')}</span>}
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
        {allowOther && (
          <div
            className={row}
            onClick={(event) => {
              if (disabled) return;
              // 点到输入框、label 或勾选框本身时交给原生交互，点整行其余空白处都能选中「其他」并聚焦输入框
              if ((event.target as HTMLElement).closest('input, label')) return;
              if (!otherOn) toggleOther();
              else otherInputRef.current?.focus();
            }}
          >
            <label className="flex shrink-0 cursor-pointer items-start gap-2">
              <input type={multi ? 'checkbox' : 'radio'} name={field.id} className="mt-1 accent-accent" checked={otherOn} onChange={toggleOther} />
              <span className="text-sm">{tc('form.other')}</span>
            </label>
            {otherOn && (
              <input
                ref={otherInputRef}
                className={`${control} min-w-0 flex-1`}
                type="text"
                maxLength={300}
                autoFocus
                placeholder={tc('form.otherPlaceholder')}
                aria-label={tc('form.otherAria')}
                value={otherValue}
                onChange={(event) => setOther(event.target.value)}
              />
            )}
          </div>
        )}
      </div>
    </fieldset>
  );
}

export function UserFormCard({
  form,
  conversationId,
  onFallbackSend,
  onSubmitted,
}: {
  form: UserForm;
  conversationId?: string;
  onFallbackSend?: (text: string) => void | Promise<void>;
  onSubmitted?: () => void;
}) {
  const { locale, t } = useI18n();
  const tc = useMessages(chatMessages);
  const titleId = useId();
  const draftKey = `openbot:user-form:${form.id}`;
  const [values, setValues] = useState<UserFormValues>(() => defaultValuesFor(form));
  const [sent, setSent] = useState<UserForm>();
  const [localClosed, setLocalClosed] = useState<'expired' | null>(null);
  const [resentAsMsg, setResentAsMsg] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [now, setNow] = useState(() => Date.now());

  const serverCurrent = form.status === 'pending' ? sent ?? form : form;
  const expiresAtMs = useMemo(() => (serverCurrent.expiresAt ? Date.parse(serverCurrent.expiresAt) : NaN), [serverCurrent.expiresAt]);
  const remainingMs = Number.isFinite(expiresAtMs) ? expiresAtMs - now : null;
  const timedOutLocally = serverCurrent.status === 'pending' && remainingMs !== null && remainingMs <= 0;
  const effectiveStatus: UserForm['status'] =
    serverCurrent.status !== 'pending'
      ? serverCurrent.status
      : localClosed ?? (timedOutLocally ? 'expired' : 'pending');
  const pending = effectiveStatus === 'pending';
  const canFallback = !!(onFallbackSend || conversationId);

  // 实时倒计时：普通阶段每 15s 刷新一次，最后 65 秒每秒刷新
  useEffect(() => {
    if (!pending || !Number.isFinite(expiresAtMs)) return;
    const rem = expiresAtMs - Date.now();
    if (rem <= 0) {
      setNow(Date.now());
      return;
    }
    const interval = rem <= 65_000 ? 1000 : 15_000;
    const timer = window.setInterval(() => setNow(Date.now()), interval);
    return () => window.clearInterval(timer);
  }, [pending, expiresAtMs, remainingMs !== null && remainingMs <= 65_000]);

  // 仅在真正提交成功（approved）时清草稿；过期/取消后保留草稿供补填续发
  useEffect(() => {
    try {
      if (effectiveStatus === 'approved') {
        sessionStorage.removeItem(draftKey);
        return;
      }
      const raw = sessionStorage.getItem(draftKey);
      if (raw) setValues((defaults) => ({ ...defaults, ...JSON.parse(raw) }));
    } catch {
      // 浏览器禁用会话存储时仍可以填写和提交。
    }
  }, [draftKey, effectiveStatus]);

  function change(id: string, value: string | boolean | string[]) {
    const next = { ...values, [id]: value };
    setValues(next);
    setFieldErrors((previous) => ({ ...previous, [id]: '' }));
    try { sessionStorage.setItem(draftKey, JSON.stringify(next)); } catch { /* 保留当前页面的输入 */ }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!pending) {
      await sendAsFallback(false);
      return;
    }
    setBusy(true);
    setError('');
    setFieldErrors({});
    try {
      const saved = await api<UserForm>(`/api/user-forms/${form.id}/submit`, { method: 'POST', body: { values } });
      setSent(saved);
      try { sessionStorage.removeItem(draftKey); } catch {}
      onSubmitted?.();
    } catch (problem) {
      const e = problem as Error & { status?: number; fields?: Record<string, string> };
      const msg = e.message ?? tc('form.submitFailed');
      // 409 / 已超时关闭：绝不丢失用户刚填好的内容，平滑切换到补填续发态
      if (e.status === 409 || /已超时|已关闭|过期/.test(msg)) {
        setLocalClosed('expired');
        setOpen(true);
        setError(tc('form.expiredSavedDraft'));
      } else {
        setError(msg);
        setFieldErrors(e.fields ?? {});
      }
    } finally {
      setBusy(false);
    }
  }

  async function dismiss() {
    if (busy || !pending) return;
    setBusy(true);
    setError('');
    try {
      const res = await api<UserForm>(`/api/user-forms/${form.id}/dismiss`, { method: 'POST', body: {} });
      setSent(res);
      onSubmitted?.();
    } catch (problem) {
      const e = problem as Error & { status?: number };
      if (e.status === 409 || /已关闭|过期/.test(e.message ?? '')) {
        setLocalClosed('expired');
      } else {
        setError(e.message ?? tc('form.dismissFailed'));
      }
    } finally {
      setBusy(false);
    }
  }

  async function sendAsFallback(useDefault = false) {
    if (busy || !canFallback) return;
    setBusy(true);
    setError('');
    try {
      const text = useDefault
        ? tc('form.fallbackDefault', { title: form.title })
        : formatFallbackMessage(form, values, locale);
      if (onFallbackSend) await onFallbackSend(text);
      else if (conversationId) await api('/api/chat', { method: 'POST', body: { conversationId, text } });
      try { sessionStorage.removeItem(draftKey); } catch {}
      setResentAsMsg(true);
      setOpen(false);
      onSubmitted?.();
    } catch (problem) {
      setError((problem as Error)?.message ?? tc('form.sendFailed'));
    } finally {
      setBusy(false);
    }
  }

  const valueOf = (id: string) => (Object.hasOwn(values, id) ? values[id] : undefined);
  const ready = form.fields.every((field) => {
    const value = valueOf(field.id);
    return !field.required || (field.type === 'checkbox' ? value === true : field.type === 'multiselect' ? Array.isArray(value) && value.length > 0 : typeof value === 'string' && value.trim() !== '');
  });
  const hasDraft = useMemo(() => hasUserDraft(form, values), [form, values]);

  const renderFields = () => (
    <fieldset disabled={busy} className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
      {form.fields.map((field) => {
        const id = `${titleId}-${field.id}`;
        const fieldError = Object.hasOwn(fieldErrors, field.id) ? fieldErrors[field.id] : '';
        const props = {
          id, name: field.id, required: field.required,
          'aria-invalid': !!fieldError, 'aria-describedby': fieldError ? `${id}-error` : undefined,
        };
        const value = valueOf(field.id);
        const rich = (field.type === 'select' || field.type === 'multiselect') && (field.type === 'multiselect' || field.allowOther !== false || field.options.some((option) => option.description));
        const selectButtons = !rich && field.type === 'select' && field.options.length <= 4;
        const title = <>{field.label}{field.required ? <span aria-hidden="true" className="ml-0.5 text-accent">*</span> : <span className="ml-1 text-xs font-normal text-muted">{tc('form.optionalTag')}</span>}</>;
        return (
          <div key={field.id} className={`min-w-0 space-y-1 ${field.type === 'textarea' || rich ? 'sm:col-span-2' : ''}`}>
            {rich && (field.type === 'select' || field.type === 'multiselect') ? <ChoiceField field={field} value={value} title={title} error={fieldError} describedBy={props['aria-describedby']} disabled={busy} onChange={(next) => change(field.id, next)} /> : selectButtons ? <fieldset aria-describedby={props['aria-describedby']} className="min-w-0">
              <legend className="mb-1 text-sm font-medium">{title}</legend>
              <div className="flex flex-wrap gap-1.5">
                {field.options.map((option) => (
                  <label key={option.value} className="cursor-pointer">
                    <input type="radio" name={field.id} className="peer sr-only" required={field.required} aria-invalid={!!fieldError} value={option.value} checked={value === option.value} onChange={() => change(field.id, option.value)} />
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
                  <option value="">{tc('form.selectPlaceholder')}</option>
                  {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
                : <input {...props} className={control} type="text" maxLength={300} value={String(value ?? '')} onChange={(event) => change(field.id, event.target.value)} />}
            </>}
            {fieldError && <p id={`${id}-error`} className="text-xs text-err">{fieldError}</p>}
          </div>
        );
      })}
    </fieldset>
  );

  // 已提交状态：保留简洁可展开的只读回显
  if (effectiveStatus === 'approved') {
    const details = serverCurrent.fields.flatMap((field) => {
      const value = displayValue(field, serverCurrent.values?.[field.id], locale);
      const inSummary = field.type !== 'textarea' && value.length <= 24 && !value.includes('\n');
      return value ? [{ id: field.id, label: field.label, value, inSummary }] : [];
    });
    const summary = details.filter((item) => item.inSummary).slice(0, 2).map((item) => item.value);
    return (
      <section className={panel} aria-labelledby={titleId}>
        <div className="flex items-baseline gap-2 text-sm">
          <span id={titleId} className="min-w-0 truncate font-medium" title={serverCurrent.title}>{serverCurrent.title}</span>
          <span className="shrink-0 text-xs text-ok" role="status">{tc(statusKey.approved)}</span>
          {summary.length > 0 && <span className="min-w-0 truncate text-xs text-muted">{summary.join(' · ')}</span>}
          {details.length > 0 && <button type="button" className="ml-auto shrink-0 text-xs text-accent hover:underline" aria-expanded={open} aria-controls={`${titleId}-values`} onClick={() => setOpen(!open)}>{open ? t('collapse') : tc('form.viewDetails')}</button>}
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

  // 已过期 / 已跳过状态：绝不吞掉原问题和用户草稿，支持随时展开查看并一键以消息续发
  if (effectiveStatus === 'expired' || effectiveStatus === 'denied') {
    const isExpired = effectiveStatus === 'expired';
    return (
      <section className={panel} aria-labelledby={titleId}>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span id={titleId} className="min-w-0 truncate font-medium" title={serverCurrent.title}>{serverCurrent.title}</span>
          <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium ${isExpired ? 'bg-warn-soft text-warn' : 'bg-hover text-muted'}`} role="status">
            {tc(statusKey[effectiveStatus])}
          </span>
          {resentAsMsg && <span className="shrink-0 text-xs text-ok">{tc('form.resentAsMsg')}</span>}
          {!resentAsMsg && hasDraft && <span className="shrink-0 text-xs text-accent">{tc('form.draftSaved')}</span>}
          <button
            type="button"
            className="ml-auto shrink-0 cursor-pointer text-xs font-medium text-accent hover:underline"
            aria-expanded={open}
            aria-controls={`${titleId}-recover`}
            onClick={() => setOpen(!open)}
          >
            {open ? t('collapse') : canFallback ? tc('form.fillAndContinue') : tc('form.viewOriginal')}
          </button>
        </div>

        {open && (
          <form id={`${titleId}-recover`} className="mt-2.5 border-t border-line pt-2.5" onSubmit={submit}>
            <p className="text-xs text-muted">
              {isExpired ? tc('form.expiredDesc') : tc('form.deniedDesc')}
            </p>
            {serverCurrent.description && (
              <p className="mt-1.5 text-sm text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">{serverCurrent.description}</p>
            )}
            {renderFields()}
            {error && <p className="mt-2 text-xs text-warn" role="alert">{error}</p>}
            {canFallback && (
              <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void sendAsFallback(true)}
                  className="btn h-8 px-3 text-xs"
                >
                  {tc('form.continueDefault')}
                </button>
                <button
                  type="submit"
                  disabled={!ready || busy}
                  className="btn-primary h-8 px-3 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy ? tc('form.sending') : tc('form.sendAsMsg')}
                </button>
              </div>
            )}
          </form>
        )}
      </section>
    );
  }

  // 待填写状态：带实时倒计时、临近超时高亮提醒、以及跳过按钮
  const urgent = remainingMs !== null && remainingMs <= 5 * 60_000;
  return (
    <form className={panel} aria-labelledby={titleId} aria-busy={busy} onSubmit={submit}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 id={titleId} className="min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]">{form.title}</h3>
        {remainingMs !== null && (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
              urgent ? 'bg-warn-soft text-warn' : 'bg-hover text-muted'
            }`}
            title={form.expiresAt ? tc('form.deadline', { time: new Date(form.expiresAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) }) : undefined}
          >
            {urgent ? tc('form.expiringSoon', { rem: formatRemaining(remainingMs, locale) }) : formatRemaining(remainingMs, locale)}
          </span>
        )}
      </div>
      {form.description && <p className="mt-1 text-sm text-muted whitespace-pre-wrap [overflow-wrap:anywhere]">{form.description}</p>}
      {renderFields()}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {error && <p className="mr-auto text-xs text-err" role="alert">{error}</p>}
        <button
          type="button"
          className="btn h-9 px-3 text-xs text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
          disabled={busy}
          onClick={() => void dismiss()}
        >
          {tc('form.skip')}
        </button>
        <button type="submit" className="btn-primary disabled:cursor-not-allowed disabled:opacity-50" disabled={!ready || busy}>
          {busy ? tc('form.submitting') : tc('form.submitAndContinue')}
        </button>
      </div>
    </form>
  );
}
