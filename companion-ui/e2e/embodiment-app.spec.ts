import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';

/** The app of the engine, as it is built for somebody who has nothing else of PSFN. */
const APP = resolve(import.meta.dirname, '../../packages/embodiment/app/vite.config.ts');
let directory: string;
let server: PreviewServer;
let address: string;

test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'embodiment-app-'));
  await build({ configFile: APP, logLevel: 'error', build: { outDir: directory, emptyOutDir: true } });
  server = await preview({ configFile: APP, logLevel: 'error', build: { outDir: directory }, preview: { port: 0, strictPort: false } });
  address = server.resolvedUrls!.local[0]!;
});
test.afterAll(async () => {
  await server?.close();
  await rm(directory, { force: true, recursive: true });
});

test('shows her in a furnished room, without asking anybody else for anything', async ({ page }) => {
  const [foreign, problems]: [string[], string[]] = [[], []];
  page.on('request', (request) => { if (!/^(?:blob|data):/u.test(request.url()) && !request.url().startsWith(address)) foreign.push(request.url()); });
  page.on('pageerror', (error) => { problems.push(error.message); });
  page.on('console', (message) => { if (message.type() === 'error') problems.push(message.text()); });
  await page.goto(address);
  await expect(page.getByRole('status')).toHaveText('', { timeout: 30_000 });
  const points = await page.locator('canvas').screenshot();
  expect(points.length).toBeGreaterThan(20_000);
  expect(foreign).toEqual([]);
  expect(problems).toEqual([]);
});
