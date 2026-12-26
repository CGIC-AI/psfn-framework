// @vitest-environment node

import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { relative, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { build, type InlineConfig } from 'vite';

const COMPANION_UI_ROOT = resolve(import.meta.dirname, '..');
const APP_URL = 'https://companion.test/companion-ui/';
const temporaryDirectories: string[] = [];

interface TestResponse {
  body: string | Uint8Array<ArrayBuffer>;
  headers: Headers;
  ok: boolean;
  redirected: boolean;
  url: string;
  arrayBuffer(): Promise<ArrayBuffer>;
  clone(): TestResponse;
  text(): Promise<string>;
}

interface ServiceWorkerHarnessOptions {
  cacheKeys?: string[];
  cachedResponse?: TestResponse;
  fetchResponse?: TestResponse;
  fetchError?: Error;
  /** What earlier releases have left on the device, by address. */
  keptResponses?: ReadonlyMap<string, TestResponse>;
  /** What the server holds, by address. */
  servedResponses?: ReadonlyMap<string, TestResponse>;
  windowClients?: Array<{
    focused: boolean;
    navigate: ReturnType<typeof vi.fn>;
    url: string;
    visibilityState: string;
  }>;
}

interface TestRequest {
  cache?: string;
  credentials?: string;
  headers?: Headers;
  method: string;
  mode: string;
  url: string;
}

function testResponse(
  body: TestResponse['body'],
  headers: HeadersInit = {},
  options: { redirected?: boolean; url?: string } = {},
): TestResponse {
  return {
    arrayBuffer: () => new Response(body).arrayBuffer(),
    body,
    headers: new Headers(headers),
    ok: true,
    redirected: options.redirected ?? false,
    url: options.url ?? APP_URL,
    clone: () => testResponse(body, headers, options),
    text: () => new Response(body).text(),
  };
}

function createServiceWorkerHarness(
  source: string,
  options: ServiceWorkerHarnessOptions,
): {
  cache: {
    match: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
  };
  cacheStorage: {
    delete: ReturnType<typeof vi.fn>;
  };
  clients: {
    claim: ReturnType<typeof vi.fn>;
    matchAll: ReturnType<typeof vi.fn>;
  };
  dispatchActivate(): Promise<void>;
  dispatchInstall(): Promise<void>;
  dispatchFetch(request: TestRequest): Promise<TestResponse | undefined>;
  fetch: ReturnType<typeof vi.fn>;
  /** What the worker has put into its cache, by address. */
  storedResponses(): Map<string, TestResponse>;
} {
  const listeners = new Map<string, (event: unknown) => void>();
  const cache = {
    addAll: vi.fn(async () => undefined),
    match: vi.fn(async () => options.cachedResponse),
    put: vi.fn(async (_request: Request, _response: TestResponse) => undefined),
  };
  const cacheStorage = {
    delete: vi.fn(async () => true),
    keys: vi.fn(async () => options.cacheKeys ?? []),
    match: vi.fn(async (request: Request) => options.keptResponses?.get(request.url) ?? options.cachedResponse),
    open: vi.fn(async () => cache),
  };
  const fetch = vi.fn(async (request?: Request) => {
    if (options.fetchError) throw options.fetchError;
    const served = request && options.servedResponses?.get(request.url);
    if (served) return served;
    if (!options.fetchResponse) throw new Error('Test fetch response was not configured');
    if (request instanceof Request && !options.fetchResponse.redirected) {
      const response = options.fetchResponse.clone();
      response.url = request.url;
      return response;
    }
    return options.fetchResponse;
  });
  const clients = {
    claim: vi.fn(async () => undefined),
    matchAll: vi.fn(async () => options.windowClients ?? []),
  };
  const self = {
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.set(type, listener);
    },
    clients,
    location: {
      origin: 'https://companion.test',
    },
    skipWaiting: vi.fn(async () => undefined),
  };
  runInNewContext(source, {
    Headers,
    Request,
    URL,
    btoa,
    caches: cacheStorage,
    console,
    crypto,
    fetch,
    Promise,
    self,
  });

  return {
    cache,
    cacheStorage,
    clients,
    fetch,
    storedResponses: () => new Map(cache.put.mock.calls.map(([request, response]) => [request.url, response])),
    async dispatchActivate() {
      const listener = listeners.get('activate');
      if (!listener) throw new Error('Service worker did not register an activate listener');
      const lifetimePromises: Promise<unknown>[] = [];
      let dispatching = true;
      listener({
        waitUntil(value: Promise<unknown>) {
          if (!dispatching) throw new Error('waitUntil called after event dispatch');
          lifetimePromises.push(Promise.resolve(value));
        },
      });
      dispatching = false;
      await Promise.all(lifetimePromises);
    },
    async dispatchInstall() {
      const listener = listeners.get('install');
      if (!listener) throw new Error('Service worker did not register an install listener');
      const lifetimePromises: Promise<unknown>[] = [];
      listener({
        waitUntil(value: Promise<unknown>) {
          lifetimePromises.push(Promise.resolve(value));
        },
      });
      await Promise.all(lifetimePromises);
    },
    async dispatchFetch(request) {
      const listener = listeners.get('fetch');
      if (!listener) throw new Error('Service worker did not register a fetch listener');
      let responsePromise: Promise<TestResponse> | undefined;
      const lifetimePromises: Promise<unknown>[] = [];
      let dispatching = true;
      try {
        listener({
          request: {
            cache: 'default',
            credentials: 'same-origin',
            headers: new Headers(),
            ...request,
          },
          respondWith(value: Promise<TestResponse>) {
            responsePromise = Promise.resolve(value);
          },
          waitUntil(value: Promise<unknown>) {
            if (!dispatching) throw new Error('waitUntil called after event dispatch');
            lifetimePromises.push(Promise.resolve(value));
          },
        });
      } finally {
        dispatching = false;
      }
      if (!responsePromise) return undefined;
      const response = await responsePromise;
      await Promise.all(lifetimePromises);
      return response;
    },
  };
}

