export type Locale = 'zh-CN' | 'en';

export type MessageEntry = Record<Locale, string>;
export type MessageDict = Record<string, MessageEntry>;

export const DEFAULT_LOCALE: Locale = 'zh-CN';
export const LOCALE_STORAGE_KEY = 'openbot:locale';

export const SUPPORTED_LOCALES: { id: Locale; label: string; shortLabel: string }[] = [
  { id: 'zh-CN', label: '简体中文', shortLabel: '中文' },
  { id: 'en', label: 'English', shortLabel: 'EN' },
];

export function normalizeLocale(input: string | null | undefined): Locale | null {
  if (!input) return null;
  const lower = input.toLowerCase();
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh-CN';
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  return null;
}

export function detectBrowserLocale(): Locale {
  if (typeof navigator === 'undefined') return DEFAULT_LOCALE;
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const l of langs) {
    const norm = normalizeLocale(l);
    if (norm) return norm;
  }
  return DEFAULT_LOCALE;
}

let currentLocale: Locale = DEFAULT_LOCALE;
const listeners = new Set<() => void>();

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(next: Locale, persist = true): void {
  if (next === currentLocale) {
    if (persist && typeof window !== 'undefined') {
      try { window.localStorage.setItem(LOCALE_STORAGE_KEY, next); } catch {}
    }
    return;
  }
  currentLocale = next;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = next;
  }
  if (persist && typeof window !== 'undefined') {
    try { window.localStorage.setItem(LOCALE_STORAGE_KEY, next); } catch {}
  }
  for (const fn of listeners) fn();
}

export function initLocale(): Locale {
  if (typeof window === 'undefined') return currentLocale;
  let stored: Locale | null = null;
  try {
    stored = normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {}
  const resolved = stored ?? detectBrowserLocale();
  setLocale(resolved, false);
  if (typeof document !== 'undefined') {
    document.documentElement.lang = resolved;
  }
  return resolved;
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function formatTemplate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : `{${k}}`));
}

export function translate<D extends MessageDict>(
  dict: D,
  key: keyof D & string,
  vars?: Record<string, string | number>,
  locale: Locale = getLocale(),
): string {
  const entry = dict[key];
  const raw = entry ? (entry[locale] ?? entry[DEFAULT_LOCALE]) : key;
  return formatTemplate(raw, vars);
}

export function createTranslator<D extends MessageDict>(dict: D) {
  return (locale: Locale = getLocale()) =>
    (key: keyof D & string, vars?: Record<string, string | number>): string =>
      translate(dict, key, vars, locale);
}

export function formatDate(date: Date | string | number, options?: Intl.DateTimeFormatOptions, locale: Locale = getLocale()): string {
  const d = date instanceof Date ? date : new Date(date);
  return d.toLocaleDateString(locale, options);
}

export function formatTime(date: Date | string | number, options?: Intl.DateTimeFormatOptions, locale: Locale = getLocale()): string {
  const d = date instanceof Date ? date : new Date(date);
  return d.toLocaleTimeString(locale, options ?? { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function formatDateTime(date: Date | string | number, options?: Intl.DateTimeFormatOptions, locale: Locale = getLocale()): string {
  const d = date instanceof Date ? date : new Date(date);
  return d.toLocaleString(locale, options);
}
