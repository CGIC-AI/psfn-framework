import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { Scene } from '../src/lib/embodiment/index.js';
import { STUDIO } from '../src/lib/embodiment/world/studio.js';
import type {} from './fixtures/embodied-world.js';
import { REMARK } from './browsers.js';
import { startDevServer } from './fixtures/dev-server.js';

/**
 * The sample figure lives in her room, drawn by software: everything a person can have her do there, and that it is
 * still so the next time. Her clock goes on by hand, a picture at a time, so a slow machine does not run into deadlines.
 */
let server: Awaited<ReturnType<typeof startDevServer>>;
test.beforeAll(async () => { server = await startDevServer(); });
test.afterAll(async () => { await server?.close(); });

type Embodied = Awaited<ReturnType<Window['embodied']['open']>>;
declare global { interface Window { world: Embodied } }

/** A wall across the whole room, between her and the desk. */
const WALLED: Scene = { ...STUDIO, objects: [...STUDIO.objects, { id: 'wall', shape: 'box', size: [0.2, 1, 6], world: { p: [0.75, 0.5, 0], q: [0, 0, 0, 1] }, mass: 0, anchors: [] }] };

/** A new page in the same browser, as after closing the old one. */
async function enter(context: BrowserContext): Promise<{ readonly page: Page; readonly complaints: string[]; readonly known: string }> {
  const page = await context.newPage();
  const complaints: string[] = [];
  page.on('console', (message) => { if (['error', 'warning'].includes(message.type()) && !REMARK.test(message.text())) complaints.push(message.text()); });
  page.on('pageerror', (error) => { complaints.push(error.message); });
  await page.clock.install();
  await page.goto(`${server.origin}/companion-ui/e2e/fixtures/embodied-world.html`);
  await page.waitForFunction(() => 'embodied' in window);
  const known = await page.evaluate(async () => {
    window.world = await window.embodied.open();
    return window.world.known;
  });
  await hold(page);
  return { page, complaints, known };
}

const press = (page: Page, shortcut: string) => page.evaluate((text) => { window.world.local.enter(text); }, shortcut);
/** From here on her clock stands still unless `until` moves it. */
const hold = async (page: Page) => { await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000)); };
/** Draws pictures until it is so, for at most 40 seconds of her time. */
async function until(page: Page, done: () => boolean): Promise<void> {
  for (let pictures = 0; !await page.evaluate(done); pictures += 1) {
    expect(pictures, `still waiting for ${done.toString()}`).toBeLessThan(600);
    await page.clock.fastForward(1000 / 15);
  }
}
/** Nothing she was asked to do is still going on. */
const done = (page: Page) => until(page, () => window.world.session.state().claimed.length === 0);
const said = (page: Page) => page.evaluate(() => window.world.said);
const now = (page: Page) => page.evaluate(() => window.world.stage.snapshot()!);

