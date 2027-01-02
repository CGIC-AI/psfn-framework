import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, Quaternion, Raycaster, Vector2, Vector3, type Ray } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { Companion } from '../companion.js';
import { armPose } from '../documents/fixture.js';
import { loadModel } from '../load-model.js';
import { humanoidModel, motionFile } from '../model-fixture.js';
import { EFFECTORS, type Effector } from '../reach/effectors.js';
import { Handling } from '../reach/handling.js';
import { asked } from '../reach/operations.js';
import type { Posing } from '../reach/posing.js';
import { parsePose, type SavedPose } from '../reach/saved-pose.js';
import { createPoseEditing, type StagePoseEditing } from './pose-editing.js';

const [WIDTH, HEIGHT] = [600, 800];
const VERSIONS = ['0', '1'] as const;
let canvas: HTMLCanvasElement;
let handling: Handling;
let posing: Posing;
let companion: Companion;
let editing: StagePoseEditing;
let vrm: VRM;
let sits = false;
const camera = new PerspectiveCamera(26, WIDTH / HEIGHT, 0.05, 40);
camera.position.set(0, 1, 5);
camera.updateMatrixWorld();
const edits: SavedPose[] = [];

const cast = ({ clientX, clientY }: { clientX: number; clientY: number }): Ray => {
  const caster = new Raycaster();
  caster.setFromCamera(new Vector2(clientX / WIDTH * 2 - 1, 1 - clientY / HEIGHT * 2), camera);
  return caster.ray;
};
async function open(version: '0' | '1'): Promise<void> {
  const model = await loadModel(humanoidModel(version), new AbortController().signal);
  vrm = model.vrm!;
  companion = await Companion.from(model, vrm, { random: () => 0.5 });
  await companion.learn([{ id: 'sway', kind: 'idle', loop: true, data: motionFile({ seconds: 2, lift: 0.3 }) }], new AbortController().signal);
  // A file is read with real pauses.
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  posing = companion.posing!;
  const subject = () => (sits ? null : {
    posing, handle: (effector: Effector) => companion.handle(effector), size: 1, standing: companion.standing, assume: (pose: SavedPose) => companion.assume(pose),
  });
  const changed = (): void => undefined;
  handling = new Handling(canvas, { subject, camera: () => camera, changed, holding: () => undefined, cast });
  editing = createPoseEditing({ canvas, handling, subject, camera: () => camera, cast, changed });
  editing.onEdit((pose) => { edits.push(pose); });
  editing.enable(true);
  run(0.3);
}
function run(seconds: number, each = (): void => undefined): void {
  for (let step = 0; step < Math.round(seconds * 60); step += 1) { handling.lead(); companion.advance(1 / 60, camera.position, false); handling.show(); editing.show(); each(); }
}
const bone = (name: VRMHumanBoneName): Vector3 => { vrm.scene.updateMatrixWorld(); return vrm.humanoid.getRawBoneNode(name)!.getWorldPosition(new Vector3()); };
function seen(place: Vector3): [number, number] {
  const { x, y } = place.clone().project(camera);
  return [(x + 1) / 2 * WIDTH, (1 - y) / 2 * HEIGHT];
}
const at = (effector: Effector): [number, number] => seen(companion.handle(effector)!);
function send(type: string, [clientX, clientY]: readonly [number, number], { pointerId = 1, pointerType = 'mouse' } = {}): boolean {
  const event = new PointerEvent(type, { clientX, clientY, pointerId, pointerType, bubbles: true, button: 0, buttons: type === 'pointerdown' || pointerType === 'touch' ? 1 : 0 });
  const taken = type === 'pointerdown' && handling.touch(event);
  canvas.dispatchEvent(event);
  return taken;
}
const press = (key: string, shiftKey = false): boolean => canvas.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
/** Takes a handle and leads it somewhere, without letting go. */
function drag(effector: Effector, [x, y]: readonly [number, number], options = {}): [number, number] {
  const [fromX, fromY] = at(effector);
  send('pointerdown', [fromX, fromY], options);
  send('pointermove', [fromX + x, fromY + y], options);
  run(0.5);
  return [fromX + x, fromY + y];
}
const state = (effector: Effector) => editing.parts.find(part => part.effector === effector)!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.tabIndex = 0;
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, WIDTH, HEIGHT);
  Object.defineProperty(canvas, 'clientHeight', { value: HEIGHT });
  edits.length = 0;
  sits = false;
});
afterEach(() => { editing.dispose(); handling.dispose(); canvas.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe.each(VERSIONS)('PoseEditing on a VRM %s', (version) => {
  beforeEach(() => open(version));

  it('keeps a part where it was let go, as one edit, without a dip on the way', () => {
    const goal = drag('leftHand', [40, -140]);
    expect(edits).toHaveLength(0);
    const left = bone('leftHand');
    send('pointerup', goal);
    expect(edits).toHaveLength(1);
    expect(parsePose(edits[0])).not.toBeNull();
    expect(state('leftHand')).toMatchObject({ pin: null, target: null, missing: 0 });
    // Her breath goes on.
    run(1.5, () => { expect(bone('leftHand').distanceTo(left)).toBeLessThan(0.012); });
    expect(companion.pose).toEqual(edits[0]);
    // The page shows what it was given, which changes nothing, and another figure holds the same.
    expect(companion.assume(edits[0])).toBe(true);
    expect(posing.saved().pins).toEqual([]);
  });

  it.each(['Escape', 'pointercancel', 'lostpointercapture', 'blur', 'cancel'])('takes a drag back exactly once on %s and tells nobody', (way) => {
    const back = vi.spyOn(posing, 'takeBack');
    const before = bone('leftHand');
    const now = drag('leftHand', [30, -150]);
    if (way === 'Escape') press('Escape');
    else if (way === 'cancel') editing.cancel();
    else if (way === 'blur') window.dispatchEvent(new Event('blur'));
    else send(way, now);
    for (const late of ['pointerup', 'pointercancel', 'lostpointercapture']) send(late, now);
    expect(back).toHaveBeenCalledTimes(1);
    run(0.5);
    expect(edits).toEqual([]);
    expect(handling.holding).toBe(false);
    expect(bone('leftHand').distanceTo(before)).toBeLessThan(0.08);
    expect(companion.pose).toBeNull();
  });

  it('selects with the mouse, a finger, Tab and by name, and keeps the selection when the page is used', () => {
    send('pointerdown', at('rightFoot'));
    send('pointerup', at('rightFoot'));
    expect(editing.selected).toBe('rightFoot');
    send('pointerdown', at('head'), { pointerType: 'touch' });
    send('pointerup', at('head'), { pointerType: 'touch' });
    expect(editing.selected).toBe('head');
    canvas.dispatchEvent(new FocusEvent('blur'));
    expect(editing.selected).toBe('head');
    editing.select(null);
    press('Tab');
    expect(editing.selected).toBe('leftHand');
    editing.select('hips');
    expect(editing.selected).toBe('hips');
    expect(edits).toEqual([]);
    editing.enable(false);
    expect(editing.selected).toBeNull();
  });

  it('goes by numbers in the room and from where she stands, and refuses what she cannot do', () => {
    const { q } = state('rightHand').actual;
    expect(editing.place('rightHand', { p: [-0.3, 1.45, 0.35], q }, 'world')).toBe(true);
    run(0.6);
    expect(bone('rightHand').distanceTo(new Vector3(-0.3, 1.45, 0.35))).toBeLessThan(0.02);
    expect(editing.place('rightHand', { p: [-0.3, 1.3, 0.35], q: state('rightHand').actual.q }, 'root')).toBe(true);
    run(0.6);
    expect(bone('rightHand').y).toBeCloseTo(1.3, 1);
    expect(edits).toHaveLength(2);
    const held = bone('rightHand');
    expect(editing.place('rightHand', { p: [-3, 1.3, 0], q }, 'world')).toBe(false);
    expect(editing.place('rightHand', { p: [-0.3, 1.3, 0.35], q: [0, 0, 0, 2] }, 'world')).toBe(false);
    expect(editing.place('rightHand', { p: [NaN, 1.3, 0.35], q }, 'world')).toBe(false);
    expect(editing.place('leftFoot', { p: [0.1, -0.2, 0], q: [0, 0, 0, 1] }, 'world'), 'below the floor').toBe(false);
    run(0.5, () => { expect(bone('rightHand').distanceTo(held)).toBeLessThan(0.012); });
    expect(edits).toHaveLength(2);
  });

  it('turns a part by numbers', () => {
    const turn = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.5);
    expect(editing.place('head', { p: state('head').actual.p, q: turn.toArray() }, 'world')).toBe(true);
    run(0.5);
    // Her gaze turns it a little as well.
    expect(new Quaternion(...posing.saved().bones.head!).multiply(new Quaternion(...posing.saved().bones.neck!)).angleTo(turn)).toBeLessThan(0.15);
    expect(edits).toHaveLength(1);
  });

  it('pins in both frames with and without the turn, and one edit for each change', () => {
    expect(state('leftFoot').pin).toBeNull();
    for (const [times, pin] of ([{ frame: 'world', turned: false }, { frame: 'world', turned: true }, { frame: 'root', turned: true }, { frame: 'root', turned: false }] as const).entries()) {
      for (const effector of ['leftHand', 'rightFoot'] as const) {
        expect(editing.pin(effector, pin)).toBe(true);
        expect(state(effector).pin).toEqual(pin);
        run(0.3);
        expect(state(effector)).toMatchObject({ pin });
        expect(state(effector).missing).toBeLessThan(0.01);
        const saved = edits.at(-1)!.pins.find(one => one.effector === effector)!;
        expect([saved.frame ?? 'root', saved.turn !== undefined]).toEqual([pin.frame, pin.turned]);
      }
      expect(edits).toHaveLength(2 * times + 2);
    }
    editing.pin('leftHand', { frame: 'root', turned: false });
    expect(edits).toHaveLength(8);
    editing.pin('leftHand', null);
    expect(edits.at(-1)!.pins.map(({ effector }) => effector)).toEqual(['rightFoot']);
  });

  it('moves a pin with its handle, and does not lock a turn that was not locked', () => {
    editing.pin('leftHand', { frame: 'world', turned: false });
    const before = bone('leftHand');
    send('pointerup', drag('leftHand', [30, -120]));
    run(0.5);
    expect(state('leftHand').pin).toEqual({ frame: 'world', turned: false });
    expect(bone('leftHand').distanceTo(before)).toBeGreaterThan(0.1);
    expect(state('leftHand').missing).toBeLessThan(0.01);
    expect(new Vector3(...edits.at(-1)!.pins[0]!.at).distanceTo(bone('leftHand'))).toBeLessThan(0.01);
    expect(editing.place('leftHand', { p: state('leftHand').actual.p, q: state('leftHand').actual.q }, 'world')).toBe(true);
    expect(state('leftHand').pin).toEqual({ frame: 'world', turned: false });
  });

  it('turns the selected part by its rings with a finger, and its place stays', () => {
    editing.setTool('turn');
    editing.select('leftHand');
    run(0.1);
    const [x, y] = at('leftHand');
    const [place, before] = [bone('leftHand'), new Quaternion(...state('leftHand').actual.q)];
    const finger = { pointerType: 'touch' };
    // A finger that misses the ring by 20 pixels.
    const [down, up] = [[x + 88 * Math.SQRT1_2, y + 88 * Math.SQRT1_2], [x + 88, y]] as const;
    expect(send('pointerdown', down, finger)).toBe(true);
    send('pointermove', up, finger);
    run(0.3);
    send('pointerup', up, finger);
    expect(edits).toHaveLength(1);
    run(0.4);
    const angle = new Quaternion(...state('leftHand').actual.q).angleTo(before);
    expect(angle).toBeGreaterThan(0.3);
    expect(angle).toBeLessThan(1.5);
    expect(bone('leftHand').distanceTo(place)).toBeLessThan(0.015);
    expect(edits[0]!.pins).toEqual([]);
    // The handles themselves only select now.
    send('pointerup', drag('rightHand', [0, -100]));
    expect([editing.selected, edits.length]).toEqual(['rightHand', 1]);
  });

  it('moves and turns with the keys, and finishes when they rest', () => {
    press('Tab');
    const before = bone('leftHand');
    press('ArrowUp', true);
    press('ArrowUp', true);
    run(0.4);
    vi.advanceTimersByTime(300);
    expect(edits).toHaveLength(0);
    vi.advanceTimersByTime(500);
    expect(edits).toHaveLength(1);
    run(0.3);
    expect(bone('leftHand').y - before.y).toBeCloseTo(0.16, 1);
    editing.setTool('turn');
    const turn = new Quaternion(...state('leftHand').actual.q);
    press('ArrowLeft', true);
    press('Enter');
    run(0.3);
    expect(edits).toHaveLength(2);
    expect(new Quaternion(...state('leftHand').actual.q).angleTo(turn)).toBeCloseTo(Math.PI / 9, 1);
    press('ArrowUp');
    press('Escape');
    vi.advanceTimersByTime(1000);
    expect(edits).toHaveLength(2);
  });
});

describe('PoseEditing', () => {
  beforeEach(() => open('1'));

  it('makes one edit of two hands that are held at once', () => {
    const touch = { pointerType: 'touch' };
    const left = drag('leftHand', [30, -130], touch);
    const right = drag('rightHand', [-30, -130], { ...touch, pointerId: 2 });
    send('pointerup', left, touch);
    expect(edits).toHaveLength(0);
    const [one, other] = [bone('leftHand'), bone('rightHand')];
    send('pointerup', right, { ...touch, pointerId: 2 });
    expect(edits).toHaveLength(1);
    run(0.6);
    expect(bone('leftHand').distanceTo(one)).toBeLessThan(0.012);
    expect(bone('rightHand').distanceTo(other)).toBeLessThan(0.012);
  });

  it('brings what is dragged nearer by so many metres along the way it was looked at', () => {
    drag('leftHand', [0, -60]);
    const { z } = bone('leftHand');
    editing.depth(-0.15);
    run(0.5);
    expect(bone('leftHand').z - z).toBeCloseTo(0.15, 1);
    editing.cancel();
    run(0.5);
    editing.depth(-0.15);
    expect(posing.active).toBe(false);
    expect(edits).toEqual([]);
  });

  it('says how much is missing while a target is out of reach, and keeps what she could do', () => {
    const goal = drag('leftHand', [260, -100]);
    const { target, actual, missing } = state('leftHand');
    expect(missing).toBeGreaterThan(0.1);
    expect(missing).toBeCloseTo(new Vector3(...target!.p).distanceTo(new Vector3(...actual.p)), 6);
    const label = handling.handles.group.getObjectByProperty('type', 'Sprite');
    expect(label).toBeDefined();
    const shown = (): number => { let count = 0; handling.handles.group.traverseVisible((one) => { if (one.renderOrder === 1003) count += 1; }); return count; };
    expect(shown()).toBe(1);
    const reached = bone('leftHand');
    send('pointerup', goal);
    run(0.5);
    expect(shown()).toBe(0);
    expect(state('leftHand').missing).toBe(0);
    expect(bone('leftHand').distanceTo(reached)).toBeLessThan(0.03);
  });

  it('tells an inspector of changes four times a second at most, and not when nothing it shows is different', () => {
    const heard = vi.fn();
    const end = editing.onChange(heard);
    const second = (): number => { heard.mockClear(); for (let step = 0; step < 60; step += 1) { vi.advanceTimersByTime(1000 / 60); run(1 / 60); } return heard.mock.calls.length; };
    drag('leftHand', [10, -60]);
    for (let step = 0; step < 60; step += 1) { vi.advanceTimersByTime(1000 / 60); send('pointermove', [300 + step * 2, 300]); run(1 / 60); }
    expect(heard.mock.calls.length).toBeGreaterThan(2);
    expect(heard.mock.calls.length).toBeLessThanOrEqual(5);
    editing.cancel();
    second();
    vi.spyOn(companion, 'advance').mockImplementation(() => undefined);
    second();
    expect(second()).toBe(0);
    editing.select('hips');
    // Without waiting for the next picture, and also shortly after something else was told.
    editing.select('leftFoot');
    editing.setTool('turn');
    expect(heard).toHaveBeenCalledTimes(3);
    expect(second()).toBe(0);
    end();
    editing.select('head');
    expect(second()).toBe(0);
  });

  it.each(asked('pose'))('answers the operation %s with the input %s', (operation, input) => {
    const before = bone('leftHand');
    const [x, y] = at('leftHand');
    const tap = (): void => { send('pointerdown', [x, y]); send('pointerup', [x, y]); };
    if (!(operation === 'select' || operation === 'begin' || operation === 'pin' || input === 'arrow')) send('pointerdown', [x, y]);
    if (operation === 'cancel' || operation === 'commit' || operation === 'release') { send('pointermove', [x + 40, y - 140]); run(0.5); }
    if (input === 'arrow' || input === 'P') press('Tab');
    ({
      Tab: () => press('Tab'), Escape: () => press('Escape'), P: () => press('p'), arrow: () => press('ArrowUp', true), blur: () => window.dispatchEvent(new Event('blur')),
      wheel: () => canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, cancelable: true })), 'two taps': () => { tap(); tap(); },
      pointerdown: () => send('pointerdown', [x, y]), pointermove: () => send('pointermove', [x + 40, y - 140]), pointerup: () => send('pointerup', [x + 40, y - 140]),
      pointercancel: () => send('pointercancel', [x, y]), lostpointercapture: () => send('lostpointercapture', [x, y]),
    } as const)[input]();
    run(0.6);
    const stays = operation === 'commit' || operation === 'release';
    expect([editing.selected, handling.holding, state('leftHand').pin !== null, edits.length])
      .toEqual(['leftHand', operation === 'begin' || operation === 'update' || input === 'pointerdown', operation === 'pin', stays || operation === 'pin' ? 1 : 0]);
    if (stays || operation === 'update') expect(bone('leftHand').distanceTo(before)).toBeGreaterThan(0.05); else expect(bone('leftHand').distanceTo(before)).toBeLessThan(0.02);
  });

  it('has no parts and takes nothing while she cannot be posed', () => {
    expect(editing.parts.map(({ effector }) => effector)).toEqual(EFFECTORS);
    sits = true;
    expect(editing.parts).toEqual([]);
    expect(editing.place('head', { p: [0, 1.6, 0], q: [0, 0, 0, 1] }, 'world')).toBe(false);
    expect(editing.pin('head', { frame: 'root', turned: false })).toBe(false);
    expect(send('pointerdown', at('leftHand'))).toBe(false);
  });

  it('pins with two taps and P as the handles do everywhere, which is an edit here', () => {
    for (let tap = 0; tap < 2; tap += 1) { send('pointerdown', at('rightHand')); send('pointerup', at('rightHand')); }
    expect(edits).toHaveLength(1);
    expect(edits[0]!.pins).toMatchObject([{ effector: 'rightHand' }]);
    press('p');
    expect(edits).toHaveLength(2);
    expect(edits[1]!.pins).toEqual([]);
  });

  it('leaves the handles as they were for whoever only plays with her', () => {
    editing.enable(false);
    handling.enabled = true;
    run(0.1);
    send('pointerup', drag('leftHand', [30, -130]));
    run(0.4);
    expect(posing.active).toBe(false);
    expect(edits).toEqual([]);
  });

  it('lowers her hips onto bent knees, and her soles stay where they are', () => {
    const feet = (['leftFoot', 'rightFoot'] as const).map(bone);
    send('pointerup', drag('hips', [0, 90]));
    run(0.6);
    expect(bone('hips').y).toBeLessThan(0.85);
    (['leftFoot', 'rightFoot'] as const).forEach((foot, index) => { expect(bone(foot).distanceTo(feet[index]!)).toBeLessThan(0.01); });
  });

  it('starts from the pose that she is on her way to', () => {
    companion.assume(armPose(-1.3, { height: 1, pins: [] }));
    run(0.1);
    editing.pin('leftFoot', { frame: 'root', turned: true });
    expect(new Quaternion(...edits[0]!.bones.rightUpperArm!).angleTo(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), -1.3))).toBeLessThan(0.01);
  });
});
