/* Tide 的 Service Worker：外壳预缓存 + 运行时缓存，断网时仍能打开界面 */
const VERSION = 'tide-v0.1.0-beta';
const SHELL = [
  '/',
  '/css/app.css?v=0.1.0-beta',
  '/favicon.svg',
  '/icons/harbor.svg',
  '/js/app.js?v=0.1.0-beta',
  '/js/drafts.js',
  '/js/thread-drafts.js',
  '/js/media.js',
  '/js/history.js',
  '/js/search.js',
  '/js/uploader.js',
  '/js/sfu.js',
  '/js/call-quality.js',
  '/js/api.js',
  '/js/ws.js',
  '/js/util.js',
  '/js/markdown.js',
  '/js/call.js',
  '/js/crypto.js',
  '/js/push.js',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      .then((cache) => cache.addAll(SHELL).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 接口和 WebSocket 永远走网络
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws' || url.pathname.startsWith('/internal/')) return;

  // 导航请求：优先网络，断网回退到缓存的外壳
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match('/').then((r) => r || new Response('离线中，请恢复网络后重试', {
        status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })))
    );
    return;
  }

  // 静态资源：先用缓存，再后台更新
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req).then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'skip-waiting') self.skipWaiting();
});

/* ------------------------------- Web Push ------------------------------- */
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : '' }; }
  event.waitUntil((async () => {
    // 页面正开着且处于聚焦状态时不重复弹系统通知，交给站内提示
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (clients.some((c) => c.focused && c.visibilityState === 'visible') && data.kind !== 'test') return;
    await self.registration.showNotification(data.title || 'Tide', {
      body: data.body || '有新消息',
      tag: data.tag || 'tide',
      renotify: true,
      badge: '/icons/icon-192.png',
      icon: '/icons/icon-192.png',
      data: { url: data.url || '/', roomId: data.roomId || null, messageId: data.messageId || null },
      timestamp: data.at || Date.now(),
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      await client.focus().catch(() => {});
      if ('navigate' in client) await client.navigate(target).catch(() => {});
      return;
    }
    await self.clients.openWindow(target);
  })());
});
