import { resolve } from 'node:path';
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import type {} from './fixtures/embodiment-stage.js';
import { startDevServer } from './fixtures/dev-server.js';
import { needsChromium, REMARK } from './browsers.js';

/** The 3D stage on its own, without the app, drawn by software with a companion made of a few triangles. */
let server: Awaited<ReturnType<typeof startDevServer>>;
test.beforeAll(async () => { server = await startDevServer(); });
test.afterAll(async () => { await server?.close(); });

/** What the page still has after the browser has thrown away everything that nobody holds. */
async function alive(browser: CDPSession): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const kind of ['AnimationAction', 'AnimationMixer', 'Skeleton', 'Worker', 'ImageBitmap', 'AudioBufferSourceNode']) {
    const { result: { objectId } } = await browser.send('Runtime.evaluate', { expression: `window.fixture.kinds.${kind}.prototype`, objectGroup: 'count' });
    const { objects } = await browser.send('Runtime.queryObjects', { prototypeObjectId: objectId!, objectGroup: 'count' });
    const { result } = await browser.send('Runtime.callFunctionOn', { objectId: objects.objectId!, functionDeclaration: 'function () { return this.length; }', returnByValue: true });
    counts[kind] = result.value as number;
  }
  await browser.send('Runtime.releaseObjectGroup', { objectGroup: 'count' });
  await browser.send('HeapProfiler.collectGarbage');
  const { metrics } = await browser.send('Performance.getMetrics');
  for (const { name, value } of metrics) if (name === 'Nodes' || name === 'JSEventListeners') counts[name] = value;
  return counts;
}

async function open(page: Page) {
  const complaints: string[] = [];
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type()) && !REMARK.test(message.text())) complaints.push(message.text());
  });
  page.on('pageerror', (error) => { complaints.push(error.message); });
  await page.goto(`${server.origin}/companion-ui/e2e/fixtures/embodiment-stage.html`);
  await page.waitForFunction(() => 'fixture' in window);
  return complaints;
}

test('shows her, moves her and lets her act once', async ({ page }) => {
  const complaints = await open(page);
  const seen = await page.evaluate(async () => {
    const { fixture } = window;
    const { canvas, stage } = fixture.open();
    const wait = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
    stage.setShot('full');
    await stage.load({ data: fixture.companionModel() });
    await stage.addMotions([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: fixture.motionFile({ seconds: 1.6 }) }]);
    const action = {
      id: 'one', provenance: 'chosen', expression: 'joy', intensity: 1, gesture: 'wave', holdMs: 1600, timestamp: new Date().toISOString(),
    } as const;
    await wait(300);
    const before = await fixture.look(canvas);
    const taken = [stage.act(action), stage.act(action)];
    await wait(800);
    const during = await fixture.look(canvas);
    for (const turn of ['listening', 'thinking', 'talking', 'idle'] as const) stage.setTurn(turn);
    stage.setSpeech(() => 0.4);
    await wait(2200);
    const after = await fixture.look(canvas);
    stage.dispose();
    return { before, during, after, taken };
  });
  expect(seen.taken).toEqual([true, false]);
  expect(seen.before.purple).toBeGreaterThan(0.02);
  expect(seen.during.hand).toBeGreaterThan(seen.before.hand + 0.2);
  expect(Math.abs(seen.after.hand - seen.before.hand)).toBeLessThan(0.05);
  expect(complaints).toEqual([]);
});

test('simulates her clothes beside the page in the ultra quality, and leaves them to her bones in the light one', async ({ page }) => {
  const complaints = await open(page);
  const seen = await page.evaluate(async () => {
    const { fixture } = window;
    const until = async (done: () => boolean) => { for (let tries = 0; tries < 100 && !done(); tries += 1) await new Promise(resolve => { setTimeout(resolve, 100); }); };
    const stats = [];
    for (const quality of ['light', 'ultra'] as const) {
      const { canvas, stage } = fixture.open({ quality });
      stage.setShot('full');
      await stage.load({ data: fixture.companionModel({ skirt: true }) });
      if (quality === 'ultra') await until(() => (stage.stats?.milliseconds ?? 0) > 0);
      // Forces may move her arms in every quality but the light one.
      stage.setYielding(true);
      stats.push({ stats: stage.stats, yields: stage.yielding, purple: (await fixture.look(canvas)).purple });
      stage.dispose();
    }
    return stats;
  });
  expect(seen[0]!.stats!.points).toBeNull();
  expect(seen[1]!.stats!.points).toBeGreaterThan(50);
  expect(seen[1]!.stats!.milliseconds).toBeGreaterThan(0);
  expect(seen[1]!.purple).toBeGreaterThan(0.02);
  expect(seen.map(({ stats, yields }) => [stats?.profile, yields])).toEqual([['low', false], ['high', true]]);
  expect(complaints).toEqual([]);
});

test('leans into a hand that strokes her face, answers before it lifts, and hands on one message', async ({ page }) => {
  const complaints = await open(page);
  const touch = await page.evaluateHandle(() => window.fixture.openToTouch({ random: window.fixture.quiet }));
  await touch.evaluate(async ({ stage }) => {
    stage.setShot('face');
    await stage.load({ data: window.fixture.companionModel() });
  });
  const seen = () => touch.evaluate(async ({ canvas, answers, sent }) => (
    { across: (await window.fixture.look(canvas)).across, answers: [...answers], sent: [...sent] }));
  const box = await touch.evaluate(({ canvas }) => canvas.getBoundingClientRect().toJSON() as DOMRect);
  const at = (across: number) => [box.x + box.width * across, box.y + box.height * 0.42] as const;
  await page.waitForTimeout(1000);
  const before = await seen();
  await page.mouse.move(...at(0.5));
  await page.mouse.down();
  await page.mouse.move(...at(0.65), { steps: 8 });
  await page.waitForTimeout(1500);
  const right = await seen();
  await page.mouse.move(...at(0.35), { steps: 16 });
  await page.waitForTimeout(1500);
  const left = await seen();
  await page.mouse.up();
  await page.waitForTimeout(3000);
  const after = await seen();
  await touch.evaluate(({ stage }) => { stage.dispose(); });

  expect(before.answers).toEqual([]);
  expect(right.answers[0]).toBe('petting');
  expect(left.answers.length).toBeGreaterThan(right.answers.length);
  expect(left.sent).toEqual([]);
  expect(right.across).toBeGreaterThan(before.across + 0.004);
  expect(left.across).toBeLessThan(before.across - 0.004);
  expect(Math.abs(after.across - before.across)).toBeLessThan(0.002);
  expect(after.sent).toMatchObject([{ kind: 'petting', region: 'nose' }]);
  expect(complaints).toEqual([]);
});

