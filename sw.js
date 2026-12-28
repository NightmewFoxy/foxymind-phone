// FoxyMind Phone service worker: keeps the app shell for offline starts, shows push notifications,
// and opens the right session when one is tapped. The Mac's API (another origin) is never touched.
const VERSION = 'fm-phone-v79';
const SHELL = [
  './',
  './index.html',
  './app.css?v=79',
  './answerlist.js?v=79',
  './app.js?v=79',
  './used.js?v=79',
  './steps.js?v=79',
  './md.js?v=79',
  './puzzle-predict.js?v=79',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png',
  './badge-72.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    try {
      // The page and its files must all be in (and the page must be this version's: GitHub can hand out the last one for a
      // minute), else this copy is thrown away, the old one keeps working and the browser tries again.
      await Promise.all(SHELL.map(async (u) => {
        const res = await fetch(new Request(u, { cache: 'reload' }));
        if (!res.ok) { if (/\.(png|webmanifest)$/.test(u)) return; throw new Error(`${u} ${res.status}`); }
        if (/^\.\/(index\.html)?$/.test(u) && !(await res.clone().text()).includes(`app.js?v=${VERSION.replace('fm-phone-v', '')}"`)) throw new Error('an older page');
        await cache.put(u, res);
      }));
    } catch (e) { await caches.delete(VERSION); throw e; }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('fm-phone-') && k !== VERSION).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// The phone's own copy first (owner 24 Dec 2026: "it took 10 seconds to load": every open waited for GitHub on a black
// screen). A new version comes in as a new sw.js, in the background; app.js checkVersion() then shows it.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // the Mac's API, ntfy: straight to the network
  if (url.pathname.includes('/phone/api/')) return; // (the dev mock serves both from one origin)
  const rel = url.href.startsWith(self.registration.scope) ? url.pathname.slice(new URL(self.registration.scope).pathname.length) : null;
  if (rel === null || rel === 'version.json' || rel.startsWith('mum/')) return; // (always the newest; mum/ is its own page)
  const page = req.mode === 'navigate' && (rel === '' || rel === 'index.html');
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const hit = await cache.match(page ? './index.html' : req);
    if (hit) return hit;
    try {
      return await fetch(req, { cache: 'no-cache' });
    } catch (e) {
      const old = await cache.match(req, { ignoreSearch: true });
      if (old) return old;
      throw e;
    }
  })());
});

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { body: event.data ? event.data.text() : '' }; }
  const title = d.title || 'FoxyMind';
  const tag = d.tag || (d.sessionId ? `s:${d.sessionId}` : 'foxymind');
  event.waitUntil(self.registration.showNotification(title, {
    body: d.body || 'A session is waiting for you',
    tag,
    renotify: true,
    icon: './icon-192.png',
    badge: './badge-72.png',
    timestamp: Date.now(),
    data: { sessionId: d.sessionId || null, color: d.color || null, captcha: d.captcha || null },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const nd = event.notification.data || {};
  const id = nd.sessionId;
  const cv = nd.captcha && /^cv_[0-9a-f]{10}$/.test(nd.captcha.id || '') ? nd.captcha : null; // (a robot check: straight to its solve screen)
  const hash = cv ? `#/cv/${encodeURIComponent(cv.machine || 'mac')}/${cv.id}` : null;
  const target = new URL(hash ? `./${hash}` : id ? `./#/s/${encodeURIComponent(id)}` : './#/', self.registration.scope).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of wins) {
      if (!c.url.startsWith(self.registration.scope)) continue;
      try { await c.focus(); } catch (e) { /* not allowed: fine */ }
      c.postMessage({ type: 'open', sessionId: id || null, hash });
      return;
    }
    await self.clients.openWindow(target);
  })());
});
