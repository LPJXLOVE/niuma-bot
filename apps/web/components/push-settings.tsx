'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useMessages } from '@/lib/i18n';
import { shellMessages } from '@/lib/i18n/locales/shell';
import { currentSubscription, disablePush, enablePush, pushSupported } from '@/lib/push';

/** 账号设置：在这个设备上开启系统通知 */
export function PushSettings() {
  const t = useMessages(shellMessages);
  const [on, setOn] = useState<boolean | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const supported = pushSupported();

  useEffect(() => {
    if (!supported) return setOn(false);
    currentSubscription().then((s) => setOn(!!s && Notification.permission === 'granted')).catch(() => setOn(false));
  }, [supported]);

  const toggle = async () => {
    setBusy(true);
    setMsg(null);
    try {
      if (on) {
        await disablePush();
        setOn(false);
      } else {
        await enablePush();
        setOn(true);
        const r = await api<{ sent: number; failed: string[] }>('/api/push/test', { method: 'POST' });
        setMsg(r.sent ? t('push.testSent') : t('push.testFailed', { reason: r.failed[0] ?? t('push.unknownReason') }));
      }
    } catch (e: any) {
      setMsg(`❌ ${e.message}`);
    }
    setBusy(false);
  };

  return (
    <div className="card space-y-2 p-4">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-medium">{t('push.title')}</div>
          <p className="text-xs text-muted">{t('push.desc')}</p>
        </div>
        {on !== null && (
          <button className={on ? 'btn' : 'btn-primary'} onClick={toggle} disabled={busy || !supported}>{on ? t('push.turnOff') : t('push.turnOn')}</button>
        )}
      </div>
      {!supported && <p className="text-xs text-muted">{t('push.unsupported')}</p>}
      {msg && <p className="text-xs">{msg}</p>}
    </div>
  );
}