test('walks, carries, sits, is interrupted, finds a way, changes clothes, and is the same after a reload', async ({ context }) => {
  test.setTimeout(300_000);
  const { page, complaints, known } = await enter(context);
  expect(known).toBe('absent');

  await test.step('a wall is in the way; without it she gets there', async () => {
    await page.evaluate(scene => window.world.stage.setScene(scene), WALLED);
    await press(page, 'Pick up cup');
    await until(page, () => window.world.said.length > 0);
    // The cup was not reached for: what depends on the walk is not even tried.
    expect(await said(page)).toEqual(['Walking there did not work: something is in the way.']);
    expect(await page.evaluate(() => window.world.stage.objects!.holds('right'))).toBeNull();
    await page.evaluate(scene => window.world.stage.setScene(scene, { start: window.world.stage.standing! }), STUDIO);
  });

  await test.step('picks the cup up and sets it down somewhere else', async () => {
    await press(page, 'Pick up cup');
    await done(page);
    expect(await page.evaluate(() => window.world.stage.objects!.holds('right'))).toBe('cup');
    const { root: { p: [x] }, props } = await now(page);
    expect(x).toBeCloseTo(1.12, 1);
    // While it is in her hand a page would keep it where it stood.
    expect(props).toEqual([]);
    await press(page, 'Set it down');
    await done(page);
    expect(await page.evaluate(() => window.world.stage.objects!.holds('right'))).toBeNull();
    const [cup] = (await now(page)).props;
    expect(cup!.id).toBe('cup');
    expect(cup!.world.p[0]).toBeCloseTo(1.54, 1);
    expect(cup!.world.p[1]).toBeCloseTo(0.81, 1);
    expect(cup!.world.p[2]).toBeCloseTo(-0.12, 1);
  });

  await test.step('stops on her way to the bench, sits down at the second try and gets up', async () => {
    await press(page, 'Sit');
    await until(page, () => window.world.stage.going === 'going' && window.world.stage.standing!.x < 0.9);
    await press(page, 'Stop');
    await until(page, () => window.world.stage.going !== 'going');
    expect((await now(page)).posture).toBe('standing');
    await press(page, 'Resume');
    await press(page, 'Sit');
    await done(page);
    expect((await now(page)).posture).toBe('seated');
    await press(page, 'Stand');
    await done(page);
    expect((await now(page)).posture).toBe('standing');
    await press(page, 'Sit');
    await done(page);
    expect((await now(page)).posture).toBe('seated');
  });

  const first = await test.step('puts other clothes on, and all of it is saved', async () => {
    // Files are read and clothes are fitted in real time.
    await page.clock.resume();
    const worn = await page.evaluate(async () => {
      const { stage } = window.world;
      const refused = await stage.wardrobe!.wear({ garments: ['cape'], shape: {} }).then(() => null, (error: Error) => error.message);
      const before = stage.wardrobe!.outfit;
      await stage.wardrobe!.wear({ garments: ['jacket'], shape: { build: 0.5 } });
      // The one that gets the fewer turns.
      await stage.restore({ ...stage.snapshot()!, idle: 'hands-folded' });
      return { refused, before, after: stage.wardrobe!.outfit };
    });
    await hold(page);
    expect(worn.refused).toContain('cape');
    expect(worn.before.garments).toEqual([]);
    expect(worn.after).toMatchObject({ garments: ['jacket'], shape: { build: 0.5 } });
    const state = await now(page);
    expect(await page.evaluate(() => window.world.stage.idle)).toBe('hands-folded');
    expect(state).toMatchObject({ posture: 'seated', seat: 'benchSeat', garments: ['jacket'], shape: { build: 0.5 }, props: [{ id: 'cup' }] });
    expect(await page.evaluate(() => window.world.save())).toMatchObject({ ok: true, revision: 1 });
    await page.clock.resume();
    await page.evaluate(() => window.world.close());
    return state;
  });
  expect(complaints).toEqual([]);
  await page.close();

  await test.step('a fresh page shows her as she was, and goes on', async () => {
    const again = await enter(context);
    expect(again.known).toBe('ready');
    expect(await again.page.evaluate(() => window.world.stage.idle)).toBe('hands-folded');
    await until(again.page, () => window.world.stage.posture === 'seated');
    expect(await now(again.page)).toEqual(first);
    await press(again.page, 'Pick up cup');
    await until(again.page, () => window.world.stage.objects!.holds('right') === 'cup');
    expect(await said(again.page)).toEqual([]);
    expect(again.complaints).toEqual([]);
  });
});

