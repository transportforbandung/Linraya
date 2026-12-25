// Service Worker: caches the app shell and the current data version so
// Linraya works offline once loaded. tools/build-site.mjs fills in the
// version and the shell file list below.

const APP_VERSION = '__APP_VERSION__';
const SHELL = __SHELL_FILES__;
const SHELL_CACHE = `linraya-shell-${APP_VERSION}`;
const DATA_CACHE = 'linraya-data';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL_CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('linraya-shell-') && k !== SHELL_CACHE) await caches.delete(k);
    // Keep only the data version the manifest names.
    try {
      const m = await (await fetch('data/manifest.json', { cache: 'no-cache' })).json();
      const c = await caches.open(DATA_CACHE);
      for (const req of await c.keys()) if (req.url.includes('/data/') && !req.url.includes(m.version) && !req.url.endsWith('manifest.json')) await c.delete(req);
    } catch { /* offline */ }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Manifest: network first so new data is found; cached copy when offline.
  if (url.pathname.endsWith('/data/manifest.json')) {
    e.respondWith(fetch(e.request).then(res => { const copy = res.clone(); caches.open(DATA_CACHE).then(c => c.put(e.request, copy)); return res; })
      .catch(() => caches.match(e.request)));
    return;
  }
  // Versioned data: immutable, cache first.
  if (url.pathname.includes('/data/')) {
    e.respondWith(caches.match(e.request).then(hit => hit ?? fetch(e.request).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(DATA_CACHE).then(c => c.put(e.request, copy)); }
      return res;
    })));
    return;
  }
  // App shell: cache first, network fallback; navigation falls back to index.html.
  e.respondWith(caches.match(e.request, { ignoreSearch: e.request.mode === 'navigate' }).then(hit => hit ?? fetch(e.request).catch(() => e.request.mode === 'navigate' ? caches.match('./') : undefined)));
});
