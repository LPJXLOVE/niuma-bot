'use client';
import { useI18n } from '@/lib/i18n';
import { useTheme, type ThemePreference } from '@/lib/theme';

const OPTIONS: { id: ThemePreference; labelKey: 'theme.system' | 'theme.light' | 'theme.dark'; shortKey: 'theme.systemShort' | 'theme.light' | 'theme.dark' }[] = [
  { id: 'system', labelKey: 'theme.system', shortKey: 'theme.systemShort' },
  { id: 'light', labelKey: 'theme.light', shortKey: 'theme.light' },
  { id: 'dark', labelKey: 'theme.dark', shortKey: 'theme.dark' },
];

export function ThemeSwitcher({ variant = 'card' }: { variant?: 'card' | 'menu' }) {
  const { t } = useI18n();
  const { theme, setTheme } = useTheme();

  if (variant === 'menu') {
    return (
      <div className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-sm">
        <span className="text-muted">{t('theme')}</span>
        <div className="flex items-center rounded-lg border border-line bg-bg p-0.5 text-xs">
          {OPTIONS.map((item) => {
            const active = theme === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTheme(item.id)}
                aria-pressed={active}
                className={`rounded-md px-2 py-0.5 font-medium transition ${
                  active ? 'bg-accent text-white' : 'text-muted hover:text-fg'
                }`}
              >
                {t(item.shortKey)}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="card flex flex-col justify-between gap-3 p-4 sm:p-5">
      <div>
        <div className="text-sm font-semibold text-fg">{t('theme')}</div>
        <div className="mt-0.5 text-xs text-muted">{t('themeDesc')}</div>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {OPTIONS.map((item) => {
          const active = theme === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTheme(item.id)}
              aria-pressed={active}
              className={`rounded-xl border px-2.5 py-2 text-xs font-medium transition ${
                active
                  ? 'border-accent bg-accent/10 text-accent'
                  : 'border-line text-fg hover:bg-hover'
              }`}
            >
              {t(item.labelKey)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
