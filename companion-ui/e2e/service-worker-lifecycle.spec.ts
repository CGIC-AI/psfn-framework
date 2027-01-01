import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { build, type Plugin } from 'vite';

const COMPANION_UI_ROOT = resolve(import.meta.dirname, '..');
const LEGACY_CLIENT_PATH = resolve(import.meta.dirname, 'fixtures/legacy-main.tsx');
const LEGACY_WORKER_PATH = resolve(import.meta.dirname, 'fixtures/legacy-sw.js');
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};

interface BuiltFixture {
  cacheName: string;
  directory: string;
  legacyWorker: boolean;
  marker: string;
}

/** What the gateway answers for every file of the app while nobody is signed in. */
const SIGN_IN_PAGE = '<!doctype html><title>PSFN</title><p>Sign in to go on</p>';

class MutableBuildServer {
  /** Which files of the app the worker itself has asked for since the active build is there. */
  readonly askedByWorker: string[] = [];
  private activeFixture: BuiltFixture;
  private server: Server | null = null;

  /** With a `sessionCookie` the app is handed out as the gateway does it: to that session only. */
  constructor(initialFixture: BuiltFixture, private sessionCookie?: string, private readonly renews = false) {
    this.activeFixture = initialFixture;
  }

  /** Lets go of whatever waits for the worker to fetch the app. */
  private precaching: () => void = () => undefined;
  private readonly precached = new Promise<void>((resolvePrecached) => { this.precaching = resolvePrecached; });

  /** A worker that installs by now has asked for the app as the session that a renewal ends. */
  private async workerInstalling(): Promise<void> {
    await Promise.race([this.precached, new Promise((waited) => { setTimeout(waited, 1_000); })]);
  }

  private statusReads = 0;

  /** Who is signed in, and a renewal that ends the session it replaces, as in the gateway. */
  private async answerSession(path: string): Promise<{ body: unknown; cookie?: string } | null> {
    const csrfToken = 'c'.repeat(43);
    if (path === '/v1/fleet-auth/session/csrf') return { body: { csrfToken } };
    if (path === '/v1/fleet-auth/session/status') {
      // The check that overtakes the first one is the one that renews.
      this.statusReads += 1;
      if (this.statusReads === 2) await this.workerInstalling();
      return { body: {
        schemaVersion: 1, state: 'signed_in', displayStateBinding: 'a'.repeat(64),
        websocketPath: '/companion-ui/companions/11111111-1111-4111-8111-111111111111/ws',
        human: { provider: 'discord', label: 'Partner', role: 'owner' },
      } };
    }
    if (path !== '/v1/fleet-auth/session/refresh') return null;
    await this.workerInstalling();
    this.sessionCookie = 'session=renewed';
    return {
      cookie: `${this.sessionCookie}; Path=/; HttpOnly; SameSite=Strict`,
      body: {
        csrfToken, principalStatus: 'active',
        idleExpiresAt: new Date(Date.now() + 1_800_000).toISOString(),
        absoluteExpiresAt: new Date(Date.now() + 7_200_000).toISOString(),
      },
    };
  }

  use(fixture: BuiltFixture): void {
    this.activeFixture = fixture;
    this.askedByWorker.length = 0;
  }

