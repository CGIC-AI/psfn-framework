import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Quaternion, Scene, Vector3, type WebGLRenderer } from 'three';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAMPLE, Workshop } from '../objects/figure-fixture.js';
import type { Effector } from '../reach/effectors.js';
import { FakeHeadset } from './headset-fixture.js';
import { createGrabbing, createImmersive, type Grabbing, type ImmersiveHost } from './index.js';

/** The real figure at her desk, a headset of script, and only the renderer made of nothing. */
let shop: Workshop;
beforeAll(async () => { shop = await Workshop.open(name => readFileSync(resolve(import.meta.dirname, '../objects', SAMPLE, name))); });

/** What three.js does with a session, without drawing. */
function fakeRenderer() {
  let space: XRReferenceSpace | null = null;
  let type: XRReferenceSpaceType = 'local-floor';
  let loop: XRFrameRequestCallback | null = null;
  const windowLoop = vi.fn();
  const xr = {
    enabled: false, isPresenting: false,
    setReferenceSpaceType(next: XRReferenceSpaceType) { type = next; },
    getReferenceSpace: () => space,
    setAnimationLoop(next: XRFrameRequestCallback | null) { loop = next; },
    async setSession(session: XRSession) {
      space = await session.requestReferenceSpace(type);
      const again = (time: number, frame: XRFrame): void => { loop?.(time, frame); session.requestAnimationFrame(again); };
      session.requestAnimationFrame(again);
      xr.isPresenting = true;
    },
  };
  return { xr, setAnimationLoop: windowLoop, capabilities: { getMaxAnisotropy: () => 1 } };
}

const jointTurn = (effector: Effector): Quaternion => shop.vrm.humanoid.getNormalizedBoneNode(effector)!.getWorldQuaternion(new Quaternion());

function setUp() {
  const headset = new FakeHeadset().install();
  const renderer = fakeRenderer();
  const { companion } = shop;
  const posing = companion.posing!;
  const ends: string[] = [];
  const edited = vi.fn<(effector: Effector) => void>();
  const real = createGrabbing({ posing, handle: effector => companion.handle(effector), size: companion.size }, { edited: () => (seen.editor ? edited : null) });
  const grabbing: Grabbing = { ...real, letGo(effector, meant) { ends.push(`${effector} ${meant ? 'meant' : 'lost'}`); real.letGo(effector, meant); } };
  const seen = { posed: true, editor: false, elapsed: [] as number[], paused: [] as boolean[], presenting: [] as boolean[], refusal: null as string | null };
  const host = {
    renderer: renderer as unknown as WebGLRenderer, scene: new Scene(),
    refusal: () => seen.refusal,
    standing: () => ({ at: new Vector3(companion.standing.x, 0, companion.standing.z), yaw: companion.standing.yaw }),
    room: () => shop.room, floored: () => true,
    advance: vi.fn((elapsed: number, eye: Vector3) => { seen.elapsed.push(elapsed); companion.advance(elapsed, eye, false); }),
    draw: vi.fn(),
    grabbing: () => (seen.posed ? grabbing : null),
    touchable: {
      region: ray => companion.touched(ray),
      begin: vi.fn<ImmersiveHost['touchable']['begin']>(() => true),
      feel: vi.fn<ImmersiveHost['touchable']['feel']>((ray) => { companion.feel(ray); }),
    },
    pause: vi.fn(), presenting: (on) => { seen.presenting.push(on); }, failed: vi.fn(),
  } satisfies ImmersiveHost;
  const immersive = createImmersive(host, { comfort: 'none' });
  const pictures = (count: number): void => { for (let at = 0; at < count; at += 1) headset.picture(); };
  /** Inside, with both controllers hanging down. */
  const enter = async (): Promise<void> => {
    await immersive.enter();
    headset.connect(headset.hands.left, headset.hands.right);
    headset.hands.left.place.set(-0.3, 0.8, 0);
    headset.hands.right.place.set(0.3, 0.8, 0);
    pictures(2);
  };
  /** A place in the room as the headset measures it. */
  const local = (place: Vector3): Vector3 => host.scene.children[0]!.worldToLocal(place.clone());
  return { headset, renderer, host, immersive, seen, ends, edited, pictures, enter, local };
}

let stage: ReturnType<typeof setUp>;
beforeEach(() => {
  // There is nothing to draw on here.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  stage = setUp();
});
afterEach(async () => {
  await stage.immersive.dispose();
  shop.companion.posing!.stop();
  shop.companion.feel(null);
  shop.run(1);
});

