'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'openbot:theme';

function normalizeTheme(value: string | null | undefined): ThemePreference {
  if (value === 'light' || value === 'dark' || value === 'system') return value;
  return 'system';
}

function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === 'light' || pref === 'dark') return pref;
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

function applyThemeToDom(resolved: ResolvedTheme) {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
}

interface ThemeContextValue {
  theme: ThemePreference;
  resolvedTheme: ResolvedTheme;
  setTheme: (next: ThemePreference) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'system',
  resolvedTheme: 'light',
  setTheme: () => {},
});

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemePreference>('system');
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>('light');

  useEffect(() => {
    let stored: ThemePreference = 'system';
    try {
      stored = normalizeTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
    } catch {}
    setThemeState(stored);
    const resolved = resolveTheme(stored);
    setResolvedTheme(resolved);
    applyThemeToDom(resolved);

    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onMediaChange = () => {
      let current: ThemePreference = 'system';
      try {
        current = normalizeTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
      } catch {}
      if (current === 'system') {
        const nextResolved = resolveTheme('system');
        setResolvedTheme(nextResolved);
        applyThemeToDom(nextResolved);
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === THEME_STORAGE_KEY) {
        const next = normalizeTheme(e.newValue);
        setThemeState(next);
        const nextResolved = resolveTheme(next);
        setResolvedTheme(nextResolved);
        applyThemeToDom(nextResolved);
      }
    };
    mql.addEventListener('change', onMediaChange);
    window.addEventListener('storage', onStorage);
    return () => {
      mql.removeEventListener('change', onMediaChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setTheme = useCallback((next: ThemePreference) => {
    setThemeState(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {}
    const nextResolved = resolveTheme(next);
    setResolvedTheme(nextResolved);
    applyThemeToDom(nextResolved);
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, resolvedTheme, setTheme }),
    [theme, resolvedTheme, setTheme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}