test('keeps the cup in her hand through a pause and a lost picture, and begins nothing meanwhile', async ({ context }, info) => {
  test.setTimeout(180_000);
  const { page, complaints } = await enter(context);
  await press(page, 'Pick up cup');
  await done(page);
  /** Where the cup is, and how far it goes in any one picture of the next two seconds of hers. */
  const watch = async () => {
    const heights = [];
    for (let pictures = 0; pictures < 30; pictures += 1) {
      await page.clock.fastForward(1000 / 15);
      heights.push(await page.evaluate(() => window.world.stage.room!.place('cup')!.p[1]));
    }
    return { low: Math.min(...heights), high: Math.max(...heights) };
  };
  const before = await watch();
  await page.screenshot({ path: info.outputPath('before.png') });
  const steady = async () => {
    const { low, high } = await watch();
    expect(low).toBeGreaterThan(before.low - 0.03);
    expect(high).toBeLessThan(before.high + 0.03);
    expect(await page.evaluate(() => window.world.stage.objects!.holds('right'))).toBe('cup');
  };

  await test.step('a pause ends what goes on and refuses what comes, and she does not lower the cup', async () => {
    await page.evaluate(() => { window.world.session.submit({ id: 'look', action: 'lookAt', target: 'viewer', durationMs: 60_000 }); });
    await page.clock.fastForward(100);
    await page.evaluate(() => { window.world.stage.setPaused(true); });
    await page.clock.fastForward(100);
    await page.evaluate(() => { window.world.session.submit({ id: 'early', action: 'lookAt', target: 'viewer', durationMs: 100 }); });
    await page.clock.fastForward(100);
    await page.evaluate(() => { window.world.stage.setPaused(false); });
    await steady();
    await page.evaluate(() => { window.world.session.submit({ id: 'late', action: 'lookAt', target: 'viewer', durationMs: 100 }); });
    await done(page);
    expect(await page.evaluate(() => window.world.results)).toEqual([
      'look accepted', 'look running', 'look cancelled localStop', 'early rejected localStop', 'late accepted', 'late running', 'late succeeded',
    ]);
  });

  await test.step('the graphics card takes the picture away and gives it back', async () => {
    await page.evaluate(() => {
      const card = window.world.canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!;
      Object.assign(window, { card });
      card.loseContext();
    });
    await expect.poll(() => page.evaluate(() => window.world.stage.abilities!.paused)).toBe(true);
    await page.evaluate(() => { (window as unknown as { card: WEBGL_lose_context }).card.restoreContext(); });
    await expect.poll(() => page.evaluate(() => window.world.stage.abilities!.paused)).toBe(false);
    await steady();
  });
  await page.screenshot({ path: info.outputPath('after.png') });
  // What the lost picture had held is given back to a card that no longer knows it.
  expect(complaints.filter(line => !/Context|does not belong to this context/u.test(line))).toEqual([]);
});

test('keeps the cup in her hand while the person puts something new into the room', async ({ context }) => {
  test.setTimeout(180_000);
  const { page, complaints } = await enter(context);
  await press(page, 'Pick up cup');
  await done(page);
  const holds = () => page.evaluate(() => window.world.stage.objects!.holds('right'));
  expect(await holds()).toBe('cup');
  const crate: Scene['objects'][number] = { id: 'crate', shape: 'box', size: [0.4, 0.4, 0.4], world: { p: [-2, 0.2, 2], q: [0, 0, 0, 1] }, mass: 0, anchors: [] };
  await page.evaluate(async (scene) => {
    window.world.actions.edit(true, { keeps: true });
    (await window.world.stage.editing()).room.show(scene);
  }, { ...STUDIO, objects: [...STUDIO.objects, crate] });
  for (let pictures = 0; pictures < 15; pictures += 1) await page.clock.fastForward(1000 / 15);
  expect(await page.evaluate(() => window.world.stage.room!.objects.map(({ id }) => id))).toContain('crate');
  expect(await holds()).toBe('cup');
  await page.evaluate(() => { window.world.actions.edit(false); });
  await press(page, 'Set it down');
  await done(page);
  expect(await holds()).toBeNull();
  expect((await now(page)).props[0]!.world.p[1]).toBeCloseTo(0.81, 1);
  expect(complaints).toEqual([]);
  await page.evaluate(() => window.world.close());
});

