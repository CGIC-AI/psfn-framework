import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, test as base, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';
import { writeZip } from '../src/lib/embodiment/storage/zip.js';
import { HARMLESS } from './browsers.js';

/**
 * What every browser has to show of the built app before anybody may say that it runs there: a picture that is really drawn, figures
 * from files, a hand that follows the person, speech on time, a world that travels, a start without a network, and the editors.
 * With fingers where the browser has them. `node tools/browsers.mjs` in packages/embodiment runs it in all of them.
 */
const APP = resolve(import.meta.dirname, '../../packages/embodiment/app/vite.config.ts');
const SAMPLE = resolve(import.meta.dirname, '../../packages/embodiment/sample');
let directory: string;
let server: PreviewServer;
let address: string;
const serve = (port: number): Promise<PreviewServer> =>
  preview({ configFile: APP, logLevel: 'error', build: { outDir: directory }, preview: { port, strictPort: port !== 0 } });

const test = base.extend<{ press: (one: Locator) => Promise<void> }>({
  press: async ({ isMobile }, use) => { await use(one => (isMobile ? one.tap() : one.click())); },
});
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'embodiment-presence-'));
  await build({ configFile: APP, logLevel: 'error', build: { outDir: directory, emptyOutDir: true } });
  server = await serve(0);
  address = server.resolvedUrls!.local[0]!;
});
test.afterAll(async () => {
  await server?.close();
  await rm(directory, { force: true, recursive: true });
});
// The size of a phone comes from the project, and nothing here takes longer on a small one.
test.use({ viewport: async ({ isMobile, viewport }, use) => { await use(isMobile ? viewport : { width: 960, height: 560 }); } });
test.setTimeout(120_000);

/** Without a graphics card only the plain picture is fluid. */
const drawPlainly = (context: BrowserContext) => context.addInitScript(() => {
  const key = 'psfn-embodiment.settings';
  localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? '{}'), quality: 'light' }));
});
let problems: string[];
test.beforeEach(async ({ context, page }) => {
  await drawPlainly(context);
  problems = [];
  page.on('pageerror', (error) => { if (!HARMLESS.test(error.message)) problems.push(error.message); });
  page.on('console', (message) => { if (message.type() === 'error' && !HARMLESS.test(message.text())) problems.push(message.text()); });
});
test.afterEach(() => { expect(problems).toEqual([]); });

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const mode = (page: Page, name: string) => page.getByRole('navigation', { name: 'Modes' }).getByRole('button', { name });
const status = (page: Page) => page.getByRole('status', { name: 'Save status' });
const part = (page: Page, name: string) => page.getByRole('list', { name: /^Parts of/u }).getByRole('button', { name });
const saved = (page: Page) => expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
const undoes = (page: Page, edit: string) => expect(button(page, `Undo ${edit}`)).toBeEnabled();
type Press = (one: Locator) => Promise<void>;

async function trySample(page: Page, press: Press): Promise<void> {
  await page.goto(address);
  await press(button(page, /^Try the sample/u));
  await saved(page);
}
const importFigure = (page: Page, name: string, buffer: Buffer) => page.getByLabel('Import a figure', { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer });

interface Seen { readonly share: number; readonly height: number }
/** How much of her picture has the colour of her hair and of her skirt, and how far down that is; both from 0 to 1. */
async function look(page: Page): Promise<{ readonly hair: Seen; readonly skirt: Seen; readonly picture: string }> {
  const picture = (await page.locator('canvas').screenshot()).toString('base64');
  return { picture, ...await page.evaluate(async (source) => {
    const image = new Image();
    image.src = `data:image/png;base64,${source}`;
    await image.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    const find = (is: (red: number, green: number, blue: number) => boolean) => {
      let [count, rows] = [0, 0];
      for (let at = 0; at < data.length; at += 4) if (is(data[at]!, data[at + 1]!, data[at + 2]!)) { count += 1; rows += Math.floor(at / 4 / image.width); }
      return { share: count / (data.length / 4), height: rows / Math.max(1, count) / image.height };
    };
    return {
      hair: find((red, green, blue) => red > 110 && red > green * 1.9 && red > blue * 1.9),
      skirt: find((red, green, blue) => green > red * 1.5 && blue > red * 1.4),
    };
  }, picture) };
}
async function expectHer(page: Page): Promise<string> {
  await expect.poll(async () => (await look(page)).skirt.share, { timeout: 15_000 }).toBeGreaterThan(0.01);
  const { hair, skirt, picture } = await look(page);
  expect(hair.share).toBeGreaterThan(0.003);
  // She stands on her feet, whatever a browser thinks of up and down in a picture.
  expect(skirt.height - hair.height).toBeGreaterThan(0.1);
  return picture;
}

