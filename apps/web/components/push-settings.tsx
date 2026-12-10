'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { currentSubscription, disablePush, enablePush, pushSupported } from '@/lib/push';
import { getDesktopBridge, isDesktopNotifyEnabled, setDesktopNotifyEnabled } from '@/lib/desktop';
import { BellIcon } from '@/components/icons';

/** 账号设置：在桌面端控制原生系统通知，在浏览器端控制 Web Push 推送 */
export function PushSettings({ variant = 'card' }: { variant?: 'card' | 'row' }) {
  const t = useMessages(shellMessages);
  const desktop = getDesktopBridge();
  const [on, setOn] = useState<boolean | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const supported = desktop ? true : pushSupported();

  useEffect(() => {
    if (desktop) {
      setOn(isDesktopNotifyEnabled());
      return;
    }
    if (!supported) return setOn(false);
    currentSubscription().then((s) => setOn(!!s && Notification.permission === 'granted')).catch(() => setOn(false));
  }, [desktop, supported]);

  const sendDesktopTest = () => {
    if (!desktop) return;
    desktop.notify({
      title: t('push.desktopTestTitle'),
      body: t('push.desktopTestBody'),
    });
    setMsg({ ok: true, text: t('push.desktopTestSent') });
  };

  const toggle = async () => {
    setBusy(true);
    setMsg(null);
    try {
      if (desktop) {
        const next = !on;
        setDesktopNotifyEnabled(next);
        setOn(next);
        if (next) sendDesktopTest();
        setBusy(false);
        return;
      }
      if (on) {
        await disablePush();
        setOn(false);
      } else {
        await enablePush();
        setOn(true);
        const r = await api<{ sent: number; failed: string[] }>('/api/push/test', { method: 'POST' });
        setMsg(
          r.sent
            ? { ok: true, text: t('push.testSent') }
            : { ok: false, text: t('push.testFailed', { reason: r.failed[0] ?? t('push.unknownReason') }) },
        );
      }
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message ?? t('push.unknownReason') });
    }
    setBusy(false);
  };

  const controls = on !== null && (
    <div className="flex shrink-0 items-center gap-2">
      {desktop && on && (
        <button type="button" className="btn h-8 px-2.5 text-xs" onClick={sendDesktopTest}>
          {t('push.testBtn')}
        </button>
      )}
      <button
        type="button"
        className={`${on ? 'btn' : 'btn-primary'} h-8 shrink-0 px-3 text-xs`}
        onClick={toggle}
        disabled={busy || !supported}
      >
        {on ? t('push.turnOff') : t('push.turnOn')}
      </button>
    </div>
  );

  if (variant === 'row') {
    return (
      <div className="space-y-2.5 px-4 py-3.5 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-fg">{t('push.title')}</span>
              {on !== null && (
                <span className="inline-flex items-center gap-1 rounded-full border border-line bg-sidebar px-2 py-0.5 text-[11px] text-muted">
                  <span className={`size-1.5 rounded-full ${on ? 'bg-ok' : 'bg-muted/50'}`} />
                  {on ? t('push.statusOn') : t('push.statusOff')}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted">{t('push.desc')}</p>
          </div>
          {controls}
        </div>
        {!supported && <p className="rounded-lg bg-sidebar px-3 py-2 text-xs text-muted">{t('push.unsupported')}</p>}
        {msg && (
          <p className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-ok/10 text-ok' : 'bg-err/10 text-err'}`}>
            {msg.text}
          </p>
        )}
      </div>
    );
  }

  return (
    <section className="card space-y-3 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
            <BellIcon className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-fg">{t('push.title')}</h2>
              {on !== null && (
                <span className="inline-flex items-center gap-1 rounded-full border border-line bg-sidebar px-2 py-0.5 text-[11px] text-muted">
                  <span className={`size-1.5 rounded-full ${on ? 'bg-ok' : 'bg-muted/50'}`} />
                  {on ? t('push.statusOn') : t('push.statusOff')}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">{t('push.desc')}</p>
          </div>
        </div>
        {controls}
      </div>
      {!supported && <p className="rounded-xl border border-line bg-sidebar px-3 py-2 text-xs text-muted">{t('push.unsupported')}</p>}
      {msg && (
        <p className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-ok/10 text-ok' : 'bg-err/10 text-err'}`}>
          {msg.text}
        </p>
      )}
    </section>
  );
}
