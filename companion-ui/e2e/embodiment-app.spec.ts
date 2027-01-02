import { spawn } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { build, preview, resolveConfig, type PreviewServer, type Rollup } from 'vite';
import type { FakeHeadset } from '../src/lib/embodiment/immersive/headset-fixture.js';
import { writeZip } from '../src/lib/embodiment/storage/zip.js';
import { HARMLESS, needsChromium } from './browsers.js';

declare global { interface Window { headset: FakeHeadset } }

/** The app of the engine, as it is built for somebody who has nothing else of PSFN. */
const APP = resolve(import.meta.dirname, '../../packages/embodiment/app/vite.config.ts');
const SAMPLE = resolve(import.meta.dirname, '../../packages/embodiment/sample');
let directory: string;
let server: PreviewServer;
let address: string;

const serve = (port: number): Promise<PreviewServer> =>
  preview({ configFile: APP, logLevel: 'error', build: { outDir: directory }, preview: { port, strictPort: port !== 0 } });

test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'embodiment-app-'));
  await build({ configFile: APP, logLevel: 'error', build: { outDir: directory, emptyOutDir: true } });
  server = await serve(0);
  address = server.resolvedUrls!.local[0]!;
});
test.afterAll(async () => {
  await server?.close();
  await rm(directory, { force: true, recursive: true });
});

/** Her picture is small and plain, because journeys have many steps and a machine for tests may have no graphics card. */
test.use({ viewport: { width: 960, height: 560 } });
const drawPlainly = (context: BrowserContext) => context.addInitScript(() => {
  const key = 'psfn-embodiment.settings';
  localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? '{}'), quality: 'light' }));
});
test.beforeEach(({ context }) => drawPlainly(context));

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const mode = (page: Page, name: string) => page.getByRole('navigation', { name: 'Modes' }).getByRole('button', { name });
const status = (page: Page) => page.getByRole('status', { name: 'Save status' });
async function trySample(page: Page): Promise<void> {
  await page.goto(address);
  await button(page, /^Try the sample/u).click();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
}
async function resume(page: Page): Promise<void> {
  await button(page, /^Resume /u).click();
  await expect(status(page)).toBeVisible({ timeout: 30_000 });
}
async function wear(page: Page, garment: string): Promise<void> {
  await mode(page, 'Look').click();
  await page.getByText(garment, { exact: true }).click();
  await expect(page.getByRole('radio', { name: garment })).toBeChecked();
  // She puts it on first, and only then it is an edit.
  await undoes(page, `Put on ${garment.toLowerCase()}`);
}

/** A disk that is full when a test says so. */
const makeDisk = (page: Page) => page.addInitScript(() => {
  const { put } = IDBObjectStore.prototype;
  IDBObjectStore.prototype.put = function (...given) {
    if ((window as { full?: boolean }).full && this.name === 'documents') throw new DOMException('Full.', 'QuotaExceededError');
    return put.apply(this, given);
  };
});
const fillDisk = (page: Page, full: boolean) => page.evaluate((now) => { Object.assign(window, { full: now }); }, full);
/** Shows somebody new, who is not kept yet. */
async function showNew(page: Page, name = 'Somebody new.vrm'): Promise<void> {
  await button(page, /^Worlds/u).click();
  await page.getByRole('dialog').getByLabel('Import a figure', { exact: true }).setInputFiles({ name, mimeType: 'model/gltf-binary', buffer: await readFile(resolve(SAMPLE, 'sparse/figure.vrm')) });
  await expect(page.getByRole('region', { name: 'Preview' })).toBeVisible({ timeout: 30_000 });
}

/** Spoils the newest save, as a disk might. */
async function damageLastSave(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const done = <T>(request: IDBRequest<T>): Promise<T> => new Promise((good, bad) => { request.onsuccess = () => { good(request.result); }; request.onerror = () => { bad(request.error); }; });
    const db = await done(indexedDB.open('psfn-worlds'));
    const store = db.transaction(['revisions', 'documents'], 'readwrite');
    const all = await done(store.objectStore('revisions').getAll()) as { readonly snapshot: string }[];
    await done(store.objectStore('documents').put(new ArrayBuffer(3), all.at(-1)!.snapshot));
    db.close();
  });
}
/** What the newest save says that she does by herself. */
const savedActivity = (page: Page) => page.evaluate(async () => {
  const done = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => { request.onsuccess = () => { resolve(request.result); }; request.onerror = () => { reject(request.error!); }; });
  const db = await done(indexedDB.open('psfn-worlds'));
  const from = db.transaction(['revisions', 'documents']);
  const revisions = await done(from.objectStore('revisions').getAll()) as { revision: number; snapshot: string }[];
  const newest = revisions.reduce((a, b) => (a.revision > b.revision ? a : b));
  const bytes = await done(from.objectStore('documents').get(newest.snapshot)) as ArrayBuffer;
  db.close();
  return (JSON.parse(new TextDecoder().decode(bytes)) as { activity?: unknown }).activity;
});

/** What she is to do is told in numbers, as somebody without a pointer would. */
async function fill(page: Page, label: string, value: string): Promise<void> {
  const field = page.getByLabel(new RegExp(`^${label} (?:m|°)`, 'u')).first();
  await field.fill(value);
  await field.press('Enter');
}
const part = (page: Page, name: string) => page.getByRole('list', { name: 'Parts of the figure' }).getByRole('button', { name });
const undoes = (page: Page, edit: string) => expect(button(page, `Undo ${edit}`)).toBeEnabled();
/** Where the chosen part of her really is, in metres, and how far that is from where it shall be, in centimetres. */
async function whereIs(page: Page): Promise<readonly number[]> {
  return [...(await page.locator('.editor-facts').innerText()).matchAll(/-?\d+\.\d+/gu)].map(([number]) => Number(number));
}
/** Until the chosen part keeps still. On a slow computer it goes on for a while, and a mouse that looks for it comes too late. */
async function rests(page: Page): Promise<void> {
  // She breathes, so what is told in whole centimetres may change by one at any time.
  await expect.poll(async () => {
    const before = await whereIs(page);
    await page.waitForTimeout(300);
    return Math.max(...(await whereIs(page)).map((now, at) => Math.abs(now - before[at]!)));
  }, { timeout: 15_000 }).toBeLessThan(0.015);
}
async function holdHand(page: Page, x: number, y: number): Promise<void> {
  const hand = part(page, 'Left hand');
  if (await hand.getAttribute('aria-pressed') !== 'true') await hand.click();
  for (const [axis, label, wanted] of [[0, 'x', x], [1, 'y', y]] as const) {
    await fill(page, label, String(wanted));
    // Her arm takes a moment to get there.
    await expect.poll(async () => Math.abs((await whereIs(page))[axis]! - wanted), { timeout: 15_000 }).toBeLessThan(0.03);
  }
  await rests(page);
}
async function savePose(page: Page, name: string): Promise<void> {
  await page.getByLabel('Name').fill(name);
  await button(page, 'Save pose').click();
  await expect(page.getByText(`The figure holds ${name}.`)).toBeVisible();
}
/** Two poses, and a motion with three keys of them. */
async function makeMotion(page: Page): Promise<void> {
  await mode(page, 'Pose').click();
  await holdHand(page, 0.4, 1.2);
  await savePose(page, 'Arm up');
  await holdHand(page, 0.4, 0.95);
  await savePose(page, 'Arm out');
  await mode(page, 'Motion').click();
  await page.getByLabel('Name').fill('Greeting');
  await button(page, 'New motion').click();
  for (const [tick, pose] of [['60', 'Arm out'], ['120', 'Arm up']] as const) {
    await page.getByRole('slider', { name: 'Moment' }).fill(tick);
    await button(page, /^Add key at/u).click();
    await page.getByRole('combobox', { name: 'Pose' }).selectOption({ label: pose });
  }
  await expect(page.getByRole('list', { name: 'Motions' })).toContainText('3 keys');
}
/** Finds what can be dragged in a part of the picture, as a pointer does that is moved over it. */
async function findHandle(page: Page, [left, top, right, bottom]: readonly [number, number, number, number]): Promise<readonly [number, number]> {
  const canvas = page.locator('canvas');
  const over = async (x: number, y: number): Promise<boolean> => {
    await page.mouse.move(x, y);
    return canvas.evaluate(one => new Promise<boolean>((done) => { requestAnimationFrame(() => { done(getComputedStyle(one).cursor === 'grab'); }); }));
  };
  for (let y = top; y < bottom; y += 6) for (let x = left; x < right; x += 6) {
    if (!await over(x, y) || !await over(x + 4, y + 4)) continue;
    // It may just have passed by on its way to where it belongs.
    await page.waitForTimeout(300);
    if (await over(x + 3, y + 3) && await over(x + 4, y + 4)) return [x + 4, y + 4];
  }
  throw new Error('Nothing there can be dragged.');
}

test('shows her in a furnished room, without asking anybody else for anything', async ({ page }) => {
  const [foreign, problems]: [string[], string[]] = [[], []];
  page.on('request', (request) => { if (!/^(?:blob|data):/u.test(request.url()) && !request.url().startsWith(address)) foreign.push(request.url()); });
  page.on('pageerror', (error) => { problems.push(error.message); });
  page.on('console', (message) => { if (message.type() === 'error' && !HARMLESS.test(message.text())) problems.push(message.text()); });
  await trySample(page);
  const points = await page.locator('canvas').screenshot();
  expect(points.length).toBeGreaterThan(20_000);
  await button(page, 'Look here').click();
  await expect(page.getByRole('log')).toContainText('Look at you: done.', { timeout: 15_000 });
  await expect(button(page, 'Turn sound on')).toBeVisible();
  await page.getByLabel('The exact words').fill('stop');
  await button(page, 'Ask').click();
  await expect(button(page, 'Sit')).toBeDisabled();
  await button(page, 'Resume').click();
  await expect(button(page, 'Sit')).toBeEnabled();
  expect(foreign).toEqual([]);
  expect(problems).toEqual([]);
});

