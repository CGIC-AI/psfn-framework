// @vitest-environment node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TRIALS } from './trials.js';

/** Only a browser has the storage that this is about. Without one these tests are skipped, and the report says so. */
const BROWSER = [process.env.CHROME_PATH, chromium.executablePath(), '/usr/bin/google-chrome', '/usr/bin/chromium'].find(path => path && existsSync(path));
/** Answered by the test itself; nothing listens there. */
const ORIGIN = 'http://localhost:18454';

const NAMES = [
  'keeps a world as it is, and drops what is older than the revision before',
  'keeps the last save when it is stopped between staging and the swap',
  'never overwrites what somebody else has saved, and keeps the late work as a fork',
  'lets the next page write once the first has let go',
  'saves one after the other when it is asked twice at once',
  'brings files again that another page has swept away while they were staged',
  'refuses what does not fit together, and files that nobody has',
  'offers the revision before when the newest is damaged',
  'says so when a file is gone, or is not what it was',
  'leaves alone what a later version has written, and still hands it out',
  'brings an older document up to date beside the old one',
  'goes on with the open world when an older document cannot be brought up to date',
  'reads what the first version has saved, and writes it anew',
  'gives a world another name and keeps its id',
  'refuses a database of a later version and leaves it as it is',
  'moves a world to a place that has never seen it',
  'names a file that may not travel, and waits until somebody brings it',
  'keeps its worlds when an archive is refused',
  'does not write over another world that has taken the name of a deleted one',
] as const satisfies readonly (keyof typeof TRIALS)[];

describe.skipIf(!BROWSER)('the worlds on this device, in Chromium', () => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    const [built, launched] = await Promise.all([
      build({
        configFile: false, logLevel: 'error',
        build: { write: false, minify: false, lib: { entry: resolve(import.meta.dirname, 'trials.ts'), formats: ['es'], fileName: 'trials' } },
      }),
      chromium.launch({ executablePath: BROWSER! }),
    ]);
    browser = launched;
    const [result] = [built].flat();
    if (!result || !('output' in result)) throw new Error('The trials were not built.');
    script = result.output[0].code;
  }, 60_000);
  afterAll(async () => { await browser?.close(); });

  async function visit(context: BrowserContext): Promise<Page> {
    const page = await context.newPage();
    await page.goto(ORIGIN);
    await page.waitForFunction(() => 'trials' in window);
    return page;
  }
  async function device(): Promise<BrowserContext> {
    const context = await browser.newContext();
    await context.route('**/*', route => route.fulfill(route.request().url().endsWith('/trials.js')
      ? { contentType: 'text/javascript', body: script } : { contentType: 'text/html', body: '<!doctype html><script type="module" src="/trials.js"></script>' }));
    return context;
  }

  it('knows every trial', async () => {
    const context = await device();
    const page = await visit(context);
    expect(await page.evaluate(() => Object.keys(window.trials))).toEqual(NAMES);
    await context.close();
  });

  it.each(NAMES)('%s', async (name) => {
    const context = await device();
    await (await visit(context)).evaluate(one => window.trials[one](), name);
    await context.close();
  });

  it('comes back with the last save when the page is closed between staging and the swap', async () => {
    const context = await device();
    const page = await visit(context);
    const gone = page.waitForEvent('close');
    await page.exposeFunction('end', () => page.close());
    void page.evaluate(async () => {
      const { begin, breakSwap, dressed } = window.tools;
      const { store, world, assets } = await begin();
      await store.fork(world, assets, 'home');
      const writer = await store.write(await window.tools.ready(store));
      // The page stands still here until it is closed.
      breakSwap(() => { void (window as unknown as { end: () => void }).end(); for (;;); });
      await writer.save(dressed(world, 'coat'), assets);
    }).catch(() => undefined);
    await gone;
    const seen = await (await visit(context)).evaluate(async () => {
      const store = await window.tools.open();
      const saved = await window.tools.ready(store);
      // The lock of the page that is gone is gone as well.
      const writer = await store.write(saved);
      return [saved.revision, saved.world.snapshot.garments, writer.canWrite, (await writer.save(window.tools.dressed(saved.world, 'scarf'), saved.assets)).ok, writer.revision];
    });
    expect(seen).toEqual([1, ['jacket'], true, true, 2]);
    await context.close();
  });

  it('lets one of two pages write, and the other once the first is closed', async () => {
    const context = await device();
    const [first, second] = [await visit(context), await visit(context)];
    await first.evaluate(async () => {
      const { begin } = window.tools;
      const { store, world, assets } = await begin();
      await store.fork(world, assets, 'home');
      Object.assign(window, { writer: await store.write(await window.tools.ready(store)) });
    });
    const may = () => second.evaluate(async () => {
      const store = await window.tools.open();
      const writer = await store.write(await window.tools.ready(store));
      const can = writer.canWrite;
      await writer.release();
      return can;
    });
    expect(await may()).toBe(false);
    await first.close();
    await expect.poll(may).toBe(true);
    await context.close();
  });

  it('keeps the last save when the disk is full, and saves again when it is not', async () => {
    const context = await device();
    const page = await visit(context);
    const session = await context.newCDPSession(page);
    await session.send('Storage.overrideQuotaForOrigin', { origin: ORIGIN, quotaSize: 1_000_000 });
    await page.evaluate(async () => {
      const { begin } = window.tools;
      const { store, world, assets } = await begin();
      await store.fork(world, assets, 'home');
      Object.assign(window, { store, world, writer: await store.write(await window.tools.ready(store)) });
    });
    const save = () => page.evaluate(async () => {
      const { store, world, writer } = window as unknown as Awaited<ReturnType<typeof window.tools.begin>> & { writer: { save: (...all: unknown[]) => Promise<unknown> } };
      const note = crypto.getRandomValues(new Uint8Array(65_536));
      const large = new Uint8Array(65_536 * 64);
      for (let at = 0; at < large.length; at += note.length) large.set(note, at);
      const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', large))].map(byte => byte.toString(16).padStart(2, '0')).join('');
      const files = [...world.avatar.files, { path: 'notes.txt', sha256 }];
      const larger = { ...world, avatar: { ...world.avatar, files }, files: [...world.files, { ...world.files[0]!, path: 'notes.txt', bytes: large.length, sha256 }] };
      const result = await writer.save(larger, new Map([[sha256, large.buffer]]));
      const { revision, world: { files: saved } } = await window.tools.ready(store);
      return { result, revision, files: saved.length };
    });
    expect(await save()).toEqual({ result: { ok: false, reason: 'quota' }, revision: 1, files: 1 });
    await session.send('Storage.overrideQuotaForOrigin', { origin: ORIGIN });
    expect(await save()).toMatchObject({ result: { ok: true, id: 'home', revision: 2 }, revision: 2, files: 2 });
    await context.close();
  });
});
