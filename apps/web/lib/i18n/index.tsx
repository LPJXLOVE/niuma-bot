'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  createTranslator,
  formatDate,
  formatDateTime,
  formatTemplate,
  formatTime,
  getLocale,
  initLocale,
  normalizeLocale,
  setLocale as setStoreLocale,
  subscribeLocale,
  translate,
  type Locale,
  type MessageDict,
  type MessageEntry,
} from './core';
import { commonMessages } from './locales/common';

export {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  createTranslator,
  formatDate,
  formatDateTime,
  formatTemplate,
  formatTime,
  getLocale,
  translate,
  type Locale,
  type MessageDict,
  type MessageEntry,
};

interface I18nContextValue {
  locale: Locale;
  isEn: boolean;
  setLocale: (next: Locale) => void;
  t: (key: keyof typeof commonMessages & string, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  isEn: false,
  setLocale: (next) => setStoreLocale(next),
  t: (key, vars) => translate(commonMessages, key, vars, DEFAULT_LOCALE),
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(DEFAULT_LOCALE);

  useEffect(() => {
    const resolved = initLocale();
    setLocaleState(resolved);
    const unsub = subscribeLocale(() => setLocaleState(getLocale()));
    const onStorage = (e: StorageEvent) => {
      if (e.key === LOCALE_STORAGE_KEY) {
        const next = normalizeLocale(e.newValue);
        if (next) setStoreLocale(next, false);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      unsub();
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setLocale = useCallback((next: Locale) => {
    setStoreLocale(next, true);
  }, []);

  const value = useMemo<I18nContextValue>(() => ({
    locale,
    isEn: locale === 'en',
    setLocale,
    t: (key, vars) => translate(commonMessages, key, vars, locale),
  }), [locale, setLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function useMessages<D extends MessageDict>(dict: D) {
  const { locale } = useContext(I18nContext);
  return useCallback(
    (key: keyof D & string, vars?: Record<string, string | number>) => translate(dict, key, vars, locale),
    [dict, locale],
  );
}
