// Niuma Bot service worker：接收系统推送，点击后打开对应对话。
// 不缓存页面（数据都是实时的），只负责推送。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    d = { title: 'Niuma Bot', body: e.data ? e.data.text() : '' };
  }
  const url = d.url ? `${d.url}${d.url.includes('?') ? '&' : '?'}team=${encodeURIComponent(d.teamId || '')}` : '/';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      // 页面正开着并且在前台：页面里已经有提示，不重复弹系统通知
      if (wins.some((w) => w.focused && w.visibilityState === 'visible')) return;
      return self.registration.showNotification(d.title || 'Niuma Bot', { body: d.body || '', tag: d.tag, icon: '/icon-192.png', badge: '/icon-192.png', data: { url } });
    }),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const w = wins.find((x) => new URL(x.url).origin === self.location.origin);
      if (w) return w.navigate(url).then((x) => (x || w).focus());
      return self.clients.openWindow(url);
    }),
  );
});
