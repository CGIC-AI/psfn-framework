/*
 * Keeps the app itself for the time without a network: its pages, scripts and the sample, all of one version.
 * `offline.ts` puts in which files these are. Worlds and imported files never come through here; the page keeps them
 * in its own storage.
 */
const PREFIX = 'psfn-embodiment-';
const CACHE = PREFIX + '__VERSION__';
const FILES = new Set(__FILES__.map(file => new URL(file, self.registration.scope).href));
const PAGE = self.registration.scope;

/** So often a file is asked for again, and so long the worker waits before that, in milliseconds. */
const AGAIN = [1000, 4000, 10_000];
const LONGEST = 60_000;
const AT_ONCE = 6;

const pause = milliseconds => new Promise((done) => { setTimeout(done, milliseconds); });

/** Files below `assets` carry a sum of their contents in their name, so one from an earlier attempt or version is the same. */
async function known(file) {
  if (!new URL(file).pathname.includes('/assets/')) return undefined;
  for (const name of await caches.keys()) {
    const found = name.startsWith(PREFIX) ? await (await caches.open(name)).match(file) : undefined;
    if (found) return found;
  }
  return undefined;
}

async function keep(cache, file) {
  const before = await known(file);
  if (before) { await cache.put(file, before); return; }
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(new Request(file, { cache: 'reload' }), { signal: AbortSignal.timeout(LONGEST) });
      if (!response.ok) throw new Error(`${file} came with ${response.status}.`);
      await cache.put(file, response);
      return;
    } catch (error) {
      if (attempt === AGAIN.length) throw error;
      await pause(AGAIN[attempt]);
    }
  }
}

// All or nothing. The new version then waits until no page uses the one before, so nobody ever gets files of both. What is
// there already stays for the next attempt, which the page begins when this one has failed.
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const left = [...FILES];
    await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let file = left.shift(); file; file = left.shift()) await keep(cache, file); }));
  })());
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
