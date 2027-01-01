/*
 * Keeps the app itself for the time without a network: its pages, scripts and the sample, all of one version.
 * `offline.ts` puts in which files these are. Worlds and imported files never come through here; the page keeps them
 * in its own storage.
 */
const PREFIX = 'psfn-embodiment-';
const CACHE = PREFIX + '__VERSION__';
const FILES = new Set(__FILES__.map(file => new URL(file, self.registration.scope).href));
const PAGE = self.registration.scope;

// All or nothing. The new version then waits until no page uses the one before, so nobody ever gets files of both.
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll([...FILES].map(file => new Request(file, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
    // The page that was there first works without a network from now on too.
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  const address = origin + pathname;
  const file = address === `${PAGE}index.html` ? PAGE : address;
  if (request.method !== 'GET' || !FILES.has(file)) return;
  event.respondWith(caches.open(CACHE).then(async cache => await cache.match(file) ?? fetch(request)));
});
