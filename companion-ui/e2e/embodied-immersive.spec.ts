import { writeFileSync } from 'node:fs';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type {} from './fixtures/embodied-headset.js';
import type {} from './fixtures/embodied-immersive.js';
import { REMARK } from './browsers.js';
import { startDevServer } from './fixtures/dev-server.js';

/**
 * The room in a headset, with a headset made of script: three.js draws both eyes into the picture of a session, and
 * controllers are moved by hand. What a real headset does with it, no test here can say.
 */
let server: Awaited<ReturnType<typeof startDevServer>>;
test.beforeAll(async () => { server = await startDevServer(); });
test.afterAll(async () => { await server?.close(); });

type Immersed = Awaited<ReturnType<Window['immersed']['open']>>;
type OnStage = Awaited<ReturnType<Window['headsetStage']['open']>>;
declare global { interface Window { visit: Immersed; staged: OnStage } }

const count = (page: Page) => page.evaluate(() => window.visit.count());
const status = (page: Page) => page.getByRole('status');
async function enter(page: Page): Promise<void> {
  await page.getByRole('button').click();
  await expect(status(page)).toHaveText('inside');
  await page.evaluate(() => {
    const { headset, pictures } = window.visit;
    const { left, right } = headset.hands;
    for (const [hand, side] of [[left, -1], [right, 1]] as const) {
      hand.place.set(side * 0.28, 1.05, -0.3);
      hand.turn.set(0, 0, 0, 1);
      hand.seen = true;
    }
    headset.connect(left, right);
    pictures(3);
  });
}
/** Points the right hand at something on the panel and presses. */
const press = (page: Page, id: string) => page.evaluate((one) => {
  const { headset: { hands: { right } }, pointAt, pictures } = window.visit;
  pointAt(one);
  pictures(2);
  right.press('select');
  pictures(2);
  right.release('select');
  pictures(1);
}, id);
/** Takes her right wrist with the right hand, and brings it so far to the side and up, in half a second. */
const grab = (page: Page, way: readonly [number, number, number]) => page.evaluate(([x, y, z]) => {
  const { headset: { hands: { right } }, companion, local, pictures } = window.visit;
  right.place.copy(local(companion.handle('rightHand')!));
  right.place.z += 0.05;
  pictures(2);
  right.press('squeeze');
  for (let at = 0; at < 45; at += 1) {
    right.place.x += x / 45;
    right.place.y += y / 45;
    right.place.z += z / 45;
    pictures(1);
  }
  pictures(45);
}, way);
const limbs = (page: Page) => page.evaluate(() => window.visit.limbs());
const apart = (one: readonly number[], other: readonly number[]): number => Math.hypot(...one.map((value, at) => value - other[at]!));
async function keep(page: Page, info: TestInfo, name: string): Promise<void> {
  const address = await page.evaluate(() => window.visit.eyes());
  writeFileSync(info.outputPath(`${name}.png`), Buffer.from(address.slice(address.indexOf(',') + 1), 'base64'));
}