test('draws her in her room, moving, and asks nobody else for anything', async ({ page, press, browser, isMobile }, info) => {
  const foreign: string[] = [];
  page.on('request', (request) => { if (!/^(?:blob|data):/u.test(request.url()) && !request.url().startsWith(address)) foreign.push(request.url()); });
  await trySample(page, press);
  const before = await expectHer(page);
  await expect.poll(async () => (await look(page)).picture === before).toBe(false);
  await press(button(page, 'Look here'));
  await expect(page.getByRole('log')).toContainText('Look at you: done.', { timeout: 15_000 });
  expect(foreign).toEqual([]);
  const facts = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2')!;
    const named = gl.getExtension('WEBGL_debug_renderer_info');
    return { agent: navigator.userAgent, renderer: String(gl.getParameter(named ? named.UNMASKED_RENDERER_WEBGL : gl.RENDERER)), ratio: devicePixelRatio, width: innerWidth, height: innerHeight };
  });
  info.annotations.push({ type: 'browser', description: JSON.stringify({ name: browser.browserType().name(), version: browser.version(), ...facts, fingers: isMobile, profile: 'low' }) });
});

test('shows a figure from a package and one from a single file, before anything of them is kept', async ({ page, press }) => {
  const { files } = JSON.parse(await readFile(resolve(SAMPLE, 'avatar.json'), 'utf8')) as { files: readonly { path: string }[] };
  const packed = await writeZip(await Promise.all(['avatar.json', ...files.map(({ path }) => path)].map(async name => ({ name, bytes: new Uint8Array(await readFile(resolve(SAMPLE, name))) }))));
  const shown = page.getByRole('region', { name: 'Preview' });
  await page.goto(address);
  await importFigure(page, 'figure.zip', Buffer.from(await packed.arrayBuffer()));
  await expect(shown).toBeVisible({ timeout: 30_000 });
  await expectHer(page);
  await press(button(page, /^Keep (?:it|her)$/u));
  await saved(page);
  await press(button(page, /^Worlds/u));
  await importFigure(page.getByRole('dialog') as unknown as Page, 'single.vrm', await readFile(resolve(SAMPLE, 'sparse/figure.vrm')));
  await expect(shown).toBeVisible({ timeout: 30_000 });
  expect((await page.locator('canvas').screenshot()).length).toBeGreaterThan(10_000);
  await press(button(page, 'Take back'));
  await expect(shown).toHaveCount(0, { timeout: 30_000 });
  await expectHer(page);
});

/** Where the chosen part of her is, in metres. */
const whereIs = async (page: Page): Promise<readonly number[]> => [...(await page.locator('.editor-facts').innerText()).matchAll(/-?\d+\.\d+/gu)].map(([number]) => Number(number));
/** What can be dragged furthest to the right in her picture, as a mouse finds it that is moved over it. */
const findHandle = (page: Page): Promise<readonly [x: number, y: number]> => page.locator('canvas').evaluate(async (canvas) => {
  const { left, top, width, height } = canvas.getBoundingClientRect();
  for (let x = left + width * 0.9; x > left + width * 0.5; x -= 8) for (let y = top + height * 0.15; y < top + height * 0.7; y += 8) {
    canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y }));
    if (canvas.style.cursor === 'grab') return [x - 3, y + 3] as const;
  }
  throw new Error('Nothing there can be dragged.');
});
/**
 * Leads a finger over the picture. Outside Chromium a test can only tap, so these are events as a browser makes them of a finger,
 * and not a finger: what the browser itself does with one, such as scrolling the page, they do not show.
 */
const leadFinger = (page: Page, [x, y]: readonly [number, number], by: readonly [number, number]) => page.locator('canvas').evaluate(async (canvas, [fromX, fromY, byX, byY]) => {
  const touch = (type: string, share: number): void => {
    canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 5, pointerType: 'touch', isPrimary: true, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1,
      clientX: fromX + byX * share, clientY: fromY + byY * share,
    }));
  };
  touch('pointerdown', 0);
  for (let step = 1; step <= 12; step += 1) { await new Promise(requestAnimationFrame); touch('pointermove', step / 12); }
  await new Promise((done) => { setTimeout(done, 500); });
  touch('pointerup', 1);
}, [x, y, ...by] as const);