interface BuiltCompanionUi {
  directory: string;
  indexHtml: string;
  manifest: string;
  serviceWorker: string;
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), 'psfn-companion-ui-build-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function buildCompanionUi(changes: InlineConfig = {}): Promise<BuiltCompanionUi> {
  const directory = await temporaryDirectory();
  await build({
    ...changes,
    root: COMPANION_UI_ROOT,
    configFile: resolve(COMPANION_UI_ROOT, 'vite.config.ts'),
    logLevel: 'silent',
    build: { emptyOutDir: true, outDir: directory },
  });
  return {
    directory,
    indexHtml: await readFile(resolve(directory, 'index.html'), 'utf8'),
    manifest: await readFile(resolve(directory, 'manifest.webmanifest'), 'utf8'),
    serviceWorker: await readFile(resolve(directory, 'sw.js'), 'utf8'),
  };
}

function cacheNameOf({ serviceWorker }: BuiltCompanionUi): string {
  const cacheName = serviceWorker.match(/const CACHE_NAME = "([^"]+)";/u)?.[1];
  if (!cacheName) throw new Error('Built service worker did not contain its cache name');
  return cacheName;
}

/** Every file of a build as its server answers for it, by address. */
async function servedResponses({ directory }: BuiltCompanionUi): Promise<Map<string, TestResponse>> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => resolve(entry.parentPath, entry.name));
  const served = new Map(await Promise.all(files.map(async (file) => {
    const url = `${APP_URL}${relative(directory, file)}`;
    return [url, testResponse(await readFile(file), {}, { url })] as const;
  })));
  return served.set(APP_URL, testResponse(await readFile(resolve(directory, 'index.html')), {}, { url: APP_URL }));
}

/** The scripts of a build, each with the sources it was made from. */
async function scriptsOf({ directory }: BuiltCompanionUi): Promise<Map<string, string[]>> {
  const assets = resolve(directory, 'assets');
  const sourceMaps = (await readdir(assets)).filter((name) => name.endsWith('.js.map'));
  return new Map(await Promise.all(sourceMaps.map(async (name) => {
    const { sources } = JSON.parse(await readFile(resolve(assets, name), 'utf8')) as { sources: string[] };
    return [name.slice(0, -'.map'.length), sources] as const;
  })));
}

