import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { build, loadConfigFromFile, preview, type Plugin, type PreviewServer } from 'vite';
import { HARMLESS, needsChromium } from './browsers.js';

/** The editor panels of the engine's app, on a stage that only keeps its promises and draws nothing. */
const APP = resolve(import.meta.dirname, '../../packages/embodiment/app/vite.config.ts');
const FIXTURES = resolve(APP, '../fixture');
const PANELS = ['pose', 'room', 'motion', 'look'] as const;
let directory: string;
let server: PreviewServer;
let address: string;

test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'embodiment-editors-'));
  const { config: app } = (await loadConfigFromFile({ command: 'build', mode: 'production' }, APP))!;
  const common = {
    configFile: false, root: FIXTURES, publicDir: false, logLevel: 'error', resolve: app.resolve!, esbuild: app.esbuild!,
    // What makes the app work without a network has nothing to do with one panel.
    plugins: (app.plugins as Plugin[]).filter(({ name }) => name === 'peers'),
  } as const;
  await build({ ...common, worker: { format: 'es' }, build: { target: 'es2022', outDir: directory, emptyOutDir: true, rollupOptions: { input: resolve(FIXTURES, 'panels.html') } } });
  server = await preview({ ...common, build: { outDir: directory }, preview: { host: '127.0.0.1', port: 0, strictPort: false } });
  address = server.resolvedUrls!.local[0]!;
});
test.afterAll(async () => {
  await server?.close();
  await rm(directory, { force: true, recursive: true });
});

const problems: string[] = [];
test.beforeEach(({ page }) => {
  problems.length = 0;
  page.on('pageerror', (error) => { if (!HARMLESS.test(error.message)) problems.push(error.message); });
  page.on('console', (message) => { if (message.type() === 'error' && !HARMLESS.test(message.text())) problems.push(message.text()); });
});
test.afterEach(() => { expect(problems).toEqual([]); });

async function open(page: Page, panel: typeof PANELS[number]): Promise<void> {
  await page.goto(`${address}panels.html?panel=${panel}`);
  await expect(page.locator('.editor h3').first()).toBeVisible();
}
/** Everything that a page shows only after something was chosen. */
async function unfold(page: Page, panel: typeof PANELS[number]): Promise<void> {
  if (panel === 'pose') { await page.getByRole('button', { name: /^Left hand/u }).click(); await page.getByRole('button', { name: 'Arm up' }).click(); }
  if (panel === 'room') { await page.getByRole('button', { name: /^Cup/u }).click(); await page.getByRole('list', { name: 'Anchors' }).getByRole('button').click(); await expect(page.getByRole('button', { name: 'Remove cup grip' })).toBeVisible(); }
  if (panel === 'motion') await page.getByRole('slider', { name: 'Key 2' }).focus();
}
/** What the fixture puts on the page, as far as this test looks at it. */
interface Fixture { readonly app: { readonly project: { readonly world: { readonly clips: readonly { readonly keys: readonly { readonly tick: number }[] }[] } } } }
const keysOf = (page: Page): Promise<readonly number[]> => page.evaluate(() => (window as unknown as Fixture).app.project.world.clips[0]!.keys.map(({ tick }) => tick));
const middle = async (one: Locator): Promise<readonly [x: number, y: number]> => { const { x, y, width, height } = (await one.boundingBox())!; return [x + width / 2, y + height / 2]; };

test.describe('on a phone', () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
  test.skip(({ browserName }) => browserName === 'firefox', 'unsupported: Playwright has no phone with Firefox.');
  for (const panel of PANELS) {
    test(`${panel}: nothing is too small for a finger, without a name, or wider than the screen`, async ({ page }, testInfo) => {
      await open(page, panel);
      await unfold(page, panel);
      const wrong = await page.evaluate(() => {
        const small = [...document.querySelectorAll<HTMLElement>('.editor :is(button, select, input)')].flatMap((one) => {
          // A field that is out of sight stands for the label around it.
          const target = one.matches('[type=radio], [type=file], [type=checkbox]') ? one.closest('label')! : one;
          const { width, height } = target.getBoundingClientRect();
          return width < 43.5 || height < 43.5 ? [`${one.tagName} ${one.getAttribute('aria-label') ?? target.textContent}: ${Math.round(width)} × ${Math.round(height)}`] : [];
        });
        const inspector = document.querySelector('.inspector')!;
        return { small, wide: inspector.scrollWidth > inspector.clientWidth };
      });
      expect(wrong).toEqual({ small: [], wide: false });
      const unnamed = (await Promise.all((await page.locator('.editor').all()).map(one => one.ariaSnapshot()))).join('\n');
      expect(unnamed).not.toMatch(/^\s*- (?:button|slider|spinbutton|combobox|textbox|checkbox|radio)(?::|$)/mu);
      await page.screenshot({ path: testInfo.outputPath(`${panel}.png`) });
    });
  }

  test('a finger drags a key, and the panel scrolls beside it', async ({ page }) => {
    needsChromium(page, 'Only Chromium lets a test touch the screen with its fingers.');
    await open(page, 'motion');
    const key = page.getByRole('slider', { name: 'Key 2' });
    await key.scrollIntoViewIfNeeded();
    const [x, y] = await middle(key);
    const session = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at: readonly [number, number] | null): Promise<unknown> => (
      session.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [{ x: at[0], y: at[1] }] : [] }));
    await touch('touchStart', [x, y]);
    for (const far of [8, 20, 40]) await touch('touchMove', [x + far, y]);
    expect(await keysOf(page)).toEqual([0, 60, 90]);
    await touch('touchEnd', null);
    const [, moved] = await keysOf(page);
    expect(moved).toBeGreaterThan(70);
    expect(moved).toBeLessThan(90);
    // The same way on the lanes below belongs to the page.
    const inspector = page.locator('.inspector');
    const before = await inspector.evaluate(box => box.scrollTop);
    await touch('touchStart', [x, y + 60]);
    for (const far of [20, 60, 120]) await touch('touchMove', [x, y + 60 - far]);
    await touch('touchEnd', null);
    await expect.poll(() => inspector.evaluate(box => box.scrollTop)).toBeGreaterThan(before + 30);
    expect(await keysOf(page)).toEqual([0, moved, 90]);
  });
});