test('goes into the room and out of it three times, and the flat page never notices', async ({ page }, info) => {
  test.setTimeout(180_000);
  const complaints: string[] = [];
  page.on('console', (message) => { if (['error', 'warning'].includes(message.type()) && !REMARK.test(message.text())) complaints.push(message.text()); });
  page.on('pageerror', (error) => { complaints.push(error.message); });
  await page.goto(`${server.origin}/companion-ui/e2e/fixtures/embodied-immersive.html`);
  await page.waitForFunction(() => 'immersed' in window);
  await page.evaluate(async () => { window.visit = await window.immersed.open(); });
  await page.waitForTimeout(500);
  const flat = await count(page);
  expect(flat).toMatchObject({ pageFrames: 1, sessionFrames: 0, session: 0, size: [400, 500], presenting: false });

  await test.step('a refusal is told in words, and nothing else happens', async () => {
    await page.evaluate(() => { window.visit.headset.refuses = 'NotAllowedError'; });
    await page.getByRole('button').click();
    await expect(status(page)).toContainText('not allowed');
    expect(await page.evaluate(() => window.visit.immersive.enter().then(() => 'inside', (error: Error) => error.message))).toContain('allowed');
    await page.evaluate(() => { window.visit.headset.refuses = null; });
  });

  /** After a visit the page is what it was before, and nothing is left to listen or to draw. */
  const out = async () => {
    await expect.poll(() => page.evaluate(() => window.visit.immersive.active)).toBe(false);
    await page.waitForTimeout(200);
    const now = await count(page);
    // She breathes, and the camera goes along a little.
    expect(apart(now.camera, flat.camera)).toBeLessThan(0.05);
    expect({ ...now, camera: flat.camera }).toEqual(flat);
  };

  await test.step('first visit: both eyes see her, and a wrist is led while her feet stay', async () => {
    await enter(page);
    await page.evaluate(() => { window.visit.pictures(30); });
    expect(await count(page)).toMatchObject({ pageFrames: 0, sessionFrames: 1, presenting: true, size: [1280, 640] });
    const { left, right, apart: differs } = await page.evaluate(() => window.visit.compare());
    expect(Math.min(left, right)).toBeGreaterThan(40);
    expect(differs).toBeGreaterThan(3);
    await keep(page, info, 'both-eyes');
    const steps = await page.evaluate(() => { const { companion, pictures } = window.visit; const before = companion.steps; pictures(90); return companion.steps - before; });
    expect(Math.abs(steps - 60)).toBeLessThanOrEqual(1);

    const before = await limbs(page);
    await grab(page, [-0.25, 0.25, 0.1]);
    const led = await limbs(page);
    await keep(page, info, 'wrist');
    expect(led.held).toBeGreaterThan(0);
    expect(apart(led.wrist, before.wrist)).toBeGreaterThan(0.25);
    for (const foot of [0, 1]) expect(apart(led.feet[foot]!, before.feet[foot]!)).toBeLessThan(0.01);
    await page.evaluate(() => { window.visit.headset.hands.right.release('squeeze'); window.visit.pictures(60); });
    expect(await page.evaluate(() => window.visit.ends)).toEqual(['rightHand meant']);
    expect((await limbs(page)).held).toBe(0);
    // The hand that was taken last can be pinned from the panel.
    await press(page, '@pin');
    expect(await page.evaluate(() => window.visit.pins())).toEqual(['rightHand']);
    await press(page, '@pin');
    expect(await page.evaluate(() => window.visit.pins())).toEqual([]);
    await page.evaluate(() => window.visit.immersive.exit());
    await out();
  });

  await test.step('second visit: a lost controller gives her back, and the headset ends the session by itself', async () => {
    await enter(page);
    const ground = await page.evaluate(() => window.visit.ground());
    await grab(page, [-0.2, 0.2, 0]);
    await page.evaluate(() => { window.visit.headset.hands.right.seen = false; window.visit.pictures(60); });
    expect(await page.evaluate(() => window.visit.ground()), 'the person stays where they are').toEqual(ground);
    expect(await page.evaluate(() => window.visit.ends)).toEqual(['rightHand meant', 'rightHand lost']);
    expect((await limbs(page)).held).toBe(0);
    await page.evaluate(() => { const { headset: { hands: { right } }, pictures } = window.visit; right.seen = true; pictures(5); });
    expect(await page.evaluate(() => window.visit.ground()), 'also when the hand is back').toEqual(ground);
    // Takes her again, and is still holding her when everything is over.
    await page.evaluate(() => { window.visit.headset.hands.right.seen = true; });
    await grab(page, [-0.1, 0.1, 0]);
    await page.evaluate(() => window.visit.headset.session!.end());
    await out();
    expect(await page.evaluate(() => window.visit.ends)).toEqual(['rightHand meant', 'rightHand lost', 'rightHand lost']);
    expect((await limbs(page)).held).toBe(0);
  });

  await test.step('third visit: the panel is pressed, moved and left by, and she feels a touch', async () => {
    await enter(page);
    await page.evaluate(() => {
      const { setPanel, pictures, headset } = window.visit;
      const show = (on: boolean): void => {
        setPanel([
          { id: 'handles', label: 'Handles', on, press() { window.visit.pose(!on); show(!on); } },
          { id: 'undo', label: 'Undo', disabled: true, press() { throw new Error('Nobody can press this.'); } },
        ], 'This is what she is saying right now, and it is long enough for more than one line.');
      };
      show(true);
      headset.head.turn.set(0, -Math.sin(0.25), 0, Math.cos(0.25));
      pictures(2);
    });
    const from = await page.evaluate(() => {
      const { pointAt, headset: { hands: { right } }, pictures, panel } = window.visit;
      const before = panel();
      pointAt('title');
      pictures(1);
      right.press('select');
      right.place.y += 0.1;
      pictures(5);
      right.release('select');
      pictures(1);
      return before;
    });
    expect((await page.evaluate(() => window.visit.panel()))[1]! - from[1]!).toBeCloseTo(0.1, 1);
    await press(page, 'undo');
    await press(page, 'handles');
    await page.evaluate(() => { window.visit.pointAt('@pause'); window.visit.pictures(2); });
    await keep(page, info, 'panel');

    await press(page, '@pause');
    const paused = await page.evaluate(() => { const { companion, pictures, compare } = window.visit; const before = companion.steps; pictures(60); return { steps: companion.steps - before, drawn: compare().left }; });
    expect(paused.steps).toBe(0);
    expect(paused.drawn).toBeGreaterThan(40);
    await press(page, '@pause');

    await page.evaluate(() => {
      const { headset: { hands: { right } }, companion, local, pictures } = window.visit;
      right.pointAt(local(companion.handle('head')!));
      pictures(1);
      right.press('select');
      pictures(10);
    });
    await keep(page, info, 'touch');
    await page.evaluate(() => { window.visit.headset.hands.right.release('select'); });
    expect(await page.evaluate(() => window.visit.touches)).toEqual([expect.stringMatching(/^pointerdown (?:head|forehead)$/u), 'pointerup']);
    await press(page, '@exit');
    await out();
  });
  expect(complaints).toEqual([]);
});