describe('coming in and going out', () => {
  it('says why it does not work, and changes nothing', async () => {
    const { immersive, headset, renderer, seen } = stage;
    seen.refusal = 'She is in the other room.';
    await expect(immersive.enter()).rejects.toThrow('She is in the other room.');
    seen.refusal = null;
    for (const [name, words] of [['NotAllowedError', 'allow'], ['NotSupportedError', 'No headset is ready'], ['UnknownError', 'could not be opened']] as const) {
      headset.refuses = name;
      await expect(immersive.enter()).rejects.toThrow(words);
    }
    expect(seen.presenting).toEqual([]);
    expect(renderer.xr.enabled).toBe(false);
    expect(immersive.active).toBe(false);
    headset.refuses = null;
    await immersive.enter();
    expect(immersive.active).toBe(true);
    await expect(immersive.enter()).rejects.toThrow('already');
  });

  it('leaves nothing behind, three times, whoever ends it', async () => {
    const { immersive, headset, renderer, host, seen, pictures, enter } = stage;
    const heard = vi.fn();
    immersive.onChange(heard);
    for (const how of ['page', 'headset', 'page'] as const) {
      await enter();
      pictures(5);
      expect(headset.waiting).toBe(1);
      expect(host.scene.children.length).toBeGreaterThan(0);
      if (how === 'page') await immersive.exit(); else { await headset.session!.end(); await vi.waitFor(() => { expect(immersive.active).toBe(false); }); }
      expect(headset.listeners).toEqual([]);
      expect(headset.waiting).toBe(0);
      expect(host.scene.children).toEqual([]);
      expect(renderer.xr).toMatchObject({ enabled: false, isPresenting: false });
      expect(renderer.setAnimationLoop).toHaveBeenLastCalledWith(null);
    }
    expect(seen.presenting).toEqual([true, false, true, false, true, false]);
    expect(heard).toHaveBeenCalledTimes(6);
  });

  it('opens nothing for somebody who left while the headset was still asking', async () => {
    const { immersive, headset, seen } = stage;
    let answer = (): void => undefined;
    headset.asks = new Promise((resolve) => { answer = resolve; });
    const entering = expect(immersive.enter()).rejects.toThrow('closed before');
    await immersive.exit();
    answer();
    await entering;
    expect(headset.session!.over).toBe(true);
    expect(seen.presenting).toEqual([]);
  });

  it('gives the canvas back when the session ends while it is being bound, or cannot be bound', async () => {
    const { immersive, headset, renderer, seen } = stage;
    const { setSession } = renderer.xr;
    renderer.xr.setSession = async (session) => { void headset.session!.end(); await setSession(session).catch(() => undefined); await Promise.resolve(); renderer.xr.isPresenting = true; };
    await expect(immersive.enter()).rejects.toThrow();
    expect(renderer.xr).toMatchObject({ enabled: false, isPresenting: false });
    renderer.xr.setSession = () => Promise.reject(new Error('no surface'));
    await expect(immersive.enter()).rejects.toThrow('could not be connected');
    expect(headset.session!.over).toBe(true);
    expect(seen.presenting).toEqual([true, false, true, false]);
    renderer.xr.setSession = setSession;
    await immersive.enter();
    expect(immersive.active).toBe(true);
  });

  it('stays inside when the headset does not let go, and says so', async () => {
    const { immersive, headset, enter } = stage;
    await enter();
    headset.keepsHold = true;
    await expect(immersive.exit()).rejects.toThrow('Use the headset');
    expect(immersive.active).toBe(true);
    headset.keepsHold = false;
  });

  it('comes out when she cannot be drawn, and hands the reason on', async () => {
    const { immersive, host, enter, pictures } = stage;
    await enter();
    const broken = new Error('broken');
    host.draw.mockImplementationOnce(() => { throw broken; });
    pictures(1);
    await vi.waitFor(() => { expect(host.failed).toHaveBeenCalledWith(broken); });
    expect(immersive.active).toBe(false);
  });

  it.each([1, 2])('takes 60 steps a second at 90 pictures, with %i eyes, and none while the headset is hidden', async (eyes) => {
    const { headset, host, pictures, enter } = stage;
    headset.eyes = eyes;
    await enter();
    const before = shop.companion.steps;
    host.draw.mockClear();
    pictures(180);
    expect(host.draw).toHaveBeenCalledTimes(180);
    expect(Math.abs(shop.companion.steps - before - 120)).toBeLessThanOrEqual(1);
    headset.show('hidden');
    headset.picture(4000);
    headset.show('visible');
    headset.picture(4000);
    expect(stage.seen.elapsed.at(-1)).toBe(0);
  });
});