test('does not lean into a hand where touch is not offered', async ({ page }) => {
  const complaints = await open(page);
  const touch = await page.evaluateHandle(() => {
    const touched: string[] = [];
    const hovered: (string | null)[] = [];
    return { ...window.fixture.open({
      random: window.fixture.quiet, onTouch: (region) => { touched.push(region); return false; }, onHover: (region) => { hovered.push(region); },
    }), touched, hovered };
  });
  await touch.evaluate(async ({ stage }) => {
    stage.setShot('face');
    await stage.load({ data: window.fixture.companionModel() });
  });
  const across = () => touch.evaluate(async ({ canvas }) => (await window.fixture.look(canvas)).across);
  const box = await touch.evaluate(({ canvas }) => canvas.getBoundingClientRect().toJSON() as DOMRect);
  await page.waitForTimeout(1000);
  const before = await across();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.42);
  await page.waitForTimeout(300);
  await page.mouse.down();
  await page.waitForTimeout(1500);
  const held = await across();
  await page.mouse.up();
  await page.mouse.move(box.x + 2, box.y + 2);
  await page.waitForTimeout(300);
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.42);
  await page.waitForTimeout(300);
  const { touched, hovered } = await touch.evaluate(({ stage, touched, hovered }) => { stage.dispose(); return { touched, hovered }; });

  expect(Math.abs(held - before)).toBeLessThan(0.002);
  expect(touched).toEqual(['cheek']);
  expect(hovered).toEqual(['cheek', null, 'cheek', null]);
  expect(complaints).toEqual([]);
});

test('joins in a motion that arrives while she holds it, and lets go on time although nobody was looking', async ({ page }) => {
  await open(page);
  const hand = await page.evaluate(async () => {
    const { fixture } = window;
    const { canvas, stage } = fixture.open();
    const wait = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
    const height = async () => (await fixture.look(canvas)).hand;
    stage.setShot('full');
    await stage.load({ data: fixture.companionModel() });
    await wait(300);
    const before = await height();
    stage.act({
      id: 'dance', provenance: 'chosen', expression: 'neutral', intensity: 0, motion: 'dance', holdMs: 5000, timestamp: new Date().toISOString(),
    });
    // So slow that her arm is still up when somebody looks again.
    await stage.addMotions([{ id: 'dance', kind: 'gesture', gesture: 'celebrate', loop: true, data: fixture.motionFile({ seconds: 8 }) }]);
    await wait(2000);
    const during = await height();
    stage.setPaused(true);
    await wait(3000);
    stage.setPaused(false);
    await wait(1200);
    const after = await height();
    stage.dispose();
    return { before, during, after };
  });
  expect(hand.during).toBeGreaterThan(hand.before + 0.05);
  expect(Math.abs(hand.after - hand.before)).toBeLessThan(0.02);
});

test('keeps the shadow under her feet wherever she stands', async ({ page }) => {
  await open(page);
  const [front, back] = await page.evaluate(async () => {
    const { fixture } = window;
    const shades: number[] = [];
    for (const forward of [0.02, -0.02]) {
      const { canvas, stage } = fixture.open();
      stage.setShot('full');
      await stage.load({ data: fixture.companionModel(), motions: [{ id: 'idle', kind: 'idle', loop: true, data: fixture.motionFile({ forward }) }] });
      await new Promise(resolve => { setTimeout(resolve, 300); });
      shades.push((await fixture.look(canvas)).shade);
      stage.dispose();
      canvas.remove();
    }
    return shades;
  });
  expect(Math.abs(front! - back!)).toBeLessThan(12);
});

