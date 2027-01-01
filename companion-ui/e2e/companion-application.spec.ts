import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { expect, test, type Locator, type Page, type Route, type WebSocketRoute } from '@playwright/test';
import { companionModel, humanoidModel, motionFile } from '../src/lib/embodiment/model-fixture.js';
import { startDevServer } from './fixtures/dev-server.js';

const CANOPY = '11111111-1111-4111-8111-111111111111';
const MEADOW = '22222222-2222-4222-8222-222222222222';
const pathFor = (id: string) => `/companion-ui/companions/${id}/ws`;
let server: Awaited<ReturnType<typeof startDevServer>>;
let origin: string;

test.beforeAll(async () => {
  server = await startDevServer();
  origin = server.origin;
});
test.afterAll(async () => { await server?.close(); });

/** A small avatar as the gateway keeps it. Damaged files keep their size and lose their meaning. */
function keptAvatar(wardrobe = false) {
  const files = new Map<string, Buffer>();
  const keep = (data: ArrayBuffer) => {
    const sha256 = createHash('sha256').update(new Uint8Array(data)).digest('hex');
    files.set(sha256, Buffer.from(data));
    return { sha256, bytes: data.byteLength };
  };
  const manifest = {
    schema: 'psfn.avatar/1', name: 'Canopy',
    models: (['desktop', 'phone'] as const).map(deviceClass => ({ id: String(deviceClass), deviceClass, materialRoles: {}, ...keep(companionModel()) })),
    motions: [
      { id: 'idle-1', kind: 'idle', loop: true, ...keep(motionFile({ seconds: 2, lift: 0.2 })) },
      { id: 'talking-1', kind: 'talking', loop: true, ...keep(motionFile({ seconds: 3, lift: 0.4 })) },
      { id: 'gesture-wave', kind: 'gesture', gesture: 'wave', loop: false, ...keep(motionFile({ seconds: 2, lift: 1.4 })) },
    ],
  };
  if (wardrobe) {
    for (const deviceClass of ['desktop', 'phone'] as const) {
      for (const outfit of ['coat', 'shirt']) {
        manifest.models.push({
          id: `look--painted--${outfit}--${deviceClass}`, deviceClass, materialRoles: {},
          ...keep(outfit === 'coat' ? companionModel({ moods: false }) : humanoidModel('1')),
        });
      }
    }
  }
  const asked: string[] = [];
  let damaged = false;
  return {
    asked,
    damage: (value: boolean) => { damaged = value; },
    async answer(route: Route): Promise<void> {
      const { pathname } = new URL(route.request().url());
      asked.push(pathname);
      const name = pathname.split('/').at(-1)!;
      const file = files.get(name);
      const headers = { 'Cache-Control': file ? 'private, max-age=31536000, immutable' : 'private, no-cache' };
      if (name === 'manifest.json' && pathname.includes(CANOPY)) await route.fulfill({ json: manifest, headers });
      else if (file) await route.fulfill({ body: damaged ? Buffer.alloc(file.length, 1) : file, contentType: 'application/octet-stream', headers });
      else await route.fulfill({ status: 404, headers });
    },
  };
}

interface HistoryRow { role: 'user' | 'assistant'; content: string; createdAt: number; pending?: true }

/** What the gateway behind the page is up to; a test changes it while the page is open. */
interface Cluster {
  available: boolean;
  provider: 'discord' | 'admin_token';
  idleMs: number;
  /** Null: the server does not offer the durable thread (the Hub path). */
  history: HistoryRow[] | null;
  /** What any companion of the cluster waits for, as `/v1/fleet-auth/approvals` lists it. */
  approvals: Record<string, unknown>[];
  reply(content: string, companion: string): string | null;
}

async function openApp(page: Page): Promise<void> {
  await page.goto(`${origin}/companion-ui/`);
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
}

async function attachCluster(page: Page, initial: Partial<Cluster> = {}, open = openApp) {
  const sockets = new Map<string, WebSocketRoute>();
  const opened: WebSocketRoute[] = [];
  const requests: string[] = [];
  const frames: Array<{ companionId: string; resource: string; body: unknown }> = [];
  /** For every `session.configure`, whether the page wants to hear what her body does. */
  const bodyShown: boolean[] = [];
  /** How the page has described itself, each time it did. */
  const screens: unknown[] = [];
  const cluster: Cluster = {
    available: true, provider: 'discord', idleMs: 3600_000, history: null, approvals: [],
    reply: (content, companion) => `Reply from ${companion}: ${content}`, ...initial,
  };
  let signedIn = true;
  let displayStateBinding = 'a'.repeat(64);
  await page.route('**/v1/fleet-auth/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    requests.push(pathname);
    if (!cluster.available) { await route.fulfill({ status: 502 }); return; }
    // A key owner has no session to renew.
    if (cluster.provider === 'admin_token' && /\/session\/(?:csrf|refresh)$/u.test(pathname)) { await route.fulfill({ status: 401 }); return; }
    let body: unknown;
    switch (pathname) {
      case '/v1/fleet-auth/session/status':
        body = signedIn ? { schemaVersion: 1, state: 'signed_in', displayStateBinding, websocketPath: pathFor(CANOPY), human: { provider: cluster.provider, label: 'Partner', role: 'owner' } }
          : { schemaVersion: 1, state: 'signed_out' };
        break;
      case '/v1/fleet-auth/session/csrf': body = { csrfToken: 'c'.repeat(43) }; break;
      case '/v1/fleet-auth/session/refresh': body = { csrfToken: 'c'.repeat(43), principalStatus: 'active', idleExpiresAt: new Date(Date.now() + cluster.idleMs).toISOString(), absoluteExpiresAt: new Date(Date.now() + 7200_000).toISOString() }; break;
      case '/v1/fleet-auth/companions': body = { schemaVersion: 1, companions: [
        { companionId: CANOPY, displayName: 'Canopy', websocketPath: pathFor(CANOPY) },
        { companionId: MEADOW, displayName: 'Meadow', websocketPath: pathFor(MEADOW) },
      ] }; break;
      case '/v1/fleet-auth/approvals': body = { schemaVersion: 1, approvals: cluster.approvals }; break;
      case '/v1/fleet-auth/logout':
        signedIn = false;
        await route.fulfill({ status: 204, headers: { 'Cache-Control': 'no-store' } });
        return;
      default: throw new Error(`Unexpected cluster request: ${pathname}`);
    }
    await route.fulfill({ json: body, headers: { 'Cache-Control': 'no-store' } });
  });
  await page.routeWebSocket('**/companion-ui/companions/*/ws', socket => {
    const companionId = new URL(socket.url()).pathname.split('/')[3]!;
    sockets.set(companionId, socket);
    opened.push(socket);
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (frame.type === 'session.configure') {
        const shown = frame.eventCapabilities.includes('embodiment.v1');
        bodyShown.push(shown);
        if (frame.screen) screens.push(frame.screen);
        socket.send(JSON.stringify({ schemaVersion: 1, type: 'session.ready', device: { id: 'shared-display', label: 'Shared display' },
          capabilities: ['text', 'audio_output', 'touch', 'avatar', 'image_upload', 'vision'], telemetryScopes: ['status', 'approvals', 'artifacts'],
          eventCapabilities: ['approvals.v2', ...(cluster.history ? ['thread.history.v1'] : []), ...(shown ? ['embodiment.v1'] : [])] }));
        return;
      }
      frames.push({ companionId, resource: frame.resource, body: frame.body });
      let result: unknown;
      switch (frame.resource) {
        case 'shards.list': result = []; break;
        case 'conversation.history': result = cluster.history; break;
        case 'conversation.interact': {
          const content = cluster.reply(frame.body.content, companionId === CANOPY ? 'Canopy' : 'Meadow');
          if (content === null) return;
          result = { content, channelId: `fixture-${companionId}`, inputTokens: 1, outputTokens: 1 };
          break;
        }
        case 'conversation.interrupt': result = { interrupted: true, interactionId: frame.body.interactionId }; break;
        case 'confirmations.resolve': result = { id: frame.body.id, status: frame.body.decision === 'approve' ? 'approved' : 'denied', message: 'Recorded', executed: false }; break;
        default: return;
      }
      socket.send(JSON.stringify({ schemaVersion: 1, type: 'result', requestId: frame.requestId, ok: true, result }));
    });
  });
  await open(page);
  return {
    cluster, sockets, opened, requests, frames, bodyShown, screens,
    switchAccount: () => { displayStateBinding = 'b'.repeat(64); },
    signOut: () => { signedIn = false; },
  };
}

/** Everything a page can keep on the device after it is closed. */
async function storedOnDevice(page: Page): Promise<string> {
  return await page.evaluate(async () => {
    const cached: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) cached.push(request.url, await (await cache.match(request))?.text() ?? '');
    }
    return JSON.stringify([{ ...localStorage }, { ...sessionStorage }, await indexedDB.databases(), document.cookie, cached]);
  });
}

async function selectCompanion(page: Page, label: string) {
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('button', { name: 'Choose a companion', exact: true }).click();
  await page.getByRole('button', { name: new RegExp(`^Talk to ${label}`) }).click();
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
}

