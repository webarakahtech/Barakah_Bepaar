const CACHE_NAME = 'barakah-bepaar-shell-v4';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(['/', '/index.html', '/site.webmanifest']).catch(() => {});
      try {
        const res = await fetch('/index.html', { cache: 'no-store' });
        const html = await res.text();
        const matches = html.match(/\/assets\/[a-zA-Z0-9._-]+\.(js|css|webp|png|jpg)/g) || [];
        const unique = Array.from(new Set(matches));
        if (unique.length > 0) {
          await cache.addAll(unique).catch(() => {});
        }
      } catch {
        // Offline install fallback
      }
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Never intercept PHP API endpoints or large desktop installer binaries
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/downloads/') ||
    url.pathname.endsWith('.exe') ||
    url.pathname.endsWith('.blockmap')
  ) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // Network-first for HTML & JS/CSS so Hostinger updates apply immediately, with offline cache fallback
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('/index.html')))
  );
});