test('draws nothing while nobody looks, and keeps still for people who prefer it', async ({ page }) => {
  await open(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const drawn = await page.evaluate(async () => {
    const { fixture } = window;
    const told: unknown[] = [];
    const { stage } = fixture.open({ onFramed: (framing) => { told.push(framing); } });
    const count = async (ms: number) => {
      const from = fixture.draws();
      await new Promise(resolve => { setTimeout(resolve, ms); });
      return fixture.draws() - from;
    };
    await stage.load({ data: fixture.companionModel() });
    await count(1500);
    const still = await count(400);
    const [first] = told;
    stage.act({ id: 'tail', provenance: 'chosen', expression: 'neutral', intensity: 0, tail: 'up', holdMs: 3000, timestamp: new Date().toISOString() });
    const lifting = await count(400);
    stage.act({ id: 'smile', provenance: 'automatic', expression: 'joy', intensity: 1, holdMs: 3000, timestamp: new Date().toISOString() });
    const smiling = await count(400);
    stage.setPaused(true);
    await count(50);
    const paused = await count(400);
    stage.setPaused(false);
    stage.setShot('full');
    const back = await count(400);
    stage.dispose();
    return { first, still, lifting, smiling, paused, back };
  });
  expect(drawn).toMatchObject({ first: { shot: 'bust', drawn: 'still' }, still: 0, paused: 0 });
  expect(drawn.lifting).toBeGreaterThan(0);
  expect(drawn.smiling).toBeGreaterThan(0);
  expect(drawn.back).toBeGreaterThan(0);
});

test('puts a room or a picture behind her, in another light too, and keeps what stood there when one fails', async ({ page }) => {
  const complaints = await open(page);
  const seen = await page.evaluate(async () => {
    const { fixture } = window;
    const { canvas, stage } = fixture.open();
    const look = async () => {
      await new Promise(resolve => { setTimeout(resolve, 1300); });
      const { purple, corner } = await fixture.look(canvas);
      return { purple, corner, light: corner.reduce((sum, part) => sum + part, 0) };
    };
    await stage.load({ data: fixture.companionModel() });
    const studio = await look();
    await stage.setBackdrop('apartment');
    const day = await look();
    stage.setLight('night');
    const night = await look();
    const card = document.createElement('canvas');
    const context = card.getContext('2d')!;
    context.fillStyle = 'rgb(20, 200, 60)';
    context.fillRect(0, 0, card.width, card.height);
    const picture = await new Promise<Blob | null>(resolve => { card.toBlob(resolve); });
    await stage.setBackdrop('picture', picture!);
    const own = await look();
    const refused = await stage.setBackdrop('picture', new Blob(['no picture'])).then(() => 'shown', () => 'refused');
    const after = await look();
    // The newest wish counts, however long the one before takes.
    await Promise.all([stage.setBackdrop('apartment'), stage.setBackdrop('studio')]);
    const last = await look();
    stage.dispose();
    return { studio, day, night, own, refused, after, last };
  });
  expect(seen.day.light).toBeGreaterThan(seen.studio.light + 200);
  expect(seen.night.light).toBeLessThan(seen.day.light - 200);
  expect(seen.own.corner[1]).toBeGreaterThan(180);
  expect(seen.own.corner[0]).toBeLessThan(40);
  expect(seen.refused).toBe('refused');
  expect(seen.after.corner[1]).toBeGreaterThan(180);
  expect(seen.last.light).toBeLessThan(seen.day.light - 200);
  for (const { purple } of [seen.studio, seen.day, seen.night, seen.own, seen.last]) expect(purple).toBeGreaterThan(0.02);
  expect(complaints).toEqual([]);
});

test('leaves nothing behind when models change and when the stage closes', async ({ page }) => {
  const complaints = await open(page);
  const found = await page.evaluate(async () => {
    const { fixture } = window;
    const settle = () => new Promise(resolve => { setTimeout(resolve, 250); });
    // Without the glow, which comes and goes with the speed of the machine and has buffers of its own.
    const { canvas, stage } = fixture.open({ quality: 'light' });
    const motions = () => [{ id: 'idle', kind: 'idle', loop: true, data: fixture.motionFile() }] as const;
    const change = async () => {
      await stage.load({ data: fixture.companionModel(), motions: motions() });
      for (const backdrop of ['apartment', 'studio'] as const) {
        await stage.setBackdrop(backdrop);
        // Until the one before has faded away.
        await new Promise(resolve => { setTimeout(resolve, 900); });
      }
    };
    /** What is held once nothing fades any more, which takes as long as the pictures do. */
    const rested = async () => {
      let [last, since] = [JSON.stringify(fixture.held()), 0];
      for (let wait = 0; wait < 40 && since < 4; wait += 1) {
        await settle();
        const now = JSON.stringify(fixture.held());
        [last, since] = now === last ? [last, since + 1] : [now, 0];
      }
      return fixture.held();
    };
    await change();
    await change();
    const early = await rested();
    for (let index = 0; index < 4; index += 1) await change();
    const late = await rested();
    const gone = new AbortController();
    const abandoned = stage.load({ data: fixture.companionModel() }, gone.signal).then(() => 'shown', () => 'dropped');
    gone.abort();
    const outcome = await abandoned;
    await settle();
    const dropped = fixture.held();
    stage.dispose();
    await settle();
    const lost = fixture.graphics(canvas).isContextLost();
    const from = fixture.draws();
    await settle();
    const drawnAfterwards = fixture.draws() - from;
    // A browser allows only a handful of live contexts, so a stage that kept its own would show here.
    for (let index = 0; index < 18; index += 1) {
      const next = fixture.open();
      next.stage.dispose();
      next.canvas.remove();
      await new Promise(resolve => { setTimeout(resolve); });
    }
    return { early, late, dropped, outcome, lost, drawnAfterwards };
  });
  expect(found.late).toEqual(found.early);
  expect(found.outcome).toBe('dropped');
  expect(found.dropped).toEqual(found.early);
  expect(found).toMatchObject({ lost: true, drawnAfterwards: 0 });
  // WebKit counts a context until its memory is cleared away. It may put an old one out then, and says that this one was given up before.
  const [full, before] = ['There are too many active WebGL contexts', 'loseContext: context already lost'];
  const saying = (words: string): number => complaints.filter(text => text.includes(words)).length;
  expect(saying(before)).toBe(saying(full));
  expect(complaints.filter(text => !['Context Lost', full, before].some(words => text.includes(words)))).toEqual([]);
});

test('holds as much after each of twenty changes of the figure as after the first, in a room with cloth, sound and somebody who acts', async ({ page }) => {
  needsChromium(page, 'Only Chromium counts what a page holds.');
  test.setTimeout(240_000);
  const complaints = await open(page);
  const browser = await page.context().newCDPSession(page);
  await browser.send('Performance.enable');
  const scene = await page.evaluateHandle(async () => {
    const { fixture } = window;
    const { stage } = fixture.open({ quality: 'light', features: { physics: true } });
    const acting = fixture.direct(stage);
    const measuring = fixture.measureStage(stage);
    return { ...acting, stage, measuring };
  });
  await page.mouse.click(5, 5);
  await scene.evaluate(({ actions }) => actions.unmute());
  const cycle = async () => {
    const counted = await scene.evaluate(async ({ stage, measuring, actions }) => {
      const { fixture } = window;
      await stage.load({
        data: fixture.companionModel({ skirt: true }),
        motions: [{ id: 'idle', kind: 'idle', loop: true, data: fixture.motionFile() }, { id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: fixture.motionFile({ seconds: 1, lift: 1.4 }) }],
      });
      if (!stage.room) await stage.setScene(fixture.room);
      const said = await fixture.speak(actions);
      await new Promise(resolve => { setTimeout(resolve, 200); });
      const { bodies, skeletons, heap, peak } = measuring.read()!;
      return { said, held: fixture.held(), bodies, skeletons, heap, peak };
    });
    return { ...counted, alive: await alive(browser) };
  };
  await cycle();
  await cycle();
  const { heap: ignored, peak: first, ...usual } = await cycle();
  expect(usual.said).toBe('succeeded');
  expect(usual.bodies).toBeGreaterThan(0);
  expect(usual.alive).toMatchObject({ Worker: 1, AudioBufferSourceNode: 0 });
  const heaps: number[] = [];
  for (let change = 1; change <= 20; change += 1) {
    const { heap, peak, ...now } = await cycle();
    expect(now, `change ${change}`).toEqual(usual);
    // The most there ever was is another question than what is still held.
    expect(peak.heap).toBeGreaterThanOrEqual(heap as number);
    expect(peak.textures).toBe(first.textures);
    heaps.push((await browser.send('Runtime.getHeapUsage')).usedSize);
  }
  expect(heaps.at(-1)! - heaps[4]!).toBeLessThan(3_000_000);
  await scene.evaluate(({ actions, measuring, stage }) => { measuring.dispose(); actions.dispose(); stage.dispose(); });
  await page.waitForTimeout(500);
  expect(await alive(browser)).toMatchObject({ Worker: 0, AnimationAction: 0, Skeleton: 0 });
  expect(complaints.filter(text => !text.includes('Context Lost'))).toEqual([]);
});

test('gives back everything of a figure that could not be read, early or late, and keeps the one before', async ({ page }) => {
  await open(page);
  const seen = await page.evaluate(async () => {
    const { fixture } = window;
    const { canvas, stage } = fixture.open({ quality: 'light' });
    stage.setShot('full');
    const good = () => ({ data: fixture.companionModel() });
    await stage.load(good());
    await stage.load(good());
    const settle = () => new Promise(resolve => { setTimeout(resolve, 300); });
    await settle();
    const before = fixture.held();
    const broken = [
      { data: fixture.companionModel().slice(0, 2000) },
      // She is there and only her motion is none.
      { ...good(), motions: [{ id: 'idle', kind: 'idle' as const, loop: true, data: new ArrayBuffer(64) }] },
    ];
    const outcomes: string[] = [];
    const held = [];
    for (const model of broken) {
      outcomes.push(await stage.load(model).then(() => 'shown', () => 'refused'));
      await settle();
      held.push(fixture.held());
    }
    const { purple } = await fixture.look(canvas);
    stage.dispose();
    return { before, held, outcomes, purple };
  });
  expect(seen.outcomes).toEqual(['refused', 'refused']);
  for (const held of seen.held) expect(held).toEqual(seen.before);
  expect(seen.purple).toBeGreaterThan(0.02);
});

test('draws her in the ultra quality whatever she is made of, and keeps nothing and loses nothing', async ({ page }) => {
  test.setTimeout(180_000);
  const complaints = await open(page);
  const found = await page.evaluate(async () => {
    const { fixture } = window;
    const wait = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
    const roles = ['skin', 'hair', 'fur', 'cloth', 'metal', 'eye', 'teeth'];
    /** The colour in the middle of her for every kind of surface. */
    const colours = async (quality: 'high' | 'ultra') => {
      const { canvas, stage } = fixture.open({ quality });
      stage.setShot('full');
      const copy = document.createElement('canvas');
      copy.width = copy.height = 1;
      const page = copy.getContext('2d', { willReadFrequently: true })!;
      const seen: number[][] = [];
      for (const role of roles) {
        await stage.load({ data: fixture.companionModel(), materialRoles: { Cloth: role } });
        await wait(200);
        await new Promise(resolve => { requestAnimationFrame(resolve); });
        page.drawImage(canvas, -(canvas.width >> 1), -(canvas.height >> 1));
        seen.push([...page.getImageData(0, 0, 1, 1).data].slice(0, 3));
      }
      return { canvas, stage, seen };
    };
    const plain = await colours('high');
    plain.stage.dispose();
    const { canvas, stage, seen } = await colours('ultra');
    stage.setLook('natural');
    // A software renderer is slow: until the room has been looked at and its light has faded in.
    const change = async (role: string) => {
      await stage.load({ data: fixture.companionModel(), materialRoles: { Cloth: role } });
      for (const backdrop of ['apartment', 'studio'] as const) { await stage.setBackdrop(backdrop); await wait(2500); }
    };
    await change('skin');
    await change('skin');
    const early = fixture.held();
    await change('skin');
    await change('skin');
    const late = fixture.held();
    const before = await fixture.look(canvas);
    const loss = fixture.graphics(canvas).getExtension('WEBGL_lose_context')!;
    loss.loseContext();
    await wait(300);
    loss.restoreContext();
    await wait(3000);
    const after = await fixture.look(canvas);
    stage.dispose();
    return { roles, plain: plain.seen, seen, early, late, before, after };
  });
  // Another light on the same surface: close to what the plain quality shows, never black or burnt out.
  for (const [index, role] of found.roles.entries()) {
    for (const [channel, value] of found.seen[index]!.entries()) expect(Math.abs(value - found.plain[index]![channel]!), `${role} ${found.seen[index]} ${found.plain[index]}`).toBeLessThan(45);
  }
  expect(found.before.purple).toBeGreaterThan(0.015);
  // The governor may leave out a part on a slow machine, which only ever frees something.
  for (const [kind, count] of Object.entries(found.late)) expect(count, kind).toBeLessThanOrEqual(found.early[kind]!);
  expect(found.after.purple).toBeGreaterThan(found.before.purple * 0.9);
  // After a lost context three.js also lets go of objects of the old one; every quality says so, and it costs nothing.
  const expected = ['Context Lost', 'CONTEXT_LOST', 'does not belong to this context'];
  expect(complaints.filter(text => !expected.some(one => text.includes(one)))).toEqual([]);
});

test('comes back after the graphics card dropped the picture', async ({ page }) => {
  await open(page);
  const found = await page.evaluate(async () => {
    const { fixture } = window;
    const interruptions: boolean[] = [];
    const { canvas, stage } = fixture.open({ onInterrupted: (interrupted) => { interruptions.push(interrupted); } });
    const settle = () => new Promise(resolve => { setTimeout(resolve, 400); });
    stage.setShot('full');
    await stage.load({ data: fixture.companionModel() });
    await settle();
    const before = await fixture.look(canvas);
    const loss = fixture.graphics(canvas).getExtension('WEBGL_lose_context')!;
    loss.loseContext();
    await settle();
    const during = fixture.draws();
    await settle();
    const drawnWithoutCard = fixture.draws() - during;
    loss.restoreContext();
    await settle();
    const after = await fixture.look(canvas);
    stage.dispose();
    return { interruptions, before, after, drawnWithoutCard };
  });
  expect(found.interruptions).toEqual([true, false]);
  expect(found.drawnWithoutCard).toBe(0);
  expect(found.after.purple).toBeGreaterThan(found.before.purple * 0.9);
});

test('goes through three pauses, three hidden pages and three lost contexts with one loop, one hand and no lost time', async ({ page }) => {
  await open(page);
  const seen = await page.evaluate(async () => {
    const { fixture } = window;
    const { canvas, stage } = fixture.open({ quality: 'light', random: fixture.quiet });
    const wait = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
    await stage.load({ data: fixture.companionModel() });
    await stage.load({ data: fixture.companionModel() });
    const { actions } = fixture.direct(stage);
    let beats = 0;
    stage.beat.join(() => { beats += 1; });
    /** For each picture: how often the page asked for one, and how often everybody was called. */
    const loops = async () => {
      const [from, before] = [fixture.frames(), beats];
      await wait(500);
      const to = fixture.frames();
      return { asked: (to.asked - from.asked) / (to.served - from.served), beats: (beats - before) / (to.served - from.served), ran: to.served > from.served };
    };
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    const hide = (on: boolean) => { hidden = on; document.dispatchEvent(new Event('visibilitychange')); };
    const loss = fixture.graphics(canvas).getExtension('WEBGL_lose_context')!;
    const ways = {
      paused: (on: boolean) => { stage.setPaused(on); },
      hidden: hide,
      lost: (on: boolean) => { if (on) loss.loseContext(); else loss.restoreContext(); },
    };
    const before = await loops();
    const cycles = [];
    for (const [name, interrupt] of Object.entries(ways)) {
      for (let cycle = 0; cycle < 3; cycle += 1) {
        const reached = stage.reach('rightHand', [-0.3, 1.1, 0.3]);
        await wait(100);
        const led = stage.held.length;
        interrupt(true);
        await wait(50);
        const free = stage.held.length;
        const { steps, dropped } = stage.stats!;
        await wait(700);
        const meanwhile = stage.steps - steps;
        // What the first picture afterwards makes up for.
        const first = new Promise<number>((resolve) => { stage.watch({ begin: () => undefined, end: (picture) => { stage.watch(null); resolve(picture.steps); } }); });
        interrupt(false);
        cycles.push({ name, reached, led, free, meanwhile, first: await first, late: stage.stats!.dropped - dropped, ...await loops() });
      }
    }
    const { losses } = stage.stats!;
    const { purple } = await fixture.look(canvas);
    actions.dispose();
    stage.dispose();
    return { before, cycles, losses, purple };
  });
  expect(seen.before).toEqual({ asked: 1, beats: 1, ran: true });
  expect(seen.cycles).toHaveLength(9);
  for (const cycle of seen.cycles) {
    expect(cycle, cycle.name).toMatchObject({ reached: true, led: 1, free: 0, meanwhile: 0, late: 0, asked: 1, beats: 1, ran: true });
    expect(cycle.first, cycle.name).toBeLessThanOrEqual(1);
  }
  expect(seen.losses).toBe(3);
  expect(seen.purple).toBeGreaterThan(0.02);
});

test('gives up with a reason when the graphics card stays away or goes again and again, and a new stage works', async ({ page }) => {
  await open(page);
  const seen = await page.evaluate(async () => {
    const { fixture } = window;
    const wait = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
    const failures: string[] = [];
    const start = async () => {
      const opened = fixture.open({ quality: 'light', onFailed: (error) => { failures.push((error as Error).message); } });
      await opened.stage.load({ data: fixture.companionModel() });
      return { ...opened, loss: fixture.graphics(opened.canvas).getExtension('WEBGL_lose_context')! };
    };
    const away = await start();
    away.loss.loseContext();
    await wait(9000);
    const early = [...failures];
    await wait(2000);
    const late = [...failures];
    away.stage.dispose();
    const often = await start();
    for (let time = 0; time < 4; time += 1) {
      often.loss.loseContext();
      await wait(200);
      if (time < 3) { often.loss.restoreContext(); await wait(200); }
    }
    often.stage.dispose();
    const again = await start();
    await wait(200);
    const { purple } = await fixture.look(again.canvas);
    again.stage.dispose();
    return { early, late, failures, purple };
  });
  expect(seen.early).toEqual([]);
  expect(seen.late).toEqual(['The 3D view was interrupted. Reload the model to continue.']);
  expect(seen.failures).toHaveLength(2);
  expect(seen.failures[1]).toContain('again and again');
  expect(seen.purple).toBeGreaterThan(0.005);
});

test('says that there is no picture when the graphics card takes every order and draws nothing', async ({ page }) => {
  await open(page);
  const seen = await page.evaluate(() => {
    const { fixture } = window;
    const attempt = () => { try { fixture.open().stage.dispose(); return 'opened'; } catch (error) { return (error as Error).message; } };
    const card = WebGL2RenderingContext.prototype;
    const draw = card.drawArrays;
    card.drawArrays = () => undefined;
    // A browser has only a few contexts, so none of these may stay.
    const broken = Array.from({ length: 18 }, attempt);
    card.drawArrays = draw;
    const held = fixture.held();
    return { broken: [...new Set(broken)], held, working: attempt() };
  });
  expect(seen.broken).toEqual(['3D rendering is unavailable on this device. You can still use sprites or chat.']);
  expect(seen.held).toMatchObject({ Program: 0, Shader: 0 });
  expect(seen.working).toBe('opened');
});

test('draws a phone with a fast screen sixty times a second and a small stage thirty times, and both live at the same pace', async ({ page }) => {
  await page.addInitScript(() => {
    // A screen of 120 Hz that is never late.
    const waiting = new Map<number, FrameRequestCallback>();
    let [id, moment] = [0, performance.now()];
    window.requestAnimationFrame = (task) => { waiting.set(id += 1, task); return id; };
    window.cancelAnimationFrame = (which) => { waiting.delete(which); };
    setInterval(() => {
      while (moment + 1000 / 120 < performance.now()) {
        moment += 1000 / 120;
        const tasks = [...waiting.values()];
        waiting.clear();
        for (const task of tasks) task(moment);
      }
    }, 4);
  });
  await open(page);
  const seen = await page.evaluate(async () => {
    const { fixture } = window;
    const found = [];
    for (const options of [{ quality: 'light' as const }, { quality: 'light' as const, hud: true }]) {
      const { canvas, stage } = fixture.open(options);
      canvas.style.width = canvas.style.height = '60px';
      await stage.load({ data: fixture.companionModel() });
      await new Promise(resolve => { setTimeout(resolve, 500); });
      const from = { ...stage.stats!, at: performance.now() };
      await new Promise(resolve => { setTimeout(resolve, 2000); });
      const { pictures, steps, level } = stage.stats!;
      const seconds = (performance.now() - from.at) / 1000;
      found.push({ level, pictures: (pictures - from.pictures) / seconds, steps: (steps - from.steps) / seconds });
      stage.dispose();
    }
    return found;
  });
  const [phone, small] = seen;
  expect(phone!.pictures).toBeGreaterThan(50);
  expect(phone!.pictures).toBeLessThan(64);
  expect(small!.pictures).toBeGreaterThan(25);
  expect(small!.pictures).toBeLessThan(33);
  // It draws less often on purpose, so nothing is taken from its picture.
  expect(small!.level).toBe(1);
  for (const { steps } of seen) expect(Math.abs(steps - 60)).toBeLessThan(6);
});

test('keeps a pin, a reach, a line and its outcome while the quality changes under them', async ({ page }) => {
  test.setTimeout(120_000);
  const complaints = await open(page);
  const scene = await page.evaluateHandle(async () => {
    const { fixture } = window;
    const { stage } = fixture.open({ quality: 'high' });
    await stage.load({ data: fixture.companionModel() });
    return { ...fixture.direct(stage), stage };
  });
  await page.mouse.click(5, 5);
  await scene.evaluate(({ actions }) => actions.unmute());
  const seen = await scene.evaluate(async ({ stage, actions, session, results }) => {
    const { fixture } = window;
    const until = async (done: () => boolean) => { for (let tries = 0; tries < 300 && !done(); tries += 1) await new Promise(resolve => { setTimeout(resolve, 50); }); };
    stage.pin('leftHand', true);
    session.submit({ id: 'reach', action: 'reach', hand: 'right', target: { x: -0.35, y: 1.3, z: 0.4 }, durationMs: 2500 });
    await until(() => stage.held.length === 2 && stage.held.every(({ missing }) => missing < 0.02));
    const from = stage.stats!.levels.length;
    // The page is so busy that pictures come late, until less is drawn.
    let busy = true;
    const burn = () => { const end = performance.now() + 45; while (performance.now() < end); if (busy) requestAnimationFrame(burn); };
    requestAnimationFrame(burn);
    const line = fixture.speak(actions);
    let most = 0;
    const watch = setInterval(() => { most = Math.max(most, ...stage.held.map(({ missing }) => missing)); }, 20);
    await until(() => stage.stats!.levels.length > from && results.length >= 3);
    const pinned = stage.held.find(({ effector }) => effector === 'leftHand');
    clearInterval(watch);
    busy = false;
    const said = await line;
    const changes = stage.stats!.levels.length - from;
    actions.dispose();
    stage.dispose();
    return { changes, most, pinned: pinned?.pinned, said, results };
  });
  expect(seen.changes).toBeGreaterThan(0);
  expect(seen.most).toBeLessThan(0.02);
  expect(seen.pinned).toBe(true);
  expect(seen.said).toBe('succeeded');
  expect(seen.results).toEqual(['reach accepted', 'reach running', 'reach succeeded']);
  expect(complaints).toEqual([]);
});

test('begins anew with the same figure, and the same seed makes the same pictures of her', async ({ page }) => {
  await open(page);
  const seen = await page.evaluate(async () => {
    const { fixture } = window;
    const { stage } = fixture.open({ quality: 'light', seed: 11 });
    await stage.load({ data: fixture.companionModel() });
    await stage.setScene(fixture.room);
    const begun = stage.standing;
    const cup = stage.room!.place('cup')!.p;
    const wait = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
    await wait(300);
    stage.pin('leftHand', true);
    stage.room!.move('cup', { p: [1.6, 0.81, -0.3], q: [0, 0, 0, 1] });
    stage.reach('rightHand', [0.3, 1.1, 0.3]);
    await wait(300);
    const before = { steps: stage.steps, held: stage.held.length };
    const done = stage.reset();
    await done;
    const after = { steps: stage.steps, held: stage.held.length, seed: stage.seed, same: JSON.stringify(stage.standing) === JSON.stringify(begun), cup: Math.hypot(...stage.room!.place('cup')!.p.map((value, axis) => value - cup[axis]!)) < 0.002 };
    await wait(300);
    const on = stage.steps;
    const { stage: other } = fixture.open();
    const seeds = [other.seed, fixture.open().stage.seed];
    stage.dispose();
    stage.dispose();
    await wait(100);
    return { before, after, on, seeds, gone: stage.stats };
  });
  expect(seen.before.steps).toBeGreaterThan(20);
  expect(seen.before.held).toBe(2);
  expect(seen.after).toMatchObject({ held: 0, seed: 11, same: true, cup: true });
  expect(seen.after.steps).toBeLessThan(seen.before.steps);
  expect(seen.on).toBeGreaterThan(5);
  expect(seen.seeds[0]).not.toBe(seen.seeds[1]);
  expect(seen.gone).toBeNull();
});

test('tells what a picture costs, and what it cannot find out', async ({ page }) => {
  const complaints = await open(page);
  const seen = await page.evaluate(async () => {
    const { fixture } = window;
    const { canvas, stage } = fixture.open();
    const nobody = stage.stats;
    await stage.load({ data: fixture.companionModel({ skirt: true }) });
    const measuring = fixture.measureStage(stage, { queuedSpeech: () => 0.5 });
    const pictures: Parameters<Parameters<typeof measuring.record>[0] & object>[0][] = [];
    measuring.record((picture) => { pictures.push(picture); });
    // Enough pictures to judge by, which takes a busy computer longer.
    const taken = () => pictures.length > 5 && pictures.reduce((sum, { steps }) => sum + steps, 0) > 20;
    for (let wait = 0; wait < 15 || (wait < 150 && !taken()); wait += 1) await new Promise(resolve => { setTimeout(resolve, 100); });
    stage.pin('head', true);
    const measured = measuring.read()!;
    const timed = fixture.graphics(canvas).getExtension('EXT_disjoint_timer_query_webgl2') !== null;
    measuring.record(null);
    const { length } = pictures;
    const held = fixture.held();
    await new Promise(resolve => { setTimeout(resolve, 300); });
    measuring.dispose();
    stage.dispose();
    return { nobody, measured, pictures, timed, quiet: pictures.length === length, held };
  });
  expect(seen.nobody).toBeNull();
  const { measured, pictures, timed } = seen;
  expect(pictures.length).toBeGreaterThan(5);
  expect(pictures.reduce((sum, { steps }) => sum + steps, 0)).toBeGreaterThan(20);
  for (const { calls, drawMs, gpuMs } of pictures) { expect(calls).toBeGreaterThan(1); expect(drawMs).toBeGreaterThanOrEqual(0); if (!timed) expect(gpuMs).toBe('unavailable'); }
  if (timed) expect(pictures.at(-1)!.gpuMs).toBeGreaterThan(0);
  expect(measured).toMatchObject({ compositorMs: 'unavailable', queuedSpeech: 0.5, views: 1, losses: 0, bodies: null, owners: [{ effector: 'head', pinned: true }] });
  // The clock of some browsers counts whole milliseconds, and a small picture or a step is done sooner.
  const fine = [...pictures.map(({ drawMs }) => drawMs), measured.stepMs!].some(ms => !Number.isInteger(ms));
  if (fine) expect(Math.min(measured.stepMs!, pictures.reduce((sum, { drawMs }) => sum + drawMs, 0))).toBeGreaterThan(0);
  else expect(measured.stepMs).toBeGreaterThanOrEqual(0);
  expect(measured.triangles).toBeGreaterThan(50);
  expect(measured.textures.bytes).toBeGreaterThan(1000);
  expect(measured.skeletons).toBeGreaterThan(0);
  expect(measured.held.textures).toBeLessThanOrEqual(seen.held.Texture!);
  expect(seen.quiet).toBe(true);
  expect(complaints).toEqual([]);
});

test('is sharp although the graphics card went away while she was loading', async ({ page }) => {
  await open(page);
  const size = await page.evaluate(async () => {
    const { fixture } = window;
    const { canvas, stage } = fixture.open();
    const settle = () => new Promise(resolve => { setTimeout(resolve, 200); });
    const loss = fixture.graphics(canvas).getExtension('WEBGL_lose_context')!;
    loss.loseContext();
    await settle();
    await stage.load({ data: fixture.companionModel() });
    loss.restoreContext();
    await settle();
    const { width, height, clientWidth, clientHeight } = canvas;
    stage.dispose();
    return { drawn: [width, height], shown: [clientWidth, clientHeight] };
  });
  expect(size.drawn).toEqual(size.shown);
});

test('composites the avatar over a transparent tracked floor and restores the flat camera on headset exit', async ({ page }) => {
  const complaints = await open(page);
  const seen = await page.evaluate(async () => {
    // Supply headset poses and a drawing surface. Three still owns session
    // binding, stereo rendering and frame scheduling on the real WebGL context.
    const { fixture } = window;
    const space = new EventTarget();
    let across = 3;
    let calls = 0;
    const session = Object.assign(new EventTarget(), {
      visibilityState: 'visible', environmentBlendMode: 'alpha-blend',
      updateRenderState() {},
      requestReferenceSpace: async (type: string) => {
        if (type !== 'local-floor') throw new Error(type);
        return space;
      },
      end: async () => { session.dispatchEvent(new Event('end')); },
      cancelAnimationFrame: (id: number) => cancelAnimationFrame(id),
      requestAnimationFrame: (tick: (time: number, frame: unknown) => void) => requestAnimationFrame(time => {
        const views = [-0.03, 0.03].map((offset, index) => ({
          index,
          transform: { matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, across + offset, 1.5, 4, 1] },
          projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1.0025, -1, 0, 0, -0.100125, 0],
        }));
        const transform = { position: { x: across, y: 1.5, z: 4 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
        tick(time, { getViewerPose: () => ({ views, transform }) });
      }),
    });
    Object.defineProperty(navigator, 'xr', { value: {
      isSessionSupported: async (mode: string) => mode === 'immersive-ar',
      requestSession: async (mode: string, init: XRSessionInit) => {
        if (mode !== 'immersive-ar' || !init.requiredFeatures?.includes('local-floor')) throw new Error(mode);
        calls++;
        return session;
      },
    } });
    Object.defineProperty(window, 'XRWebGLBinding', { value: undefined });
    Object.defineProperty(window, 'XRWebGLLayer', { value: class {
      framebufferWidth = 800;
      framebufferHeight = 400;
      framebuffer = null;
      getViewport(view: { index: number }) { return { x: view.index * 400, y: 0, width: 400, height: 400 }; }
    } });
    WebGL2RenderingContext.prototype.makeXRCompatible = async () => {};
    const phases: string[] = [];
    let started!: () => void;
    const active = new Promise<void>(resolve => { started = resolve; });
    const { canvas, stage } = fixture.open({ onPassthrough: state => {
      phases.push(state.phase);
      if (state.phase === 'active' || state.problem) started();
    } });
    await stage.load({ data: fixture.companionModel() });
    const before = await fixture.look(canvas);
    const originalHeight = canvas.height;
    stage.togglePassthrough();
    stage.togglePassthrough();
    await active;
    const gl = fixture.graphics(canvas);
    const corner = new Uint8Array(4);
    const inRoom = await fixture.look(canvas);
    gl.readPixels(1, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, corner);
    const xrHeight = canvas.height;
    across += 5;
    const away = await fixture.look(canvas);
    session.dispatchEvent(new Event('select'));
    const centered = await fixture.look(canvas);
    await session.end();
    const after = await fixture.look(canvas);
    const height = canvas.height;
    stage.dispose();
    return { phases, calls, before, after, originalHeight, height, inRoom, away, centered, alpha: corner[3], xrHeight };
  });
  expect(seen.calls).toBe(1);
  expect(seen.phases).toContain('active');
  expect(seen.phases.at(-1)).toBe('ready');
  expect(seen.xrHeight).toBe(400);
  expect(seen.alpha).toBe(0);
  expect(seen.inRoom.purple).toBeGreaterThan(0.005);
  expect(seen.away.purple).toBe(0);
  expect(seen.centered.purple).toBeGreaterThan(0.005);
  expect(seen.height).toBe(seen.originalHeight);
  expect(seen.after.purple).toBeGreaterThan(0.02);
  expect(seen.after.corner).toEqual(seen.before.corner);
  expect(complaints).toEqual([]);
});

test('prepares a local Quick Look archive of the skinned avatar and releases it on replacement and exit', async ({ page }) => {
  const complaints = await open(page);
  const seen = await page.evaluate(async () => {
    const supports = DOMTokenList.prototype.supports;
    DOMTokenList.prototype.supports = function (token) { return token === 'ar' || supports.call(this, token); };
    const revoked: string[] = [];
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = url => { revoked.push(url); revoke(url); };
    let deliver: (href: string) => void;
    let fail: (error: Error) => void;
    const { fixture } = window;
    const { stage } = fixture.open({ onQuickLook: state => {
      if (state.href) deliver(state.href);
      if (state.problem) fail(new Error(state.problem));
    } });
    const prepare = () => new Promise<string>((resolve, reject) => {
      deliver = resolve;
      fail = reject;
      stage.prepareQuickLook();
    });
    await stage.load({ data: fixture.companionModel() });
    const first = await prepare();
    const blob = await (await fetch(first)).blob();
    const contents = await blob.text();
    await stage.load({ data: fixture.companionModel() });
    const replaced = revoked.includes(first.split('#')[0]!);
    const second = await prepare();
    stage.dispose();
    return {
      type: blob.type, scale: new URL(first).hash, plane: contents.includes('anchoring:type = "plane"'),
      mesh: contents.includes('point3f[] points'), replaced, closed: revoked.includes(second.split('#')[0]!),
    };
  });
  expect(seen).toEqual({
    type: 'model/vnd.usdz+zip', scale: '#allowsContentScaling=0', plane: true,
    mesh: true, replaced: true, closed: true,
  });
  expect(complaints).toEqual([]);
});

test('does what it is asked, says once how each of it ended, and leaves an arm to the person who takes it', async ({ page }) => {
  const complaints = await open(page);
  const seen = await page.evaluate(async (sample) => {
    const { fixture } = window;
    const { canvas, stage } = fixture.open({ quality: 'light' });
    canvas.tabIndex = 0;
    const read = async (file: string) => (await fetch(`${sample}/${file}`)).arrayBuffer();
    stage.setShot('full');
    await stage.load({ data: await read('figure.vrm') });
    await stage.addMotions([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: await read('motions/wave.vrma') }]);
    const { actions, session, results, captions, said, local } = fixture.direct(stage);
    const until = async (done: () => boolean) => { for (let tries = 0; tries < 200 && !done(); tries += 1) await new Promise(resolve => { setTimeout(resolve, 50); }); };
    const ended = (id: string) => () => results.some(line => line.startsWith(`${id} `) && /succeeded|failed|cancelled|rejected/u.test(line));
    const reach = (id: string, x: number, y: number, z: number, durationMs = 200) => { session.submit({ id, action: 'reach', hand: 'right', target: { x, y, z }, durationMs }); };

    session.submit({ id: 'wave', action: 'gesture', name: 'wave', hand: 'both' });
    await until(() => stage.gesture === 'playing');
    actions.scheduler.stop();
    await until(() => stage.gesture !== 'playing');
    const back = stage.gesture !== 'playing';
    actions.scheduler.resume();
    reach('near', -0.25, 1.1, 0.3);
    await until(ended('near'));
    reach('far', -3, 1, 0);
    await until(ended('far'));
    reach('taken', -0.25, 1.1, 0.3, 30_000);
    await until(() => (stage.held[0]?.missing ?? 1) < 0.02);
    stage.setPosing(true);
    canvas.focus();
    const press = (key: string) => canvas.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    for (const key of ['Tab', 'Tab', 'ArrowUp']) press(key);
    await until(ended('taken'));
    const holder = stage.held.map(({ effector, owner }) => `${effector} ${owner}`);
    press('Enter');
    stage.setPosing(false);
    await until(() => session.state().claimed.length === 0);
    local.enter('Hello');
    await until(() => captions.length === 2);
    await until(() => stage.gesture !== 'playing');
    actions.dispose();
    stage.dispose();
    return { results, captions, said, holder, back };
  }, `/companion-ui/@fs${resolve(import.meta.dirname, '../../packages/embodiment/sample')}`);
  const endings = (id: string) => seen.results.filter(line => line.startsWith(`${id} `)).slice(1);
  expect(endings('wave')).toEqual(['wave running', 'wave cancelled localStop']);
  expect(endings('near')).toEqual(['near running', 'near succeeded']);
  expect(endings('far')).toEqual(['far running', 'far failed unreachable']);
  expect(endings('taken')).toEqual(['taken running', 'taken cancelled interrupted']);
  expect(seen).toMatchObject({ captions: ['Hello! Nice to see you.', null], said: [], holder: ['rightHand person'], back: true });
  expect(complaints).toEqual([]);
});