test('glasses HUD keeps the conversation and touch on the selected companion using only the band keys', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 600, height: 600 });
  const avatar = keptAvatar();
  await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
  const { frames, opened, bodyShown, screens } = await attachCluster(page, {}, async p => {
    await p.goto(`${origin}/companion-ui/hud`);
  });
  const press = (key: string) => page.keyboard.press(key);
  const choose = async (name: string) => {
    await press('Enter');
    const button = page.getByRole('button', { name, exact: true });
    for (let i = 0; i < 10 && !await button.isVisible(); i++) await press('ArrowRight');
    await expect(button).toBeInViewport({ ratio: 1 });
    await press('Enter');
  };
  await expect(page.getByText('Here', { exact: true })).toBeVisible();
  await expect(page.getByText('Canopy', { exact: true })).toBeVisible();
  await expect(page.getByRole('group', { name: 'HUD controls' })).toBeHidden();
  await expect.poll(() => avatar.asked.length).toBe(1);
  expect(avatar.asked[0]).toMatch(/manifest.json$/u);
  await expect(page.locator('canvas')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Thread', exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('glasses-hud.png') });
  await choose('Message');
  const input = page.getByRole('textbox', { name: 'Message Canopy' });
  await expect(input).toBeFocused();
  await input.fill('Walk with me');
  await press('ArrowLeft');
  await press('Enter');
  const reply = page.getByText('Reply from Canopy: Walk with me');
  await expect(reply).toBeVisible();
  expect(frames.filter(frame => frame.resource === 'conversation.interact')).toMatchObject([{ companionId: CANOPY }]);
  await press('Enter');
  await expect(page.getByRole('button', { name: 'Message', exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('glasses-message.png') });
  await press('Escape');
  await choose('Headpat');
  await expect(page.locator('.hud-heart')).toBeVisible();
  await expect.poll(() => frames.filter(frame => frame.resource === 'conversation.touch')).toMatchObject([
    { companionId: CANOPY, body: { kind: 'headpat' } },
  ]);
  await expect(reply).toBeHidden({ timeout: 7000 });
  await choose('Last reply');
  await expect(reply).toBeVisible();
  await press('Enter');
  await expect(reply).toBeHidden();
  await choose('3D avatar');
  await expect.poll(() => bodyShown.at(-1), { timeout: 15000 }).toBe(true);
  await expect(page.getByRole('img', { name: 'Canopy in 3D' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Room and light' })).toBeHidden();
  expect(screens.at(-1)).toMatchObject({ backdrop: 'studio', shot: 'bust' });
  expect(opened).toHaveLength(1);
  await choose('Mini avatar');
  await expect.poll(() => bodyShown.at(-1)).toBe(false);
  await choose('Message');
  await input.fill('Private draft');
  await press('Escape');
  await choose('Switch companion');
  await press('ArrowRight');
  await expect(page.getByRole('button', { name: 'Meadow' })).toBeVisible();
  await press('Enter');
  await expect(page.getByText('Meadow', { exact: true })).toBeVisible();
  await expect(page.getByText('Here', { exact: true })).toBeVisible();
  await choose('Message');
  await expect(page.getByRole('textbox', { name: 'Message Meadow' })).toHaveValue('');
  await press('Escape');
  await choose('Sign out');
  await press('ArrowLeft');
  await press('Enter');
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByText('Meadow')).toHaveCount(0);
  await press('Enter');
  await expect(page).toHaveURL(`${origin}/fleet/login/companion-hud`);
});

test('routes chat and restores drafts by companion while approvals remain visible in avatar mode', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { sockets, frames } = await attachCluster(page);
  const composer = page.getByLabel('Message your companion', { exact: true });
  await composer.fill('Canopy draft');
  await selectCompanion(page, 'Meadow');
  await expect(composer).toHaveValue('');
  await composer.fill('Meadow message');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Reply from Meadow: Meadow message', { exact: true })).toBeVisible();
  expect(frames.find(frame => frame.resource === 'conversation.interact')).toEqual({ companionId: MEADOW, resource: 'conversation.interact', body: { content: 'Meadow message' } });
  await selectCompanion(page, 'Canopy');
  await expect(composer).toHaveValue('Canopy draft');
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Canopy', exact: true })).toBeVisible();
  sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event: { type: 'approval.requested', data: {
    id: 'approval-browser', title: 'Review a document', requestedAt: new Date().toISOString(), redactedContext: 'A bounded request', status: 'pending',
    sourceSystem: 'tool-access', attribution: { parentId: CANOPY, parentLabel: 'Canopy' }, action: 'read', scope: 'workspace', reason: 'Review requested', grantMode: { kind: 'once' },
  } } }));
  await expect(page.getByText('Review a document', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('avatar-approval.png') });
  await page.getByRole('button', { name: 'Thread', exact: true }).click();
  await selectCompanion(page, 'Meadow');
  await expect(page.getByText('Reply from Meadow: Meadow message', { exact: true })).toBeVisible();
  await expect(page.getByText('Canopy draft', { exact: true })).toHaveCount(0);
});

test('loads a local VRM for one companion and clears it for another companion and logout', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await attachCluster(page);
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('button', { name: '3D model', exact: true }).click();
  await page.getByLabel('Choose a VRM or GLB model').setInputFiles({ name: 'canopy.vrm', mimeType: 'model/gltf-binary', buffer: Buffer.from(humanoidModel('1')) });
  await expect(page.getByText('canopy.vrm', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close Settings' }).click();
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  // A phone has room for one button, which opens the others.
  await expect(page.getByRole('button', { name: 'Full body', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Framing', exact: true }).click();
  await page.getByRole('button', { name: 'Full body', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Full body', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('img', { name: /^Canopy in 3D/ })).toBeVisible();
  await page.getByRole('button', { name: 'Thread', exact: true }).click();
  await selectCompanion(page, 'Meadow');
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Meadow', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Framing', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-access', 'signed_out');
  await expect(page.locator('.companion-stage canvas')).toHaveCount(0);
  await expect(page.getByLabel('Message your companion', { exact: true })).toHaveValue('');
});

test('phone attachments come from Photos or Files, send once, and stay out of the next conversation', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 667 });
  const { frames } = await attachCluster(page);
  const messages = () => frames.filter(frame => frame.resource === 'conversation.interact');
  const menu = page.getByRole('button', { name: 'Open attachment menu' });
  const send = page.getByRole('button', { name: 'Send message' });
  const photo = { name: 'sky.png', mimeType: 'image/png', buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') };
  const document = { name: 'harvest.csv', mimeType: 'text/csv', buffer: Buffer.from('name,amount\npears,25') };
  async function choose(name: string, files: typeof photo[]) {
    await menu.click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name, exact: true }).click();
    const file = await chooser;
    expect(await file.element().getAttribute('capture')).toBeNull();
    await file.setFiles(files);
  }
  await choose('Photos and videos', [photo]);
  await expect(page.getByRole('button', { name: 'Remove sky.png' })).toBeVisible();
  await choose('Browse files', [document, { ...document, name: 'extra.csv' }]);
  await page.getByRole('button', { name: 'Remove extra.csv' }).click();
  await page.getByLabel('Message your companion', { exact: true }).fill('Compare these');
  await page.screenshot({ path: testInfo.outputPath('upload-phone.png') });
  await send.click();
  await expect.poll(messages).toHaveLength(1);
  expect(messages()[0]!.body).toEqual({ content: 'Compare these',
    attachments: [photo, document].map(({ name, mimeType, buffer }) => ({ name, mimeType, data: buffer.toString('base64') })) });
  await expect(page.locator('.composer-files')).toHaveCount(0);
  expect(await storedOnDevice(page)).not.toContain(document.buffer.toString('base64'));
  await choose('Browse files', [{ ...document, name: 'no.exe' }]);
  await expect(page.locator('.composer-files [role=alert]')).toBeVisible();
  await expect(send).toBeDisabled();
  await choose('Browse files', [document]);
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(messages).toHaveLength(2);
  expect(messages()[1]?.body).toMatchObject({ content: 'Please take a look at this.', attachments: [{ name: document.name }] });
  const movie = { name: 'orchard.MOV', mimeType: 'video/quicktime',
    buffer: Buffer.concat([Buffer.from('0000001466747970717420200000000071742020', 'hex'), Buffer.alloc(1_100_000, 55)]) };
  await choose('Photos and videos', [movie]);
  await expect(page.getByRole('button', { name: 'Remove orchard.MOV' })).toBeVisible();
  await choose('Photos and videos', [movie]);
  await expect(page.locator('.composer-files [role=alert]')).toContainText('Send one video');
  await choose('Browse files', [document]);
  await expect(page.getByRole('button', { name: 'Remove harvest.csv' })).toBeVisible();
  await send.click();
  await expect.poll(messages).toHaveLength(3);
  const mixed = messages()[2]?.body as { attachments: { name: string; mimeType: string; data: string }[] };
  expect(mixed.attachments.map(file => file.name)).toEqual([movie.name, document.name]);
  expect(mixed.attachments[0]?.mimeType).toBe(movie.mimeType);
  expect(Buffer.from(mixed.attachments[0]!.data, 'base64').equals(movie.buffer)).toBe(true);
  await choose('Browse files', [document]);
  await expect(page.getByRole('button', { name: 'Remove harvest.csv' })).toBeVisible();
  await selectCompanion(page, 'Meadow');
  await expect(page.locator('.composer-files')).toHaveCount(0);
  await expect(send).toBeDisabled();
});

test('Avatar shares the Thread draft and accepts a video with an iOS temporary name', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 667 });
  const { frames } = await attachCluster(page);
  const field = page.getByLabel('Message your companion', { exact: true });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const menu = button('Open attachment menu');
  await expect(field).toHaveAttribute('placeholder', 'Message…');
  expect(await field.evaluate(input => input.scrollHeight)).toBeLessThanOrEqual(46);
  await expect(page.locator('.floating-button')).toHaveCount(1);
  await expect(page.locator('.companion-view-switcher')).toHaveText('');
  expect((await button('Thread').boundingBox())!.y).toBeLessThan(20);
  await page.screenshot({ path: testInfo.outputPath('thread-compact.png') });
  await field.fill('Which way is she moving?');
  await button('Avatar').click();
  await expect(menu).toBeVisible();
  const eye = button('Show her something');
  await eye.click();
  await expect(button('Use the camera')).toBeVisible();
  await menu.click();
  await expect(button('Use the camera')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('avatar-attachments.png') });
  const choose = page.waitForEvent('filechooser');
  await button('Photos and videos').click();
  const buffer = Buffer.concat([Buffer.from('0000001466747970717420200000000071742020', 'hex'), Buffer.alloc(4000)]);
  await (await choose).setFiles({ name: 'Video 21:35:18.tmp', mimeType: 'application/octet-stream', buffer });
  await expect(button('Remove Video.mov')).toBeVisible();
  await expect(page.getByLabel('Write to Canopy')).toHaveValue('Which way is she moving?');
  await button('Thread').click();
  await expect(button('Remove Video.mov')).toBeVisible();
  await button('Avatar').click();
  await menu.click();
  const browse = page.waitForEvent('filechooser');
  await button('Browse files').click();
  await (await browse).setFiles({ name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('start here') });
  await expect(button('Remove notes.md')).toBeVisible();
  await button('Send to Canopy').click();
  const turns = () => frames.filter(frame => frame.resource === 'conversation.interact');
  await expect.poll(turns).toHaveLength(1);
  expect(turns()[0]?.body).toEqual({ content: 'Which way is she moving?', attachments: [
    { name: 'Video.mov', mimeType: 'video/quicktime', data: buffer.toString('base64') },
    { name: 'notes.md', mimeType: 'text/markdown', data: Buffer.from('start here').toString('base64') },
  ] });
  await button('Thread').click();
  await expect(field).toHaveValue('');
  await expect(page.locator('.composer-files')).toHaveCount(0);
});