test('comes back as it was left: what she wears, and where she sits', async ({ page }) => {
  await trySample(page);
  await wear(page, 'Jacket');
  await page.getByLabel('Name').fill('Going out');
  await button(page, 'Save look').click();
  await mode(page, 'Interact').click();
  await button(page, 'Sit').click();
  await expect(page.getByRole('log')).toContainText('Sit down: done.', { timeout: 25_000 });
  await expect(status(page)).toHaveText('Not saved yet');
  await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  // What belongs to the world is saved with it and not beside it.
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['psfn-embodiment.settings']);
  expect(await savedActivity(page)).toMatchObject({ of: 'avatar' });
  await resume(page);
  await mode(page, 'Look').click();
  await expect(page.getByRole('radio', { name: 'Jacket' })).toBeChecked();
  await expect(button(page, 'Going out')).toBeVisible();
  await mode(page, 'Interact').click();
  // Only somebody who sits can get up.
  await button(page, 'Stand').click();
  await expect(page.getByRole('log')).toContainText('Stand up: done.', { timeout: 15_000 });
});

test('takes back an edit with a key, but not while somebody writes', async ({ page }) => {
  await trySample(page);
  await wear(page, 'Jacket');
  await page.getByRole('textbox').first().focus();
  await page.keyboard.press('Control+z');
  await expect(page.getByRole('radio', { name: 'Jacket' })).toBeChecked();
  await mode(page, 'Look').focus();
  await page.keyboard.press('Control+z');
  await expect(page.getByRole('radio', { name: 'Jacket' })).not.toBeChecked();
  await expect(button(page, /^Redo ./u)).toBeEnabled();
});

test('goes on without a network', async ({ page }) => {
  test.slow();
  await trySample(page);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 30_000 });
  // The server itself is gone, which also ends what a service worker could still fetch.
  const port = Number(new URL(address).port);
  await server.close();
  try {
    await expect(fetch(address)).rejects.toThrow();
    await page.reload();
    await resume(page);
    await expect(page.getByRole('log')).toBeVisible();
    await page.reload();
    await button(page, /^Try the sample/u).click();
    await expect(button(page, 'Worlds. Sample 2 is open')).toBeVisible({ timeout: 30_000 });
    // An editor that was never opened before is there too.
    await mode(page, 'Look').click();
    await expect(page.getByRole('radio', { name: 'Jacket' })).toBeVisible();
    await mode(page, 'Pose').click();
    await expect(part(page, 'Left hand')).toBeVisible();
    await mode(page, 'Room').click();
    await expect(page.getByRole('list', { name: 'Things' })).toContainText('Desk');
    await mode(page, 'Motion').click();
    await expect(page.getByRole('list', { name: 'Motions' })).toContainText('Good news');
    await wear(page, 'Jacket');
    await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
    await button(page, /^Worlds\./u).click();
    const [file] = await Promise.all([page.waitForEvent('download'), button(page, 'Export Sample 2').click()]);
    expect((await readFile(await file.path())).length).toBeGreaterThan(100_000);
    await damageLastSave(page);
    await page.reload();
    await button(page, 'Open the one before').click();
    await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
  } finally { server = await serve(port); }
  const kept = await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).map(({ url }) => url)))).flat());
  expect(kept.length).toBeGreaterThan(40);
  expect(kept.every(url => url.startsWith(address))).toBe(true);
});

test('lets only one tab save, and keeps the work of the other one as a copy', async ({ page, context }) => {
  await trySample(page);
  // Two of her at once are a lot to draw without a graphics card, so one tab waits for the other.
  await button(page, 'Pause').click();
  const second = await context.newPage();
  await second.goto(address);
  await resume(second);
  await expect(status(second)).toHaveText('Read only');
  await button(second, 'Look around').click();
  await expect(button(second, 'Keep mine as a copy')).toHaveCount(0);
  await button(second, 'Choose').click();
  await wear(second, 'Dungarees');
  await button(second, 'Pause').click();
  await button(page, 'Go on').click();
  await wear(page, 'Jacket');
  await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
  await button(second, 'Keep mine as a copy').click();
  await expect(button(second, 'Worlds. Sample copy is open')).toBeVisible();
  await expect(status(second)).toHaveText('Saved');
  await page.reload();
  // Both are there, each with its own clothes.
  await button(page, 'Worlds').click();
  await button(page, 'Open Sample').click();
  await mode(page, 'Look').click();
  await expect(page.getByRole('radio', { name: 'Jacket' })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Dungarees' })).not.toBeChecked();
  await expect(second.getByRole('radio', { name: 'Dungarees' })).toBeChecked();
});

test('refuses a broken figure and a broken world, and keeps what was there', async ({ page }) => {
  await trySample(page);
  const choose = async (field: string, name: string, buffer: Buffer): Promise<void> => {
    await button(page, /^Worlds\./u).click();
    await page.getByLabel(field, { exact: true }).setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
  };
  await choose('Import a figure', 'broken.vrm', Buffer.from('this is no model'));
  await expect(page.getByRole('alert')).toContainText('not a valid', { timeout: 30_000 });
  await expect(button(page, 'Worlds. Sample is open')).toBeVisible();
  await mode(page, 'Look').click();
  await expect(page.getByRole('radio', { name: 'Jacket' })).toBeVisible();
  await choose('Import a world', 'broken.zip', Buffer.from('this is no archive, although it is long enough to be one'));
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Nothing was changed.');
  await expect(button(page, 'Rename Sample')).toBeVisible();
});

test('shows somebody new as a preview that can be taken back or kept', async ({ page }) => {
  test.slow();
  await trySample(page);
  await wear(page, 'Jacket');
  await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
  await showNew(page);
  // The edits belong to the world from before, which nobody sees now.
  await page.locator('canvas').focus();
  await page.keyboard.press('Control+z');
  await expect(page.getByRole('region', { name: 'Preview' })).toContainText('What it has to do without');
  await button(page, 'Take back').click();
  await expect(button(page, /^Undo ./u)).toBeEnabled({ timeout: 30_000 });
  await expect(page.getByRole('radio', { name: 'Jacket' })).toBeChecked();
  await showNew(page);
  await button(page, 'Keep it').dblclick();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
  // A second one would come a little later.
  await page.waitForTimeout(2000);
  await button(page, /^Worlds\./u).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: /^Export /u })).toHaveCount(2);
  await page.keyboard.press('Escape');
  await mode(page, 'Look').click();
  await expect(page.getByRole('radio', { name: 'Jacket' })).toHaveCount(0);
});

test('moves a world to a browser that has never seen it', async ({ page, browser }) => {
  test.slow();
  await trySample(page);
  await wear(page, 'Jacket');
  await button(page, /^Worlds\./u).click();
  const [file] = await Promise.all([page.waitForEvent('download'), button(page, 'Export Sample').click()]);
  const other = await browser.newContext();
  await drawPlainly(other);
  try {
    const there = await other.newPage();
    await there.goto(address);
    await there.getByLabel('Import a world', { exact: true }).setInputFiles(await file.path());
    const inside = there.getByRole('region', { name: 'What is in this world' });
    await expect(inside).toContainText('AGPL-3.0-only', { timeout: 30_000 });
    await inside.getByRole('button', { name: 'Open it' }).click();
    await expect(status(there)).toHaveText('Saved', { timeout: 30_000 });
    await mode(there, 'Look').click();
    await expect(there.getByRole('radio', { name: 'Jacket' })).toBeChecked();
  } finally { await other.close(); }
});

test('offers the save before one that is damaged', async ({ page }) => {
  await trySample(page);
  await wear(page, 'Jacket');
  await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
  await damageLastSave(page);
  await page.reload();
  await expect(page.getByText('The last save of Sample is damaged')).toBeVisible();
  await button(page, 'Open the one before').click();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
  await mode(page, 'Look').click();
  await expect(page.getByRole('radio', { name: 'Jacket' })).not.toBeChecked();
});

test('says when the disk is full, offers a way out, and saves when there is room again', async ({ page }) => {
  await makeDisk(page);
  await trySample(page);
  await fillDisk(page, true);
  await wear(page, 'Jacket');
  await expect(status(page)).toHaveText('Could not save', { timeout: 10_000 });
  const alert = page.getByRole('alert').filter({ hasText: 'storage of this browser is full' });
  await expect(alert.getByRole('button', { name: 'Export the last save' })).toBeVisible();
  await expect(alert.getByRole('button', { name: 'Clean up' })).toBeVisible();
  await fillDisk(page, false);
  await alert.getByRole('button', { name: 'Try again' }).click();
  await expect(status(page)).toHaveText('Saved');
});

