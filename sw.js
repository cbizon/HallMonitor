/* Opens the page without signal: answer from the cache, refresh it in the
   background. A new version therefore shows up on the second visit. */
const CACHE = 'hallmonitor';
const FILES = ['./', 'monty.js', 'data.js', 'manifest.webmanifest', 'icon.svg'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const update = fetch(e.request, { cache: 'no-cache' }).then(async r => { if (r.ok) await c.put(e.request, r.clone()); return r; });
    if (!hit) return update;
    e.waitUntil(update.catch(() => {}));
    return hit;
  }));
});
