// @vitest-environment node

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';

const COMPANION_UI_ROOT = resolve(import.meta.dirname, '..');
const temporaryDirectories: string[] = [];

interface TestResponse {
  headers: Headers;
  label: string;
  ok: boolean;
  redirected: boolean;
  url: string;
  clone(): TestResponse;
}

interface ServiceWorkerHarnessOptions {
  cacheKeys?: string[];
  cachedResponse?: TestResponse;
  fetchResponse?: TestResponse;
  fetchError?: Error;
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
  label: string,
  headers: HeadersInit = {},
  options: { redirected?: boolean; url?: string } = {},
): TestResponse {
  return {
    headers: new Headers(headers),
    label,
    ok: true,
    redirected: options.redirected ?? false,
    url: options.url ?? 'https://companion.test/companion-ui/',
    clone: () => testResponse(label, headers, options),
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
} {
  const listeners = new Map<string, (event: unknown) => void>();
  const cache = {
    addAll: vi.fn(async () => undefined),
    match: vi.fn(async () => options.cachedResponse),
    put: vi.fn(async () => undefined),
  };
  const cacheStorage = {
    delete: vi.fn(async () => true),
    keys: vi.fn(async () => options.cacheKeys ?? []),
    match: vi.fn(async () => options.cachedResponse),
    open: vi.fn(async () => cache),
  };
  const fetch = vi.fn(async (request?: Request) => {
    if (options.fetchError) throw options.fetchError;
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
    caches: cacheStorage,
    console,
    fetch,
    Promise,
    self,
  });

  return {
    cache,
    cacheStorage,
    clients,
    fetch,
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

async function buildCompanionUi(revision: string, bundleMarker?: string): Promise<{
  indexHtml: string;
  manifest: string;
  serviceWorker: string;
}> {
  const outDir = await mkdtemp(resolve(tmpdir(), 'psfn-companion-ui-build-'));
  temporaryDirectories.push(outDir);
  const previousRevision = process.env.COMPANION_UI_BUILD_REVISION;
  process.env.COMPANION_UI_BUILD_REVISION = revision;
  try {
    await build({
      root: COMPANION_UI_ROOT,
      configFile: resolve(COMPANION_UI_ROOT, 'vite.config.ts'),
      logLevel: 'silent',
      ...(bundleMarker ? {
        define: {
          __PSFN_COMPANION_UI_SW_UPDATE_INTERVAL_MS__: JSON.stringify(
            bundleMarker === 'bundle-a' ? 60_001 : 60_002,
          ),
        },
      } : {}),
      build: {
        emptyOutDir: true,
        outDir,
      },
    });
  } finally {
    if (previousRevision === undefined) {
      delete process.env.COMPANION_UI_BUILD_REVISION;
    } else {
      process.env.COMPANION_UI_BUILD_REVISION = previousRevision;
    }
  }
  return {
    indexHtml: await readFile(resolve(outDir, 'index.html'), 'utf8'),
    manifest: await readFile(resolve(outDir, 'manifest.webmanifest'), 'utf8'),
    serviceWorker: await readFile(resolve(outDir, 'sw.js'), 'utf8'),
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(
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
  });

  it('builds every production URL under the canonical companion-ui subpath', async () => {
    const buildOutput = await buildCompanionUi('subpath-build');
    const manifest = JSON.parse(buildOutput.manifest) as {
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
    expect(buildOutput.indexHtml).toMatch(/href="\/companion-ui\/manifest\.webmanifest"/u);
    expect(buildOutput.indexHtml).toMatch(/href="\/companion-ui\/icon\.svg"/u);
    expect(buildOutput.indexHtml).toMatch(/(?:src|href)="\/companion-ui\/assets\//u);
    expect(buildOutput.indexHtml).not.toMatch(/(?:src|href)="\/(?!companion-ui\/)/u);
    expect(buildOutput.serviceWorker).toContain('const APP_SCOPE = "/companion-ui/";');
    expect(buildOutput.serviceWorker).not.toMatch(/"\/(?:index\.html|manifest\.webmanifest|icon(?:-maskable)?\.svg|assets\/)/u);
    const cached = testResponse('cached public icon');
    const harness = createServiceWorkerHarness(buildOutput.serviceWorker, {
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

  it('versions each deployment and precaches that build\'s immutable assets', async () => {
    const buildA = await buildCompanionUi('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const buildB = await buildCompanionUi('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    expect(buildA.serviceWorker).not.toBe(buildB.serviceWorker);
    expect(buildA.serviceWorker).toContain('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(buildB.serviceWorker).toContain('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    expect(buildB.serviceWorker).not.toContain('__PSFN_COMPANION_UI_');
    expect(buildB.serviceWorker).not.toMatch(/\/assets\/[^"']+\.map/gu);

    const assetPaths = [...buildB.indexHtml.matchAll(
      /(?:src|href)="(\/companion-ui\/assets\/[^"]+)"/gu,
    )]
      .map((match) => match[1]);
    expect(assetPaths.length).toBeGreaterThan(0);
    for (const assetPath of assetPaths) {
      expect(buildB.serviceWorker).toContain(JSON.stringify(assetPath));
    }
  });

  it('uses a distinct cache generation when one revision produces different bundles', async () => {
    const revision = '2222222222222222222222222222222222222222';
    const buildA = await buildCompanionUi(revision, 'bundle-a');
    const buildB = await buildCompanionUi(revision, 'bundle-b');
    const cacheA = buildA.serviceWorker.match(/const CACHE_NAME = "([^"]+)";/u)?.[1];
    const cacheB = buildB.serviceWorker.match(/const CACHE_NAME = "([^"]+)";/u)?.[1];

    expect(cacheA).toBeTruthy();
    expect(cacheB).toBeTruthy();
    expect(cacheA).not.toBe(cacheB);
  });

  it('uses the network for navigations even when an older shell is cached', async () => {
    const { serviceWorker } = await buildCompanionUi(
      'cccccccccccccccccccccccccccccccccccccccc',
    );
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
    const { serviceWorker } = await buildCompanionUi(
      'dddddddddddddddddddddddddddddddddddddddd',
    );
    const currentCacheName = serviceWorker.match(/const CACHE_NAME = "([^"]+)";/u)?.[1];
    if (!currentCacheName) throw new Error('Built service worker did not contain its cache name');
    const navigate = vi.fn(async () => undefined);
    const harness = createServiceWorkerHarness(serviceWorker, {
      cacheKeys: [
        currentCacheName,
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
    const { serviceWorker } = await buildCompanionUi(
      'dddddddddddddddddddddddddddddddddddddddd',
    );
    const currentCacheName = serviceWorker.match(/const CACHE_NAME = "([^"]+)";/u)?.[1];
    if (!currentCacheName) throw new Error('Built service worker did not contain its cache name');
    const navigate = vi.fn(() => new Promise<never>(() => {}));
    const harness = createServiceWorkerHarness(serviceWorker, {
      cacheKeys: [currentCacheName, 'psfn-satellite-mobile-chat-app-v1'],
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
    const { serviceWorker } = await buildCompanionUi(
      'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    );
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
    const { indexHtml, serviceWorker } = await buildCompanionUi(
      'ffffffffffffffffffffffffffffffffffffffff',
    );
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

  it('leaves unversioned non-shell resources to the browser network', async () => {
    const { serviceWorker } = await buildCompanionUi(
      '1111111111111111111111111111111111111111',
    );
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
    const { serviceWorker } = await buildCompanionUi('strict-fetch-boundary');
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
    const { serviceWorker } = await buildCompanionUi('private-response-boundary');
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
    const { serviceWorker } = await buildCompanionUi('private-install-boundary');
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
    const { serviceWorker } = await buildCompanionUi('redirect-install-boundary');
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
