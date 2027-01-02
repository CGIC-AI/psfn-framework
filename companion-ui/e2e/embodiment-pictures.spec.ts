import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startDevServer } from './fixtures/dev-server.js';
import type { Landmark, Projected, Wanted } from './fixtures/embodied-pictures.js';

/**
 * The sample figure as she was drawn when somebody looked at her and found her right: with the same seed, room, light, camera,
 * size and number of steps, drawn by the software of one pinned image. `node tools/browsers.mjs pictures --renew` in
 * packages/embodiment takes the pictures and the numbers anew; look at what has changed before you keep them.
 */
type Opened = Awaited<ReturnType<Window['pictures']['open']>>;
type Landmarks = Readonly<Record<Landmark, Projected>>;
type Kept = Readonly<Record<string, Record<Landmark, readonly [x: number, y: number, depth: number]>>>;
declare global { interface Window { shown: Opened } }

const NUMBERS = resolve(import.meta.dirname, 'pictures/landmarks.json');
const SIZE = { width: 300, height: 400 } as const;
/** In shares of the picture and in metres. A hand may come to rest this much elsewhere before anybody would see it. */
const NEAR = 0.006;
const NEAR_DEPTH = 0.03;
/** So much may differ before a point counts as another one, and so many points may: nothing of her is as small as that. */
const SAME = { threshold: 0.1, maxDiffPixelRatio: 0.004 } as const;

let server: Awaited<ReturnType<typeof startDevServer>>;
test.beforeAll(async () => { server = await startDevServer(); });
test.afterAll(async () => { await server?.close(); });
test.use({ viewport: SIZE, deviceScaleFactor: 1, timezoneId: 'UTC', locale: 'en-US' });
test.setTimeout(180_000);

const draw = async (page: Page, pictures: number): Promise<void> => { for (let at = 0; at < pictures; at += 1) await page.clock.fastForward(1000 / 60); };
const landmarks = (page: Page): Promise<Landmarks> => page.evaluate(() => window.shown.landmarks());

async function enter(page: Page, wanted: Wanted, pictures = 90): Promise<void> {
  await page.clock.install({ time: new Date('2027-01-01T12:00:00Z') });
  await page.goto(`${server.origin}/companion-ui/e2e/fixtures/embodied-pictures.html`);
  await page.waitForFunction(() => 'pictures' in window);
  await page.evaluate(async (how) => { window.shown = await window.pictures.open(how); }, wanted);
  await page.clock.pauseAt(new Date('2027-01-01T12:10:00Z'));
  // What she did while her files were read depends on the machine, and she forgets it here.
  await page.evaluate(() => window.shown.stage.reset());
  await draw(page, pictures);
}

/** The mean colour of a few points around a landmark. */
async function colourAt(page: Page, { x, y }: Projected): Promise<readonly [red: number, green: number, blue: number]> {
  const picture = (await page.screenshot()).toString('base64');
  return page.evaluate(async ([source, left, top]) => {
    const image = new Image();
    image.src = `data:image/png;base64,${source}`;
    await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(Math.round(left * image.width) - 2, Math.round(top * image.height) - 2, 5, 5);
    return [0, 1, 2].map(lane => data.filter((_, at) => at % 4 === lane).reduce((sum, value) => sum + value, 0) / 25) as [number, number, number];
  }, [picture, x, y] as const);
}

/** Holds a picture and its numbers against those that are kept. */
async function compare(page: Page, name: string): Promise<Landmarks> {
  const { renderer, ...facts } = await page.evaluate(() => window.shown.facts());
  const browser = page.context().browser()!;
  test.info().annotations.push({ type: 'drawn by', description: renderer }, { type: 'browser', description: JSON.stringify({ name: browser.browserType().name(), version: browser.version() }) });
  expect(renderer, 'pictures are only comparable where the pinned software draws them').toContain('SwiftShader');
  // Less detail would be another picture, and no fault of it.
  expect(facts).toMatchObject({ seed: 7, profile: 'high', ratio: 1 });
  const seen = await landmarks(page);
  const numbers = Object.fromEntries(Object.entries(seen).map(([part, { x, y, depth }]) => [part, [x, y, depth].map(value => Number(value.toFixed(4)))]));
  const kept = JSON.parse(await readFile(NUMBERS, 'utf8').catch(() => '{}')) as Kept;
  if (test.info().config.updateSnapshots === 'all') {
    await mkdir(dirname(NUMBERS), { recursive: true });
    await writeFile(NUMBERS, `${JSON.stringify({ ...kept, [name]: numbers }, null, 1).replace(/\n\s+(?=-?\d|\])/gu, ' ')}\n`);
  } else for (const [part, { x, y, depth }] of Object.entries(seen)) {
    const [left, top, far] = kept[name]![part as Landmark];
    expect.soft(Math.hypot(x - left, y - top), `${part} in the picture ${name}`).toBeLessThan(NEAR);
    expect.soft(Math.abs(depth - far), `${part} in the picture ${name}, how far away`).toBeLessThan(NEAR_DEPTH);
  }
  expect(await page.screenshot()).toMatchSnapshot(`${name}.png`, SAME);
  return seen;
}

