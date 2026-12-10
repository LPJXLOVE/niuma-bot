'use client';
import { SUPPORTED_LOCALES, useI18n } from '@/lib/i18n';

export function LanguageSwitcher({ variant = 'compact' }: { variant?: 'compact' | 'menu' | 'card' }) {
  const { locale, setLocale, t } = useI18n();

  if (variant === 'card') {
    return (
      <div className="card flex flex-col justify-between gap-3 p-4 sm:p-5">
        <div>
          <div className="text-sm font-semibold text-fg">{t('language')}</div>
          <div className="mt-0.5 text-xs text-muted">{t('languageDesc')}</div>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {SUPPORTED_LOCALES.map((item) => {
            const active = locale === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setLocale(item.id)}
                aria-pressed={active}
                className={`rounded-xl border px-3 py-2 text-xs font-medium transition ${
                  active
                    ? 'border-accent bg-accent/10 text-accent'
                    : 'border-line text-fg hover:bg-hover'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  if (variant === 'menu') {
    return (
      <div className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-sm">
        <span className="text-muted">{t('language')}</span>
        <div className="flex items-center rounded-lg border border-line bg-bg p-0.5 text-xs">
          {SUPPORTED_LOCALES.map((item) => {
            const active = locale === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setLocale(item.id)}
                aria-pressed={active}
                className={`rounded-md px-2 py-0.5 font-medium transition ${
                  active ? 'bg-accent text-white' : 'text-muted hover:text-fg'
                }`}
              >
                {item.shortLabel}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  // compact (e.g. Login page top-right)
  return (
    <div className="inline-flex items-center rounded-full border border-line bg-panel p-0.5 text-xs shadow-soft">
      {SUPPORTED_LOCALES.map((item) => {
        const active = locale === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => setLocale(item.id)}
            aria-pressed={active}
            className={`rounded-full px-2.5 py-1 font-medium transition ${
              active ? 'bg-accent text-white' : 'text-muted hover:text-fg'
            }`}
          >
            {item.shortLabel}
          </button>
        );
      })}
    </div>
  );
}