test('native Photos respects the remaining budget and drops a late export for another companion', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'webkit', { value: { messageHandlers: { companionGallery: {
      postMessage: (options: unknown) => new Promise(resolve => {
        document.body.dataset.budget = JSON.stringify(options);
        document.addEventListener('exported', () => resolve({ files: [
          { name: 'photo.jpg', type: 'image/jpeg', data: '/9j/AA==' },
        ] }), { once: true });
      }),
    } } } });
  });
  const { frames } = await attachCluster(page);
  const photos = async () => {
    await page.getByRole('button', { name: 'Open attachment menu' }).click();
    await page.getByRole('button', { name: 'Photos and videos' }).click();
    await expect(page.getByText('Preparing attachments…')).toBeVisible();
  };
  const done = () => page.evaluate(() => document.dispatchEvent(new Event('exported')));
  await photos();
  await done();
  await expect(page.getByRole('button', { name: 'Remove photo.jpg' })).toBeVisible();
  await photos();
  expect(await page.evaluate(() => JSON.parse(document.body.dataset.budget!))).toEqual({ count: 3, bytes: 16777212, video: true });
  await selectCompanion(page, 'Meadow');
  await done();
  await expect(page.locator('.composer-files')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  expect(frames.filter(frame => frame.resource === 'conversation.interact')).toHaveLength(0);
});

test('a chosen model and its outfit survive reopening without caching the whole wardrobe', async ({ page }) => {
  const avatar = keptAvatar(true);
  await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
  await attachCluster(page);
  const open = async () => {
    await page.getByRole('button', { name: 'Avatar', exact: true }).click();
    await expect(page.locator('.companion-stage')).toHaveAttribute('data-phase', 'ready');
    await page.getByRole('button', { name: 'Wardrobe', exact: true }).click();
  };
  const models = page.getByRole('group', { name: 'Model' });
  const outfits = page.getByRole('group', { name: 'Outfit' });
  const downloads = () => avatar.asked.filter(url => url.includes('/files/'));
  await open();
  await expect(models.getByRole('button', { name: 'Original' })).toHaveAttribute('aria-pressed', 'true');
  await expect(outfits).toHaveCount(0);
  await expect.poll(downloads).toHaveLength(4);
  await models.getByRole('button', { name: 'Painted' }).click();
  await expect(outfits.getByRole('button', { name: 'Coat' })).toHaveAttribute('aria-pressed', 'true');
  const shirt = outfits.getByRole('button', { name: 'Shirt' });
  await shirt.click();
  await expect(shirt).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(downloads).toHaveLength(6);
  await openApp(page);
  await open();
  await expect(shirt).toHaveAttribute('aria-pressed', 'true');
  await models.getByRole('button', { name: 'Original' }).click();
  await expect(outfits).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Wardrobe' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Wardrobe' })).toBeFocused();
  expect(downloads()).toHaveLength(6);
});

test('keeps wardrobe and lighting choices within reach alongside incoming requests', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const avatar = keptAvatar(true);
  await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
  const { sockets } = await attachCluster(page);
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await page.getByRole('button', { name: 'Wardrobe', exact: true }).click();
  const panel = page.getByRole('dialog', { name: 'Wardrobe' });
  const notices = page.getByRole('region', { name: 'Contextual updates' });
  sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event: {
    type: 'approval.requested', data: {
      id: 'reading', title: 'Review request', status: 'pending', requestedAt: new Date().toISOString(),
      redactedContext: 'A bounded request', sourceSystem: 'tool-access', action: 'read', scope: 'workspace',
      attribution: { parentId: CANOPY, parentLabel: 'Canopy' }, reason: 'Review requested', grantMode: { kind: 'once' },
    },
  } }));
  const deny = notices.getByRole('button', { name: 'Deny', exact: true });
  await expect(deny).toBeVisible();
  await panel.getByRole('button', { name: 'Painted' }).click({ timeout: 5000 });
  const shirt = panel.getByRole('button', { name: 'Shirt' });
  await expect(shirt).toBeVisible();
  for (const [width, height] of [[390, 844], [360, 568], [640, 360], [844, 390], [1024, 768]] as const) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => {
      const [card, picker] = await Promise.all([notices.boundingBox(), panel.boundingBox()]);
      return card && picker && (card.y + card.height <= picker.y || card.x + card.width <= picker.x);
    }).toBe(true);
    await shirt.click({ trial: true });
    await deny.click({ trial: true });
  }
  await shirt.click();
  await expect(shirt).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Wardrobe', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Room and light', exact: true }).click();
  const natural = page.getByRole('dialog', { name: 'Room and light' }).getByRole('button', { name: 'Natural' });
  await natural.click({ timeout: 5000 });
  await expect(natural).toHaveAttribute('aria-pressed', 'true');
  await deny.click();
  await expect(notices.getByText('Denied', { exact: true })).toBeVisible();
});

test('device avatar cache rechecks the manifest, repairs a damaged file and clears on sign-out', async ({ page }) => {
  const fileKeys = (corrupt = false) => page.evaluate(async corrupt => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('companion-avatar');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction('files', 'readwrite');
    const store = tx.objectStore('files');
    const request = store.getAllKeys();
    const keys = await new Promise<string[][]>((resolve, reject) => {
      request.onsuccess = () => {
        if (corrupt) store.put(new Uint8Array(8).buffer, request.result[0]);
      };
      tx.oncomplete = () => resolve(request.result as string[][]);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return keys;
  }, corrupt);
  const avatar = keptAvatar();
  await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
  const { switchAccount, signOut } = await attachCluster(page);
  const openBody = async () => {
    await page.getByRole('button', { name: 'Avatar', exact: true }).click();
    await expect(page.locator('.companion-stage')).toHaveAttribute('data-phase', 'ready');
    await expect.poll(() => fileKeys()).toHaveLength(4);
  };
  const files = () => avatar.asked.filter(url => url.includes('/files/'));
  await openBody();
  expect(files()).toHaveLength(4);
  await openApp(page);
  await openBody();
  expect(avatar.asked.filter(url => url.endsWith('manifest.json'))).toHaveLength(2);
  expect(files()).toHaveLength(4);
  const broken = (await fileKeys(true))[0]![2]!;
  await openApp(page);
  await openBody();
  await expect.poll(() => files().slice(4)).toEqual([`/v1/companions/${CANOPY}/avatar/files/${broken}`]);
  switchAccount();
  await openApp(page);
  await openBody();
  expect(files()).toHaveLength(9);
  signOut();
  await page.reload();
  await expect.poll(() => fileKeys()).toHaveLength(0);
});

test('shows a companion’s own body without any setup, and a local file only in its place', async ({ page }) => {
  const avatar = keptAvatar();
  await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
  await page.setViewportSize({ width: 1280, height: 720 });
  const { sockets } = await attachCluster(page);
  await expect.poll(() => avatar.asked).toEqual([`/v1/companions/${CANOPY}/avatar/manifest.json`]);
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Bust', exact: true })).toBeEnabled();
  const body = page.getByRole('img', { name: /^Canopy in 3D/ });
  await expect(body).toBeVisible();
  await page.mouse.click(640, 180);
  await expect(page.getByText('Headpat ♥', { exact: true })).toBeVisible();
  sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event: { type: 'message', data: { role: 'assistant', content: 'There you are.', live: false, final: true } } }));
  await expect(page.getByRole('region', { name: 'Canopy says' })).toHaveText('There you are.');
  await page.getByRole('button', { name: 'Write a message', exact: true }).click();
  await page.getByLabel('Write to Canopy', { exact: true }).fill('Here I am');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Canopy says' })).toHaveText('Reply from Canopy: Here I am');

  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await expect(page.getByRole('button', { name: '3D model', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('Choose a VRM or GLB model').setInputFiles({ name: 'mine.vrm', mimeType: 'model/gltf-binary', buffer: Buffer.from(humanoidModel('0')) });
  await expect(page.getByText('mine.vrm', { exact: true })).toBeVisible();
  await expect(page.locator('.companion-stage')).toHaveAttribute('data-phase', 'ready');
  await page.getByRole('button', { name: 'Remove model', exact: true }).click();
  await expect(page.getByRole('button', { name: '3D model', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Close Settings' }).click();
  await expect(page.getByRole('button', { name: 'Bust', exact: true })).toBeEnabled();

  await selectCompanion(page, 'Meadow');
  await expect(page.getByRole('heading', { name: 'Meadow', exact: true })).toBeVisible();
  await expect(page.locator('.companion-stage canvas')).toHaveCount(0);
});

test('keeps a picture somebody puts behind her on their device, without its hidden notes, until they sign out', async ({ page }) => {
  const avatar = keptAvatar();
  await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
  await page.setViewportSize({ width: 390, height: 844 });
  await attachCluster(page);
  const openPlace = async () => {
    await page.getByRole('button', { name: 'Avatar', exact: true }).click();
    await page.getByRole('button', { name: 'Room and light', exact: true }).click();
  };
  const own = page.getByRole('button', { name: 'Your picture', exact: true });
  await openPlace();
  await expect(page.getByRole('button', { name: 'Apartment', exact: true })).toHaveAttribute('aria-pressed', 'true');

  const input = page.getByLabel('Picture for the background', { exact: true });
  await input.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('no picture') });
  await expect(page.getByRole('alert')).toHaveText('This file could not be read as a picture.');
  await expect(own).toHaveAttribute('aria-pressed', 'false');

  const drawn = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 3000;
    canvas.height = 1500;
    canvas.getContext('2d')!.fillRect(0, 0, 3000, 1500);
    return canvas.toDataURL('image/jpeg').split(',')[1]!;
  });
  // A camera writes where it was into a comment like this one, right after the first two bytes.
  const secret = Buffer.from('taken at the lighthouse');
  const jpeg = Buffer.from(drawn, 'base64');
  const comment = Buffer.concat([Buffer.from([0xff, 0xfe, 0, secret.length + 2]), secret]);
  await input.setInputFiles({ name: 'beach.jpg', mimeType: 'image/jpeg', buffer: Buffer.concat([jpeg.subarray(0, 2), comment, jpeg.subarray(2)]) });
  await expect(own).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('alert')).toHaveCount(0);
  const kept = async () => await page.evaluate(async () => {
    const pictures: { width: number; text: string }[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of (await cache.keys()).filter(({ url }) => url.includes('own-picture'))) {
        const blob = await (await cache.match(request))!.blob();
        pictures.push({ width: (await createImageBitmap(blob)).width, text: new TextDecoder('latin1').decode(await blob.arrayBuffer()) });
      }
    }
    return pictures;
  });
  await expect.poll(async () => (await kept()).length).toBe(1);
  const [picture] = await kept();
  expect(picture!.width).toBe(2560);
  expect(picture!.text).not.toContain('lighthouse');

  await page.reload();
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
  await openPlace();
  await expect(own).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-access', 'signed_out');
  await expect.poll(async () => (await kept()).length).toBe(0);
});

