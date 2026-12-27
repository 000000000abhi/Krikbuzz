/* Krikbuzz Live service worker: offline scorecard + wicket push notifications. */
const SHELL = 'krikbuzz-shell-v2';
const DATA = 'krikbuzz-data-v1';

// Precache the page AND the hashed JS/CSS it references, so offline works after one visit.
async function precache() {
  const cache = await caches.open(SHELL);
  await cache.addAll(['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png']);
  const html = await (await cache.match('/')).text();
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  if (assets.length) await cache.addAll(assets);
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => ![SHELL, DATA].includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const isSnapshot = (url) => /^\/api\/matches\/[^/]+\/(live|scorecard|scoreboard)$/.test(url.pathname);

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    // Network first for the page, cached shell when offline.
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(SHELL).then((c) => c.put('/', copy));
          return res;
        })
        .catch(() => caches.match('/')),
    );
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    // Hashed build assets never change: cache first.
    event.respondWith(
      caches.match(request).then((hit) => hit || fetch(request).then((res) => {
        const copy = res.clone();
        caches.open(SHELL).then((c) => c.put(request, copy));
        return res;
      })),
    );
    return;
  }
  if (isSnapshot(url)) {
    // Network first; the last good scorecard is served when offline.
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(DATA).then((c) => c.put(request.url, copy));
          }
          return res;
        })
        .catch(() => caches.match(request.url).then((hit) => {
          if (!hit) return new Response(JSON.stringify({ error: 'offline' }), { status: 503, headers: { 'content-type': 'application/json' } });
          const headers = new Headers(hit.headers);
          headers.set('x-krikbuzz-offline', '1');
          return hit.blob().then((body) => new Response(body, { status: 200, headers }));
        })),
    );
  }
});

self.addEventListener('push', (event) => {
  let data = { title: 'Krikbuzz Live', body: 'Something happened in the match' };
  try { data = event.data.json(); } catch { /* keep default */ }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: data.tag,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: data.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data?.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) if ('focus' in w) return w.focus();
      return self.clients.openWindow(target);
    }),
  );
});