test('follows the person who leads her hand, as one edit, and sits down when asked', async ({ page, press, isMobile }, info) => {
  await trySample(page, press);
  await press(mode(page, 'Pose'));
  await press(part(page, 'Left hand'));
  for (const [number, axis, value] of [[0, 'x', 0.3], [1, 'y', 1.15]] as const) {
    const field = page.getByLabel(new RegExp(`^${axis} m`, 'u')).first();
    await field.fill(String(value));
    await field.press('Enter');
    // Her arm takes a moment to get there.
    await expect.poll(async () => Math.abs((await whereIs(page))[number]! - value), { timeout: 15_000 }).toBeLessThan(0.05);
  }
  const at = await findHandle(page);
  const before = await whereIs(page);
  if (isMobile) {
    info.annotations.push({ type: 'emulated', description: 'The finger that leads the hand is made of pointer events.' });
    await leadFinger(page, at, [-8, -35]);
  } else {
    await page.mouse.move(...at);
    await page.mouse.down();
    await page.mouse.move(at[0] - 10, at[1] - 45, { steps: 10 });
    await expect.poll(async () => (await whereIs(page))[1]! - before[1]!).toBeGreaterThan(0.06);
    await page.mouse.up();
  }
  await expect.poll(async () => (await whereIs(page))[1]! - before[1]!).toBeGreaterThan(0.06);
  await undoes(page, 'Move left hand');
  await press(button(page, 'Undo Move left hand'));
  await expect.poll(async () => Math.abs((await whereIs(page))[1]! - before[1]!)).toBeLessThan(0.03);
  await press(mode(page, 'Interact'));
  await press(button(page, 'Sit'));
  await expect(page.getByRole('log')).toContainText('Sit down: done.', { timeout: 25_000 });
});

interface Piece { readonly at: number; readonly asked: number; readonly seconds: number }
interface Heard { readonly pieces: Piece[]; loudness(): number }
/** Writes down which pieces of sound are asked for and when, and listens at the loudspeaker. */
const listen = (page: Page) => page.addInitScript(() => {
  const pieces: Piece[] = [];
  let ear: AnalyserNode | null = null;
  const { start } = AudioBufferSourceNode.prototype;
  const connect = AudioNode.prototype.connect as (this: AudioNode, to: AudioNode, output?: number, input?: number) => AudioNode;
  AudioBufferSourceNode.prototype.start = function (when = 0, ...rest) {
    pieces.push({ at: when, asked: this.context.currentTime, seconds: this.buffer?.duration ?? 0 });
    start.call(this, when, ...rest);
  };
  AudioNode.prototype.connect = function (this: AudioNode, to: AudioNode, ...rest: [number?, number?]) {
    if (to instanceof AudioDestinationNode) connect.call(this, ear ??= new AnalyserNode(to.context, { fftSize: 2048 }));
    return connect.call(this, to, ...rest);
  } as AudioNode['connect'];
  Object.assign(window, { heard: { pieces, loudness: () => {
    const wave = new Float32Array(2048);
    ear?.getFloatTimeDomainData(wave);
    return wave.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
  } } satisfies Heard });
});
declare global { interface Window { heard: Heard } }

test('says a line on the clock of the loudspeaker, without a gap, and falls silent at once', async ({ page, press }) => {
  await listen(page);
  await trySample(page, press);
  expect(await page.evaluate(() => window.heard.pieces)).toEqual([]);
  await press(button(page, 'Turn sound on'));
  await expect(button(page, 'Mute')).toBeVisible();
  const loudness = () => page.evaluate(() => window.heard.loudness());
  await press(button(page, 'Say hello aloud'));
  await expect.poll(loudness, { timeout: 10_000, intervals: [50] }).toBeGreaterThan(0.02);
  await expect(page.getByRole('status', { name: 'Caption' })).toHaveText("Hello! It's good to see you.");
  await expect(button(page, 'Say hello aloud')).toBeEnabled({ timeout: 15_000 });
  const pieces = await page.evaluate(() => window.heard.pieces);
  expect(pieces.reduce((sum, { seconds }) => sum + seconds, 0)).toBeGreaterThan(1.5);
  for (const [number, { at, asked }] of pieces.entries()) {
    expect(at, 'a piece is asked for before it is its turn').toBeGreaterThanOrEqual(asked);
    const last = pieces[number - 1];
    if (last) expect(Math.abs(at - last.at - last.seconds), 'one piece begins where the last one ends').toBeLessThan(0.001);
  }
  await press(button(page, 'Say hello aloud'));
  await expect.poll(loudness, { timeout: 10_000, intervals: [50] }).toBeGreaterThan(0.02);
  await press(button(page, 'Stop everything'));
  await page.waitForTimeout(400);
  for (let moment = 0; moment < 5; moment += 1) { expect(await loudness()).toBeLessThan(0.001); await page.waitForTimeout(100); }
});