describe('a hand that takes her', () => {
  const wrist = (): Vector3 => shop.companion.handle('rightHand')!;
  /** Brings the right hand to her wrist, a little beside it and turned somehow, and takes it. */
  const take = (): { readonly start: Vector3; readonly turn: Quaternion } => {
    const { headset: { hands: { right } }, pictures, local } = stage;
    right.place.copy(local(wrist())).add(new Vector3(0.03, 0.04, 0.02));
    right.turn.setFromAxisAngle(new Vector3(1, 1, 0).normalize(), 0.8);
    pictures(1);
    const [start, turn] = [shop.companion.posing!.place('rightHand'), jointTurn('rightHand')];
    right.press('squeeze');
    return { start, turn };
  };

  it('moves nothing by taking, and then leads the wrist and its turn', async () => {
    const { headset: { hands: { right } }, pictures, enter, ends } = stage;
    await enter();
    const { start, turn } = take();
    pictures(90);
    const { posing } = shop.companion;
    expect(posing!.place('rightHand').distanceTo(start)).toBeLessThan(0.004);
    expect(jointTurn('rightHand').angleTo(turn)).toBeLessThan(0.03);
    // Up by 8 cm, and a third of a right angle around its own middle.
    const before = right.turn.clone();
    right.place.y += 0.08;
    pictures(60);
    expect(posing!.place('rightHand').y).toBeCloseTo(start.y + 0.08, 2);
    const spin = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 6);
    right.turn.copy(spin).multiply(before);
    pictures(60);
    expect(jointTurn('rightHand').angleTo(spin.clone().multiply(turn))).toBeLessThan(0.05);
    right.release('squeeze');
    pictures(2);
    expect(ends).toEqual(['rightHand meant']);
    expect(posing!.held).toEqual([]);
  });

  it('only chooses a handle when it is pressed and not moved', async () => {
    const { headset: { hands: { right } }, pictures, enter, ends } = stage;
    await enter();
    take();
    pictures(3);
    right.release('squeeze');
    expect(ends).toEqual(['rightHand lost']);
  });

  const losses: Readonly<Record<string, (one: typeof stage) => void>> = {
    'nobody sees it any more': ({ headset, pictures }) => { headset.hands.right.seen = false; pictures(60); },
    'it only guesses where it is': ({ headset, pictures }) => { headset.hands.right.guessed = true; pictures(60); },
    'it is switched off': ({ headset }) => { headset.disconnect(headset.hands.right); },
    'the session is hidden': ({ headset }) => { headset.show('hidden'); },
    'a menu lies over the room': ({ headset }) => { headset.show('visible-blurred'); },
    'the system takes the press': ({ headset }) => { headset.hands.right.release('squeeze', false); },
    'the headset begins to measure anew': ({ headset }) => { headset.floor.dispatchEvent(new Event('reset')); },
    'her handles are put away': ({ seen, pictures }) => { seen.posed = false; pictures(1); },
    'the session ends': ({ headset }) => { void headset.session!.end(); },
  };
  it.each(Object.keys(losses))('takes it back exactly once when %s', async (how) => {
    const { headset, pictures, enter, ends, immersive } = stage;
    await enter();
    take();
    headset.hands.right.place.y += 0.1;
    pictures(20);
    expect(shop.companion.posing!.held.map(({ effector }) => effector)).toContain('rightHand');
    losses[how]!(stage);
    await Promise.resolve();
    await vi.waitFor(() => { expect(ends).toEqual(['rightHand lost']); });
    expect(shop.companion.posing!.held).toEqual([]);
    // Everything that can still come is heard by nobody.
    if (!headset.session!.over) { headset.hands.right.release('squeeze'); headset.show('hidden'); headset.show('visible'); }
    await Promise.all([immersive.exit(), immersive.exit()]);
    expect(ends).toEqual(['rightHand lost']);
  });

  it('leaves her where she is in an editor, and two hands make one edit', async () => {
    const { headset: { hands: { left, right } }, pictures, enter, seen, edited, local } = stage;
    seen.editor = true;
    await enter();
    left.place.copy(local(shop.companion.handle('leftHand')!));
    take();
    left.press('squeeze');
    right.place.y += 0.08;
    left.place.y += 0.08;
    pictures(40);
    const up = shop.companion.posing!.place('rightHand');
    right.release('squeeze');
    expect(edited).not.toHaveBeenCalled();
    left.release('squeeze');
    expect(edited).toHaveBeenCalledOnce();
    pictures(40);
    expect(shop.companion.posing!.place('rightHand').distanceTo(up)).toBeLessThan(0.01);
  });

  it('waits a moment for a hand that an arm has covered', async () => {
    const { headset: { hands: { right } }, pictures, enter, ends } = stage;
    await enter();
    take();
    right.seen = false;
    pictures(15);
    right.seen = true;
    pictures(5);
    expect(ends).toEqual([]);
    expect(shop.companion.posing!.held).toHaveLength(1);
  });

  it('pulls her by the ray, nearer with the stick, and that stick sends nobody away', async () => {
    const { headset: { hands: { right } }, pictures, enter, local, ends, host } = stage;
    await enter();
    right.pointAt(local(wrist()));
    pictures(1);
    const start = shop.companion.posing!.place('rightHand');
    right.press('select');
    pictures(5);
    expect(shop.companion.posing!.held[0]!.effector).toBe('rightHand');
    expect(shop.companion.posing!.place('rightHand').distanceTo(start)).toBeLessThan(0.01);
    const eye = host.scene.children[0]!.position.clone();
    right.axes[3] = 1;
    pictures(12);
    const lead = host.scene.children[0]!.localToWorld(right.place.clone());
    const wanted = start.distanceTo(lead) - 0.9 * 12 / 90;
    right.axes[3] = 0;
    pictures(60);
    expect(shop.companion.posing!.place('rightHand').distanceTo(lead)).toBeCloseTo(wanted, 1);
    expect(host.scene.children[0]!.position.toArray()).toEqual(eye.toArray());
    right.release('select');
    expect(ends).toEqual(['rightHand meant']);
  });

  it('keeps her where she is held while the person turns with the other hand', async () => {
    const { headset: { hands: { left } }, pictures, enter, ends, host } = stage;
    await enter();
    const { start } = take();
    pictures(5);
    const before = host.scene.children[0]!.rotation.y;
    left.axes[2] = 1;
    pictures(30);
    expect(host.scene.children[0]!.rotation.y).toBeCloseTo(before - Math.PI / 6);
    left.axes[2] = 0;
    pictures(30);
    expect(shop.companion.posing!.place('rightHand').distanceTo(start)).toBeLessThan(0.01);
    expect(ends).toEqual([]);
  });
});

