import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PerspectiveCamera, Quaternion, Ray, Scene, Vector3, type Object3D, type WebGLRenderer } from 'three';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeScene, type RoomEdit } from '../documents/room-edits.js';
import { createRoomEditing } from '../editing/room.js';
import type { SpatialControl, SpatialRail } from '../editing/types.js';
import { SAMPLE, Workshop } from '../objects/figure-fixture.js';
import type { Effector } from '../reach/effectors.js';
import { asked } from '../reach/operations.js';
import { RoomView } from '../world/furniture.js';
import { FakeHeadset, type FakeHand } from './headset-fixture.js';
import { createArranging, createCarrying, createGrabbing, createImmersive, type Grabbing, type ImmersiveHost, type RoomThings } from './index.js';
import { layOut, WIDE } from './panel-layout.js';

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
    /** What a session was opened with, and the newest foveation. */
    scale: 1, foveation: null as number | null, opened: [] as { readonly space: XRReferenceSpaceType; readonly scale: number }[],
    setReferenceSpaceType(next: XRReferenceSpaceType) { type = next; },
    setFramebufferScaleFactor(next: number) { xr.scale = next; },
    setFoveation(next: number) { xr.foveation = next; },
    getReferenceSpace: () => space,
    setAnimationLoop(next: XRFrameRequestCallback | null) { loop = next; },
    async setSession(session: XRSession) {
      xr.opened.push({ space: type, scale: xr.scale });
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
  const seen = { posed: true, editor: false, elapsed: [] as number[], paused: [] as boolean[], presenting: [] as boolean[], refusal: null as string | null, things: null as RoomThings | null, detail: { scale: 1, foveation: 0 }, paced: 0 };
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
    things: () => seen.things, detail: () => seen.detail, paced: vi.fn(() => seen.paced),
    pause: vi.fn((on: boolean) => { seen.paused.push(on); }), presenting: (on) => { seen.presenting.push(on); }, failed: vi.fn(),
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
  /** What the page has put on the panel. */
  let offered: readonly (SpatialControl | SpatialRail)[] = [];
  const setPanel = (controls: typeof offered, caption = ''): void => { offered = controls; immersive.setPanel({ controls, caption }); };
  const rig = (): Object3D => host.scene.children[0]!;
  const panel = (): Object3D => rig().children.find(({ type }) => type === 'Group')!;
  /** Lets a hand point at a button, or at a share of the way along it. */
  const aim = (hand: FakeHand, id: string, share = 0.5): void => {
    const always = ['@recenter', '@pause', '@exit', ...(seen.posed || seen.things ? ['@cancel', '@nearer', '@further'] : []), ...(seen.posed ? ['@pin'] : []), ...(headset.knowsFloor ? [] : ['@higher', '@lower'])]
      .map(one => ({ id: one, label: '', press: () => undefined }));
    const { buttons, title, high } = layOut(offered, always);
    const { x, y, wide, high: tall } = id === 'title' ? title : buttons.find(({ control }) => control.id === id)!.box;
    const spot = rig().worldToLocal(panel().children[0]!.localToWorld(new Vector3((x + wide * share) / WIDE - 0.5, 0.5 - (y + tall / 2) / high, 0)));
    hand.pointAt(headset.knowsFloor ? spot : spot.applyMatrix4(headset.local.where()!));
  };
  const press = (id: string, hand = headset.hands.left): void => {
    aim(hand, id);
    pictures(1);
    hand.press('select');
    pictures(1);
    hand.release('select');
    pictures(1);
  };
  return { headset, renderer, host, immersive, seen, ends, edited, pictures, enter, local, setPanel, rig, panel, aim, press };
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

  it.each(asked('headset'))('answers the operation %s with the input %s', async (operation, input) => {
    const { headset, pictures, enter, seen, edited, local, press } = stage;
    const { right } = headset.hands;
    const posing = shop.companion.posing!;
    seen.editor = true;
    await enter();
    const ray = input.startsWith('select') || input === 'stick';
    const button = ray ? 'select' : 'squeeze';
    if (ray) right.pointAt(local(wrist())); else right.place.copy(local(wrist()));
    pictures(1);
    const before = posing.place('rightHand');
    right.press(button);
    pictures(2);
    if (['commit', 'cancel', 'release'].includes(operation)) { right.place.y += 0.1; pictures(40); }
    ({
      selectstart: () => undefined, squeezestart: () => undefined, controller: () => { right.place.y += 0.1; }, stick: () => { right.axes[3] = 1; },
      select: () => { right.release('select'); }, squeeze: () => { right.release('squeeze'); }, selectend: () => { right.release('select', false); }, squeezeend: () => { right.release('squeeze', false); },
      inputsourceschange: () => { headset.disconnect(right); }, Cancel: () => { press('@cancel'); }, Pin: () => { press('@pin'); },
    } as const)[input]();
    if (operation === 'select') right.release(button);
    pictures(30);
    const stays = operation === 'commit' || operation === 'release';
    expect([posing.held.some(({ effector, pinned }) => effector === 'rightHand' && !pinned), edited.mock.calls.length]).toEqual([operation === 'begin' || operation === 'update' || stays, stays ? 1 : 0]);
    expect(posing.pinned('rightHand')).toBe(operation === 'pin');
    if (stays || operation === 'update') expect(posing.place('rightHand').distanceTo(before)).toBeGreaterThan(0.05);
    posing.pin('rightHand', false);
  });

  it('gives a handle to one hand at a time', async () => {
    const { headset: { hands: { left, right } }, pictures, enter, ends, local } = stage;
    await enter();
    take();
    pictures(2);
    const at = shop.companion.posing!.place('rightHand');
    // The other hand closes on the same wrist, and after that its ray points there.
    left.place.copy(local(wrist()));
    left.press('squeeze');
    left.place.y += 0.1;
    pictures(40);
    left.release('squeeze');
    left.place.set(-0.3, 1, 0);
    left.pointAt(local(wrist()));
    left.press('select');
    left.place.y += 0.1;
    pictures(40);
    left.release('select');
    expect(ends.filter(end => end.startsWith('rightHand'))).toEqual([]);
    expect(shop.companion.posing!.place('rightHand').distanceTo(at)).toBeLessThan(0.01);
    right.release('squeeze');
    expect(ends.filter(end => end.startsWith('rightHand'))).toHaveLength(1);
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

describe('the panel and the hands', () => {
  const wrist = (): Vector3 => shop.companion.handle('rightHand')!;
  const pinned = (): boolean => shop.companion.posing!.pinned('rightHand');
  const take = (): void => {
    const { headset: { hands: { right } }, pictures, local } = stage;
    right.place.copy(local(wrist()));
    right.turn.identity();
    pictures(1);
    right.press('squeeze');
    pictures(1);
  };

  it('pins the part that was taken last and frees it again, while it is held and afterwards', async () => {
    const { headset: { hands: { right } }, pictures, enter, press } = stage;
    await enter();
    press('@pin');
    expect(pinned()).toBe(false);
    take();
    right.place.y += 0.1;
    pictures(40);
    press('@pin');
    expect(pinned()).toBe(true);
    right.release('squeeze');
    const there = wrist();
    pictures(90);
    expect(wrist().distanceTo(there)).toBeLessThan(0.02);
    press('@pin');
    expect(pinned()).toBe(false);
    pictures(90);
    expect(wrist().distanceTo(there)).toBeGreaterThan(0.05);
  });

  it('makes one edit of a pin in an editor', async () => {
    const { headset: { hands: { right } }, enter, press, seen, edited } = stage;
    seen.editor = true;
    await enter();
    take();
    right.release('squeeze');
    press('@pin');
    expect(edited).toHaveBeenCalledExactlyOnceWith('rightHand');
    press('@pin');
    expect(edited).toHaveBeenCalledTimes(2);
  });

  it('takes back what is held with Cancel, exactly once, and the hand that held it may go on', async () => {
    const { headset: { hands: { right } }, pictures, enter, press, ends } = stage;
    await enter();
    press('@cancel');
    take();
    right.place.y += 0.1;
    pictures(20);
    press('@cancel');
    expect(ends).toEqual(['rightHand lost']);
    expect(shop.companion.posing!.held).toEqual([]);
    right.release('squeeze');
    expect(ends).toEqual(['rightHand lost']);
    take();
    expect(shop.companion.posing!.held).toHaveLength(1);
  });

  it('brings what hangs on a ray nearer and further away with the other hand', async () => {
    const { headset: { hands: { right } }, pictures, enter, press, local, rig } = stage;
    await enter();
    right.pointAt(local(wrist()));
    pictures(1);
    right.press('select');
    right.place.y += 0.05;
    pictures(60);
    const from = rig().localToWorld(right.place.clone());
    const away = (): number => from.distanceTo(new Vector3(...shop.companion.posing!.parts.get('rightHand')!.target!.p));
    const before = away();
    press('@nearer');
    expect(away()).toBeCloseTo(before - 0.1, 2);
    press('@further');
    press('@further');
    expect(away()).toBeCloseTo(before + 0.1, 2);
  });

  it('comes before a handle behind it, for a ray and for a hand', async () => {
    const { headset: { hands: { right } }, pictures, enter, local, ends, panel, setPanel, aim } = stage;
    const pressed = vi.fn();
    setPanel([{ id: 'over', label: 'Over', press: pressed }]);
    await enter();
    // The panel stands right in front of her wrist, as somebody may have put it there.
    const eye = stage.headset.head.place;
    const handle = local(wrist());
    const way = handle.clone().sub(eye).normalize();
    panel().position.copy(handle).addScaledVector(way, -0.06);
    panel().lookAt(stage.rig().localToWorld(eye.clone()));
    panel().updateMatrixWorld(true);
    const spot = panel().children[0]!.worldToLocal(wrist());
    expect(Math.hypot(spot.x, spot.y)).toBeLessThan(0.1);
    right.place.copy(eye).addScaledVector(way, 0.3);
    right.pointAt(handle);
    pictures(1);
    right.press('select');
    pictures(1);
    right.release('select');
    expect(shop.companion.posing!.held).toEqual([]);
    // A hand just before the panel, closer to her wrist than it has to be.
    right.place.copy(handle).addScaledVector(way, -0.09);
    pictures(1);
    const stood = panel().position.clone();
    right.press('squeeze');
    right.place.y += 0.05;
    pictures(2);
    expect(panel().position.y).toBeCloseTo(stood.y + 0.05);
    expect(shop.companion.posing!.held).toEqual([]);
    right.release('squeeze');
    right.place.copy(eye).addScaledVector(way, 0.3);
    aim(right, 'over');
    pictures(1);
    right.press('select');
    pictures(1);
    right.release('select');
    expect(pressed).toHaveBeenCalledOnce();
    expect(ends).toEqual([]);
  });

  it('draws the knob of a rail along with the ray, and keeps it where it was last', async () => {
    const { headset: { hands: { right } }, pictures, enter, setPanel, aim } = stage;
    const to: number[] = [];
    setPanel([{ id: 'play', label: 'Play', press: () => undefined }, { id: 'time', label: 'Time', at: 0.5, slide: (at) => { to.push(at); } }]);
    await enter();
    aim(right, 'time', 0.25);
    pictures(1);
    right.press('select');
    pictures(1);
    expect(to.at(-1)).toBeCloseTo(0.23, 1);
    aim(right, 'time', 0.8);
    pictures(1);
    expect(to.at(-1)).toBeCloseTo(0.82, 1);
    right.pointAt(right.place.clone().add(new Vector3(0, 1, 0)));
    pictures(1);
    right.release('select');
    pictures(1);
    expect(to.at(-1)).toBeCloseTo(0.82, 1);
  });

  it('stops a hand that only holds at the desk, and gives it back without going through when the controller is lost there', async () => {
    const { headset: { hands: { right } }, pictures, enter, local, ends, press } = stage;
    await enter();
    shop.companion.yielding = false;
    take();
    const led = (x: number, y: number, z: number, count: number): void => {
      const [from, to] = [right.place.clone(), local(new Vector3(x, y, z))];
      for (let at = 1; at <= count; at += 1) { right.place.lerpVectors(from, to, at / count); pictures(1); expect(lowest()).toBeGreaterThan(0.76); }
    };
    /** The lowest point of her hand over the desk, which is 76 cm high. Beside it there is nothing to go through. */
    const lowest = (): number => Math.min(...(['rightHand', 'rightMiddleDistal'] as const).map((name) => { const { x, y, z } = shop.bone(name); return x > 1.42 && Math.abs(z) < 0.58 ? y : Infinity; }));
    led(1.3, 1.05, -0.1, 60);
    led(1.5, 0.95, -0.15, 60);
    led(1.5, 0.6, -0.15, 90);
    pictures(30);
    expect(shop.companion.things!.blocked('right')).toBe(true);
    expect(shop.companion.posing!.parts.get('rightHand')!.missing).toBeGreaterThan(0.1);
    right.seen = false;
    for (let at = 0; at < 180; at += 1) { pictures(1); expect(lowest()).toBeGreaterThan(0.76); }
    expect(ends).toEqual(['rightHand lost']);
    expect(shop.companion.posing!.held).toEqual([]);
    expect(shop.companion.things!.blocked('right')).toBe(false);
    right.seen = true;
    press('@recenter');
  });
});

describe('a hand among the things', () => {
  const cup = (): Vector3 => new Vector3(...shop.room.place('cup')!.p);
  const stood = new Vector3(1.54, 0.81, 0.12);
  beforeEach(() => { shop.room.move('cup', { p: stood.toArray(), q: [0, 0, 0, 1] }); });
  const carrying = (): void => { stage.seen.things = createCarrying(() => shop.room, () => shop.companion.objects); };
  const reach = (hand: FakeHand): void => { hand.place.copy(stage.local(cup())).add(new Vector3(0, 0.03, 0)); hand.turn.identity(); stage.pictures(1); };

  it('carries a cup as a real one would: the desk stops it, and it stands where it is let go', async () => {
    const { headset: { hands: { right } }, pictures, enter } = stage;
    carrying();
    stage.seen.posed = false;
    await enter();
    reach(right);
    right.press('squeeze');
    right.place.y += 0.25;
    pictures(40);
    expect(cup().y).toBeCloseTo(stood.y + 0.25, 1);
    right.place.copy(stage.local(new Vector3(1.6, 0.5, 0.4)));
    pictures(60);
    expect(cup().y).toBeGreaterThan(0.79);
    right.release('squeeze');
    pictures(120);
    expect(cup().y).toBeCloseTo(0.81, 1);
    expect(cup().z).toBeCloseTo(0.4, 1);
    // Nobody lifts the desk.
    right.place.copy(stage.local(new Vector3(1.4, 0.5, 0.3)));
    pictures(1);
    right.press('squeeze');
    right.place.y += 0.3;
    pictures(10);
    expect(shop.room.place('desk')!.p[1]).toBe(0.38);
    right.release('squeeze');
  });

  it('pulls it along the ray, and takes it back with Cancel, when the hand is lost and when the room is hidden', async () => {
    const { headset, pictures, enter, local, press } = stage;
    const { right } = headset.hands;
    carrying();
    await enter();
    for (const end of [(): void => { press('@cancel'); }, (): void => { right.seen = false; pictures(40); right.seen = true; }, (): void => { headset.show('hidden'); headset.show('visible'); }]) {
      right.place.copy(local(cup().add(new Vector3(-0.9, 0.5, 1.1))));
      right.pointAt(local(cup()));
      pictures(1);
      right.press('select');
      const before = cup();
      right.axes[3] = 1;
      pictures(20);
      right.axes[3] = 0;
      pictures(20);
      expect(cup().distanceTo(before)).toBeGreaterThan(0.1);
      end();
      pictures(60);
      expect(cup().distanceTo(before)).toBeLessThan(0.01);
      right.release('select');
      pictures(30);
      expect(cup().distanceTo(before)).toBeLessThan(0.01);
    }
  });

  it('arranges the room: what is let go is one edit, and what is lost is none', async () => {
    const { headset: { hands: { right } }, pictures, enter, local, seen, press } = stage;
    const view = new RoomView(shop.room);
    const edits: RoomEdit[] = [];
    const before = shop.room.scene;
    const editor = createRoomEditing({
      canvas: document.createElement('canvas'), subject: () => ({ room: shop.room, view, inside: null }), around: () => true, camera: () => new PerspectiveCamera(), cast: () => new Ray(),
      changed: () => undefined, holding: () => undefined, model: async () => null, stand: async () => undefined, takeUp: async () => undefined, report: () => undefined,
    });
    editor.onEdit((edit) => { edits.push(edit); const scene = changeScene(shop.room.scene, edit); if (scene) queueMicrotask(() => { void editor.show(scene); }); return scene; });
    editor.setSnap({ step: 0.1, angle: 0, floor: true });
    editor.enable(true);
    seen.things = createArranging(() => ({ room: shop.room, view }), editor);
    seen.posed = false;
    await enter();
    const bench = (): readonly number[] => view.place('bench')!.p;
    const lift = (): void => {
      right.place.copy(local(new Vector3(0.5, 0.45, -1.4)));
      right.turn.identity();
      pictures(1);
      right.press('squeeze');
      right.place.add(new Vector3(0, 0.3, 0)).copy(local(new Vector3(0.83, 0.75, -1.07)));
      pictures(2);
    };
    lift();
    // Furniture stays on the floor and keeps to the steps.
    expect(bench()).toEqual([expect.closeTo(0.3), expect.closeTo(0.23), expect.closeTo(-1.3)]);
    press('@cancel');
    expect(bench()).toEqual(before.objects[0]!.world.p);
    expect(edits).toEqual([]);
    right.release('squeeze');
    lift();
    right.release('squeeze');
    await Promise.resolve();
    expect(edits).toEqual([{ kind: 'move', id: 'bench', world: { p: [expect.closeTo(0.3), expect.closeTo(0.23), expect.closeTo(-1.3)], q: expect.anything() as never } }]);
    expect(shop.room.place('bench')!.p[0]).toBeCloseTo(0.3);
    expect(editor.holding).toBe(false);
    await editor.show(before);
    editor.dispose();
  });
});

describe('somebody who does not see the room for a while', () => {
  const wrist = (): Vector3 => shop.companion.handle('rightHand')!;

  it.each(['hidden', 'visible-blurred'] as const)('three times %s: everything is given back, she rests, hands do nothing, and nobody is moved', async (state) => {
    const { headset, immersive, pictures, enter, seen, ends, rig, local, press, renderer } = stage;
    const { left, right } = headset.hands;
    const told: boolean[] = [];
    immersive.onChange(() => { told.push(immersive.away); });
    await enter();
    const ground = rig().matrixWorld.toArray();
    const listeners = headset.listeners.length;
    for (let round = 1; round <= 3; round += 1) {
      right.place.copy(local(wrist()));
      pictures(1);
      right.press('squeeze');
      right.place.y += 0.08;
      pictures(20);
      headset.show(state);
      expect(ends).toHaveLength(round);
      expect(ends.at(-1)).toBe('rightHand lost');
      expect(seen.paused).toHaveLength(round * 2 - 1);
      expect(immersive.away).toBe(true);
      const { steps } = shop.companion;
      right.press('squeeze');
      left.axes[2] = 1;
      pictures(30);
      left.axes[2] = 0;
      expect(shop.companion.steps).toBe(steps);
      expect(shop.companion.posing!.held).toEqual([]);
      headset.show('visible');
      pictures(1);
      expect(seen.elapsed.at(-1)).toBe(0);
      pictures(3);
      expect(shop.companion.steps - steps).toBeLessThanOrEqual(3);
      expect(rig().matrixWorld.toArray()).toEqual(ground);
      expect([headset.waiting, headset.listeners.length]).toEqual([1, listeners]);
      right.release('squeeze');
    }
    expect(seen.paused).toEqual([true, false, true, false, true, false]);
    expect(told).toEqual([false, true, false, true, false, true, false]);
    // Whoever has paused her finds her paused.
    press('@pause');
    headset.show(state);
    headset.show('visible');
    expect(seen.paused.slice(6)).toEqual([true]);
    await immersive.exit();
    expect(seen.paused.slice(6)).toEqual([true, false]);
    expect(renderer.xr.opened).toHaveLength(1);
  });

  it('moves the ground under the person for nothing but their own wish', async () => {
    const { headset, pictures, enter, rig, ends, local } = stage;
    const { left, right } = headset.hands;
    await enter();
    const ground = rig().matrixWorld.toArray();
    const stays = (): void => { expect(rig().matrixWorld.toArray()).toEqual(ground); };
    headset.head.place.set(0.4, 1.3, -0.3);
    headset.head.turn.setFromAxisAngle(new Vector3(0, 1, 0), 1);
    pictures(10);
    stays();
    right.place.copy(local(wrist()));
    pictures(1);
    right.press('squeeze');
    right.place.x += 0.2;
    pictures(30);
    right.seen = false;
    pictures(60);
    expect(ends).toEqual(['rightHand lost']);
    stays();
    headset.tracksHead = false;
    pictures(30);
    headset.tracksHead = true;
    headset.disconnect(left, right);
    pictures(10);
    headset.connect(left, right);
    pictures(10);
    stays();
    left.axes[2] = 1;
    pictures(2);
    left.axes[2] = 0;
    expect(rig().matrixWorld.toArray()).not.toEqual(ground);
  });
});

describe('what the headset can do', () => {
  it('stands on a floor of its own where the headset knows none, and is raised from the panel', async () => {
    const { headset, renderer, enter, press, host } = stage;
    headset.knowsFloor = false;
    headset.head.place.set(0, 1.1, 0);
    await enter();
    expect(renderer.xr.opened[0]!.space).toBe('local');
    const eye = (): number => host.advance.mock.lastCall![1].y;
    expect(eye()).toBeCloseTo(1.2);
    const { left } = headset.hands;
    // Everything is measured from where the head was.
    left.place.set(-0.3, 0.8, 0);
    press('@higher');
    expect(eye()).toBeCloseTo(1.25);
    press('@lower');
    press('@lower');
    expect(eye()).toBeCloseTo(1.15);
    await stage.immersive.exit();
    headset.knowsFloor = true;
    await enter();
    expect(renderer.xr.opened[1]!.space).toBe('local-floor');
  });

  it('draws as sharply as the page says: at the edge at once, and its size only with the next entry', async () => {
    const { renderer, enter, immersive, seen, pictures, host } = stage;
    seen.detail = { scale: 0.8, foveation: 0.3 };
    await enter();
    expect(renderer.xr.opened).toEqual([{ space: 'local-floor', scale: 0.8 }]);
    seen.paced = 1;
    seen.detail = { scale: 0.6, foveation: 1 };
    pictures(3);
    expect(renderer.xr.foveation).toBe(1);
    expect(host.paced.mock.lastCall![0 as never]).toBeCloseTo(1 / 90);
    expect(renderer.xr.scale).toBe(0.8);
    await immersive.exit();
    // Whoever opens a session of another kind gets the full size.
    expect(renderer.xr.scale).toBe(1);
    await enter();
    expect(renderer.xr.opened[1]!.scale).toBe(0.6);
  });
});