test('throws nothing away that could not be saved before the person says so', async ({ page }) => {
  test.slow();
  await makeDisk(page);
  await trySample(page);
  await page.reload();
  await button(page, /^Try the sample/u).click();
  await expect(button(page, 'Worlds. Sample 2 is open')).toBeVisible({ timeout: 30_000 });
  await fillDisk(page, true);
  await wear(page, 'Jacket');
  const leave = async (): Promise<void> => {
    await button(page, /^Worlds\./u).click();
    await button(page, 'Open Sample').click();
    await expect(page.getByRole('alert')).toContainText('would be lost', { timeout: 10_000 });
  };
  await leave();
  await button(page, 'Stay here').click();
  await expect(button(page, 'Worlds. Sample 2 is open')).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Jacket' })).toBeChecked();
  await leave();
  await fillDisk(page, false);
  await button(page, 'Try again').click();
  await expect(button(page, 'Worlds. Sample is open')).toBeVisible({ timeout: 30_000 });
  await button(page, /^Worlds\./u).click();
  await button(page, 'Open Sample 2').click();
  await expect(button(page, 'Worlds. Sample 2 is open')).toBeVisible({ timeout: 30_000 });
  await mode(page, 'Look').click();
  await expect(page.getByRole('radio', { name: 'Jacket' })).toBeChecked();
  // Somebody whose disk stays full is not kept here for ever.
  await mode(page, 'Interact').click();
  await fillDisk(page, true);
  await wear(page, 'Dungarees');
  await showNew(page);
  await button(page, 'Keep it').click();
  await button(page, 'Go on without them').click();
  await expect(button(page, 'Worlds. PSFN sample figure sparse is open')).toBeVisible({ timeout: 30_000 });
});

test('keeps showing whoever was asked for last, however late somebody else arrives', async ({ page }) => {
  // Not by a route: by then a service worker may answer, and its requests are none of the page.
  await page.addInitScript(() => {
    const { fetch } = window;
    const gate = new Promise((open) => { Object.assign(window, { arrive: open }); });
    let asked = false;
    window.fetch = async (...given) => {
      const late = !asked && /\.vrm$/u.test(String(given[0]));
      asked ||= late;
      if (late) await gate;
      return fetch(...given);
    };
  });
  await page.goto(address);
  await button(page, /^Try the sample/u).click();
  await showNew(page);
  await page.evaluate(() => { (window as unknown as { arrive: () => void }).arrive(); });
  // More than the sample takes to be there.
  await page.waitForTimeout(12_000);
  await expect(page.getByRole('region', { name: 'Preview' })).toBeVisible();
  await button(page, 'Keep it').click();
  await expect(button(page, 'Worlds. PSFN sample figure sparse is open')).toBeVisible({ timeout: 30_000 });
});

test('is directed by a controller only as far as the person allows, and keeps its token nowhere', async ({ page }) => {
  const peer = spawn(process.execPath, [resolve(SAMPLE, '../peer/peer.mjs'), '--port', '0', '--origin', new URL(address).origin]);
  let told = '';
  peer.stdout.on('data', (data: Buffer) => { told += data.toString(); });
  const logged: string[] = [];
  page.on('console', (message) => { logged.push(message.text()); });
  try {
    await expect.poll(() => told).toMatch(/address \S+\s+token \S+/u);
    const [, where, token] = /address (\S+)\s+token (\S+)/u.exec(told)!;
    await trySample(page);
    await page.getByText('Controller', { exact: true }).click();
    await page.getByLabel('Address').fill('wss://example.org/');
    await page.getByLabel('Token that it shows').fill(token!);
    await button(page, 'Connect').click();
    await expect(page.getByRole('group', { name: 'Approve this address' })).toContainText('example.org');
    await button(page, 'Cancel').click();
    await page.getByLabel('Address').fill(where!);
    await button(page, 'Connect').click();
    await expect(page.getByRole('status', { name: 'Controller status' })).toHaveText('Connected');
    await expect(page.getByRole('log')).toContainText('A request of the controller', { timeout: 15_000 });
    const kept = await page.evaluate(async () => JSON.stringify({ ...localStorage, ...sessionStorage }) + document.documentElement.outerHTML + [...document.querySelectorAll('input')].map(({ value }) => value).join());
    expect(kept + logged.join()).not.toContain(token);
    await button(page, 'Disconnect the controller').click();
    await expect(page.getByRole('status', { name: 'Controller status' })).toHaveText('Not connected');
    await expect(button(page, 'Disconnect the controller')).toHaveCount(0);
    expect(told).toContain('connected');
  } finally { peer.kill(); }
});

test('is silent until somebody asks for sound, and then says a line to its end', async ({ page }) => {
  await trySample(page);
  await expect(button(page, 'Say hello aloud')).toBeDisabled();
  await button(page, 'Turn sound on').click();
  await expect(button(page, 'Mute')).toBeVisible();
  await button(page, 'Say hello aloud').click();
  await expect(page.getByRole('status', { name: 'Caption' })).toHaveText("Hello! It's good to see you.");
  await expect(page.getByRole('log')).toContainText('The greeting is over.', { timeout: 10_000 });
});

test('measures the pictures that she really gets, and draws what the engine works with when asked', async ({ page }) => {
  await trySample(page);
  await button(page, 'Settings and more').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Diagnostics' }).click();
  const line = (name: string) => dialog.locator('.measured > div').filter({ hasText: name }).locator('dd');
  await expect(line('Time of a picture')).toContainText('a second', { timeout: 10_000 });
  await expect(line('Steps left out')).toHaveText(/^\d+ of [1-9]\d*$/u);
  await expect(line('The lips follow')).toHaveText('nothing');
  const choice = dialog.getByLabel('Draw the solid shapes');
  await choice.check();
  await page.waitForTimeout(500);
  await expect(choice).toBeChecked();
  await expect(line('Last error')).toHaveText('none');
  for (const [name, value] of [
    ['Draw calls', /^[1-9]\d*$/u], ['Triangles', /^[1-9]\d{3,}$/u], ['Textures', /^[1-9]\d*, \d+ MiB$/u], ['Simulation of one step', /ms$/u], ['The body follows', 'its own movements'], ['The app is', 'running'],
  ] as const) await expect(line(name)).toHaveText(value);
});

test('greets aloud with a wave once sound is on, and in writing before', async ({ page }) => {
  await page.addInitScript(() => {
    const { start } = AudioBufferSourceNode.prototype;
    Object.assign(window, { played: 0 });
    AudioBufferSourceNode.prototype.start = function (...given) {
      Object.assign(window, { played: (window as unknown as { played: number }).played + (this.buffer?.duration ?? 0) });
      start.apply(this, given);
    };
  });
  const played = () => page.evaluate(() => (window as unknown as { played: number }).played);
  const log = page.getByRole('log');
  await trySample(page);
  await button(page, 'Hello').click();
  await expect(page.getByRole('status', { name: 'Caption' })).toHaveText("Hello! It's good to see you.");
  await expect(log).toContainText('Wave: done.', { timeout: 15_000 });
  expect(await played()).toBe(0);
  await button(page, 'Turn sound on').click();
  await expect(button(page, 'Mute')).toBeVisible();
  await button(page, 'Hello').click();
  // The log names the silent line from before as well, so only the sound itself says when this one is there.
  await expect.poll(played, { timeout: 15_000 }).toBeGreaterThan(1);
});

test('brings her back at the press of a button when the graphics card has gone for good', async ({ page }) => {
  await trySample(page);
  await wear(page, 'Jacket');
  await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
  await page.locator('canvas').evaluate((canvas: HTMLCanvasElement) => { canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext(); });
  await expect(button(page, 'Start the picture again')).toBeEnabled({ timeout: 20_000 });
  // The card is still away at the first attempt.
  await page.evaluate(() => {
    const { getContext } = HTMLCanvasElement.prototype;
    HTMLCanvasElement.prototype.getContext = (() => { HTMLCanvasElement.prototype.getContext = getContext; return null; }) as typeof getContext;
  });
  await button(page, 'Start the picture again').click();
  await expect(button(page, 'Start the picture again')).toBeEnabled();
  await button(page, 'Start the picture again').click();
  await expect(button(page, 'Start the picture again')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator('.waiting[data-on]')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator('canvas')).toHaveCount(1);
  await expect(page.getByRole('radio', { name: 'Jacket' })).toBeChecked();
  expect((await page.locator('canvas').screenshot()).length).toBeGreaterThan(20_000);
  await mode(page, 'Interact').click();
  await button(page, 'Look here').click();
  await expect(page.getByRole('log')).toContainText('Look at you: done.', { timeout: 15_000 });
});

test('renames a world, and removes one only after asking', async ({ page }) => {
  await trySample(page);
  await button(page, /^Worlds\./u).click();
  await button(page, 'Rename Sample').click();
  await page.getByLabel('New name for Sample').fill('Zoë, in winter');
  await page.getByRole('dialog').getByRole('button', { name: 'Rename', exact: true }).click();
  await expect(button(page, 'Export Zoë, in winter')).toBeVisible();
  await expect(button(page, 'Export Sample')).toHaveCount(0);
  await page.reload();
  await button(page, 'Worlds').click();
  await button(page, 'Remove Zoë, in winter').click();
  await button(page, 'Keep it').click();
  await expect(button(page, 'Open Zoë, in winter')).toBeVisible();
  await button(page, 'Remove Zoë, in winter').click();
  await button(page, 'Remove it').click();
  await expect(page.getByText('There are none yet.')).toBeVisible();
});

