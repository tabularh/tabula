// Tabula's service worker: lets the dashboard be installed as an app. It always goes to the network,
// so nothing stale is ever shown; the app shell is kept only as a fallback for when you're offline.
const SHELL = 'tabula-shell-v1';
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(SHELL).then((c) => c.addAll(['/app', '/fonts/funnel-display.woff2', '/fonts/funnel-sans.woff2']).catch(() => {}))); });
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin || e.request.url.includes('/api/')) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request).then((r) => r || caches.match('/app'))));
});