test('shows how she feels while her view is open, and asks for nothing of it otherwise', async ({ page }) => {
  await page.route('**/v1/companions/*/avatar/**', route => keptAvatar().answer(route));
  // Then nothing but her face can change the picture.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { sockets, opened, bodyShown } = await attachCluster(page);
  expect(bodyShown).toEqual([false]);
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect.poll(() => bodyShown).toEqual([false, true]);
  const body = page.getByRole('img', { name: /^Canopy in 3D/ });
  const look = async () => (await body.screenshot()).toString('base64');
  let calm = '';
  await expect.poll(async () => { const before = calm; calm = await look(); return calm === before; }).toBe(true);
  sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event: { type: 'embodiment.action', data: {
    id: '33333333-3333-4333-8333-333333333333', provenance: 'chosen', expression: 'joy', intensity: 1, holdMs: 3000, timestamp: new Date().toISOString(),
  } } }));
  await expect.poll(look).not.toBe(calm);
  await expect.poll(look, { timeout: 10_000 }).toBe(calm);
  await page.getByRole('button', { name: 'Thread', exact: true }).click();
  await expect.poll(() => bodyShown).toEqual([false, true, false]);
  expect(opened).toHaveLength(1);
});

test('tells her how she is shown, and follows the room and the light she picks', async ({ page }) => {
  await page.route('**/v1/companions/*/avatar/**', route => keptAvatar().answer(route));
  await page.setViewportSize({ width: 1280, height: 720 });
  const { sockets, screens } = await attachCluster(page);
  expect(screens).toEqual([]);
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  const shown = { form: 'computer', shot: 'bust', backdrop: 'apartment', light: 'day', figure: 'own', drawn: 'moving' };
  await expect.poll(() => screens.at(-1)).toEqual(shown);
  await page.getByRole('button', { name: 'Shoulders and up', exact: true }).click();
  await expect.poll(() => screens.at(-1)).toEqual({ ...shown, shot: 'face' });

  sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event: { type: 'embodiment.action', data: {
    id: '44444444-4444-4444-8444-444444444444', provenance: 'chosen', expression: 'neutral', intensity: 1, holdMs: 1000,
    timestamp: new Date().toISOString(), backdrop: 'studio', light: 'night',
  } } }));
  await expect.poll(() => screens.at(-1)).toEqual({ ...shown, shot: 'face', backdrop: 'studio', light: 'night' });
  await page.getByRole('button', { name: 'Room and light', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Studio', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Day', exact: true }).click();
  const last = { ...shown, shot: 'face', backdrop: 'studio' };
  await expect.poll(() => screens.at(-1)).toEqual(last);

  // Somebody asks for less motion while they look at her: on the device first, then in the app.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => screens.at(-1)).toEqual({ ...last, drawn: 'still' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect.poll(() => screens.at(-1)).toEqual(last);
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Animation enabled', exact: true }).uncheck();
  await expect.poll(() => screens.at(-1)).toEqual({ ...last, drawn: 'still' });
});

test('keeps a long answer off her face on a small phone, and the controls in reach', async ({ page }) => {
  const avatar = keptAvatar();
  await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
  await page.setViewportSize({ width: 360, height: 640 });
  const { sockets } = await attachCluster(page);
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await page.getByRole('button', { name: 'Write a message', exact: true }).click();
  const content = 'Two letters are waiting for you, and one of them made me laugh. '.repeat(8);
  sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event: { type: 'message', data: { role: 'assistant', content, live: true, final: false } } }));
  await expect(page.getByRole('region', { name: 'Canopy says' })).toContainText('one of them made me laugh');
  const [top, voice] = await Promise.all([page.locator('.presence-state').boundingBox(), page.getByRole('button', { name: 'Start hands-free voice' }).boundingBox()]);
  expect(top!.y).toBeGreaterThan(300);
  expect(voice!.y + voice!.height).toBeLessThan(640);
  // The bars of the browser leave less. The choices of the room must not lie over the button that closes them.
  await page.setViewportSize({ width: 360, height: 540 });
  const place = page.getByRole('button', { name: 'Room and light', exact: true });
  await place.click();
  await place.click({ timeout: 5_000 });
  await expect(place).toHaveAttribute('aria-expanded', 'false');
});

test('never shows a body that arrived damaged, and gets it on the next try', async ({ page }) => {
  const avatar = keptAvatar();
  avatar.damage(true);
  await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
  await attachCluster(page);
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('arrived damaged');
  await expect(page.getByRole('button', { name: 'Choose another appearance', exact: true })).toBeVisible();
  avatar.damage(false);
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Bust', exact: true })).toBeEnabled();
});

test('keeps words and drawn sprites on a device without 3D', async ({ page }) => {
  const avatar = keptAvatar();
  await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
  await page.addInitScript(() => { HTMLCanvasElement.prototype.getContext = () => null; });
  const { sockets } = await attachCluster(page);
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('3D rendering is unavailable on this device');
  sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event: { type: 'message', data: { role: 'assistant', content: 'I am still here.', live: false, final: true } } }));
  await expect(page.getByRole('region', { name: 'Canopy says' })).toHaveText('I am still here.');
  await page.getByRole('button', { name: 'Choose another appearance', exact: true }).click();
  await page.getByRole('button', { name: 'Animated sprite', exact: true }).click();
  await page.getByRole('button', { name: 'Close Settings' }).click();
  await expect(page.locator('.avatar-view .avatar-character')).toBeVisible();
});