test.describe('with a mouse and keys', () => {
  test.use({ viewport: { width: 1000, height: 800 } });

  test('a key is dragged, zoomed, and moved with the arrow keys', async ({ page }) => {
    await open(page, 'motion');
    const key = page.getByRole('slider', { name: 'Key 3' });
    const [x, y] = await middle(key);
    await page.mouse.move(x, y);
    await page.mouse.down();
    // To the edge of the page, which is further than the last moment; beyond it a browser may say nothing of a mouse in a test.
    await page.mouse.move(995, y, { steps: 4 });
    await page.mouse.up();
    expect(await keysOf(page)).toEqual([0, 60, 120]);
    await key.press('ArrowLeft');
    expect(await keysOf(page)).toEqual([0, 60, 119]);
    const track = page.locator('.editor-track');
    const all = (await track.boundingBox())!.width;
    await page.getByRole('button', { name: 'Zoom in' }).click();
    expect((await track.boundingBox())!.width).toBeGreaterThan(all * 1.7);
    await page.getByRole('button', { name: 'Show all' }).click();
    expect((await track.boundingBox())!.width).toBeCloseTo(all, 0);
  });

  test('the mark stands exactly over the key that it is at, from one end to the other', async ({ page }) => {
    await open(page, 'motion');
    await page.getByRole('spinbutton', { name: /Length/u }).fill('1.5');
    await page.keyboard.press('Enter');
    for (const [number, tick] of [[1, 0], [2, 60], [3, 90]] as const) {
      await page.getByRole('slider', { name: 'Moment' }).fill(String(tick));
      const [at] = await middle(page.locator('.editor-now'));
      expect(Math.abs(at - (await middle(page.getByRole('slider', { name: `Key ${number}` })))[0])).toBeLessThan(1.5);
    }
  });

  test('she goes on by herself while a motion plays, and stops where it ends', async ({ page }) => {
    await open(page, 'motion');
    await page.getByRole('button', { name: 'Play' }).click();
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Play' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('2.00 s of 2.00 s')).toBeVisible();
  });

  test('a pose goes into a file and comes back', async ({ page }) => {
    await open(page, 'pose');
    await page.getByRole('button', { name: 'Arm up' }).click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export' }).click()]);
    expect(download.suggestedFilename()).toBe('arm-up.pose.json');
    const text = await readFile(await download.path(), 'utf8');
    expect(JSON.parse(text)).toMatchObject({ schema: 'psfn.pose/1' });
    await page.getByLabel('Import a pose').setInputFiles({ name: 'arm-up.pose.json', mimeType: 'application/json', buffer: Buffer.from(text) });
    await page.getByRole('alertdialog').getByRole('button', { name: 'Take it' }).click();
    await expect(page.getByRole('button', { name: 'Arm up 2' })).toBeVisible();
    await page.getByLabel('Import a pose').setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{') });
    await expect(page.getByRole('alert')).toHaveText('broken.json is no JSON file.');
  });

  for (const panel of PANELS) {
    test(`${panel}: everything can be reached with the Tab key, and is seen to have it`, async ({ page }) => {
      await open(page, panel);
      await unfold(page, panel);
      // The Tab key goes over all keys of the motion and so chooses the last one.
      if (panel === 'motion') await page.getByRole('slider', { name: 'Key 3' }).click();
      // The Tab key begins at the top of the page, whatever had it last.
      await page.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); });
      const groups = new Set<string>();
      const wanted = await page.evaluate(() => {
        // Of a group of radio buttons the Tab key finds one, and with the arrow keys it goes on.
        const all = [...document.querySelectorAll<HTMLInputElement>('.editor :is(button, select, input):enabled')];
        return all.filter(one => one.type !== 'radio').length + new Set(all.filter(one => one.type === 'radio').map(one => one.name)).size;
      });
      for (let press = 0; press < wanted + 5; press += 1) {
        await page.keyboard.press('Tab');
        const found = await page.evaluate(() => {
          const one = document.activeElement as HTMLInputElement;
          if (!one.closest('.editor')) return null;
          const ring = getComputedStyle(one.matches('[type=radio], [type=file]') ? one.closest('label')! : one);
          const all = [...document.querySelectorAll('.editor :is(button, select, input)')];
          return { id: one.type === 'radio' ? one.name : String(all.indexOf(one)), ring: ring.outlineStyle === 'solid' && parseFloat(ring.outlineWidth) >= 2 };
        });
        if (!found) continue;
        expect(found.ring).toBe(true);
        groups.add(found.id);
      }
      expect(groups.size).toBe(wanted);
    });
  }
});
