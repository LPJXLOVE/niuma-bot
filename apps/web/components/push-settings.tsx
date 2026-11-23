'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { currentSubscription, disablePush, enablePush, pushSupported } from '@/lib/push';

/** 账号设置：在这个设备上开启系统通知 */
export function PushSettings() {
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
        setMsg(r.sent ? '✅ 已开启，发了一条测试通知（页面在前台时不弹出，切到别的窗口再试）' : `❌ 推送失败：${r.failed[0] ?? '未知原因'}`);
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
          <div className="font-medium">🔔 系统通知</div>
          <p className="text-xs text-muted">关掉网页后，Bot 完成任务、失败或需要你确认时，也会在这台设备上弹出通知。每台设备分别开启。</p>
        </div>
        {on !== null && (
          <button className={on ? 'btn' : 'btn-primary'} onClick={toggle} disabled={busy || !supported}>{on ? '关闭' : '开启'}</button>
        )}
      </div>
      {!supported && <p className="text-xs text-muted">这个浏览器不支持系统通知。iPhone / iPad 请先在 Safari 里「分享 → 添加到主屏幕」，再从主屏幕打开 Niuma Bot 开启。</p>}
      {msg && <p className="text-xs">{msg}</p>}
    </div>
  );
}