describe('a hand that points', () => {
  it('goes where the arc lands, and nowhere into the desk', async () => {
    const { headset: { hands: { left } }, pictures, enter, host } = stage;
    await enter();
    const eye = (): Vector3 => host.advance.mock.lastCall![1].clone();
    const go = (): void => { left.axes[3] = -1; pictures(3); left.axes[3] = 0; pictures(3); };
    const from = eye();
    // Straight down: the spot under the hand.
    left.pointAt(left.place.clone().add(new Vector3(0, -1, -0.01)));
    go();
    const there = host.scene.children[0]!.localToWorld(left.place.clone());
    expect(eye().distanceTo(from)).toBeGreaterThan(0.2);
    expect(eye().y).toBeCloseTo(from.y);
    expect(there.y).toBeCloseTo(0.8);
    const still = eye();
    // A hand that reaches over the desk.
    left.place.copy(host.scene.children[0]!.worldToLocal(new Vector3(1.7, 1.2, 0)));
    left.pointAt(left.place.clone().add(new Vector3(0, -1, -0.01)));
    go();
    expect(eye().distanceTo(still)).toBeLessThan(1e-9);
  });

  it('touches her like a finger when her handles are hidden, and is lifted or lost only once', async () => {
    const { headset, pictures, enter, local, seen, host } = stage;
    seen.posed = false;
    await enter();
    const { right, left } = headset.hands;
    const told: PointerEvent[] = [];
    const life = new AbortController();
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) window.addEventListener(type, (event) => { told.push(event as PointerEvent); }, { signal: life.signal });
    right.pointAt(local(shop.bone('head').add(new Vector3(0, 0.12, 0))));
    pictures(1);
    right.press('select');
    expect(host.touchable.begin).toHaveBeenCalledOnce();
    const [region, down] = host.touchable.begin.mock.lastCall!;
    expect(region).toBe('head');
    expect(down.type).toBe('pointerdown');
    // The other hand has to wait.
    left.pointAt(local(shop.bone('chest')));
    pictures(1);
    left.press('select');
    expect(host.touchable.begin).toHaveBeenCalledOnce();
    right.place.x += 0.05;
    pictures(2);
    const moved = told.at(-1)!;
    expect(moved.type).toBe('pointermove');
    expect(moved.pointerId).toBe(down.pointerId);
    expect(Math.hypot(moved.clientX - down.clientX, moved.clientY - down.clientY)).toBeCloseTo(30, 0);
    right.release('select');
    headset.show('hidden');
    headset.show('visible');
    expect(told.filter(({ type }) => type !== 'pointermove').map(({ type }) => type)).toEqual(['pointerup']);
    expect(host.touchable.feel).toHaveBeenLastCalledWith(null);
    right.press('select');
    headset.disconnect(right);
    expect(told.at(-1)!.type).toBe('pointercancel');
    life.abort();
  });
});