/** Head, hips and feet above each other, as of somebody who stands on the floor in the middle of the picture. */
function stands({ head, hips, leftFoot, rightFoot }: Landmarks): void {
  expect(Math.abs(head.x - hips.x)).toBeLessThan(0.05);
  expect(Math.abs(hips.x - 0.5)).toBeLessThan(0.05);
  expect(hips.y - head.y).toBeGreaterThan(0.2);
  for (const foot of [leftFoot, rightFoot]) expect(foot.y - hips.y).toBeGreaterThan(0.35);
  // Seen from the side one of them is further away, and therefore a little higher in the picture.
  expect(Math.abs(leftFoot.y - rightFoot.y)).toBeLessThan(0.04);
}
const isSkirt = ([red, green, blue]: readonly [number, number, number]): boolean => green > red + 30 && blue > red + 30;
const isLeatherOrHair = ([red, green, blue]: readonly [number, number, number]): boolean => red > green + 30 && green > blue;

test('from the front: her left is on the right of the picture', async ({ page }) => {
  await enter(page, {});
  const seen = await compare(page, 'front');
  stands(seen);
  expect(seen.leftHand.x - seen.hips.x).toBeGreaterThan(0.1);
  expect(seen.hips.x - seen.rightHand.x).toBeGreaterThan(0.1);
  // The numbers and the picture speak of the same places.
  expect(isSkirt(await colourAt(page, seen.hips))).toBe(true);
  for (const foot of [seen.leftFoot, seen.rightFoot]) expect(isLeatherOrHair(await colourAt(page, foot))).toBe(true);
});

test('from the side: her hands are beside her, and the left one is further away', async ({ page }) => {
  await enter(page, { start: { x: 0, z: 0, yaw: Math.PI / 2 } });
  const seen = await compare(page, 'side');
  stands(seen);
  for (const hand of [seen.leftHand, seen.rightHand]) expect(Math.abs(hand.x - seen.hips.x)).toBeLessThan(0.1);
  expect(seen.leftHand.depth - seen.rightHand.depth).toBeGreaterThan(0.3);
});

test('from behind: her left is on the left, and hair covers her head', async ({ page }) => {
  await enter(page, { start: { x: 0, z: 0, yaw: Math.PI } });
  const seen = await compare(page, 'back');
  stands(seen);
  expect(seen.hips.x - seen.leftHand.x).toBeGreaterThan(0.1);
  expect(seen.rightHand.x - seen.hips.x).toBeGreaterThan(0.1);
  expect(isLeatherOrHair(await colourAt(page, seen.head))).toBe(true);
});

test('sitting: her hips are close above her feet, and her feet are in front of her', async ({ page }) => {
  await enter(page, { seat: 'benchSeat' }, 180);
  expect(await page.evaluate(() => window.shown.stage.posture)).toBe('seated');
  const { head, hips, leftFoot, rightFoot } = await compare(page, 'sitting');
  const back = hips.y - head.y;
  for (const foot of [leftFoot, rightFoot]) {
    // Standing it is more than 1.6 times as long.
    expect(foot.y - hips.y).toBeLessThan(back * 1.5);
    expect(hips.depth - foot.depth).toBeGreaterThan(0.2);
  }
});

test('with the cup: it is in her right hand, above the desk', async ({ page }) => {
  await enter(page, { start: { x: 1.12, z: 0, yaw: Math.PI / 2 } }, 30);
  const { cup: before } = await landmarks(page);
  await page.evaluate(() => { window.shown.ask('Pick up cup'); });
  for (let pictures = 0; pictures < 900 && await page.evaluate(() => window.shown.busy()); pictures += 10) await draw(page, 10);
  await draw(page, 60);
  expect(await page.evaluate(() => window.shown.stage.objects!.holds('right'))).toBe('cup');
  const { cup, rightHand } = await compare(page, 'cup');
  expect(Math.hypot(cup.x - rightHand.x, cup.y - rightHand.y)).toBeLessThan(0.08);
  expect(Math.abs(cup.depth - rightHand.depth)).toBeLessThan(0.15);
  expect(before.y - cup.y).toBeGreaterThan(0.02);
});

for (const garment of ['jacket', 'dungarees']) {
  test(`with her ${garment}: she wears it, and stands as she does without`, async ({ page }) => {
    await enter(page, { garments: [garment] });
    const seen = await compare(page, garment);
    stands(seen);
    expect(isSkirt(await colourAt(page, seen.hips))).toBe(garment === 'jacket');
  });
}