test('draws what the engine works with while somebody asks for it, and says when she is stuck and lets her out', async ({ context }, info) => {
  test.setTimeout(180_000);
  const { page, complaints } = await enter(context);
  const picture = async (): Promise<number> => {
    await page.clock.fastForward(1000 / 15);
    return page.evaluate(() => window.world.stage.stats!.calls);
  };
  const plain = await picture();
  await page.evaluate(() => { window.world.stage.reach('rightHand', [0.3, 1, 0.6], { owner: 'test' }); });
  await page.evaluate(() => window.world.stage.debug(true));
  await page.evaluate(() => { window.world.canvas.style.width = '640px'; window.world.canvas.style.height = '800px'; });
  for (let pictures = 0; pictures < 20; pictures += 1) await picture();
  expect(await picture()).toBeGreaterThan(plain);
  await page.locator('canvas').screenshot({ path: info.outputPath('debug.png') });
  await page.evaluate(() => window.world.stage.debug(false));
  await page.evaluate(() => { window.world.stage.reach('rightHand', null, { owner: 'test' }); });
  expect(await picture()).toBe(plain);

  const pose = await page.evaluate(() => window.world.stage.pose()!);
  expect(await page.evaluate(saved => window.world.stage.poseFit(saved), pose)).toEqual({ fit: 'same' });
  await page.evaluate(() => { const { x, z } = window.world.stage.standing!; window.world.stage.room!.move('desk', { p: [x, 0.38, z], q: [0, 0, 0, 1] }); });
  expect(await page.evaluate(() => window.world.stage.stuck)).toBe(true);
  await press(page, 'Sit');
  await until(page, () => window.world.said.length > 0);
  expect(await said(page)).toEqual(['Sitting down did not work: something is in the way.']);
  expect(await page.evaluate(() => window.world.stage.setFree())).toBe(true);
  expect(await page.evaluate(() => window.world.stage.stuck)).toBe(false);
  await press(page, 'Sit');
  await done(page);
  expect((await now(page)).posture).toBe('seated');
  expect(complaints).toEqual([]);
  await page.evaluate(() => window.world.close());
});

test('leaves her as she was when she cannot be brought back', async ({ context }) => {
  test.setTimeout(180_000);
  const { page, complaints } = await enter(context);
  await page.clock.resume();
  for (const how of ['room', 'signal'] as const) {
    const seen = await page.evaluate(async ({ how, scene }) => {
      const { stage } = window.world;
      const wardrobe = stage.wardrobe!;
      await wardrobe.wear({ garments: ['dungarees'], shape: { build: -0.5 } });
      const before = stage.snapshot()!;
      const wear = wardrobe.wear.bind(wardrobe);
      const leave = new AbortController();
      let changed: Promise<void> | undefined;
      // She has the other clothes on, and nothing else has been done yet.
      wardrobe.wear = async (next) => {
        wardrobe.wear = wear;
        await wear(next);
        if (how === 'signal') { leave.abort(new Error('Never mind.')); return; }
        const { room } = stage;
        changed = stage.setScene(scene, { start: stage.standing! });
        while (stage.room === room) await new Promise((resolve) => { setTimeout(resolve); });
      };
      const other = { ...before, garments: ['jacket'], shape: { build: 0.5 }, root: { ...before.root, p: [0.5, 0, 0.5] as const } };
      const why = await stage.restore(other, leave.signal).then(() => 'brought back', (error: Error) => error.message);
      await changed;
      return { why, before, after: stage.snapshot()! };
    }, { how, scene: STUDIO });
    expect(seen.why).toBe(how === 'room' ? 'This cannot be brought back: the room has changed.' : 'Never mind.');
    expect(seen.after.garments).toEqual(['dungarees']);
    expect(seen.after.shape).toEqual({ build: -0.5 });
    for (const axis of [0, 2] as const) expect(seen.after.root.p[axis]).toBeCloseTo(seen.before.root.p[axis], 2);
  }
  expect(complaints).toEqual([]);
});