const inOther = async (browser: Browser, like: BrowserContext, options: object, task: (page: Page) => Promise<void>): Promise<void> => {
  const context = await browser.newContext(options);
  await drawPlainly(context);
  // Two of her at once are more than a machine without a graphics card can draw in time.
  for (const page of like.pages()) await page.close();
  try { await task(await context.newPage()); } finally { await context.close(); }
};

test('takes a world along to another browser, where it starts again without a network', async ({ page, press, browser, context, isMobile, hasTouch, viewport }) => {
  await trySample(page, press);
  await press(mode(page, 'Look'));
  await press(page.getByText('Jacket', { exact: true }));
  await expect(button(page, /^Undo .*jacket/iu)).toBeEnabled();
  await press(button(page, /^Worlds\./u));
  const [file] = await Promise.all([page.waitForEvent('download'), press(button(page, 'Export Sample'))]);
  const world = await file.path();
  await inOther(browser, context, { viewport, hasTouch, ...isMobile && { isMobile } }, async (there) => {
    await there.goto(address);
    await there.getByLabel('Import a world', { exact: true }).setInputFiles(world);
    const inside = there.getByRole('region', { name: 'What is in this world' });
    await expect(inside).toContainText('AGPL-3.0-only');
    await press(inside.getByRole('button', { name: 'Open it' }));
    await saved(there);
    await there.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 30_000 });
    // The server itself is gone, which also ends what a service worker could still fetch.
    const port = Number(new URL(address).port);
    await server.close();
    try {
      await expect(fetch(address)).rejects.toThrow();
      await there.reload();
      await press(button(there, /^Resume /u));
      await expect(status(there)).toBeVisible({ timeout: 30_000 });
      await press(mode(there, 'Look'));
      await expect(there.getByRole('radio', { name: 'Jacket' })).toBeChecked();
      expect((await there.locator('canvas').screenshot()).length).toBeGreaterThan(10_000);
    } finally { server = await serve(port); }
  });
});

test('edits a pose, a motion, the room and her clothes, and finds all of it again', async ({ page, press }) => {
  await trySample(page, press);
  await press(mode(page, 'Pose'));
  await press(part(page, 'Left hand'));
  await press(page.getByLabel('Pin it'));
  await undoes(page, 'Pin left hand');
  await page.getByLabel('Name').fill('Standing');
  await press(button(page, 'Save pose'));
  await undoes(page, 'Save Standing');
  await press(mode(page, 'Motion'));
  await page.getByLabel('Name').fill('Greeting');
  await press(button(page, 'New motion'));
  await expect(page.getByRole('list', { name: 'Motions' })).toContainText('Greeting');
  await press(mode(page, 'Room'));
  await press(button(page, 'Seat'));
  await undoes(page, 'Add seat');
  await press(mode(page, 'Look'));
  await press(page.getByText('Dungarees', { exact: true }));
  await expect(page.getByRole('radio', { name: 'Dungarees' })).toBeChecked();
  await expect(status(page)).toHaveText('Not saved yet');
  await saved(page);
  await page.reload();
  await press(button(page, /^Resume /u));
  await expect(status(page)).toBeVisible({ timeout: 30_000 });
  await press(mode(page, 'Look'));
  await expect(page.getByRole('radio', { name: 'Dungarees' })).toBeChecked();
  await press(mode(page, 'Room'));
  await expect(page.getByRole('list', { name: 'Things' }).getByRole('button', { name: /^Seat Fixed/u })).toBeVisible();
  await press(mode(page, 'Motion'));
  await expect(page.getByRole('list', { name: 'Motions' })).toContainText('Greeting');
  await press(mode(page, 'Pose'));
  await expect(page.getByRole('list', { name: 'Saved poses' })).toContainText('Standing');
});
