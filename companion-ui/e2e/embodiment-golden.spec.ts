import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';

/** Steps of the golden paths that no other journey goes through. */
const APP = resolve(import.meta.dirname, '../../packages/embodiment/app/vite.config.ts');
let directory: string;
let server: PreviewServer;

// Small and plain, for a machine without a graphics card.
test.use({ viewport: { width: 960, height: 560 } });
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'embodiment-golden-'));
  await build({ configFile: APP, logLevel: 'error', build: { outDir: directory, emptyOutDir: true } });
  server = await preview({ configFile: APP, logLevel: 'error', build: { outDir: directory }, preview: { port: 0, strictPort: false } });
});
test.afterAll(async () => {
  await server?.close();
  await rm(directory, { force: true, recursive: true });
});

test('never asks for a microphone, a camera or a place', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('psfn-embodiment.settings', JSON.stringify({ quality: 'light' }));
    const asked: string[] = [];
    Object.assign(window, { asked });
    MediaDevices.prototype.getUserMedia = () => { asked.push('media'); return Promise.reject(new DOMException('', 'NotAllowedError')); };
    Geolocation.prototype.getCurrentPosition = () => { asked.push('place'); };
    Notification.requestPermission = () => { asked.push('notification'); return Promise.resolve('denied'); };
  });
  await page.goto(server.resolvedUrls!.local[0]!);
  await page.getByRole('button', { name: /^Try the sample/u }).click();
  await expect(page.getByRole('log')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Turn sound on' }).click();
  await page.getByRole('button', { name: 'Hello', exact: true }).click();
  await expect(page.getByRole('log')).toContainText('Say a line: done.', { timeout: 20_000 });
  for (const mode of ['Pose', 'Room', 'Motion', 'Look']) await page.getByRole('navigation', { name: 'Modes' }).getByRole('button', { name: mode }).click();
  expect(await page.evaluate(() => (window as unknown as { asked: string[] }).asked)).toEqual([]);
});