let built: BuiltCompanionUi;
/** The same app with one line changed. */
let changed: BuiltCompanionUi;

beforeAll(async () => {
  [built, changed] = await Promise.all([
    buildCompanionUi(),
    buildCompanionUi({ define: { __PSFN_COMPANION_UI_SW_UPDATE_INTERVAL_MS__: '60001' } }),
  ]);
}, 60_000);

afterAll(async () => {
  await Promise.all(temporaryDirectories.map(
    (directory) => rm(directory, { force: true, recursive: true }),
  ));
});

describe('companion-ui production service worker', () => {
  it('packages nginx content only at the canonical companion-ui subpath', async () => {
    const nginxConfig = await readFile(
      resolve(COMPANION_UI_ROOT, '../docker/companion-ui/nginx.conf'),
      'utf8',
    );
    const dockerfile = await readFile(
      resolve(COMPANION_UI_ROOT, '../docker/companion-ui/Dockerfile'),
      'utf8',
    );

    expect(nginxConfig).toContain('location = /companion-ui/sw.js');
    expect(nginxConfig).toContain('location = /companion-ui/manifest.webmanifest');
    expect(nginxConfig).toContain('location /companion-ui/assets/');
    expect(nginxConfig).toContain('try_files $uri $uri/ /companion-ui/index.html;');
    expect(nginxConfig).toMatch(/location \/ \{\s+return 404;/u);
    expect(nginxConfig).not.toMatch(/location = \/(?:sw\.js|manifest\.webmanifest)/u);
    expect(dockerfile).toContain(
      'COPY --from=build /build/companion-ui/dist/ /usr/share/nginx/html/companion-ui/',
    );
    // Compressed once, when the image is built, and handed out to the browsers that take it.
    expect(dockerfile).toMatch(/RUN npm run build\n(?:#.*\n)*RUN find dist [^&]*-exec gzip /u);
    expect(nginxConfig).toContain('gzip_static on;');
    expect(nginxConfig).toContain('gzip_vary on;');
    // While two releases run side by side, a browser must not remember for a year that one of them lacks a file.
    expect(nginxConfig).toContain('"public, max-age=31536000, immutable";');
    // The files must not know their commit, or every release would be another app to the browser.
    expect(dockerfile.split(' AS runtime')[0]).not.toContain('SOURCE_REVISION');
  });

  it('builds every production URL under the canonical companion-ui subpath', async () => {
    const manifest = JSON.parse(built.manifest) as {
      icons: Array<{ src: string }>;
      scope: string;
      start_url: string;
    };

    expect(manifest.scope).toBe('/companion-ui/');
    expect(manifest.start_url).toBe('/companion-ui/');
    expect(manifest.icons.map(({ src }) => src)).toEqual([
      '/companion-ui/icon-192.png',
      '/companion-ui/icon-512.png',
      '/companion-ui/icon-maskable-512.png',
      '/companion-ui/icon.svg',
      '/companion-ui/icon-maskable.svg',
    ]);
    expect(built.indexHtml).toMatch(/href="\/companion-ui\/manifest\.webmanifest"/u);
    expect(built.indexHtml).toMatch(/href="\/companion-ui\/icon\.svg"/u);
    expect(built.indexHtml).toMatch(/(?:src|href)="\/companion-ui\/assets\//u);
    expect(built.indexHtml).not.toMatch(/(?:src|href)="\/(?!companion-ui\/)/u);
    expect(built.serviceWorker).toContain('const APP_SCOPE = "/companion-ui/";');
    expect(built.serviceWorker).not.toMatch(/"\/(?:index\.html|manifest\.webmanifest|icon(?:-maskable)?\.svg|assets\/)/u);
    const cached = testResponse('cached public icon');
    const harness = createServiceWorkerHarness(built.serviceWorker, {
      cachedResponse: cached,
      fetchError: new Error('offline'),
    });
    for (const icon of [...manifest.icons.map(({ src }) => src), '/companion-ui/apple-touch-icon.png']) {
      expect(await harness.dispatchFetch({
        method: 'GET', mode: 'same-origin', url: `https://companion.test${icon}`,
      })).toBe(cached);
    }
    expect(harness.fetch).not.toHaveBeenCalled();
  });

  it('precaches the immutable assets of its build', () => {
    expect(built.serviceWorker).not.toContain('__PSFN_COMPANION_UI_');
    expect(built.serviceWorker).not.toMatch(/\/assets\/[^"']+\.map/gu);

    const assetPaths = [...built.indexHtml.matchAll(
      /(?:src|href)="(\/companion-ui\/assets\/[^"]+)"/gu,
    )]
      .map((match) => match[1]);
    expect(assetPaths.length).toBeGreaterThan(0);
    for (const assetPath of assetPaths) {
      expect(built.serviceWorker).toContain(JSON.stringify(assetPath));
    }
  });

  it('is another worker as soon as one file of the app is another, and the same worker otherwise', async () => {
    const publicDir = await temporaryDirectory();
    await cp(resolve(COMPANION_UI_ROOT, 'public'), publicDir, { recursive: true });
    await writeFile(resolve(publicDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const [same, ...others] = await Promise.all([
      buildCompanionUi(),
      buildCompanionUi({ publicDir }),
      buildCompanionUi({
        plugins: [{ name: 'another-page', transformIndexHtml: (html) => html.replace('<title>', '<title>New ') }],
      }),
    ]);

    expect(same.serviceWorker).toBe(built.serviceWorker);
    const cacheNames = [built, changed, ...others].map(cacheNameOf);
    expect(new Set(cacheNames).size).toBe(cacheNames.length);
  }, 60_000);

  it('keeps the libraries in files that a change of the app leaves alone', async () => {
    const before = await scriptsOf(built);
    const renamed = [...await scriptsOf(changed)].filter(([name]) => !before.has(name));
    expect(renamed.length).toBeGreaterThan(0);
    expect(renamed.flatMap(([, sources]) => sources).filter((source) => source.includes('/node_modules/'))).toEqual([]);
  });

  it('opens the chat without the library that draws her', async () => {
    const scripts = await scriptsOf(built);
    const holding = (library: string): string[] => [...scripts]
      .filter(([, sources]) => sources.some((source) => source.includes(`/node_modules/${library}/`)))
      .map(([name]) => name);
    const importsOf = async (name = ''): Promise<Array<string | undefined>> => {
      const code = await readFile(resolve(built.directory, 'assets', name), 'utf8');
      return [...code.matchAll(/(?:from|import)\s*"\.\/([^"]+)"/gu)].map((match) => match[1]);
    };
    const firstScript = built.indexHtml.match(/<script[^>]* src="\/companion-ui\/assets\/([^"]+)"/u)?.[1];
    const [libraries, ...others] = holding('react-dom');

    expect(others).toEqual([]);
    expect(await importsOf(firstScript)).toEqual([libraries]);
    expect(await importsOf(libraries)).toEqual([]);
    expect(holding('three')).toHaveLength(1);
    expect([firstScript, libraries]).not.toContain(holding('three')[0]);
  });

  it('asks for no script ahead of time', () => {
    // WebKit gives a script that was missing for a preload no second chance until the app is closed.
    expect(built.indexHtml).not.toContain('modulepreload');
  });

  it('takes over from an earlier release what has not changed, and asks only for the rest', async () => {
    const served = await servedResponses(built);
    const firstVisit = createServiceWorkerHarness(built.serviceWorker, { servedResponses: served });
    await firstVisit.dispatchInstall();
    const appShell = firstVisit.storedResponses();
    expect(firstVisit.fetch).toHaveBeenCalledTimes(appShell.size);

    const kept = new Map(appShell);
    const newScript = [...appShell.keys()].find((url) => url.endsWith('.js')) ?? '';
    kept.delete(newScript);
    const newPage = `${APP_URL}index.html`;
    kept.set(newPage, testResponse('the page of an earlier release', {}, { url: newPage }));
    const newIcon = `${APP_URL}icon-192.png`;
    kept.set(newIcon, testResponse('the icon of an earlier release', {}, { url: newIcon }));
    const personal = `${APP_URL}icon-512.png`;
    kept.set(personal, testResponse(served.get(personal)?.body ?? '', { Vary: 'Cookie' }, { url: personal }));
    const update = createServiceWorkerHarness(built.serviceWorker, {
      keptResponses: kept,
      servedResponses: served,
    });
    await update.dispatchInstall();

    const requests = update.fetch.mock.calls.map(([request]) => request as Request);
    const loaded = [newScript, newPage, newIcon, personal];
    expect(requests.map(({ url }) => url).sort()).toEqual([...loaded].sort());
    // Past the browser's own cache, everything that the page has just loaded would come a second time.
    expect(new Set(requests.map(({ cache }) => cache))).toEqual(new Set(['no-cache']));
    expect(update.storedResponses().size).toBe(appShell.size);
    for (const [url, response] of update.storedResponses()) {
      expect(response === (loaded.includes(url) ? served : kept).get(url), url).toBe(true);
    }
  });

  it('waits with an update whose page still comes from the release before it', async () => {
    const served = await servedResponses(changed);
    for (const url of [APP_URL, `${APP_URL}index.html`]) {
      const bothPods = new Map(served).set(url, testResponse(built.indexHtml, {}, { url }));
      const harness = createServiceWorkerHarness(changed.serviceWorker, { servedResponses: bothPods });

      await expect(harness.dispatchInstall()).rejects.toThrow('a page of another release');
      expect(harness.cache.put).not.toHaveBeenCalled();
    }
  });

  it('uses the network for navigations even when an older shell is cached', async () => {
    const { serviceWorker } = built;
    const cached = testResponse('cached build A shell');
    const current = testResponse('network build B shell');
    const harness = createServiceWorkerHarness(serviceWorker, {
      cachedResponse: cached,
      fetchResponse: current,
    });

    const response = await harness.dispatchFetch({
      method: 'GET',
      mode: 'navigate',
      url: 'https://companion.test/companion-ui/',
    });

    expect(response).toBe(current);
    expect(harness.fetch).toHaveBeenCalledOnce();
  });

  it('activates a generated update without deleting unrelated caches or navigating open clients', async () => {
    const { serviceWorker } = built;
    const navigate = vi.fn(async () => undefined);
    const harness = createServiceWorkerHarness(serviceWorker, {
      cacheKeys: [
        cacheNameOf(built),
        'psfn-companion-ui-previous-build',
        'psfn-satellite-mobile-chat-app-v1',
        'unrelated-origin-cache',
      ],
      windowClients: [{
        focused: true,
        navigate,
        url: 'https://companion.test/companion-ui/',
        visibilityState: 'visible',
      }],
    });

    await harness.dispatchActivate();

    expect(harness.cacheStorage.delete.mock.calls.map(([cacheName]) => cacheName).sort()).toEqual([
      'psfn-companion-ui-previous-build',
      'psfn-satellite-mobile-chat-app-v1',
    ]);
    expect(harness.clients.claim).toHaveBeenCalledOnce();
    expect(harness.clients.matchAll).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('schedules a focused legacy-client recovery without awaiting navigation during activation', async () => {
    const { serviceWorker } = built;
    const navigate = vi.fn(() => new Promise<never>(() => {}));
    const harness = createServiceWorkerHarness(serviceWorker, {
      cacheKeys: [cacheNameOf(built), 'psfn-satellite-mobile-chat-app-v1'],
      windowClients: [{
        focused: true,
        navigate,
        url: 'https://companion.test/companion-ui/',
        visibilityState: 'visible',
      }],
    });

    await harness.dispatchActivate();

    expect(harness.clients.claim).toHaveBeenCalledOnce();
    expect(harness.clients.matchAll).toHaveBeenCalledWith({
      includeUncontrolled: true,
      type: 'window',
    });
    expect(navigate).toHaveBeenCalledWith('https://companion.test/companion-ui/');
  });

  it('falls back to the current cached shell when a navigation is offline', async () => {
    const { serviceWorker } = built;
    const cached = testResponse('current cached shell');
    const harness = createServiceWorkerHarness(serviceWorker, {
      cachedResponse: cached,
      fetchError: new Error('offline'),
    });

    const response = await harness.dispatchFetch({
      method: 'GET',
      mode: 'navigate',
      url: 'https://companion.test/companion-ui/',
    });

    expect(response).toBe(cached);
  });

  it('serves hashed immutable assets cache-first', async () => {
    const { indexHtml, serviceWorker } = built;
    const assetPath = indexHtml.match(/(?:src|href)="(\/companion-ui\/assets\/[^"]+)"/u)?.[1];
    if (!assetPath) throw new Error('Built index did not reference a hashed asset');
    const cached = testResponse('cached immutable asset');
    const harness = createServiceWorkerHarness(serviceWorker, {
      cachedResponse: cached,
      fetchResponse: testResponse('network immutable asset'),
    });

    const response = await harness.dispatchFetch({
      method: 'GET',
      mode: 'same-origin',
      url: `https://companion.test${assetPath}`,
    });

    expect(response).toBe(cached);
    expect(harness.fetch).not.toHaveBeenCalled();
  });

  it('answers also for the hashed files of a room, which it leaves to the cache of the browser', async () => {
    const shapes = testResponse('the shapes of a room');
    const harness = createServiceWorkerHarness(built.serviceWorker, { fetchResponse: shapes });

    expect(await harness.dispatchFetch({
      method: 'GET',
      mode: 'cors',
      url: `${APP_URL}assets/apartment-AbCd1234.glb`,
    })).toBe(shapes);
    expect(harness.fetch).toHaveBeenCalledOnce();
    expect(harness.cache.put).not.toHaveBeenCalled();
  });

  it('leaves unversioned non-shell resources to the browser network', async () => {
    const { serviceWorker } = built;
    const harness = createServiceWorkerHarness(serviceWorker, {
      cachedResponse: testResponse('stale unversioned response'),
      fetchResponse: testResponse('current unversioned response'),
    });

    const response = await harness.dispatchFetch({
      method: 'GET',
      mode: 'same-origin',
      url: 'https://companion.test/runtime-config.json',
    });

    expect(response).toBeUndefined();
    expect(harness.fetch).not.toHaveBeenCalled();
  });

  it('documents the legacy root worker interception regression', async () => {
    const legacyWorker = await readFile(
      resolve(COMPANION_UI_ROOT, 'e2e/fixtures/legacy-sw.js'),
      'utf8',
    );
    const harness = createServiceWorkerHarness(legacyWorker, {
      fetchResponse: testResponse('legacy network response'),
    });

    for (const url of [
      'https://companion.test/fleet',
      'https://companion.test/garden',
      'https://companion.test/oauth/callback?code=secret-code&state=secret-state',
    ]) {
      expect(await harness.dispatchFetch({ method: 'GET', mode: 'navigate', url }))
        .toBeDefined();
    }
  });

  it('does not intercept requests outside the safe unauthenticated shell and static allowlist', async () => {
    const { serviceWorker } = built;
    const harness = createServiceWorkerHarness(serviceWorker, {
      cachedResponse: testResponse('cached response'),
      fetchResponse: testResponse('network response'),
    });
    const requests: TestRequest[] = [
      { method: 'GET', mode: 'navigate', url: 'https://companion.test/fleet' },
      { method: 'GET', mode: 'navigate', url: 'https://companion.test/garden' },
      {
        method: 'GET',
        mode: 'navigate',
        url: 'https://companion.test/oauth/callback?code=secret-code&state=secret-state',
      },
      {
        method: 'GET',
        mode: 'navigate',
        url: 'https://companion.test/companion-ui/?code=secret-code&state=secret-state',
      },
      { method: 'GET', mode: 'navigate', url: 'https://companion.test/companion-ui/auth' },
      {
        method: 'GET',
        mode: 'navigate',
        url: 'https://companion.test/companion-ui/oauth/callback',
      },
      {
        cache: 'no-store',
        method: 'GET',
        mode: 'navigate',
        url: 'https://companion.test/companion-ui/',
      },
      {
        credentials: 'include',
        method: 'GET',
        mode: 'same-origin',
        url: 'https://companion.test/companion-ui/icon.svg',
      },
      {
        headers: new Headers({ Authorization: 'Bearer secret' }),
        method: 'GET',
        mode: 'same-origin',
        url: 'https://companion.test/companion-ui/icon.svg',
      },
      {
        headers: new Headers({ Cookie: 'fleet_session=secret' }),
        method: 'GET',
        mode: 'same-origin',
        url: 'https://companion.test/companion-ui/icon.svg',
      },
      {
        headers: new Headers({ Upgrade: 'websocket' }),
        method: 'GET',
        mode: 'websocket',
        url: 'https://companion.test/companion-ui/',
      },
      // A companion's own body belongs to the signed-in person, however it is asked for.
      ...['manifest.json', `files/${'a'.repeat(64)}`].map(name => ({
        method: 'GET',
        mode: 'same-origin',
        url: `https://companion.test/companion-ui/companions/11111111-1111-4111-8111-111111111111/avatar/${name}`,
      })),
    ];

    for (const request of requests) {
      expect(await harness.dispatchFetch(request)).toBeUndefined();
    }
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.cache.put).not.toHaveBeenCalled();
  });

  it('never persists runtime navigation responses with private cache or cookie policy', async () => {
    const { serviceWorker } = built;
    for (const headers of [
      new Headers({ 'Cache-Control': 'no-store' }),
      new Headers({ 'Cache-Control': 'private, max-age=60' }),
      new Headers({ Vary: 'Cookie' }),
      new Headers({ 'Set-Cookie': 'fleet_session=secret; HttpOnly; Secure' }),
    ]) {
      const network = testResponse('private response', headers);
      const harness = createServiceWorkerHarness(serviceWorker, { fetchResponse: network });

      expect(await harness.dispatchFetch({
        method: 'GET',
        mode: 'navigate',
        url: 'https://companion.test/companion-ui/',
      })).toBe(network);
      expect(harness.cache.put).not.toHaveBeenCalled();
    }
  });

  it('fails installation before caching a private or cookie-varying static response', async () => {
    const { serviceWorker } = built;
    for (const headers of [
      new Headers({ 'Cache-Control': 'no-store' }),
      new Headers({ 'Cache-Control': 'private, max-age=60' }),
      new Headers({ Vary: 'Cookie' }),
      new Headers({ 'Set-Cookie': 'fleet_session=secret; HttpOnly; Secure' }),
    ]) {
      const harness = createServiceWorkerHarness(serviceWorker, {
        fetchResponse: testResponse('private static response', headers),
      });

      await expect(harness.dispatchInstall()).rejects.toThrow(
        'Refusing to precache non-public companion-ui asset',
      );
      expect(harness.cache.put).not.toHaveBeenCalled();
      expect(harness.fetch.mock.calls.every(([request]) => (
        request instanceof Request && request.credentials === 'same-origin'
      ))).toBe(true);
    }
  });

  it('fails installation before caching a redirect or callback response', async () => {
    const { serviceWorker } = built;
    const callbackResponse = testResponse('callback response', {}, {
      redirected: true,
      url: 'https://companion.test/oauth/callback?code=secret-code&state=secret-state',
    });
    const harness = createServiceWorkerHarness(serviceWorker, {
      fetchResponse: callbackResponse,
    });

    await expect(harness.dispatchInstall()).rejects.toThrow(
      'Refusing to precache non-public companion-ui asset',
    );
    expect(harness.cache.put).not.toHaveBeenCalled();
    expect(JSON.stringify(harness.cache.put.mock.calls)).not.toMatch(/secret-code|secret-state/u);
  });
});