test('on the whole stage the hands carry a cup, arrange the room and play a motion, and nothing goes on for somebody who is away', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(`${server.origin}/companion-ui/e2e/fixtures/embodied-headset.html`);
  await page.waitForFunction(() => 'headsetStage' in window);
  await page.evaluate(async () => { window.staged = await window.headsetStage.open(); });
  await page.getByRole('button').click();
  await expect(status(page)).toHaveText('inside');
  const ground = await page.evaluate(() => {
    const { headset, pictures, stage, ground: where } = window.staged;
    stage.setPosing(true);
    headset.connect(headset.hands.left, headset.hands.right);
    pictures(3);
    return where();
  });

  await test.step('a cup goes along with the hand, and falls back onto the desk', async () => {
    const at = await page.evaluate(() => {
      const { headset: { hands: { right } }, reach, pictures, place } = window.staged;
      const before = place('cup');
      reach(right, [before[0]!, before[1]!, before[2]!]);
      right.press('squeeze');
      right.place.y += 0.3;
      pictures(90);
      const up = place('cup');
      right.release('squeeze');
      pictures(150);
      return { before, up, down: place('cup') };
    });
    expect(at.up[1]! - at.before[1]!).toBeCloseTo(0.3, 1);
    expect(at.down[1]! - at.before[1]!).toBeCloseTo(0, 2);
  });

  await test.step('arranging, one drag is one edit, and it can be taken back', async () => {
    const { edits, moved, back } = await page.evaluate(async () => {
      const { headset: { hands: { right } }, reach, pictures, place, stage, editing: { room }, edits: made } = window.staged;
      const { scene } = stage.room!;
      stage.setPosing(false);
      room.setSnap({ step: 0, angle: 0, floor: true });
      room.enable(true);
      reach(right, [0.5, 0.3, -1.5]);
      right.press('squeeze');
      right.place.x += 0.3;
      pictures(5);
      right.release('squeeze');
      await new Promise((done) => { setTimeout(done, 50); });
      const there = place('bench');
      await room.show(scene);
      pictures(2);
      room.enable(false);
      return { edits: made.map(({ kind }) => kind), moved: there, back: place('bench') };
    });
    expect(edits).toEqual(['move']);
    expect(Math.hypot(moved[0]!, moved[2]! + 1.6)).toBeCloseTo(0.3, 1);
    expect(back).toEqual([0, 0.23, -1.6]);
  });

  await test.step('a motion plays by the pictures of the headset, and can be held and scrubbed', async () => {
    const ticks = await page.evaluate(() => {
      const { editing: { clips }, clip, poses, pictures, stage } = window.staged;
      stage.setPosing(true);
      const seen: (number | undefined)[] = [Number(clips.seek(clip, poses, 30)), clips.state?.tick];
      clips.play(false);
      pictures(45);
      seen.push(clips.state?.tick);
      clips.pause();
      pictures(45);
      seen.push(clips.state?.tick);
      clips.seek(clip, poses, 100);
      pictures(3);
      seen.push(clips.state?.tick);
      clips.stop();
      pictures(60);
      return seen;
    });
    expect(ticks[0]).toBe(1);
    expect(ticks[1]).toBe(30);
    expect(Math.abs(ticks[2]! - 60)).toBeLessThanOrEqual(1);
    expect(ticks[3]).toBe(ticks[2]);
    expect(ticks[4]).toBe(100);
  });

  await test.step('three times the headset comes off: silence at once, nothing held, no step, and no jump afterwards', async () => {
    for (let round = 1; round <= 3; round += 1) {
      const now = await page.evaluate(async (count) => {
        const { headset, stage, pictures, session, sound, results, reach, immersive } = window.staged;
        const { right } = headset.hands;
        session.submit({ id: `line${count}`, action: 'say', text: 'Hello', mode: 'sound' });
        // What she is asked for goes by the real clock.
        for (let at = 0; at < 5; at += 1) { await new Promise((done) => { setTimeout(done, 20); }); pictures(1); }
        const loud = sound.stopped;
        const before = stage.room!.place('cup')!.p;
        reach(right, [before[0], before[1], before[2]]);
        right.press('squeeze');
        right.place.y += 0.2;
        pictures(30);
        headset.show('hidden');
        const silent = sound.stopped - loud;
        const { steps } = stage;
        const away = immersive.away;
        await new Promise((done) => { setTimeout(done, 400); });
        const rested = stage.steps - steps;
        headset.show('visible');
        pictures(2);
        const first = stage.steps - steps;
        right.release('squeeze');
        pictures(60);
        return { silent, away, rested, first, said: results.at(-1), cup: stage.room!.place('cup')!.p.map((one, axis) => Math.abs(one - before[axis]!)), paused: stage.abilities?.paused };
      }, round);
      expect(now).toMatchObject({ silent: 1, away: true, rested: 0, said: `line${round} cancelled`, paused: false });
      expect(now.first).toBeLessThanOrEqual(3);
      expect(Math.max(...now.cup)).toBeLessThan(0.02);
    }
  });

  expect(await page.evaluate(() => window.staged.ground()), 'nobody has moved the person').toEqual(ground);
  await page.evaluate(() => window.staged.immersive.exit());
  await expect(status(page)).toHaveText('outside');
  const steps = await page.evaluate(() => window.staged.stage.steps);
  await expect.poll(() => page.evaluate(() => window.staged.stage.steps)).toBeGreaterThan(steps);

  await test.step('a headset that is too slow sees less at the edge at once, and less sharply with the next visit', async () => {
    const sight = () => page.evaluate(() => { const { framebufferWidth: wide, fixedFoveation: foveation } = window.staged.headset.session!.renderState.baseLayer!; return { wide, foveation }; });
    const visit = async () => { await page.getByRole('button').click(); await expect(status(page)).toHaveText('inside'); await page.evaluate(() => { window.staged.pictures(1); }); };
    await visit();
    expect(await sight()).toEqual({ wide: 1280, foveation: 0.5 });
    for (let part = 0; part < 5; part += 1) await page.evaluate(() => { for (let count = 0; count < 90; count += 1) window.staged.headset.picture(50); });
    expect(await sight()).toEqual({ wide: 1280, foveation: 1 });
    await page.evaluate(() => window.staged.immersive.exit());
    await visit();
    expect(await sight()).toEqual({ wide: 1088, foveation: 0.5 });
    await page.evaluate(() => window.staged.immersive.exit());
    await expect(status(page)).toHaveText('outside');
  });
  expect(await page.evaluate(() => window.staged.failures)).toEqual([]);
});