  async start(): Promise<string> {
    this.server = createServer(async (request, response) => {
      try {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        const requestedPath = decodeURIComponent(url.pathname);
        if (requestedPath === '/companion-ui') {
          response.writeHead(308, { Location: '/companion-ui/' }).end();
          return;
        }
        const outsideScopeBodies: Readonly<Record<string, string>> = {
          '/fleet': '<!doctype html><title>Fleet route</title><p>fleet route</p>',
          '/garden': '<!doctype html><title>Garden route</title><p>garden route</p>',
          '/oauth/callback': '<!doctype html><title>OAuth callback</title><p>callback route</p>',
        };
        const outsideScopeBody = outsideScopeBodies[requestedPath];
        if (outsideScopeBody) {
          response.writeHead(200, {
            'Cache-Control': 'no-store, private',
            'Content-Type': 'text/html; charset=utf-8',
            Vary: 'Cookie',
          }).end(outsideScopeBody);
          return;
        }
        const session = this.renews ? await this.answerSession(requestedPath) : null;
        if (session) {
          response.writeHead(200, {
            'Cache-Control': 'no-store',
            'Content-Type': 'application/json',
            ...(session.cookie ? { 'Set-Cookie': session.cookie } : {}),
          }).end(JSON.stringify(session.body));
          return;
        }
        const canonicalRequest = requestedPath.startsWith('/companion-ui/');
        if (request.headers.referer?.endsWith('/companion-ui/sw.js')) {
          this.askedByWorker.push(requestedPath);
          if (requestedPath.endsWith('.webmanifest')) {
            this.precaching();
            await new Promise((waited) => { setTimeout(waited, 300); });
          }
        }
        if (canonicalRequest && this.sessionCookie && request.headers.cookie !== this.sessionCookie) {
          response.writeHead(200, {
            'Cache-Control': 'no-store',
            'Content-Type': 'text/html; charset=utf-8',
            Vary: 'Cookie',
          }).end(SIGN_IN_PAGE);
          return;
        }
        const legacyRootRequest = this.activeFixture.legacyWorker && !canonicalRequest;
        if (!canonicalRequest && !legacyRootRequest) {
          response.writeHead(404, { 'Cache-Control': 'no-store' }).end('not found');
          return;
        }
        const relativePath = canonicalRequest
          ? requestedPath.slice('/companion-ui/'.length) || 'index.html'
          : requestedPath === '/' ? 'index.html' : requestedPath.slice(1);
        let filePath = resolve(this.activeFixture.directory, relativePath);
        if (!filePath.startsWith(`${resolve(this.activeFixture.directory)}${sep}`)) {
          response.writeHead(400).end('invalid path');
          return;
        }
        let requestedFileExists = false;
        try {
          requestedFileExists = (await stat(filePath)).isFile();
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        }
        if (!requestedFileExists) {
          if (relativePath.startsWith('assets/')) {
            response.writeHead(404).end('not found');
            return;
          }
          filePath = resolve(this.activeFixture.directory, 'index.html');
        }
        const extension = extname(filePath);
        const cacheControl = relativePath === 'sw.js'
          ? 'no-cache, no-store, must-revalidate'
          : relativePath.startsWith('assets/')
            ? 'public, max-age=31536000, immutable'
            : 'no-cache';
        response.writeHead(200, {
          'Cache-Control': cacheControl,
          'Content-Type': MIME_TYPES[extension] ?? 'application/octet-stream',
        });
        response.end(await readFile(filePath));
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : 'server error');
      }
    });
    const server = this.server;
    await new Promise<void>((resolveListening) => {
      server.listen(0, '127.0.0.1', resolveListening);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture server did not bind TCP');
    return `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    const closed = new Promise<void>((resolveClosed, reject) => {
      server.close((error) => error ? reject(error) : resolveClosed());
    });
    server.closeAllConnections();
    await closed;
    this.server = null;
  }
}

async function buildFixture(
  marker: string,
  options: { legacyClient?: boolean; legacyWorker?: boolean; updateIntervalMs?: number } = {},
): Promise<BuiltFixture> {
  const directory = await mkdtemp(resolve(tmpdir(), 'psfn-companion-ui-browser-'));
  const fixturePlugin: Plugin = {
    name: 'psfn-browser-fixture',
    enforce: 'pre',
    resolveId(source) {
      return options.legacyClient && ['/src/main.tsx', './src/main.tsx'].includes(source)
        ? LEGACY_CLIENT_PATH
        : null;
    },
    transformIndexHtml(html) {
      return html.replace('<html lang="en">', `<html lang="en" data-test-build="${marker}">`);
    },
  };
  // A development server that ran in this process before would otherwise leave its mode to the build.
  process.env.NODE_ENV = 'production';
  await build({
    root: COMPANION_UI_ROOT,
    configFile: resolve(COMPANION_UI_ROOT, 'vite.config.ts'),
    plugins: [fixturePlugin],
    define: {
      __PSFN_COMPANION_UI_SW_UPDATE_INTERVAL_MS__: JSON.stringify(options.updateIntervalMs ?? 100),
    },
    logLevel: 'silent',
    build: {
      emptyOutDir: true,
      outDir: directory,
    },
  });
  const workerPath = resolve(directory, 'sw.js');
  const cacheName = (await readFile(workerPath, 'utf8')).match(/const CACHE_NAME = "([^"]+)";/u)?.[1];
  if (!cacheName) throw new Error('Built service worker did not contain its cache name');
  if (options.legacyWorker) {
    await writeFile(workerPath, await readFile(LEGACY_WORKER_PATH));
  }
  return { cacheName, directory, legacyWorker: options.legacyWorker ?? false, marker };
}

async function hashedFiles({ directory }: BuiltFixture): Promise<string[]> {
  return (await readdir(resolve(directory, 'assets'))).filter((name) => /\.(?:js|css)$/u.test(name));
}

const sourcesOf = async ({ directory }: BuiltFixture, path: string): Promise<string[]> =>
  (JSON.parse(await readFile(resolve(directory, `${path}.map`), 'utf8')) as { sources: string[] }).sources;

/** The stage has editors, a debug view, a room for headsets and a wardrobe, and no page of this app opens them. */
const isOnlyForEditors = (sources: readonly string[]): boolean => sources.some((source) => /\/embodiment\/(?:debug|editing|immersive|wardrobe)\//u.test(source));

async function installNavigationRecorder(
  page: import('@playwright/test').Page,
): Promise<void> {
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const marker = document.documentElement.dataset.testBuild ?? 'unknown';
      let history: unknown = [];
      try {
        history = JSON.parse(window.name || '[]') as unknown;
      } catch {
        history = [];
      }
      const entries = Array.isArray(history)
        ? history.filter((entry): entry is string => typeof entry === 'string')
        : [];
      window.name = JSON.stringify([...entries, marker]);
    }, { once: true });
  });
}

/** The view and drawer are local state. Signed-in preferences are unavailable in these offline shells. */
async function openOfflineSettings(page: import('@playwright/test').Page) {
  const avatar = page.getByRole('button', { name: 'Avatar', exact: true });
  await avatar.click();
  await expect(avatar).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('Open settings').click();
  await expect(page.getByRole('complementary', { name: 'Settings' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Animation enabled' })).toHaveCount(0);
  return avatar;
}

async function navigationHistory(
  page: import('@playwright/test').Page,
): Promise<string[]> {
  return await page.evaluate(() => {
    const value = JSON.parse(window.name || '[]') as unknown;
    return Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string')
      : [];
  });
}

async function waitForWorker(
  page: import('@playwright/test').Page,
  { cacheName }: BuiltFixture,
  staleCacheName?: string,
): Promise<void> {
  await expect.poll(async () => page.evaluate(async ({ expectedName, staleName }) => {
    const keys = await caches.keys();
    return keys.includes(expectedName) && (!staleName || !keys.includes(staleName));
  }, { expectedName: cacheName, staleName: staleCacheName })).toBe(true);
}

async function cacheSnapshot(page: import('@playwright/test').Page): Promise<{
  cacheNames: string[];
  entries: Array<{ body: string; url: string }>;
}> {
  return await page.evaluate(async () => {
    const cacheNames = await caches.keys();
    const entries = [];
    for (const cacheName of cacheNames) {
      const cache = await caches.open(cacheName);
      for (const request of await cache.keys()) {
        const response = await cache.match(request);
        entries.push({ body: response ? await response.text() : '', url: request.url });
      }
    }
    return { cacheNames, entries };
  });
}

test('legacy root control is retired when the client migrates to the subpath', async ({
  context,
  page,
}) => {
  const legacy = await buildFixture('legacy-A', {
    legacyClient: true,
    legacyWorker: true,
  });
  const current = await buildFixture('current-B');
  const server = new MutableBuildServer(legacy);
  const origin = await server.start();
  try {
    await installNavigationRecorder(page);
    await page.goto(origin);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await expect(page.locator('html')).toHaveAttribute('data-test-build', legacy.marker);
    await openOfflineSettings(page);

    server.use(current);
    // This is deliberately the first browser action after deploy. The current
    // client retires the legacy root registration before installing its exact
    // subpath worker.
    await page.goto(`${origin}/companion-ui/`).catch((error: unknown) => {
      if (!(error instanceof Error) || !error.message.includes('ERR_ABORTED')) throw error;
    });
    await expect(page.locator('html')).toHaveAttribute('data-test-build', current.marker);
    // The worker that takes over from a legacy one opens the page once more, and no question survives that.
    await expect(async () => {
      expect(await navigationHistory(page)).toEqual([legacy.marker, current.marker, current.marker]);
    }).toPass({ timeout: 5_000 });
    await waitForWorker(page, current, 'psfn-satellite-mobile-chat-app-v1');
    await expect(page.getByRole('complementary', { name: 'Settings' })).toHaveCount(0);
    await expect.poll(async () => page.evaluate(async () => (
      (await navigator.serviceWorker.getRegistrations()).map(({ scope }) => scope)
    ))).toEqual([`${origin}/companion-ui/`]);

    for (const path of ['/fleet', '/garden', '/oauth/callback?code=secret-code&state=secret-state']) {
      const outsidePage = await context.newPage();
      await outsidePage.goto(`${origin}${path}`);
      expect(await outsidePage.evaluate(() => navigator.serviceWorker.controller === null)).toBe(true);
      await outsidePage.close();
    }

    const snapshot = await cacheSnapshot(page);
    expect(JSON.stringify(snapshot)).not.toMatch(/secret-code|secret-state|operator-credential/u);
    expect(snapshot.entries.every(({ url: entryUrl }) => (
      entryUrl.startsWith(`${origin}/companion-ui/`) && !new URL(entryUrl).search
    ))).toBe(true);

    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-test-build', current.marker);
  } finally {
    await context.setOffline(false);
    await server.stop();
    await Promise.all([legacy, current].map((fixture) => (
      rm(fixture.directory, { force: true, recursive: true })
    )));
  }
});

test('generated A to B ignores a legacy cache, keeps active state, and remains available offline', async ({
  context,
  page,
}) => {
  const buildA = await buildFixture('generated-A');
  const buildB = await buildFixture('generated-B', { updateIntervalMs: 101 });
  const server = new MutableBuildServer(buildA);
  const origin = await server.start();
  try {
    await installNavigationRecorder(page);
    await page.goto(`${origin}/companion-ui/`);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await expect(page.locator('html')).toHaveAttribute('data-test-build', buildA.marker);
    await expect(page.getByText('Update ready')).toHaveCount(0);
    const avatar = await openOfflineSettings(page);
    await page.evaluate(async () => {
      await caches.open('psfn-satellite-mobile-chat-app-v1');
    });

    expect(await page.evaluate(async () => (
      (await navigator.serviceWorker.getRegistration('/companion-ui/'))?.scope ?? null
    ))).toBe(`${origin}/companion-ui/`);

    server.use(buildB);
    await waitForWorker(page, buildB, 'psfn-satellite-mobile-chat-app-v1');
    const filesOfA = await hashedFiles(buildA);
    const newFiles: string[] = [];
    for (const name of await hashedFiles(buildB)) {
      if (filesOfA.includes(name) || (name.endsWith('.js') && isOnlyForEditors(await sourcesOf(buildB, `assets/${name}`)))) continue;
      newFiles.push(name);
    }
    expect(server.askedByWorker.sort()).toEqual([
      '/companion-ui/', '/companion-ui/index.html', ...newFiles.map((name) => `/companion-ui/assets/${name}`),
    ].sort());

    await expect(page.locator('html')).toHaveAttribute('data-test-build', buildA.marker);
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await expect(avatar).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('Update ready')).toBeVisible();
    await expect(page.getByText(/reload this page when your draft and live work are safe/i)).toBeVisible();
    expect(await navigationHistory(page)).toEqual([buildA.marker]);

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-test-build', buildB.marker);
    expect(await navigationHistory(page)).toEqual([buildA.marker, buildB.marker]);

    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-test-build', buildB.marker);

    const snapshot = await cacheSnapshot(page);
    expect(JSON.stringify(snapshot)).not.toMatch(/active-session|active-channel|active-credential/u);
    expect(snapshot.entries.every(({ url: entryUrl }) => (
      entryUrl.startsWith(`${origin}/companion-ui/`) && !new URL(entryUrl).search
    ))).toBe(true);

    await context.setOffline(false);
    server.use(buildA);
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration('/companion-ui/');
      if (!registration) throw new Error('Missing companion-ui service-worker registration');
      await registration.update();
    });
    await waitForWorker(page, buildA);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-test-build', buildA.marker);
    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-test-build', buildA.marker);
  } finally {
    await context.setOffline(false);
    await server.stop();
    await Promise.all([buildA, buildB].map((fixture) => (
      rm(fixture.directory, { force: true, recursive: true })
    )));
  }
});

test('installs behind the sign-in, and still opens after the session has ended', async ({
  browser,
  context,
  page,
}) => {
  const fixture = await buildFixture('signed-in');
  const server = new MutableBuildServer(fixture, 'session=signed-in');
  const origin = await server.start();
  const appUrl = `${origin}/companion-ui/`;
  const session = {
    name: 'session', value: 'signed-in', url: origin, httpOnly: true, sameSite: 'Strict',
  } as const;
  // A first visit: no worker is there yet to answer for the manifest.
  const firstVisit = await browser.newContext({ serviceWorkers: 'block' });
  try {
    await firstVisit.addCookies([session]);
    const firstPage = await firstVisit.newPage();
    await firstPage.goto(appUrl);
    const manifest = await (await firstVisit.newCDPSession(firstPage)).send('Page.getAppManifest');
    expect(manifest.errors).toEqual([]);
    expect(JSON.parse(manifest.data ?? '{}')).toMatchObject({ scope: '/companion-ui/', start_url: '/companion-ui/' });

    await page.goto(appUrl);
    await expect(page.getByText('Sign in to go on')).toBeVisible();

    await context.addCookies([session]);
    await page.goto(appUrl);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 10_000 });
    const { entries } = await cacheSnapshot(page);
    expect(entries.map(({ url }) => url)).toContain(appUrl);
    expect(entries.filter(({ body }) => body.includes('Sign in to go on'))).toEqual([]);

    await context.clearCookies();
    const updateAnswer = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration('/companion-ui/');
      return await registration?.update().then(() => 'updated', () => 'refused');
    });
    expect(updateAnswer).toBe('refused');
    await context.setOffline(true);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-test-build', fixture.marker);
  } finally {
    await firstVisit.close();
    await context.setOffline(false);
    await server.stop();
    await rm(fixture.directory, { force: true, recursive: true });
  }
});

test('installs although opening the page renews the session', async ({ context, page }) => {
  const fixture = await buildFixture('renewed');
  const server = new MutableBuildServer(fixture, 'session=signed-in', true);
  const origin = await server.start();
  const refused: string[] = [];
  page.on('console', (message) => { if (/service worker/u.test(message.text())) refused.push(message.text()); });
  try {
    await context.addCookies([{ name: 'session', value: 'signed-in', url: origin, httpOnly: true, sameSite: 'Strict' }]);
    await page.addInitScript(() => {
      // The network comes back while the page asks who is signed in, and so it asks once more.
      const realFetch = window.fetch.bind(window);
      window.fetch = (...request) => {
        window.fetch = realFetch;
        window.dispatchEvent(new Event('online'));
        return realFetch(...request);
      };
    });
    await page.goto(`${origin}/companion-ui/`);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 10_000 });
    expect((await context.cookies()).map(({ value }) => value)).toEqual(['renewed']);
    expect(refused).toEqual([]);
  } finally {
    await server.stop();
    await rm(fixture.directory, { force: true, recursive: true });
  }
});

test('what makes things solid is fetched with the first room that needs it, and never before', async () => {
  const fixture = await buildFixture('on demand');
  const read = async (path: string) => await readFile(resolve(fixture.directory, path), 'utf8');
  try {
    const solid = (await hashedFiles(fixture)).filter((name) => name.startsWith('rapier-'));
    expect(solid).toHaveLength(1);
    expect(await read('sw.js')).not.toContain('assets/rapier-');

    // Everything the page loads by itself: what it names, and what that imports at its top.
    const opening = [...(await read('index.html')).matchAll(/assets\/([\w-]+\.js)/gu)].map(([, name]) => name!);
    const loaded = new Set<string>();
    while (opening.length > 0) {
      const name = opening.pop()!;
      if (loaded.has(name)) continue;
      loaded.add(name);
      expect((await sourcesOf(fixture, `assets/${name}`)).filter((source) => source.includes('/@dimforge/')), name).toEqual([]);
      const script = await read(`assets/${name}`);
      for (const [, other] of script.matchAll(/(?:\bfrom|\bimport)\s*"\.\/([\w-]+\.js)"/gu)) opening.push(other!);
    }
    expect([...loaded].some((name) => name.startsWith('libraries-'))).toBe(true);

    // What every device fetches in advance, whether or not anybody opens an editor or puts on a headset.
    const shell = [...(await read('sw.js')).matchAll(/"\/companion-ui\/(assets\/[^"]+)"/gu)].map(([, path]) => path!);
    const named = await Promise.all(shell.filter((path) => path.endsWith('.js')).map((path) => sourcesOf(fixture, path)));
    expect(named.flat().some((source) => source.endsWith('/embodiment/stage.ts'))).toBe(true);
    // What simulates cloth is there once, in the script of its worker.
    expect(named.filter((sources) => sources.some((source) => source.endsWith('/physics/solver.ts')))).toEqual([
      expect.arrayContaining([expect.stringMatching(/\/physics\/worker\.ts$/u)]),
    ]);
    expect(named.filter(isOnlyForEditors)).toEqual([]);
    const sizes = await Promise.all(shell.map(async (path) => gzipSync(await readFile(resolve(fixture.directory, path))).length));
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThan(530_000);
  } finally {
    await rm(fixture.directory, { force: true, recursive: true });
  }
});