for (const boundary of ['companion selection', 'socket loss', 'approval polling'] as const) {
  test(`clears another tab’s same-label account state on ${boundary}`, async ({ page }) => {
  const { switchAccount, sockets } = await attachCluster(page);
  await page.getByLabel('Message your companion', { exact: true }).fill('Previous Partner private message');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Reply from Canopy: Previous Partner private message', { exact: true })).toBeVisible();
    await page.getByLabel('Message your companion', { exact: true }).fill('Previous Partner private draft');
    await page.getByRole('button', { name: 'Open settings', exact: true }).click();
    await page.getByRole('button', { name: 'Animated sprite', exact: true }).click();
    await page.getByRole('button', { name: 'Close Settings' }).click();
    if (boundary === 'approval polling') await page.clock.install();
    switchAccount();
    if (boundary === 'companion selection') await selectCompanion(page, 'Meadow');
    else if (boundary === 'socket loss') sockets.get(CANOPY)!.close({ code: 4401, reason: 'Authority changed' });
    else await page.clock.runFor(5000);
    await expect(page.getByLabel('Message your companion', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Open settings', exact: true }).click();
    await expect(page.getByRole('button', { name: 'No avatar', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('main.app-shell')).toHaveAttribute('data-access', 'signed_in');
  });
}

test('keeps thread and draft through a lost connection and picks up the reply that was being written', async ({ page }) => {
  const { cluster, sockets, opened } = await attachCluster(page, { history: [], reply: () => null });
  const composer = page.getByLabel('Message your companion', { exact: true });
  const log = page.getByRole('log');
  await composer.fill('Tell me a story');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await composer.fill('and after that');
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();

  const asked: HistoryRow = { role: 'user', content: 'Tell me a story', createdAt: 1_800_000_000_000 };
  cluster.history = [{ ...asked, pending: true }];
  sockets.get(CANOPY)!.close({ code: 4401, reason: 'authority changed' });
  await expect(page.getByRole('button', { name: 'Avatar', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Thread', exact: true }).click();
  await expect(log.getByText('Canopy is still writing a reply.', { exact: true })).toBeVisible();
  await expect(log.getByText('Tell me a story', { exact: true })).toHaveCount(1);
  await expect(composer).toHaveValue('and after that');
  await expect(composer).toBeEnabled();
  expect(opened).toHaveLength(2);

  cluster.history = [asked, { role: 'assistant', content: 'Once upon a time.', createdAt: 1_800_000_009_000 }];
  await expect(log.getByText('Once upon a time.', { exact: true })).toBeVisible();
  await expect(log.getByText('Canopy is still writing a reply.', { exact: true })).toHaveCount(0);
  await expect(composer).toHaveValue('and after that');

  const stored = await storedOnDevice(page);
  for (const text of ['Tell me a story', 'Once upon a time.', 'and after that']) expect(stored).not.toContain(text);
});

test('shows which message was lost with the connection', async ({ page }) => {
  const { sockets } = await attachCluster(page, { history: [], reply: () => null });
  await page.getByLabel('Message your companion', { exact: true }).fill('Did you get this?');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  sockets.get(CANOPY)!.close({ code: 4403, reason: 'denied' });
  const row = page.getByRole('article').filter({ hasText: 'Did you get this?' });
  await expect(row.getByText('Not answered. Copy it to send it again.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
});

test('comes back by itself when the gateway does', async ({ page }) => {
  const { cluster, sockets, requests } = await attachCluster(page, { history: [] });
  cluster.history = [{ role: 'user', content: 'Said before the restart', createdAt: 1_800_000_000_000 }];
  cluster.available = false;
  sockets.get(CANOPY)!.close({ code: 1012, reason: 'service restart' });
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-access', 'offline');
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeDisabled();
  // Trying again in the background leaves the page alone.
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  const tries = requests.length;
  await expect.poll(() => requests.length, { timeout: 10_000 }).toBeGreaterThan(tries + 1);
  await expect(page.getByRole('button', { name: 'Close Settings' })).toBeVisible();
  cluster.available = true;
  await expect(page.getByText('Said before the restart', { exact: true })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Close Settings' }).click();
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
});

test('opens a new connection when it renews the session, but gives a reply some time first', async ({ page }) => {
  const { cluster, opened, frames } = await attachCluster(page, { history: [], idleMs: 8_000, reply: () => null });
  const composer = page.getByLabel('Message your companion', { exact: true });
  await composer.fill('Take your time');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(() => frames.filter(frame => frame.resource === 'conversation.interact').length).toBe(1);
  // Renewal is due after four seconds, but the companion is still writing.
  await page.waitForTimeout(7_000);
  expect(opened).toHaveLength(1);
  cluster.history = [{ role: 'user', content: 'Take your time', createdAt: 1_800_000_000_000 }];
  await expect.poll(() => opened.length, { timeout: 10_000 }).toBe(2);
  await expect(composer).toBeEnabled();
  await expect(page.getByText('Take your time', { exact: true })).toHaveCount(1);
});

test('leaves a key owner alone, who has no session to renew', async ({ page }) => {
  const { requests, opened } = await attachCluster(page, { provider: 'admin_token', history: [] });
  const approvalReads = () => requests.filter(path => path === '/v1/fleet-auth/approvals').length;
  const before = approvalReads();
  await expect.poll(approvalReads, { timeout: 12_000 }).toBeGreaterThan(before);
  await expect(page.locator('.error-toast')).toHaveCount(0);
  expect(requests.some(path => /\/session\/(?:csrf|refresh)$/u.test(path))).toBe(false);
  expect(opened).toHaveLength(1);
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await expect(page.locator('main.app-shell')).toHaveAttribute('data-access', 'signed_in');
  await expect(page.getByRole('button', { name: 'Log out', exact: true })).toBeVisible();
  await expect(page.getByText('Administrator token · owner', { exact: true })).toHaveCount(0);
});

test('says when nobody is signed in and offers the sign-in page', async ({ page }) => {
  const { signOut, sockets } = await attachCluster(page, { history: [{ role: 'user', content: 'Private words', createdAt: 1 }] });
  await expect(page.getByText('Private words', { exact: true })).toBeVisible();
  signOut();
  sockets.get(CANOPY)!.close({ code: 4401, reason: 'authority changed' });
  await expect(page.getByText('Signed out', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', '/fleet/login/companion-ui');
  await expect(page.getByText('Private words', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeDisabled();
});

test('uses selected local sprite artwork only for its companion', async ({ page }) => {
  await attachCluster(page);
  const names = ['manifest.json', 'expr-mini.png', 'expr-avatar.png', 'tool.png', 'touch.png'];
  const files = await Promise.all(names.map(async name => ({ name,
    mimeType: name.endsWith('.json') ? 'application/json' : 'image/png',
    buffer: await readFile(resolve(import.meta.dirname, '../public/sprites', name)),
  })));
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('button', { name: 'Animated sprite', exact: true }).click();
  await page.getByLabel('Choose sprite pack files').setInputFiles(files);
  await expect(page.getByRole('button', { name: 'Use default artwork', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close Settings' }).click();
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(page.locator('.avatar-view .sprite-image')).toHaveCSS('background-image', /blob:/);
  await page.getByRole('button', { name: 'Thread', exact: true }).click();
  await selectCompanion(page, 'Meadow');
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(page.locator('.avatar-view .sprite-image')).toHaveCount(0);
  await page.getByRole('button', { name: 'Thread', exact: true }).click();
  await selectCompanion(page, 'Canopy');
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  await expect(page.locator('.avatar-view .sprite-image')).toHaveCSS('background-image', /blob:/);
});

test('offers Stop for a typed spoken reply and keeps the chat when synthesis fails', async ({ page }) => {
  const { sockets, frames } = await attachCluster(page);
  await page.getByLabel('Message your companion', { exact: true }).fill('Tell me a story');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Reply from Canopy: Tell me a story', { exact: true })).toBeVisible();
  const socket = sockets.get(CANOPY)!;
  const emit = (event: unknown) => socket.send(JSON.stringify({ schemaVersion: 1, type: 'event', event }));
  const wav = Buffer.alloc(44 + 16000 * 2 * 4);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  emit({ type: 'text', data: 'audio-init' });
  emit({ type: 'audio', data: wav.toString('base64') });
  emit({ type: 'text', data: 'audio-end' });
  await page.getByRole('button', { name: 'Stop voice playback', exact: true }).click();
  expect(frames.some(frame => frame.resource === 'conversation.interrupt')).toBe(true);
  emit({ type: 'error-event', data: { message: 'A provider failure', scope: 'speech' } });
  await expect(page.getByText('Spoken reply unavailable. The text reply is still available in chat.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Message your companion', { exact: true })).toBeEnabled();
  await expect(page.getByText('Reply from Canopy: Previous Partner private message', { exact: true })).toHaveCount(0);
  await page.waitForTimeout(750);
  await expect(page.getByText('Reply from Canopy: Tell me a story', { exact: true })).toBeVisible();
  expect(sockets.get(CANOPY)).toBe(socket);
});

test('keeps the requests of other companions out of the chat and in the companion chooser', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { frames } = await attachCluster(page, { approvals: [{
    companionId: MEADOW, companionDisplayName: 'Meadow', id: 'from-meadow', title: 'Remove a note', redactedContext: 'A bounded request',
    sourceSystem: 'tool-access', attribution: { parentId: MEADOW, parentLabel: 'Meadow' }, action: 'read', scope: 'workspace',
    reason: 'Review requested', grantMode: { kind: 'once' }, requestedAt: new Date().toISOString(), status: 'pending',
  }] });
  const menu = page.getByRole('button', { name: 'Open settings', exact: true });
  await expect(menu.locator('.companion-approval-badge')).toHaveText('1');
  await expect(page.locator('.approval-toast')).toHaveCount(0);
  await menu.click();
  const chooser = page.getByRole('button', { name: 'Choose a companion', exact: true });
  await expect(chooser).toContainText('1 pending');
  await chooser.click();
  await page.locator('.companion-selector .approval-toast').getByRole('button', { name: 'Deny', exact: true }).click();
  await expect.poll(() => frames.find(frame => frame.resource === 'confirmations.resolve')).toEqual({
    companionId: MEADOW, resource: 'confirmations.resolve', body: { id: 'from-meadow', decision: 'deny' },
  });
});

test('opens a picture she made from its own address, however large, and stays connected when it is not there', async ({ page }) => {
  const { sockets, opened, frames } = await attachCluster(page);
  // More than one frame of the socket can carry. What follows the end of a PNG does not matter to a browser.
  const picture = Buffer.concat([await readFile(resolve(import.meta.dirname, '../public/sprites/tool.png')), Buffer.alloc(2 * 1024 * 1024)]);
  const asked: string[] = [];
  let there = false;
  await page.route('**/v1/companions/*/pictures/*', async (route) => {
    asked.push(new URL(route.request().url()).pathname);
    await route.fulfill(there ? { body: picture, contentType: 'image/png' } : { status: 404 });
  });
  sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event: { type: 'artifact.created', data: {
    id: 'art-1', label: 'Lighthouse', mediaType: 'image/png', provenance: 'image_generation', createdAt: new Date().toISOString(), previewable: true,
  } } }));
  const card = page.locator('.artifact-toast');
  await expect(card.getByText('Lighthouse · image/png', { exact: true })).toBeVisible();
  expect(asked).toEqual([]);

  await card.getByRole('button', { name: 'View', exact: true }).click();
  await expect(card.getByText('This picture could not be opened. It may no longer be available here.', { exact: true })).toBeVisible();
  there = true;
  await card.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(card.getByRole('button')).toHaveCount(0);
  expect(await card.getByRole('img', { name: 'Preview of Lighthouse' }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  expect(asked).toEqual(Array.from({ length: 2 }, () => `/v1/companions/${CANOPY}/pictures/art-1`));
  expect(opened).toHaveLength(1);
  expect(frames.filter(frame => frame.resource.startsWith('artifact'))).toEqual([]);
});

test('keeps every approval actionable on a phone while a voice notice is visible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { sockets, frames } = await attachCluster(page);
  await page.getByRole('button', { name: 'Avatar', exact: true }).click();
  const emit = (event: unknown) => sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event }));
  emit({ type: 'error-event', data: { scope: 'speech', message: 'Unavailable' } });
  for (const id of ['first', 'second']) emit({ type: 'approval.requested', data: {
    id, title: `Review ${id} request`, requestedAt: new Date().toISOString(), redactedContext: 'A bounded request', status: 'pending',
    sourceSystem: 'tool-access', attribution: { parentId: CANOPY, parentLabel: 'Canopy' }, action: 'read', scope: 'workspace', reason: 'Review requested', grantMode: { kind: 'once' },
  } });
  const second = page.locator('.approval-toast').filter({ hasText: 'Review second request' });
  await second.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(second.getByText('Approved', { exact: true })).toBeVisible();
  expect(frames.find(frame => frame.resource === 'confirmations.resolve')).toEqual({
    companionId: CANOPY, resource: 'confirmations.resolve', body: { id: 'second', decision: 'approve' },
  });
  const first = page.locator('.approval-toast').filter({ hasText: 'Review first request' });
  await first.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(first.getByText('Denied', { exact: true })).toBeVisible();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  let garden: Awaited<ReturnType<typeof startDevServer>>;
  test.beforeAll(async () => { garden = await startDevServer('admin-ui'); });
  test.afterAll(async () => { await garden?.close(); });

  /** Both pages that show her, from two builds. */
  const PAGES = {
    app: async (page: Page) => {
      await page.goto(`${origin}/companion-ui/#avatar`);
      const view = page.getByRole('button', { name: 'Avatar', exact: true });
      await expect(view).toHaveAttribute('aria-pressed', 'true');
      expect((await view.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    },
    Garden: async (page: Page) => {
      // The Garden around her gets her name, and does without the rest.
      await page.route(/\/garden\/api\/|\/v1\/fleet\/|fonts\.googleapis\.com/u, async (route) => {
        const known = /\/admin\/(?:dashboard|chat\/bootstrap)$/u.test(route.request().url());
        await route.fulfill({ status: known ? 200 : 404, json: { assistantName: 'Canopy' } });
      });
      await page.routeWebSocket('**/garden/api/**', () => undefined);
      await page.goto(`${garden.origin}/companions/${CANOPY}/garden/presence`);
      await expect(page.getByRole('link', { name: 'Open the app', exact: true })).toHaveAttribute('href', '/companion-ui/#avatar', { timeout: 30_000 });
    },
  };
  /** The keyboard of a phone lies over the page and scrolls it. Only the visual viewport tells. */
  const keyboard = async (page: Page, visible: { height: number; offsetTop: number }) => {
    await page.evaluate((next) => {
      Object.assign(window.visualViewport!, next);
      window.visualViewport!.dispatchEvent(new Event('resize'));
    }, visible);
  };
  test('typing in normal Avatar follows the iPhone viewport without remounting the body', async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'visualViewport', { value: Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 }) });
    });
    const avatar = keptAvatar();
    await page.route('**/v1/companions/*/avatar/**', route => avatar.answer(route));
    const { opened } = await attachCluster(page, {}, PAGES.app);
    await expect(page.locator('.companion-stage')).toHaveAttribute('data-phase', 'ready');
    const canvas = page.locator('.companion-stage canvas');
    const original = await canvas.elementHandle();
    const controls = page.locator('.presence-controls');
    await expect(controls.locator('button').last()).toHaveAttribute('aria-label', 'Write a message');
    await page.screenshot({ path: testInfo.outputPath('avatar-controls.png') });
    await page.getByRole('button', { name: 'Write a message' }).tap();
    const input = page.getByLabel('Write to Canopy', { exact: true });
    await input.fill('Typing');
    await keyboard(page, { height: 355, offsetTop: 102 });
    await expect.poll(() => wholePixels(canvas)).toEqual([0, 102, 390, 355]);
    const box = (await input.boundingBox())!;
    expect(box.y + box.height).toBeLessThan(457);
    expect(box.y).toBeGreaterThan(102 + 355 / 2);
    await page.screenshot({ path: testInfo.outputPath('avatar-writing.png') });
    await keyboard(page, { height: 844, offsetTop: 0 });
    await expect.poll(() => wholePixels(canvas)).toEqual([0, 0, 390, 844]);
    expect(await canvas.evaluate((current, previous) => current === previous, original)).toBe(true);
    expect(opened).toHaveLength(1);
  });
  const wholePixels = async (part: Locator) => Object.values((await part.boundingBox())!).map(Math.round);
  /** How much of a control can be seen, with everything it lies in. */
  const opacityOf = async (control: Locator) => await control.evaluate((node) => {
    let opacity = 1;
    for (let part: Element | null = node; part; part = part.parentElement) opacity *= Number(getComputedStyle(part).opacity);
    return opacity;
  });
  /** What can still be seen of the controls that fade, or would be pressed by a touch although nobody sees it. */
  const notFaded = async (page: Page) => await page.locator('[data-full-screen] .fades').evaluateAll(parts => parts.flatMap(part =>
    [part, ...part.querySelectorAll('button, input, select')].filter((control) => {
      const { x, y, width, height } = control.getBoundingClientRect();
      return width > 0 && (getComputedStyle(part).opacity !== '0' || part.contains(document.elementFromPoint(x + width / 2, y + height / 2)));
    }).map(control => control.getAttribute('aria-label') ?? control.className)));

  // Camera controls can fade while a slow device renders or encodes a photo.
  // Wake them just as a person would, without tapping the model or a control.
  const revealCamera = async (page: Page) => {
    const room = page.locator('[data-live-room]');
    if (await room.getAttribute('data-full-screen') === 'quiet') {
      await page.touchscreen.tap(36, 310);
      await expect(room).toHaveAttribute('data-full-screen', 'on');
    }
  };

  test('native AR waits for measured floor, saves and records without a second tap, and stays live', async ({ page }) => {
    await page.route('**/v1/companions/*/avatar/**', route => keptAvatar().answer(route));
    await page.addInitScript(() => {
      let id = 0, placement = 0, x = 0;
      let timer: number | undefined;
      const deliver = () => window.dispatchEvent(new CustomEvent('psfn-ar', { detail: {
        id: ++id, tracking: document.body.dataset.tracking ?? 'scanning', lidar: true, placement,
        floor: [x, 0, -2.3], camera: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1],
        projection: [3.35, 0, 0, 0, 0, 1.55, 0, 0, 0, 0, -1.002, -1, 0, 0, -0.08, 0],
      } }));
      const postMessage = async ({ type, data, frame }: { type: string; data?: string; frame?: number }) => {
        const state = document.body.dataset;
        switch (type) {
          case 'ar.start': timer = window.setInterval(deliver, 33); break;
          case 'ar.place': x = 0.4; state.moves = String(++placement); break;
          case 'ar.stop': window.clearInterval(timer); state.stopped = 'yes'; break;
          case 'photo.pin': state.pin = String(frame); break;
          case 'photo': {
            if (frame === undefined || frame.toString() !== state.pin || !data?.startsWith('iVBOR')) throw new Error('Invalid frame');
            const image = new Image();
            image.src = 'data:image/png;base64,' + data;
            await image.decode();
            const output = document.createElement('canvas');
            const context = output.getContext('2d')!;
            context.drawImage(image, 0, 0, 300, 150);
            const pixels = context.getImageData(0, 0, 300, 150).data;
            if (pixels[3] || !pixels.some((alpha, i) => i % 4 === 3 && alpha > 200)) throw new Error('Missing transparent figure');
            state.saved = 'yes';
            break;
          }
          case 'video.frame':
            if (!data?.startsWith('iVBOR') || frame === undefined) throw new Error('Invalid frame');
            state.video = 'recording';
            break;
          case 'video.stop': state.video = 'saved'; break;
        }
        return { ok: true };
      };
      Object.defineProperty(window, 'webkit', { value: { messageHandlers: { companion: { postMessage } } } });
    });
    const { opened } = await attachCluster(page, {}, PAGES.app);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const body = page.locator('body');
    await button('Room and light').tap();
    await button('Live AR').tap();
    const shutter = button('Take photo');
    const canvas = page.getByRole('img', { name: /Canopy in Live AR/u });
    await expect(shutter).toBeDisabled();
    await expect(canvas).toHaveCSS('opacity', '0');
    expect(await wholePixels(canvas)).toEqual([0, 0, 390, 844]);
    const opaque = await canvas.evaluate(node => {
      const painted: string[] = [];
      for (let el: Element | null = node; el; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.backgroundImage !== 'none' || style.backgroundColor !== 'rgba(0, 0, 0, 0)') painted.push(el.nodeName);
      }
      return painted;
    });
    expect(opaque).toEqual([]);
    await expect(page.locator('video.room-camera')).toHaveCount(0);
    await body.evaluate(node => { node.dataset.tracking = 'placed'; });
    await expect(shutter).toBeEnabled();
    await expect(canvas).toHaveCSS('opacity', '1');
    await expect(page.locator('[data-live-room]')).toHaveAttribute('data-full-screen', 'quiet', { timeout: 10_000 });
    await canvas.tap({ position: { x: 335, y: 640 } });
    await expect(body).toHaveAttribute('data-moves', '1');
    await revealCamera(page);
    await page.getByLabel('Photo mode', { exact: true }).selectOption('photo');
    await expect(page.getByLabel('Photo pose', { exact: true })).toHaveValue('portrait');
    await shutter.tap();
    await expect(body).toHaveAttribute('data-saved', 'yes');
    await expect(page.getByLabel('View photos')).toHaveCount(0);
    await button('Record video').tap();
    await expect(body).toHaveAttribute('data-video', 'recording');
    await body.evaluate(node => { node.dataset.tracking = 'limited'; });
    await expect(shutter).toBeDisabled();
    await expect(canvas).toHaveCount(0);
    await expect(page.locator('.companion-stage canvas')).toHaveCSS('opacity', '0');
    await button('Stop recording').tap();
    await expect(body).toHaveAttribute('data-video', 'saved');
    await revealCamera(page);
    await button('Exit photo mode').tap();
    await expect(body).toHaveAttribute('data-stopped', 'yes');
    expect(opened).toHaveLength(1);
  });

  for (const [name, open] of Object.entries(PAGES)) {
    test.describe(`in the ${name}`, () => {
      test.beforeEach(async ({ page }) => {
        await page.route('**/v1/companions/*/avatar/**', route => keptAvatar().answer(route));
      });

      test('Camera overlay keeps the same conversation, draws her over video and walks to a tap', async ({ page }) => {
        await page.addInitScript(() => {
          // Keep WebKit from discarding the patched MediaDevices wrapper while the avatar loads.
          Object.defineProperty(navigator, 'mediaDevices', { value: navigator.mediaDevices });
          Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
            const scene = document.createElement('canvas');
            const context = scene.getContext('2d')!;
            const stream = scene.captureStream(12);
            const draw = () => {
              // The red margins should be cropped out of both portrait previews and photos.
              context.fillStyle = 'red';
              context.fillRect(0, 0, scene.width, scene.height);
              context.fillStyle = 'teal';
              context.fillRect(75, 0, 150, scene.height);
              if (stream.active) requestAnimationFrame(draw);
            };
            draw();
            return stream;
          } });
        });
        const { opened, frames, bodyShown } = await attachCluster(page, {}, open);
        const button = (label: string) => page.getByRole('button', { name: label, exact: true });
        if (name === 'app') await button('Room and light').tap();
        await button('Overlay').tap();
        const canvas = page.getByRole('img', { name: /Canopy in camera overlay/u });
        await expect(canvas).toBeVisible();
        const room = page.locator('[data-live-room]');
        await expect(room).toHaveAttribute('data-full-screen', 'on');
        const video = page.locator('video.room-camera');
        expect(await wholePixels(video)).toEqual(await wholePixels(canvas));
        const track = await video.evaluateHandle(node => ((node as HTMLVideoElement).srcObject as MediaStream).getVideoTracks()[0]!);
        const silhouette = () => canvas.evaluate(async node => {
          await new Promise(requestAnimationFrame);
          const gl = (node as HTMLCanvasElement).getContext('webgl2')!;
          const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
          const pixels = new Uint8Array(width * height * 4);
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          if (pixels[3]) throw new Error('Opaque backdrop covers the camera');
          let total = 0, count = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i + 3]! < 200) continue;
            total += (i / 4) % width;
            count += 1;
          }
          return { center: total / count / width, area: count / (width * height) };
        });
        const across = async () => (await silhouette()).center;
        await expect.poll(across).toBeCloseTo(0.5, 1);
        const size = (await canvas.boundingBox())!;
        const shutter = button('Take photo');
        const gallery = page.getByLabel('View photos', { exact: true });
        const settings = page.getByLabel('AR settings', { exact: true });
        await expect(button('Center')).toBeHidden();
        await expect(page.getByRole('button', { name: 'Leave full screen' })).toBeHidden();
        await expect.poll(() => opacityOf(button('Exit overlay')), { timeout: 9_000 }).toBe(0);
        expect(await notFaded(page)).toEqual([]);
        expect(await opacityOf(shutter)).toBe(1);
        await canvas.tap({ position: { x: size.width * 0.8, y: size.height * 0.72 } });
        await expect.poll(() => opacityOf(button('Exit overlay'))).toBe(1);
        await expect(settings).toBeInViewport({ ratio: 1 });
        const centered = await silhouette();
        expect(centered.center).toBeCloseTo(0.5, 1);
        if (name === 'app') {
          await canvas.tap({ position: { x: size.width / 2, y: size.height * 0.28 } });
          await expect(page.locator('[data-reaction="headpat"]')).toBeVisible();
        }
        await canvas.tap({ position: { x: size.width * 0.8, y: size.height * 0.72 } });
        await expect.poll(across).toBeGreaterThan(0.69);
        // The fixture is a flat triangle. As it turns back after walking, it can be
        // edge-on for one frame. Wait for the body to face us before taking the JPEG.
        await expect.poll(async () => (await silhouette()).area).toBeGreaterThan(centered.area / 2);
        await page.evaluate(() => {
          Object.defineProperties(navigator, {
            canShare: { value: ({ files }: ShareData) => files?.[0]?.type === 'image/jpeg' },
            share: { value: async ({ files }: ShareData) => {
              if (!navigator.userActivation.isActive || files?.length !== 1) throw new Error('Invalid share');
              if (!document.body.dataset.shared) {
                document.body.dataset.shared = files[0]!.name;
                throw new DOMException('Canceled', 'AbortError');
              }
              throw new DOMException('Unavailable', 'NotAllowedError');
            } },
          });
        });
        await expect(shutter).toBeInViewport({ ratio: 1 });
        const downloaded = page.waitForEvent('download');
        await shutter.tap();
        expect((await downloaded).suggestedFilename()).toMatch(/^Camera-.*\.jpg$/u);
        await expect(gallery).toHaveText('1');
        await expect(button('Share')).toBeHidden();
        await gallery.tap();
        const first = button('Photo 1');
        await expect(first).toHaveAttribute('aria-pressed', 'true');
        const photo = await first.locator('img').evaluate(async node => {
          const image = node as HTMLImageElement;
          await image.decode();
          const copy = document.createElement('canvas');
          const w = copy.width = image.naturalWidth;
          const h = copy.height = image.naturalHeight;
          const context = copy.getContext('2d')!;
          context.drawImage(image, 0, 0);
          const pixels = context.getImageData(0, 0, w, h).data;
          let sum = 0, count = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i]! > pixels[i + 1]! * 1.2 && pixels[i + 2]! > pixels[i + 1]! * 1.2 && pixels[i + 2]! > 80) {
              sum += i / 4 % w;
              count += 1;
            }
          }
          return { aspect: w / h, avatar: sum / count / w, corner: [...pixels.slice(0, 3)], href: image.src };
        });
        expect(photo.aspect).toBeCloseTo(size.width / size.height, 2);
        expect(photo.avatar).toBeGreaterThan(0.65);
        expect(photo.corner[0]).toBeLessThan(8);
        expect(photo.corner[1]).toBeGreaterThan(120);
        expect(photo.corner[2]).toBeGreaterThan(120);
        // Download without a share sheet. Share is still available when explicitly requested.
        await expect(page.locator('body')).not.toHaveAttribute('data-shared');
        await button('Share').tap();
        await expect(page.locator('body')).toHaveAttribute('data-shared', /^Camera-.*\.jpg$/u);
        await expect(first).toHaveAttribute('aria-pressed', 'true');
        await revealCamera(page);
        for (const turn of ['Turn left', 'Turn right', 'Face me']) {
          await expect(button(turn)).toBeInViewport({ ratio: 1 });
          await button(turn).tap();
        }
        await revealCamera(page);
        await settings.tap();
        await button('Center').tap();
        await expect.poll(across).toBeCloseTo(0.5, 1);
        await shutter.tap();
        await expect(gallery).toHaveText('2');
        await gallery.tap();
        await expect(button('Photo 2')).toHaveAttribute('aria-pressed', 'true');
        await first.tap();
        await button('Share').tap();
        const download = page.getByRole('link', { name: 'Download', exact: true });
        await expect(download).toHaveAttribute('href', photo.href);
        const saving = page.waitForEvent('download');
        await download.tap();
        expect((await saving).suggestedFilename()).toMatch(/^Camera-.*\.jpg$/u);
        await button('Remove photo').tap();
        await expect(page.locator('.room-thumbnails img')).toHaveCount(1);
        for (let i = 2; i <= 5; i++) {
          await shutter.tap();
          await expect(gallery).toHaveText(String(i));
          await expect(button('Share')).toBeHidden();
        }
        await gallery.tap();
        await expect(button('Photo 5')).toBeInViewport({ ratio: 1 });
        await expect(button('Share')).toBeInViewport({ ratio: 1 });
        await expect(button('Remove photo')).toBeInViewport({ ratio: 1 });
        expect(await track.evaluate(value => value.readyState)).toBe('live');
        if (name === 'app') await button('Write a message').tap();
        await page.getByRole('textbox', { name: 'Write to Canopy' }).fill('Over here');
        await button(name === 'app' ? 'Send to Canopy' : 'Send').tap();
        await expect.poll(() => frames.filter(frame => frame.resource === 'conversation.interact')).toMatchObject([{ body: { content: 'Over here' } }]);
        expect(bodyShown.at(-1)).toBe(true);
        expect(opened).toHaveLength(1);
        await revealCamera(page);
        await button('Exit overlay').tap();
        await expect(room).toHaveCount(0);
        await expect(page.locator('[data-full-screen]')).toHaveCount(0);
        await expect(video).toHaveCount(0);
        await expect(shutter).toHaveCount(0);
        await expect(page.locator('.room-thumbnails')).toHaveCount(0);
        expect(await track.evaluate(value => value.readyState)).toBe('ended');
        await expect(page.getByRole('img', { name: /Canopy in 3D/u })).toBeVisible();
      });

      test('photo poses, mirrored selfies and scenes share one local gallery', async ({ page }) => {
        await page.addInitScript(() => {
          // Keep WebKit from discarding the patched MediaDevices wrapper while the avatar loads.
          Object.defineProperty(navigator, 'mediaDevices', { value: navigator.mediaDevices });
          Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async (request: MediaStreamConstraints) => {
            const device = (request.video as MediaTrackConstraints).facingMode as ConstrainDOMStringParameters;
            document.body.dataset.lens = String(device.ideal);
            const lens = document.createElement('canvas');
            const draw = lens.getContext('2d')!;
            const stream = lens.captureStream(12);
            const paint = () => {
              draw.fillStyle = 'red';
              draw.fillRect(0, 0, 150, 150);
              draw.fillStyle = 'blue';
              draw.fillRect(150, 0, 150, 150);
              if (stream.active) requestAnimationFrame(paint);
            };
            paint();
            return stream;
          } });
          Object.defineProperties(navigator, {
            canShare: { value: () => true },
            share: { value: async () => { throw new DOMException('Canceled', 'AbortError'); } },
          });
        });
        const { opened, frames } = await attachCluster(page, {}, open);
        const button = (label: string) => page.getByRole('button', { name: label, exact: true });
        const select = (label: string) => page.getByRole('combobox', { name: label, exact: true });
        if (name === 'app') {
          await button('Room and light').tap();
          await button('Photo').tap();
        } else await select('Open photo mode').selectOption('photo');
        const mode = select('Photo mode');
        const pose = select('Photo pose');
        const settings = page.getByLabel('AR settings', { exact: true });
        await expect(mode).toHaveValue('photo');
        await expect(pose).toHaveValue('portrait');
        await expect(page.locator('body')).toHaveAttribute('data-lens', 'environment');
        await pose.selectOption({ label: 'Wave' });
        await revealCamera(page);
        await settings.tap();
        await page.getByLabel('Moment').fill('72');
        await settings.tap();
        await mode.selectOption('selfie');
        const camera = page.locator('video.room-camera');
        await expect(camera).toHaveCSS('transform', 'matrix(-1, 0, 0, 1, 0, 0)');
        await expect(page.locator('body')).toHaveAttribute('data-lens', 'user');
        await expect(pose).toHaveValue('motion:gesture-wave');
        await expect(pose).toBeInViewport({ ratio: 1 });
        const shutter = button('Take photo');
        const gallery = page.getByLabel('View photos', { exact: true });
        await shutter.tap();
        await expect(gallery).toHaveText('1');
        const sides = await gallery.locator('img').evaluate(async node => {
          const image = node as HTMLImageElement;
          await image.decode();
          const bitmap = document.createElement('canvas');
          const draw = bitmap.getContext('2d')!;
          draw.drawImage(image, 0, 0, 300, 150);
          return [8, 292].map(x => [...draw.getImageData(x, 5, 1, 1).data].slice(0, 3));
        });
        expect(sides[0]![2]).toBeGreaterThan(245);
        expect(sides[1]![0]).toBeGreaterThan(245);
        await revealCamera(page);
        await settings.tap();
        await expect(page.getByLabel('Moment')).toHaveValue('72');
        await button('Swap sides').tap();
        await settings.tap();
        await mode.selectOption('scene');
        await expect(camera).toHaveCount(0);
        await revealCamera(page);
        await settings.tap();
        await select('Scene background').selectOption('studio');
        await settings.tap();
        await shutter.tap();
        await expect(gallery).toHaveText('2');
        await revealCamera(page);
        await mode.selectOption('live');
        await expect(pose).toHaveValue('');
        await expect(gallery).toHaveText('2');
        await revealCamera(page);
        await button('Exit overlay').tap();
        await expect(camera).toHaveCount(0);
        expect(opened).toHaveLength(1);
        expect(frames.filter(frame => frame.resource === 'conversation.interact')).toEqual([]);
      });

      test('floor placement exports the chosen pose and drops stale AR links when it changes', async ({ page }) => {
        await page.addInitScript(() => {
          const supports = DOMTokenList.prototype.supports;
          DOMTokenList.prototype.supports = function (feature) {
            return feature === 'ar' || supports.call(this, feature);
          };
        });
        await attachCluster(page, {}, open);
        if (name === 'app') await page.getByRole('button', { name: 'Room and light', exact: true }).tap();
        const floor = page.getByText('Floor placement', { exact: true });
        const pose = page.getByLabel('Photo pose', { exact: true });
        const link = page.getByRole('link', { name: 'Place on floor' });
        await floor.tap();
        await pose.selectOption({ label: 'Wave' });
        await page.getByRole('button', { name: 'Prepare AR pose' }).tap();
        await expect(link).toHaveAttribute('href', /^blob:.*#allowsContentScaling=0$/u);
        await page.getByLabel('Moment').fill('30');
        await expect(link).toHaveCount(0);
        await floor.tap();
        await expect(pose).toHaveValue('');
      });

      test('she fills the window of an iPhone, and nothing is loaded again for it', async ({ page }) => {
        // Safari on an iPhone has real full screen for videos only.
        await page.addInitScript(() => {
          Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' });
          for (const [owner, names] of [[Document.prototype, ['fullscreenEnabled', 'webkitFullscreenEnabled']], [Element.prototype, ['requestFullscreen', 'webkitRequestFullscreen']]] as const) {
            for (const name of names) Reflect.deleteProperty(owner, name);
          }
          Object.defineProperty(window, 'visualViewport', { value: Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 }) });
          // A press takes the focus from the text field there, and the button does not get it.
          window.addEventListener('mousedown', (event) => {
            if (event.defaultPrevented || !(event.target as Element).closest('button:not([tabindex])')) return;
            event.preventDefault();
            (document.activeElement as HTMLElement | null)?.blur();
          });
        });
        const { opened, sockets, frames } = await attachCluster(page, {}, open);
        const body = page.getByRole('img', { name: /^Canopy in 3D/ });
        await expect(page.getByRole('button', { name: 'Bust', exact: true }).or(page.getByRole('button', { name: 'Framing', exact: true })).first()).toBeVisible();
        const picture = await body.elementHandle();
        const enter = page.getByRole('button', { name: 'Full screen', exact: true });
        const { x, y, width, height } = (await enter.boundingBox())!;
        expect([width, height]).toEqual([44, 44]);
        expect(x).toBeGreaterThan(300);
        expect(y).toBeLessThan(300);

        await enter.tap();
        const leave = page.getByRole('button', { name: 'Leave full screen', exact: true });
        await expect(leave).toBeInViewport({ ratio: 1 });
        expect(await wholePixels(body)).toEqual([0, 0, 390, 844]);
        // Neither the page around her nor its navigation is left to be seen or touched.
        for (const corner of [[1, 1], [389, 1], [1, 843], [389, 843], [30, 30]]) {
          expect(await page.evaluate(([left, top]) => document.elementFromPoint(left!, top!)!.closest('[data-full-screen]') !== null, corner)).toBe(true);
        }
        const hint = page.getByText('tap Share, then Add to Home Screen');
        await expect(hint).toBeInViewport({ ratio: 1 });
        await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute('content', 'yes');

        if (name === 'Garden') {
          // A list with the focus stays for somebody who works with the keys, and not where a finger has closed it.
          const light = page.getByLabel('Light', { exact: true });
          await light.focus();
          await page.keyboard.press('Shift');
          await expect.poll(() => notFaded(page), { timeout: 10_000 }).toEqual(['Room and light', 'Room', 'Light', 'Look', 'Overlay', 'Open photo mode']);
          await light.tap();
          await light.selectOption('night');
          await light.tap();
          await expect(light).toBeFocused();
        }
        // Nobody touches anything: she is what one sees. The first touch brings the controls back and presses none of them.
        await expect.poll(() => notFaded(page), { timeout: 10_000 }).toEqual([]);
        const field = page.getByRole('textbox', { name: 'Write to Canopy', exact: true });
        const write = name === 'app' ? page.getByRole('button', { name: 'Write a message', exact: true }) : field;
        const place = (await write.boundingBox())!;
        await page.touchscreen.tap(place.x + place.width / 2, place.y + place.height / 2);
        await expect.poll(() => opacityOf(leave)).toBe(1);
        expect(await page.evaluate(() => document.activeElement!.matches('input, textarea'))).toBe(false);
        await write.tap();
        await field.fill('Here I am');
        const content = 'Two letters are waiting for you, and one of them made me laugh. '.repeat(8);
        sockets.get(CANOPY)!.send(JSON.stringify({ schemaVersion: 1, type: 'event', event: { type: 'message', data: { role: 'assistant', content, live: true, final: false } } }));
        const words = page.getByLabel('Canopy says', { exact: true });
        await expect(words).toContainText('one of them made me laugh');
        // Below her words it would push them over her face.
        await expect(hint).toBeHidden();
        await keyboard(page, { height: 330, offsetTop: 90 });
        expect(await wholePixels(body)).toEqual([0, 90, 390, 330]);
        // Her face is in the upper half of that.
        expect((await words.boundingBox())!.y).toBeGreaterThan(90 + 330 * 0.45);
        for (const { y, height } of [(await field.boundingBox())!, (await leave.boundingBox())!]) {
          expect(y).toBeGreaterThan(90);
          expect(y + height).toBeLessThan(90 + 330);
        }
        // On a small phone on its side they are beside her.
        await page.setViewportSize({ width: 667, height: 331 });
        await keyboard(page, { height: 156, offsetTop: 0 });
        expect((await words.boundingBox())!.x).toBeGreaterThan(667 / 2 + 15);
        await expect(field).toBeInViewport({ ratio: 1 });
        await page.setViewportSize({ width: 390, height: 844 });
        await keyboard(page, { height: 330, offsetTop: 90 });
        await expect.poll(() => opacityOf(leave), { timeout: 10_000 }).toBe(0);
        expect(await opacityOf(field)).toBe(1);
        // The button is still under the finger when that leaves it.
        await page.getByRole('button', { name: name === 'app' ? 'Send to Canopy' : 'Send', exact: true }).tap();
        await expect.poll(() => frames.filter(frame => frame.resource === 'conversation.interact')).toMatchObject([{ body: { content: 'Here I am' } }]);
        await expect(words).toHaveCount(0, { timeout: 15_000 });
        await expect(hint).toBeHidden();
        await keyboard(page, { height: 844, offsetTop: 0 });
        await expect(hint).toBeInViewport({ ratio: 1 });
        await page.getByRole('button', { name: 'Got it', exact: true }).tap();
        await expect(hint).toHaveCount(0);

        await leave.tap();
        await expect(enter).toBeVisible();
        expect(await body.evaluate((node, before) => node === before, picture)).toBe(true);
        expect(opened).toHaveLength(1);
      });

      test('she takes the whole screen where the browser gives it, and comes back with it', async ({ page }) => {
        await attachCluster(page, {}, open);
        const real = async () => await page.evaluate(() => document.fullscreenElement === document.documentElement);
        await page.getByRole('button', { name: 'Full screen', exact: true }).tap();
        await expect.poll(real).toBe(true);
        await expect(page.getByText('Add to Home Screen')).toHaveCount(0);
        // As with the gesture of the browser.
        await page.evaluate(async () => { await document.exitFullscreen(); });
        await expect(page.getByRole('button', { name: 'Full screen', exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Full screen', exact: true }).tap();
        await expect.poll(real).toBe(true);
        await page.getByRole('button', { name: 'Leave full screen', exact: true }).tap();
        await expect.poll(real).toBe(false);
      });
    });
  }
});
