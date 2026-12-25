import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { startDevServer } from './fixtures/dev-server.js';

let server: Awaited<ReturnType<typeof startDevServer>>;
let origin: string;

test.beforeAll(async () => {
  server = await startDevServer();
  origin = server.origin;
});

test.afterAll(async () => { await server?.close(); });

for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
  test(`preserves reading position during streaming at ${viewport.width} × ${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(`${origin}/companion-ui/e2e/fixtures/mobile-reading.html`);
    const log = page.getByRole('log');
    await expect(log).toBeVisible();
    await expect.poll(() => log.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
    await log.evaluate(node => { node.scrollTop = 120; });
    await expect(page.getByRole('button', { name: 'Jump to latest', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Next token' }).click();
    await expect(page.getByRole('button', { name: 'New messages · Jump to latest' })).toBeVisible();
    expect(await log.evaluate(node => node.scrollTop)).toBe(120);
    await page.getByRole('button', { name: 'Switch view' }).click();
    await page.getByRole('button', { name: 'Next token' }).click();
    await page.getByRole('button', { name: 'Switch view' }).click();
    expect(await log.evaluate(node => node.scrollTop)).toBe(120);
    await page.getByRole('button', { name: 'New messages · Jump to latest' }).click();
    await expect.poll(() => log.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test('retains a browser installation invitation until Settings opens', async ({ page }) => {
  await page.goto(`${origin}/companion-ui/e2e/fixtures/mobile-reading.html`);
  await expect(page.getByRole('log')).toBeVisible();
  await page.evaluate(() => {
    const invitation = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: async () => { document.documentElement.dataset.installPrompted = 'true'; },
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    });
    window.dispatchEvent(invitation);
  });
  expect(await page.evaluate(() => document.documentElement.dataset.installPrompted)).toBeUndefined();
  await page.getByRole('button', { name: 'Installation', exact: true }).click();
  await page.getByRole('button', { name: 'Install PSFN Chat' }).click();
  await expect(page.getByRole('status')).toContainText('Installation dismissed');
  expect(await page.evaluate(() => document.documentElement.dataset.installPrompted)).toBe('true');
});

test('opens a selected local sprite pack as real browser image assets', async ({ page }) => {
  await page.goto(`${origin}/companion-ui/e2e/fixtures/mobile-reading.html`);
  await page.getByRole('button', { name: 'Installation', exact: true }).click();
  const folder = resolve(import.meta.dirname, '../public/sprites');
  await page.getByLabel('Choose sprite pack files').setInputFiles([
    'manifest.json', 'expr-mini.png', 'expr-avatar.png', 'tool.png', 'touch.png',
  ].map(name => resolve(folder, name)));
  const image = page.getByRole('img', { name: 'Imported sprite sheet' });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(768);
  expect(await image.getAttribute('src')).toMatch(/^blob:/);
  await page.getByRole('button', { name: 'Use default artwork' }).click();
  await expect(image).toHaveCount(0);
});