test.describe('on a phone', () => {
  test.use({ hasTouch: true, isMobile: true });
  test.skip(({ browserName }) => browserName === 'firefox', 'unsupported: Playwright has no phone with Firefox.');
  for (const [name, viewport] of [['upright', { width: 390, height: 844 }], ['on its side', { width: 844, height: 390 }]] as const) {
    test(`keeps her and every control in reach ${name}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await trySample(page);
      for (const control of ['Pause', 'Stop everything', 'Undo', 'Redo', 'Reset view', 'Turn sound on']) await expect(button(page, control)).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      const small = await page.locator('button:visible, summary:visible, input:visible').evaluateAll(all => all
        .map(one => ({ name: one.getAttribute('aria-label') ?? one.textContent, box: (one.closest('label') ?? one).getBoundingClientRect() }))
        .filter(({ box }) => box.width < 43.9 || box.height < 43.9).map(one => one.name));
      expect(small).toEqual([]);
      const high = async (): Promise<number> => (await page.locator('canvas').boundingBox())!.height * (await page.locator('canvas').boundingBox())!.width;
      const before = await high();
      await mode(page, 'Interact').click();
      await expect(page.locator('#inspector')).toBeHidden();
      expect(await high()).toBeGreaterThan(before * 1.3);
    });
  }

  test('follows a finger that leads her hand', async ({ page }) => {
    needsChromium(page, 'Only Chromium lets a test touch the screen with its fingers.');
    await page.setViewportSize({ width: 390, height: 844 });
    await trySample(page);
    await mode(page, 'Pose').tap();
    await holdHand(page, 0.45, 1.15);
    const [x, y] = await findHandle(page, [255, 110, 320, 180]);
    const before = await whereIs(page);
    const fingers = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: readonly { x: number; y: number }[]) => fingers.send('Input.dispatchTouchEvent', { type, touchPoints: [...touchPoints] });
    await touch('touchStart', { x, y });
    for (let at = 1; at <= 10; at += 1) await touch('touchMove', { x: x - at, y: y - at * 4 });
    await expect.poll(async () => (await whereIs(page))[1]! - before[1]!).toBeGreaterThan(0.08);
    await touch('touchEnd');
    await undoes(page, 'Move left hand');
    await mode(page, 'Interact').tap();
    await button(page, 'Sit').tap();
    await expect(page.getByRole('log')).toContainText('Sit down: done.', { timeout: 25_000 });
  });

  /** Fingers, as a screen tells of them. Each call names all that are down, so one that is missing in it was lifted. */
  async function fingersOf(page: Page) {
    needsChromium(page, 'Only Chromium lets a test touch the screen with its fingers.');
    const fingers = await page.context().newCDPSession(page);
    return (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: readonly { x: number; y: number; id: number }[]) => fingers.send('Input.dispatchTouchEvent', { type, touchPoints: [...touchPoints] });
  }

  test('lets a second finger change the depth of a hand, or give the drag up', async ({ page }) => {
    test.slow();
    await page.setViewportSize({ width: 390, height: 844 });
    await trySample(page);
    await mode(page, 'Pose').tap();
    await holdHand(page, 0.45, 1.15);
    const [x, y] = await findHandle(page, [255, 110, 320, 180]);
    const before = await whereIs(page);
    const touch = await fingersOf(page);
    const held = { x: x - 8, y: y - 20, id: 1 };
    await touch('touchStart', { x, y, id: 1 });
    for (let at = 1; at <= 8; at += 1) await touch('touchMove', { x: x - at, y: y - at * 2.5, id: 1 });
    const slider = (await page.getByRole('slider', { name: 'Depth of what you drag' }).boundingBox())!;
    const thumb = { x: slider.x + slider.width / 2, y: slider.y + slider.height / 2, id: 2 };
    await touch('touchStart', held, thumb);
    for (let at = 1; at <= 8; at += 1) await touch('touchMove', held, { ...thumb, y: thumb.y + at * 4 });
    await expect.poll(async () => (await whereIs(page))[2]! - before[2]!, { timeout: 10_000 }).toBeGreaterThan(0.05);
    await touch('touchMove', held);
    const cancel = (await page.getByRole('group', { name: 'While you drag' }).getByRole('button', { name: 'Cancel' }).boundingBox())!;
    await touch('touchStart', held, { x: cancel.x + cancel.width / 2, y: cancel.y + cancel.height / 2, id: 3 });
    await touch('touchMove', held);
    await touch('touchEnd');
    await expect.poll(async () => Math.hypot(...(await whereIs(page)).slice(0, 3).map((value, axis) => value - before[axis]!)), { timeout: 10_000 }).toBeLessThan(0.05);
    // It was given up, so there is nothing to take back but what was there before.
    await undoes(page, 'Place left hand');
  });

  test('covers none of the buttons at hand with what the other hand needs, on a small phone either', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await trySample(page);
    await mode(page, 'Pose').tap();
    const over = (await page.getByRole('group', { name: 'While you drag' }).boundingBox())!;
    const tools = (await page.getByRole('toolbar').boundingBox())!;
    expect(over.y + over.height).toBeLessThanOrEqual(tools.y);
  });

  test('turns the view with one finger beside the figure, and comes closer with two', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await trySample(page);
    await page.waitForTimeout(800);
    const before = await seen(page);
    const touch = await fingersOf(page);
    await touch('touchStart', { x: 40, y: 120, id: 1 });
    for (let at = 1; at <= 12; at += 1) await touch('touchMove', { x: 40 + at * 14, y: 120, id: 1 });
    await touch('touchEnd');
    await page.waitForTimeout(1200);
    const turned = await seen(page);
    expect(apart(before.points, turned.points)).toBeGreaterThan(4);
    const two = (gap: number) => [{ x: 30 + gap, y: 110 - gap / 2, id: 1 }, { x: 30, y: 110, id: 2 }].map(one => ({ ...one, x: one.id === 1 ? 330 - 60 + gap : 120 - gap / 2, y: 130 }));
    await touch('touchStart', ...two(0));
    for (let at = 1; at <= 12; at += 1) await touch('touchMove', ...two(at * 5));
    await touch('touchEnd');
    await page.waitForTimeout(1200);
    expect((await seen(page)).hair).toBeGreaterThan(turned.hair * 1.2);
  });

  test('has its panel at the lower edge, clear of what the device needs there', async ({ page }) => {
    needsChromium(page, 'Only Chromium lets a test say how much of the screen the device needs.');
    await page.setViewportSize({ width: 390, height: 844 });
    const device = await page.context().newCDPSession(page);
    await device.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, topMax: 47, bottom: 34, bottomMax: 34 } });
    await trySample(page);
    const [panel, modes, stage] = [(await page.locator('#inspector').boundingBox())!, (await page.getByRole('navigation', { name: 'Modes' }).getByRole('button').first().boundingBox())!, (await page.locator('canvas').boundingBox())!];
    expect(panel.width).toBe(390);
    expect(panel.y).toBeGreaterThan(stage.y + stage.height * 0.8);
    expect(modes.y).toBeGreaterThanOrEqual(panel.y + panel.height - 1);
    expect(modes.y + modes.height).toBeLessThanOrEqual(844 - 34);
    await expect(button(page, 'Settings and more')).toBeInViewport({ ratio: 1 });
    expect((await button(page, 'Settings and more').boundingBox())!.y).toBeGreaterThanOrEqual(47);
  });
});

test('has its panel docked at the right of the picture on a desk, over its whole height', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await trySample(page);
  const [panel, stage] = [(await page.locator('#inspector').boundingBox())!, (await page.locator('canvas').boundingBox())!];
  expect(panel.x).toBeGreaterThanOrEqual(stage.x + stage.width);
  expect(panel.x + panel.width).toBeGreaterThan(1260);
  expect(panel.height).toBeGreaterThan(700);
});

test('poses a hand while both feet stay planted, and keeps the pose under a name', async ({ page }) => {
  await trySample(page);
  await mode(page, 'Pose').click();
  for (const foot of ['Left foot', 'Right foot']) {
    await part(page, foot).click();
    await page.getByLabel('Pin it').click();
    await expect(part(page, foot)).toContainText('Pinned to the room, turn locked');
  }
  const planted = await whereIs(page);
  await holdHand(page, 0.4, 1.2);
  await undoes(page, 'Place left hand');
  await fill(page, 'roll z', '35');
  // She breathes, so a hand that nobody has pinned is never quite still.
  await expect.poll(async () => Math.abs(Number(await page.getByLabel(/^roll z/u).inputValue()) - 35), { timeout: 15_000 }).toBeLessThan(8);
  await page.getByLabel('Pin it').click();
  await expect(part(page, 'Left hand')).toContainText('Pinned to the room');
  await undoes(page, 'Pin left hand');
  await savePose(page, 'Reaching up');
  await undoes(page, 'Save Reaching up');

  // It is the foot itself that is asked, and not only where it shall be.
  await part(page, 'Right foot').click();
  const after = await whereIs(page);
  for (const [at, value] of planted.entries()) expect(Math.abs(after[at]! - value)).toBeLessThan(at === 3 ? 1 : 0.015);
  await button(page, 'Undo Save Reaching up').click();
  await expect(page.getByRole('list', { name: 'Saved poses' })).not.toContainText('Reaching up');
  await button(page, 'Undo Pin left hand').click();
  await expect(part(page, 'Left hand')).toContainText('Free');
  await button(page, 'Redo Pin left hand').click();
  await button(page, 'Redo Save Reaching up').click();
  await button(page, 'Back to its own movements').click();
  await expect(part(page, 'Right foot')).toContainText('Free');
  await page.getByRole('list', { name: 'Saved poses' }).getByRole('button', { name: 'Reaching up' }).click();
  await button(page, 'Take it').click();
  await expect(part(page, 'Right foot')).toContainText('Pinned to the room');
  await part(page, 'Left hand').click();
  await expect.poll(async () => (await whereIs(page))[1]).toBeGreaterThan(1.15);
});

test('moves her hand and her desk with the mouse, each as one edit', async ({ page }) => {
  test.slow();
  await trySample(page);
  await mode(page, 'Pose').click();
  await holdHand(page, 0.45, 1.15);
  const [x, y] = await findHandle(page, [465, 160, 510, 195]);
  const before = await whereIs(page);
  await page.mouse.down();
  await page.mouse.move(x - 15, y - 50, { steps: 10 });
  await expect.poll(async () => (await whereIs(page))[1]! - before[1]!).toBeGreaterThan(0.08);
  await page.mouse.up();
  await undoes(page, 'Move left hand');
  await button(page, 'Undo Move left hand').click();
  await undoes(page, 'Place left hand');
  // Her arm goes back first, and the ring with it.
  await expect.poll(async () => Math.abs((await whereIs(page))[1]! - before[1]!), { timeout: 15_000 }).toBeLessThan(0.01);
  await rests(page);
  await page.getByText('Turns it', { exact: true }).click();
  const [ringX, ringY] = await findHandle(page, [420, 110, 480, 165]);
  await page.mouse.down();
  await page.mouse.move(ringX + 25, ringY + 25, { steps: 10 });
  await page.mouse.up();
  await undoes(page, 'Turn left hand');

  await mode(page, 'Room').click();
  await page.getByRole('list', { name: 'Things' }).getByRole('button', { name: /^Desk Fixed/u }).click();
  const place = page.getByLabel(/^x m/u).first();
  const stood = await place.inputValue();
  // The view takes a moment to show the whole room.
  await page.waitForTimeout(1200);
  await page.mouse.move(610, 268);
  await page.mouse.down();
  await page.mouse.move(580, 310, { steps: 10 });
  await page.mouse.up();
  await undoes(page, 'Move desk');
  expect(await place.inputValue()).not.toBe(stood);
  await button(page, 'Undo Move desk').click();
  await expect(place).toHaveValue(stood);
});

test('furnishes her room, takes it back, and finds it again after a reload', async ({ page }) => {
  await trySample(page);
  await mode(page, 'Room').click();
  const things = page.getByRole('list', { name: 'Things' });
  await things.getByRole('button', { name: /^Desk Fixed/u }).click();
  await fill(page, 'x', '1.5');
  await undoes(page, 'Move desk');
  await button(page, 'Seat').click();
  await undoes(page, 'Add seat');
  await expect(things.getByRole('button', { name: /^Seat Fixed/u })).toBeVisible();
  // It is put where she does not stand, so that she need not make way.
  await expect(page.getByText('it has made way')).toHaveCount(0);
  await button(page, 'Undo Add seat').click();
  await expect(things.getByRole('button', { name: /^Seat Fixed/u })).toHaveCount(0);
  await button(page, 'Redo Add seat').click();
  await expect(things.getByRole('button', { name: /^Seat Fixed/u })).toBeVisible();
  await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await resume(page);
  await mode(page, 'Room').click();
  await expect(things.getByRole('button', { name: /^Seat Fixed/u })).toBeVisible();
  await things.getByRole('button', { name: /^Desk Fixed/u }).click();
  await expect(page.getByLabel(/^x m/u).first()).toHaveValue('1.5');
});

test('makes a motion with three keys, scrubs it and plays it to its end', async ({ page }) => {
  test.slow();
  await trySample(page);
  await makeMotion(page);
  const time = page.locator('.editor-time');
  const moment = page.getByRole('slider', { name: 'Moment' });
  await moment.fill('90');
  await expect(time).toHaveText(/^1\.5/u);
  await moment.fill('0');
  await button(page, 'Play').click();
  await expect(button(page, 'Pause')).toHaveCount(2);
  await expect(button(page, 'Play')).toBeVisible({ timeout: 15_000 });
  await expect(moment).toHaveValue(await moment.getAttribute('max') ?? '');
  await undoes(page, 'Change key 3');
  // What she held before is hers again once nobody plays anything.
  await mode(page, 'Pose').click();
  await expect(page.getByText('The figure holds Arm out.')).toBeVisible();
  await part(page, 'Left hand').click();
  await expect.poll(async () => Math.abs((await whereIs(page))[1]! - 0.95)).toBeLessThan(0.03);

  await mode(page, 'Motion').click();
  await moment.fill('0');
  await button(page, 'Play').click();
  await button(page, 'Stop everything').click();
  await expect(button(page, 'Play')).toBeDisabled();
  const stopped = await time.innerText();
  await page.waitForTimeout(500);
  await expect(time).toHaveText(stopped);
  await button(page, 'Resume').click();
  // Whoever pauses the whole stage ends the motion, and she still has her pose.
  await button(page, 'Play').click();
  await page.getByRole('toolbar').getByRole('button', { name: 'Pause' }).click();
  await button(page, 'Go on').click();
  await mode(page, 'Interact').click();
  await page.getByLabel('The exact words').fill('how are you');
  await button(page, 'Ask').click();
  await expect(page.getByRole('log')).toContainText('You can choose');
  await mode(page, 'Pose').click();
  await expect(page.getByText('The figure holds Arm out.')).toBeVisible();
  await part(page, 'Left hand').click();
  await expect.poll(async () => Math.abs((await whereIs(page))[1]! - 0.95)).toBeLessThan(0.03);
});

test('has her pose again when something else than the panel ends a motion', async ({ page }) => {
  test.slow();
  await trySample(page);
  await mode(page, 'Pose').click();
  await holdHand(page, 0.4, 1.2);
  await savePose(page, 'Arm up');
  await mode(page, 'Motion').click();
  await page.getByLabel('Name').fill('Greeting');
  await button(page, 'New motion').click();
  await mode(page, 'Pose').click();
  await holdHand(page, 0.4, 0.95);
  const height = async (): Promise<number> => {
    await mode(page, 'Interact').click();
    await mode(page, 'Pose').click();
    await part(page, 'Left hand').click();
    return (await whereIs(page))[1]!;
  };
  await mode(page, 'Motion').click();
  await button(page, 'Play').click();
  // The graphics card takes the picture away and gives it back.
  await page.locator('canvas').evaluate(async (canvas: HTMLCanvasElement) => {
    const card = canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!;
    card.loseContext();
    await new Promise((done) => { setTimeout(done, 500); });
    card.restoreContext();
  });
  await expect(button(page, 'Play')).toBeVisible();
  await expect.poll(height, { timeout: 15_000 }).toBeCloseTo(0.95, 1);
  await mode(page, 'Motion').click();
  await page.getByRole('slider', { name: 'Moment' }).fill('30');
  // What undo brings back is not overtaken by the pose from before the motion.
  await button(page, 'Undo Place left hand').click();
  await expect.poll(height, { timeout: 15_000 }).toBeCloseTo(1.2, 1);
});

test('gives up a pose to fetch a cup, and finds it where it stood after a reload', async ({ page }) => {
  await trySample(page);
  await mode(page, 'Pose').click();
  await holdHand(page, 0.4, 1.2);
  await wear(page, 'Jacket');
  await mode(page, 'Interact').click();
  const log = page.getByRole('log');
  await button(page, 'Pick up cup').click();
  await undoes(page, 'Give up the pose');
  await expect(log).toContainText('Pick it up: done.', { timeout: 25_000 });
  await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await resume(page);
  await mode(page, 'Look').click();
  await expect(page.getByRole('radio', { name: 'Jacket' })).toBeChecked();
  // What was in her hand stands on the desk again, and she goes on from there.
  await mode(page, 'Interact').click();
  await button(page, 'Set it down').click();
  await expect(log).toContainText('There is nothing to put down.');
  await button(page, 'Pick up cup').click();
  await expect(log).toContainText('Pick it up: done.', { timeout: 25_000 });
  await button(page, 'Set it down').click();
  await expect(log).toContainText(/down: done\./u, { timeout: 25_000 });
});

test('takes poses, motions and furniture along to another browser', async ({ page, browser }) => {
  test.slow();
  await trySample(page);
  await mode(page, 'Pose').click();
  await holdHand(page, 0.4, 1.2);
  await savePose(page, 'Arm up');
  await mode(page, 'Motion').click();
  await page.getByLabel('Name').fill('Greeting');
  await button(page, 'New motion').click();
  await mode(page, 'Room').click();
  await button(page, 'Seat').click();
  await undoes(page, 'Add seat');
  await button(page, /^Worlds\./u).click();
  const [download] = await Promise.all([page.waitForEvent('download'), button(page, 'Export Sample').click()]);
  const file = await download.path();
  // Two of her at once are more than a machine without a graphics card can draw in time.
  await page.goto('about:blank');
  const other = await browser.newContext();
  await drawPlainly(other);
  try {
    const there = await other.newPage();
    await there.goto(address);
    await there.getByLabel('Import a world', { exact: true }).setInputFiles(file);
    await there.getByRole('region', { name: 'What is in this world' }).getByRole('button', { name: 'Open it' }).click();
    await expect(status(there)).toHaveText('Saved', { timeout: 30_000 });
    await mode(there, 'Room').click();
    await expect(there.getByRole('list', { name: 'Things' }).getByRole('button', { name: /^Seat Fixed/u })).toBeVisible();
    await mode(there, 'Motion').click();
    await there.getByRole('list', { name: 'Motions' }).getByRole('button', { name: /^Greeting/u }).click();
    await button(there, 'Play').click();
    await expect(button(there, 'Play')).toBeVisible({ timeout: 15_000 });
    await mode(there, 'Pose').click();
    await expect(there.getByRole('list', { name: 'Saved poses' })).toContainText('Arm up');
  } finally { await other.close(); }
});

test('reads a figure that was packed into one file', async ({ page }) => {
  const folder = resolve(SAMPLE, 'sparse');
  const names = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(one => one.isFile()).map(one => resolve(one.parentPath, one.name));
  const packed = await writeZip(await Promise.all(names.map(async name => ({ name: `sparse/${name.slice(folder.length + 1)}`, bytes: new Uint8Array(await readFile(name)) }))));
  await page.goto(address);
  await page.getByLabel('Import a figure', { exact: true }).setInputFiles({ name: 'sparse.zip', mimeType: 'application/zip', buffer: Buffer.from(await packed.arrayBuffer()) });
  await expect(page.getByRole('region', { name: 'Preview' })).toBeVisible({ timeout: 30_000 });
  await button(page, 'Keep it').click();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
});

test('goes with the person into a headset, where her hand is taken by hand', async ({ page }) => {
  // A headset made of script. What a real one does with it, no test here can say.
  const [{ output: [script] }] = await build({
    configFile: false, logLevel: 'error',
    build: { write: false, lib: { entry: resolve(import.meta.dirname, '../src/lib/embodiment/immersive/headset-fixture.ts'), formats: ['iife'], name: 'Scripted' } },
  }) as [Rollup.RollupOutput];
  await page.addInitScript(`${script.code}; window.headset = new Scripted.FakeHeadset().install();`);
  await trySample(page);
  await mode(page, 'Pose').click();
  await holdHand(page, 0.4, 0.95);
  const hand = await whereIs(page);
  await button(page, 'Step into the room').click();
  await expect(button(page, 'Leave the headset')).toBeVisible();
  await page.evaluate(async ([x = 0, y = 0, z = 0]) => {
    const { headset } = window;
    const { left, right } = headset.hands;
    const pictures = async (count: number): Promise<void> => {
      for (let at = 0; at < count; at += 1) { headset.picture(33); await new Promise((next) => { setTimeout(next, 5); }); }
    };
    await pictures(20);
    left.place.set(-0.28, 1.05, -0.3);
    // She stands a step and a half in front of the person, and looks at them.
    right.place.set(x, y, z - 1.5);
    headset.connect(left, right);
    await pictures(5);
    right.press('squeeze');
    for (let at = 0; at < 20; at += 1) { right.place.y += 0.01; await pictures(1); }
    await pictures(10);
    right.release('squeeze');
    await pictures(10);
  }, hand);
  await undoes(page, 'Move left hand');
  await button(page, 'Leave the headset').click();
  await expect(button(page, 'Step into the room')).toBeVisible();
  // She stays as she was left, and the flat page goes on with her.
  await expect.poll(async () => (await whereIs(page))[1], { timeout: 15_000 }).toBeGreaterThan(1.05);
});

test('keeps the name, the modes and the state of the save apart in every window', async ({ page }) => {
  await trySample(page);
  await button(page, 'Pause').click();
  for (const [width, height] of [[1280, 800], [1120, 700], [960, 560], [800, 600], [768, 1024]] as const) {
    await page.setViewportSize({ width, height });
    await expect(status(page), `${width} × ${height}`).toBeVisible();
    for (const one of [button(page, 'Worlds. Sample is open'), ...['Interact', 'Pose', 'Room', 'Motion', 'Look'].map(name => mode(page, name)), button(page, 'Settings and more'), status(page)]) {
      // It stops here when something else lies over it.
      await one.click({ trial: true, timeout: 5000 });
    }
  }
});

test('still has worlds, settings and numbers where nothing can be drawn', async ({ page }) => {
  await trySample(page);
  await page.addInitScript(() => { HTMLCanvasElement.prototype.getContext = () => null; });
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('cannot draw in 3D');
  await expect(page.locator('.welcome img')).toBeVisible();
  await expect(page.locator('.welcome canvas')).toBeHidden();
  await button(page, 'Worlds').click();
  const [file] = await Promise.all([page.waitForEvent('download'), button(page, 'Export Sample').click()]);
  expect(file.suggestedFilename()).toBe('Sample.zip');
  await button(page, 'Diagnostics').click();
  await expect(page.getByRole('dialog')).toContainText('Last error');
});

/* What the picture shows, by its colours: the sample wears a teal skirt and has red hair, and the room has a wooden floor. */

const COLOURS = ['teal', 'hair', 'wood', 'wall'] as const;
/** Shares of a part of the picture that have these colours, 0 to 1, and a small copy of it. */
async function seen(page: Page, place = page.locator('canvas')): Promise<Readonly<Record<typeof COLOURS[number], number>> & { readonly points: readonly number[] }> {
  const picture = (await place.screenshot()).toString('base64');
  return page.evaluate(async (data) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), one => one.charCodeAt(0))], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(160, Math.round(160 * bitmap.height / bitmap.width));
    const pen = canvas.getContext('2d')!;
    pen.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const { data: rgba } = pen.getImageData(0, 0, canvas.width, canvas.height);
    const found = { teal: 0, hair: 0, wood: 0, wall: 0 };
    const points: number[] = [];
    for (let at = 0; at < rgba.length; at += 4) {
      const [r = 0, g = 0, b = 0] = rgba.subarray(at, at + 3);
      points.push(r, g, b);
      if (g > r * 1.5 && b > r * 1.4) found.teal += 1;
      else if (r > g * 1.6 && r > 110 && r > b * 1.7) found.hair += 1;
      else if (r > g * 1.15 && g > b * 1.12) found.wood += 1;
      else if (r > 130 && Math.abs(r - g) < 30 && Math.abs(g - b) < 30) found.wall += 1;
    }
    const all = rgba.length / 4;
    return { teal: found.teal / all, hair: found.hair / all, wood: found.wood / all, wall: found.wall / all, points };
  }, picture);
}
/** How different two pictures are on average, 0 to 255. */
const apart = (one: readonly number[], other: readonly number[]): number => one.reduce((sum, value, at) => sum + Math.abs(value - other[at]!), 0) / one.length;
const sampleIsAlive = (page: Page) => expect(page.locator('.welcome[data-alive]')).toBeAttached({ timeout: 30_000 });
/** Counts what the page fetches, and holds or fails what a test wants. A service worker may answer a route, so it is done in the page. */
const watchFetches = (page: Page, what: 'hold' | 'fail' | 'count', pattern = '\\.vrm$') => page.addInitScript(([how, wanted]) => {
  const { fetch } = window;
  const gate = new Promise<void>((open) => { Object.assign(window, { mend: () => { Object.assign(window, { mended: true }); open(); } }); });
  Object.assign(window, { fetches: 0, mended: false });
  window.fetch = async (...given) => {
    if (!new RegExp(wanted!, 'u').test(String(given[0]))) return fetch(...given);
    Object.assign(window, { fetches: (window as unknown as { fetches: number }).fetches + 1 });
    if (!(window as unknown as { mended: boolean }).mended && how === 'hold') await gate;
    if (!(window as unknown as { mended: boolean }).mended && how === 'fail') throw new TypeError('The network is away.');
    return fetch(...given);
  };
}, [what, pattern]);
const fetches = (page: Page) => page.evaluate(() => (window as unknown as { fetches: number }).fetches);
const mend = (page: Page) => page.evaluate(() => { (window as unknown as { mend: () => void }).mend(); });

test('shows a picture of the sample at once, lets it come alive in the same place, and goes on with that very stage', async ({ page }) => {
  await watchFetches(page, 'hold');
  await page.setViewportSize({ width: 1100, height: 760 });
  await page.goto(address);
  const picture = page.locator('.welcome img');
  await expect(picture).toBeVisible();
  const still = await seen(page, picture);
  expect(still.teal).toBeGreaterThan(0.05);
  const place = await picture.boundingBox();
  await expect(page.locator('.welcome[data-alive]')).toHaveCount(0);
  await mend(page);
  await sampleIsAlive(page);
  await page.waitForTimeout(1000);
  // The living picture lies over the other one and shows the same.
  expect(await page.locator('.welcome canvas').boundingBox()).toEqual(place);
  const alive = await seen(page, page.locator('.welcome canvas'));
  for (const colour of COLOURS) expect(Math.abs(alive[colour] - still[colour]), colour).toBeLessThan(0.08);
  // Nobody has chosen anything, so nothing is kept.
  expect(await page.evaluate(() => localStorage.getItem('psfn-embodiment.settings'))).not.toContain('"last":"');
  await page.locator('canvas').evaluate((canvas) => { Object.assign(canvas, { same: true }); });
  await button(page, /^Try the sample/u).click();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
  expect(await page.locator('canvas').evaluate(canvas => 'same' in canvas)).toBe(true);
  expect(await fetches(page)).toBe(1);
});

test('stays with the still picture where somebody saves data, and fetches the sample only when it is wanted', async ({ page }) => {
  await watchFetches(page, 'count');
  await page.addInitScript(() => { Object.defineProperty(navigator, 'connection', { value: { saveData: true } }); });
  await page.goto(address);
  await expect(button(page, /^Try the sample/u)).toBeEnabled();
  await page.waitForTimeout(2500);
  await expect(page.locator('.welcome img')).toBeVisible();
  await expect(page.locator('.welcome[data-alive]')).toHaveCount(0);
  expect(await fetches(page)).toBe(0);
  await button(page, /^Try the sample/u).click();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
});

test('can be tried again when the sample could not be had at first', async ({ page }) => {
  await watchFetches(page, 'fail');
  await page.goto(address);
  await button(page, /^Try the sample/u).click();
  await expect(page.getByRole('alert')).toContainText('The network is away.');
  await expect(button(page, /^Try the sample/u)).toBeEnabled();
  await expect(page.locator('.welcome[data-alive]')).toHaveCount(0);
  await button(page, 'Diagnostics').click();
  await expect(page.getByRole('dialog').locator('.measured > div').filter({ hasText: 'Last error' }).locator('dd')).toHaveText('sample.TypeError');
  await page.keyboard.press('Escape');
  await mend(page);
  await button(page, /^Try the sample/u).click();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
});

test('says how far it is while the files of a figure are read', async ({ page }) => {
  await watchFetches(page, 'hold', 'garments');
  await page.goto(address);
  await button(page, /^Try the sample/u).click();
  const progress = page.getByRole('status', { name: 'Progress' });
  await expect(progress).toContainText(/Reading the sample · [1-9]\d* of \d+/u);
  await expect(button(page, /^Try the sample/u)).toBeDisabled();
  await mend(page);
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
  await expect(progress).toBeHidden();
});

test('opens the sample at once for whoever works on the app', async ({ page }) => {
  test.slow();
  const probe = await serveFolder(directory);
  const port = Number(new URL(probe.address).port);
  await probe.close();
  // The build before has told this process that it makes the finished app.
  const command = spawn('npm', ['run', 'app', '--', '--port', String(port)], { cwd: resolve(SAMPLE, '..'), detached: true, stdio: 'ignore', env: { ...process.env, NODE_ENV: 'development' } });
  try {
    await expect.poll(() => fetch(probe.address).then(({ ok }) => ok, () => false), { timeout: 20_000 }).toBe(true);
    await page.goto(probe.address);
    await expect(button(page, 'Worlds. Sample is open')).toBeVisible({ timeout: 60_000 });
    // Another look at it goes on with the same world.
    await page.reload();
    await expect(button(page, 'Worlds. Sample is open')).toBeVisible({ timeout: 60_000 });
  } finally { process.kill(-command.pid!); }
});

test('shows a figure with clothes in a furnished room from the front and from the side, and asks for no microphone', async ({ page }, info) => {
  await page.addInitScript(() => {
    const asked: string[] = [];
    Object.assign(window, { asked });
    for (const name of ['getUserMedia', 'getDisplayMedia', 'enumerateDevices'] as const) {
      Object.defineProperty(MediaDevices.prototype, name, { value: () => { asked.push(name); return Promise.reject(new DOMException('No.', 'NotAllowedError')); } });
    }
    const { query } = Permissions.prototype;
    Permissions.prototype.query = function (what) { asked.push(what.name); return query.call(this, what); };
  });
  await trySample(page);
  const canvas = page.locator('canvas');
  const front = await seen(page);
  expect(front.teal).toBeGreaterThan(0.02);
  expect(front.hair).toBeGreaterThan(0.003);
  expect(front.wood).toBeGreaterThan(0.2);
  expect(front.wall).toBeGreaterThan(0.2);
  await canvas.screenshot({ path: info.outputPath('front.png') });
  await canvas.focus();
  for (let turn = 0; turn < 6; turn += 1) await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(1500);
  const side = await seen(page);
  expect(side.teal).toBeGreaterThan(0.015);
  expect(apart(front.points, side.points)).toBeGreaterThan(5);
  await canvas.screenshot({ path: info.outputPath('side.png') });
  await button(page, 'Reset view').click();
  await wear(page, 'Dungarees');
  await page.waitForTimeout(1000);
  // Other clothes look different on her, and the skirt is gone.
  expect((await seen(page)).teal).toBeLessThan(front.teal * 0.6);
  expect(await page.evaluate(() => (window as unknown as { asked: string[] }).asked)).toEqual([]);
});

test('turns the view with the mouse and comes closer with its wheel, and only the view', async ({ page }) => {
  await trySample(page);
  await wear(page, 'Jacket');
  await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
  const before = await seen(page);
  const box = (await page.locator('canvas').boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 320, box.y + 60, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(1200);
  const turned = await seen(page);
  expect(apart(before.points, turned.points)).toBeGreaterThan(4);
  await page.mouse.wheel(0, -900);
  await page.waitForTimeout(1200);
  expect((await seen(page)).hair).toBeGreaterThan(turned.hair * 1.3);
  await button(page, 'Reset view').click();
  // The figure breathes and looks around meanwhile, so the two are not the same to the last point.
  await expect.poll(async () => apart(before.points, (await seen(page)).points), { timeout: 10_000 }).toBeLessThan(apart(before.points, turned.points) / 2);
  // None of this is an edit: the last one is still the jacket, and nothing waits to be saved.
  await expect(button(page, 'Undo Put on jacket')).toBeEnabled();
  await expect(status(page)).toHaveText('Saved');
});

test('saves at once with its button and with a key', async ({ page }) => {
  test.slow();
  await trySample(page);
  await mode(page, 'Room').click();
  await page.getByRole('list', { name: 'Things' }).getByRole('button', { name: /^Desk Fixed/u }).click();
  const edit = (size: string): Promise<void> => fill(page, 'x', size);
  // Without either it would be saved by itself a little later, so the clock that waits for that stands still.
  await page.evaluate(() => { const { setTimeout } = window; window.setTimeout = ((go: () => void, ms = 0) => setTimeout(go, ms >= 400 ? 1e8 : ms)) as typeof window.setTimeout; });
  await edit('1.5');
  await expect(status(page)).toHaveText('Not saved yet');
  await button(page, 'Save now').click();
  await expect(status(page)).toHaveText('Saved');
  await edit('1.4');
  await expect(status(page)).toHaveText('Not saved yet');
  await mode(page, 'Room').focus();
  await page.keyboard.press('Control+s');
  await expect(status(page)).toHaveText('Saved');
});

test('opens with the motion that was chosen for it, until something else is wanted', async ({ page }) => {
  await trySample(page);
  await mode(page, 'Motion').click();
  await page.getByLabel('Play it when this world is opened again').check();
  await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
  await page.reload();
  await resume(page);
  const follows = async (): Promise<string> => {
    await button(page, 'Settings and more').click();
    await page.getByRole('dialog').getByRole('button', { name: 'Diagnostics' }).click();
    const line = page.getByRole('dialog').locator('.measured > div').filter({ hasText: 'The body follows' }).locator('dd');
    await expect(line).toBeVisible();
    const said = await line.innerText();
    await page.keyboard.press('Escape');
    return said;
  };
  await expect.poll(follows, { timeout: 15_000 }).toBe('a motion made of poses');
  await button(page, 'Hello').click();
  await expect(page.getByRole('log')).toContainText('Wave: done.', { timeout: 15_000 });
  expect(await follows()).toBe('its own movements');
});

test('says so when the clock of the device went back since the world was saved', async ({ page }) => {
  await trySample(page);
  await page.addInitScript(() => { const { now } = Date; Date.now = () => now() - 3 * 86_400_000; });
  await page.reload();
  await resume(page);
  await expect(page.getByText('The clock of this device is not where it was when this world was saved.')).toBeVisible();
});

test('keeps what may not be passed on out of an export, and says elsewhere which file is missing until it is there', async ({ page, browser }) => {
  test.slow();
  await page.goto(address);
  await showNew(page, 'Guest.vrm');
  const share = page.getByLabel(/^I may pass these files on/u);
  await expect(share).not.toBeChecked();
  await button(page, 'Keep it').click();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
  await button(page, /^Worlds\./u).click();
  const [file] = await Promise.all([page.waitForEvent('download'), button(page, /^Export /u).click()]);
  await expect(page.getByText(/only named in it/u)).toBeVisible();
  const path = await file.path();
  await page.goto('about:blank');
  const other = await browser.newContext();
  await drawPlainly(other);
  try {
    const there = await other.newPage();
    await there.goto(address);
    await there.getByLabel('Import a world', { exact: true }).setInputFiles(path);
    const inside = there.getByRole('region', { name: 'What is in this world' });
    await expect(inside).toContainText('figure.vrm');
    await expect(inside.getByRole('button', { name: 'Open it' })).toBeDisabled();
    await inside.getByLabel('Choose missing files').setInputFiles({ name: 'other.vrm', mimeType: 'model/gltf-binary', buffer: Buffer.from('something else') });
    await expect(inside.getByRole('button', { name: 'Open it' })).toBeDisabled();
    await inside.getByLabel('Choose missing files').setInputFiles(resolve(SAMPLE, 'sparse/figure.vrm'));
    await inside.getByRole('button', { name: 'Open it' }).click();
    await expect(status(there)).toHaveText('Saved', { timeout: 30_000 });
  } finally { await other.close(); }
});

test('speaks of a figure that came from outside by its name or as a figure', async ({ page }) => {
  test.slow();
  const gendered = /\b(?:she|her|hers|herself)\b/iu;
  const words = (): Promise<readonly string[]> => page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll('[aria-label], [placeholder], [aria-valuetext]')]
    .flatMap(one => ['aria-label', 'placeholder', 'aria-valuetext'].map(name => one.getAttribute(name) ?? ''))].join('\n').split('\n'));
  const check = async (where: string): Promise<void> => { expect((await words()).filter(line => gendered.test(line)), where).toEqual([]); };
  await page.goto(address);
  await check('the start');
  await showNew(page);
  await check('the preview');
  await button(page, 'Keep it').click();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
  await page.evaluate(() => { for (const one of document.querySelectorAll('details')) one.open = true; });
  await check('Interact');
  for (const name of ['Pose', 'Room', 'Motion', 'Look']) {
    await mode(page, name).click();
    await expect(page.locator('#inspector').getByRole('heading').first()).toBeVisible();
    await check(name);
  }
  await mode(page, 'Pose').click();
  await part(page, 'Left hand').click();
  await check('a part');
  await mode(page, 'Interact').click();
  await button(page, 'Set it down').click();
  await expect(page.getByRole('log')).toContainText('nothing');
  await check('an answer');
  await button(page, 'Settings and more').click();
  for (const name of ['Settings', 'Diagnostics']) { await page.getByRole('dialog').getByRole('button', { name }).click(); await page.waitForTimeout(500); await check(name); }
});

test('keeps its numbers to itself: looking at them sends nothing and stores nothing, and only what is open is copied', async ({ page, context }) => {
  needsChromium(page, 'Only Chromium lets a test read what was copied.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await trySample(page);
  await button(page, 'Settings and more').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Diagnostics' }).click();
  await expect(dialog.getByText('This device', { exact: true })).toBeVisible();
  const stored = () => page.evaluate(async () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, (await indexedDB.databases()).map(({ name }) => name).sort(), document.cookie]));
  await page.waitForTimeout(500);
  const before = await stored();
  const asked: string[] = [];
  page.on('request', (request) => { asked.push(request.url()); });
  const copied = async (): Promise<string> => { await dialog.getByRole('button', { name: 'Copy' }).click(); await expect(dialog.getByText('Copied.')).toBeVisible(); return page.evaluate(() => navigator.clipboard.readText()); };
  const first = await copied();
  expect(first).toMatch(/^The app is: running$/mu);
  expect(first).not.toMatch(/Graphics:|Browser:|Joints:/u);
  await dialog.getByText('This device', { exact: true }).click();
  await expect(dialog.getByText('three.js, three-vrm, Rapier')).toBeVisible();
  expect(await copied()).toMatch(/^WebGL 2: yes$[\s\S]*^Browser: \S+ [\d.]+$/mu);
  await dialog.getByText('This figure', { exact: true }).click();
  expect(await copied()).toMatch(/^Joints: [1-9]\d*$[\s\S]*^Garments that fit: [1-9]\d*$/mu);
  await page.waitForTimeout(2000);
  expect(asked).toEqual([]);
  expect(await stored()).toBe(before);
});

test('draws the panel a few times a second at most while a hand is dragged', async ({ page }) => {
  test.slow();
  await trySample(page);
  await mode(page, 'Pose').click();
  await holdHand(page, 0.45, 1.15);
  const [x, y] = await findHandle(page, [465, 160, 510, 195]);
  await page.evaluate(() => {
    const rounds: number[] = [];
    Object.assign(window, { rounds });
    new MutationObserver(() => { rounds.push(performance.now()); }).observe(document.querySelector('#inspector')!, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await page.mouse.down();
  const began = Date.now();
  for (let step = 0; Date.now() - began < 3000; step += 1) { await page.mouse.move(x + Math.sin(step / 8) * 20, y - 20 + Math.cos(step / 8) * 20); await page.waitForTimeout(16); }
  const seconds = (Date.now() - began) / 1000;
  const rounds = await page.evaluate(() => (window as unknown as { rounds: number[] }).rounds.length);
  await page.mouse.up();
  expect(rounds).toBeGreaterThan(0);
  // Each drawing may touch the page in two goes: React, and the fields that follow.
  expect(rounds / seconds).toBeLessThan(10);
});

/* What the app keeps for the time without a network. */

interface Folder { readonly address: string; readonly asked: string[]; folder: string; refuse: (path: string) => boolean; close: () => Promise<void> }
const TYPES: Readonly<Record<string, string>> = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', webmanifest: 'application/manifest+json', svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp', wasm: 'application/wasm' };
/** A plain server, as somebody might have for a folder of files. */
async function serveFolder(folder: string): Promise<Folder> {
  const own: { folder: string; refuse: (path: string) => boolean } = { folder, refuse: () => false };
  const asked: string[] = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url!, 'http://localhost').pathname.slice(1) || 'index.html';
    asked.push(path);
    if (own.refuse(path)) { response.writeHead(503).end(); return; }
    readFile(resolve(own.folder, path)).then(
      (bytes) => { response.writeHead(200, { 'content-type': TYPES[path.split('.').at(-1)!] ?? 'application/octet-stream', 'cache-control': 'no-cache' }).end(bytes); },
      () => { response.writeHead(404).end(); },
    );
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  return Object.assign(own, {
    asked, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: () => new Promise<void>((done) => { server.close(() => { done(); }); server.closeAllConnections(); }),
  });
}
const offlineLine = async (page: Page): Promise<string> => {
  const line = page.getByRole('dialog').locator('.measured > div').filter({ hasText: 'Works without a network' }).locator('dd');
  if (await line.count() === 0) await button(page, 'Diagnostics').click();
  return line.innerText();
};

test('fetches a file again that was missing once, and says when it is ready for the time without a network', async ({ page }) => {
  const own = await serveFolder(directory);
  try {
    const wanted = (await readdir(resolve(directory, 'assets'))).find(name => /^motion-.*\.js$/u.test(name))!;
    own.refuse = path => path === `assets/${wanted}`;
    await page.addInitScript(() => { Object.defineProperty(navigator, 'connection', { value: { saveData: true } }); });
    await page.goto(own.address);
    await expect.poll(() => offlineLine(page)).toContain('not yet');
    await expect.poll(() => own.asked.filter(path => path.includes(wanted)).length, { timeout: 30_000 }).toBeGreaterThan(1);
    expect(await page.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
    own.refuse = () => false;
    await expect.poll(() => offlineLine(page), { timeout: 45_000 }).toBe('yes');
    await own.close();
    await page.reload();
    await expect(button(page, /^Try the sample/u)).toBeVisible();
  } finally { await own.close(); }
});

test('goes on with one version until every tab is closed, and begins with the next one', async ({ page, context }) => {
  const next = await mkdtemp(resolve(tmpdir(), 'embodiment-app-next-'));
  const own = await serveFolder(directory);
  try {
    await cp(directory, next, { recursive: true });
    const page1 = resolve(next, 'index.html');
    await writeFile(page1, (await readFile(page1, 'utf8')).replace('<title>Embodiment</title>', '<title>Embodiment, the next one</title>'));
    // The plugin of the app itself, which writes the worker for what lies in this folder now.
    const { plugins } = await resolveConfig({ configFile: APP, logLevel: 'error', build: { outDir: next } }, 'build');
    const { writeBundle } = plugins.find(({ name }) => name === 'offline') as unknown as { writeBundle: () => Promise<void> };
    await writeBundle();
    await context.addInitScript(() => { Object.defineProperty(navigator, 'connection', { value: { saveData: true } }); });
    await page.goto(own.address);
    await expect.poll(() => offlineLine(page), { timeout: 30_000 }).toBe('yes');
    const caches1 = await page.evaluate(() => caches.keys());
    // Some browsers take a tab that is opened anew for one that was closed, so there is another one beside it.
    const beside = await context.newPage();
    await beside.goto(own.address);
    own.folder = next;
    await page.reload();
    await expect.poll(() => offlineLine(page), { timeout: 30_000 }).toContain('a newer version waits');
    await page.reload();
    await expect(page).toHaveTitle('Embodiment');
    await page.close();
    await beside.close();
    const again = await context.newPage();
    // The last tab is gone, so the one that has waited takes over.
    await expect.poll(async () => { await again.goto(own.address); return again.title(); }, { timeout: 20_000, intervals: [500] }).toBe('Embodiment, the next one');
    const caches2 = await again.evaluate(() => caches.keys());
    expect(caches2).toHaveLength(1);
    expect(caches2).not.toEqual(caches1);
  } finally { await own.close(); await rm(next, { force: true, recursive: true }); }
});

test('can be installed, and keeps for that exactly the files of the app and none of the person', async ({ page }) => {
  await page.goto(address);
  await showNew(page, 'My private figure.vrm');
  await button(page, 'Keep it').click();
  await expect(status(page)).toHaveText('Saved', { timeout: 30_000 });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 45_000 });
  const kept = await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).map(({ url }) => url)))).flat());
  const files = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(one => one.isFile()).map(one => resolve(one.parentPath, one.name).slice(directory.length + 1));
  expect(kept.map(url => url.slice(address.length)).sort()).toEqual(files.filter(name => name !== 'service-worker.js').map(name => (name === 'index.html' ? '' : name)).sort());
  const manifest = JSON.parse(await readFile(resolve(directory, 'manifest.webmanifest'), 'utf8')) as { display: string; start_url: string; icons: { src: string; sizes: string }[] };
  expect(manifest).toMatchObject({ display: 'standalone' });
  expect(manifest.icons.map(({ sizes }) => sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
  for (const { src } of manifest.icons) expect(files).toContain(src.replace('./', ''));
  needsChromium(page, 'Only Chromium says whether an app can be installed.');
  const browser = await page.context().newCDPSession(page);
  const { installabilityErrors } = await browser.send('Page.getInstallabilityErrors');
  // A window of a test is a private one, and nothing else may be in the way.
  expect(installabilityErrors.map(({ errorId }) => errorId).filter(id => id !== 'in-incognito')).toEqual([]);
});
