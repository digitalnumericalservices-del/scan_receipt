'use strict';
/* Service Worker — يجعل التطبيق يعمل دون اتصال.
   غيّر VERSION عند تعديل أي ملف ليتحدّث الكاش عند المستخدمين. */
const VERSION = 'bpro-v3';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'receipts.js', 'pos-core.js', 'pos.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];
const RUNTIME_HOSTS = ['unpkg.com'];            // محرك ZXing الاحتياطي يُخزَّن عند أول استخدام

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === location.origin;
  if (sameOrigin && url.pathname.startsWith('/api/')) return;          // الخادم: دائماً من الشبكة
  if (!sameOrigin && !RUNTIME_HOSTS.includes(url.hostname)) return;    // Open Food Facts وغيره: يديره التطبيق بنفسه

  // stale-while-revalidate: سرعة الكاش + تحديث في الخلفية
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then((res) => {
      if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    const res = await net;
    if (res) return res;
    if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
    return Response.error();
  })());
});
