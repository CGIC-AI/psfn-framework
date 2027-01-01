import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Quaternion, Vector3 } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { Companion } from '../companion.js';
import { loadModel } from '../load-model.js';
import { companionModel, humanoidModel, motionFile } from '../model-fixture.js';
import { PERSON, type Posing } from './posing.js';
import { movedPose, POSED, type SavedPose } from './saved-pose.js';
import type { Effector } from './effectors.js';

const signal = new AbortController().signal;
const WATCHING = new Vector3(0, 1.75, 1.6);
const FEET = ['leftFoot', 'rightFoot'] as const;
const RATES = [30, 60, 72, 90, 144] as const;
const VERSIONS = ['0', '1'] as const;

interface Scene { readonly vrm: VRM; readonly companion: Companion; readonly posing: Posing }
async function open(data: ArrayBuffer, motions = false): Promise<Scene> {
  let chance = 7;
  const model = await loadModel(data, signal);
  const vrm = model.vrm!;
  const companion = await Companion.from(model, vrm, { random: () => (chance = (chance * 16807) % 2147483647) / 2147483647 });
  if (motions) {
    await companion.learn([
      { id: 'sway', kind: 'idle', loop: true, data: motionFile({ seconds: 2, lift: 0.3, hop: -0.03, forward: 0.02 }) },
      { id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: motionFile({ seconds: 2, lift: 1.4 }) },
    ], signal);
  }
  return { vrm, companion, posing: companion.posing! };
}
const names = ({ humanoid }: VRM): VRMHumanBoneName[] => POSED.filter(name => humanoid.getRawBoneNode(name));
/** Where her own bones are, as a picture shows them. */
const place = (vrm: VRM, bone: VRMHumanBoneName): Vector3 => {
  vrm.scene.updateMatrixWorld();
  return vrm.humanoid.getRawBoneNode(bone)!.getWorldPosition(new Vector3());
};
const turns = (vrm: VRM): Quaternion[] => names(vrm).map(name => vrm.humanoid.getRawBoneNode(name)!.quaternion.clone());
function run({ companion }: Scene, seconds: number, { rate = 60, still = false, each = (): void => undefined } = {}): void {
  for (let frame = 0; frame < Math.round(seconds * rate); frame += 1) { companion.advance(1 / rate, WATCHING, still); each(); }
}
const wave = { id: 'w', provenance: 'chosen', expression: 'neutral', intensity: 1, holdMs: 2000, timestamp: '2026-01-01T00:00:00.000Z', gesture: 'wave' } as const;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('Posing', () => {
  it('lends a pinned hand to a program, and has it back where the person pinned it', async () => {
    const scene = await open(humanoidModel('1'), true);
    const { vrm, posing } = scene;
    run(scene, 0.5);
    posing.pin('rightHand', true);
    const pinned = place(vrm, 'rightHand');
    expect(posing.reach('rightHand', new Vector3(-0.35, 1.35, 0.4))).toBe(true);
    run(scene, 0.5);
    expect(place(vrm, 'rightHand').distanceTo(pinned)).toBeGreaterThan(0.1);
    posing.reach('rightHand', null);
    run(scene, 0.6);
    expect(place(vrm, 'rightHand').distanceTo(pinned)).toBeLessThan(0.02);
  });

  it.each(VERSIONS.flatMap(version => RATES.map(rate => [version, rate] as const)))('brings a hand of a VRM %s to a target at %i Hz while both feet stand', async (version, rate) => {
    const scene = await open(humanoidModel(version), true);
    const { vrm, posing, companion } = scene;
    run(scene, 0.5, { rate });
    for (const [x, y, z] of [[-0.35, 1.35, 0.4], [-0.55, 1.1, 0.1], [-0.1, 0.8, 0.5]] as const) {
      const feet = FEET.map(foot => place(vrm, foot));
      const target = new Vector3(x, y, z);
      expect(posing.reach('rightHand', target)).toBe(true);
      run(scene, 0.5, { rate, each: () => {
        FEET.forEach((foot, at) => { expect(place(vrm, foot).distanceTo(feet[at]!)).toBeLessThan(0.01); });
      } });
      // The motion below goes on, and she still holds on to it. One picture takes far too long.
      companion.advance(0.25, WATCHING, false);
      run(scene, 0.3, { rate, each: () => {
        expect(place(vrm, 'rightHand').distanceTo(target), `${x} ${y} ${z}`).toBeLessThan(0.02);
        FEET.forEach((foot, at) => { expect(place(vrm, foot).distanceTo(feet[at]!)).toBeLessThan(0.01); });
      } });
      expect(posing.held).toMatchObject([{ effector: 'rightHand', owner: 'program', pinned: false }]);
      expect(posing.held[0]!.missing).toBeLessThan(0.02);
      posing.reach('rightHand', null);
      run(scene, 0.4, { rate });
    }
  });

  it.each(VERSIONS)('pulls a VRM %s by both hands at once further than she can go, and says what is missing', async (version) => {
    const scene = await open(humanoidModel(version), true);
    const { vrm, posing } = scene;
    run(scene, 0.3);
    const arm = (side: 'left' | 'right'): number => place(vrm, `${side}UpperArm`).distanceTo(place(vrm, `${side}LowerArm`)) + place(vrm, `${side}LowerArm`).distanceTo(place(vrm, `${side}Hand`));
    posing.reach('leftHand', new Vector3(0.4, 1.3, 0.35));
    posing.reach('rightHand', new Vector3(-3, 1.5, 0));
    let last = turns(vrm);
    run(scene, 1, { each: () => {
      for (const side of ['left', 'right'] as const) expect(arm(side)).toBeCloseTo(0.55, 5);
      const now = turns(vrm);
      now.forEach((turn, at) => { expect(turn.angleTo(last[at]!) * 180 / Math.PI).toBeLessThan(25); });
      last = now;
    } });
    const [left, right] = posing.held;
    // The one that could be reached alone gives way a little, as it would if two people pulled.
    expect(left!.missing).toBeLessThan(0.1);
    expect(right!.missing).toBeGreaterThan(1);
    expect(place(vrm, 'rightHand').x).toBeLessThan(-0.75);
  });

  it('goes back into a gesture that began while she was held, and leaves nothing behind', async () => {
    const [touched, alone] = [await open(companionModel(), true), await open(companionModel(), true)];
    for (const scene of [touched, alone]) run(scene, 0.4);
    touched.posing.reach('rightHand', new Vector3(-0.3, 1.2, 0.45));
    touched.posing.reach('head', new Vector3(0.1, 1.55, 0.15));
    for (const scene of [touched, alone]) { run(scene, 0.4); scene.companion.act(wave); run(scene, 0.5); }
    expect(place(touched.vrm, 'rightHand').distanceTo(place(alone.vrm, 'rightHand'))).toBeGreaterThan(0.1);
    touched.posing.reach('rightHand', null);
    touched.posing.reach('head', null);
    let last = place(touched.vrm, 'rightHand');
    run(touched, 0.25, { each: () => {
      const now = place(touched.vrm, 'rightHand');
      expect(now.distanceTo(last)).toBeLessThan(0.15);
      last = now;
    } });
    run(alone, 0.25);
    expect(touched.posing.active).toBe(false);
    // Her gaze saw her head elsewhere for a while; that heals by itself.
    for (const scene of [touched, alone]) run(scene, 6);
    const free = turns(alone.vrm);
    turns(touched.vrm).forEach((turn, at) => { expect(turn.angleTo(free[at]!), names(alone.vrm)[at]).toBeLessThan(0.002); });
    expect(place(touched.vrm, 'hips').distanceTo(place(alone.vrm, 'hips'))).toBeLessThan(1e-6);
  });

  it('touches no bone while nobody asks for anything', async () => {
    const { vrm, companion, posing } = await open(humanoidModel('1'), true);
    const bones = POSED.flatMap(name => vrm.humanoid.getNormalizedBoneNode(name) ?? []);
    companion.advance(1 / 60, WATCHING, false);
    const before = bones.map(bone => bone.quaternion.toArray());
    posing.restore();
    posing.begin(1);
    posing.solve(1);
    expect(bones.map(bone => bone.quaternion.toArray())).toEqual(before);
    expect(posing.active).toBe(false);
  });

  it.each([30, 60, 144])('circles a hand around her at %i Hz without a jump', async (rate) => {
    const scene = await open(humanoidModel('1'), true);
    const { vrm, posing } = scene;
    run(scene, 0.2, { rate });
    let [time, last] = [0, turns(vrm)];
    // Her hand hangs down when it begins, so at first it hurries after the target.
    run(scene, 8, { rate, each: () => {
      time += 1 / rate;
      const angle = time * Math.PI * 1.1;
      // Through the front, over the head, behind the back, and close past the shoulder.
      posing.reach('rightHand', new Vector3(-0.2 + 0.5 * Math.sin(angle * 0.37), 1.5 + 0.55 * Math.cos(angle), 0.55 * Math.sin(angle)));
      const now = turns(vrm);
      now.forEach((turn, at) => { expect(turn.angleTo(last[at]!) * 180 / Math.PI * rate / 60, `at ${time}`).toBeLessThan(time > 0.3 ? 25 : 40); });
      last = now;
    } });
  });

  it('keeps a pin through a grab and its end, and frees it on demand', async () => {
    const scene = await open(humanoidModel('1'), true);
    const { vrm, posing } = scene;
    run(scene, 0.2);
    posing.reach('leftHand', new Vector3(0.4, 1.2, 0.35), { owner: PERSON });
    run(scene, 0.5);
    posing.pin('leftHand', true);
    posing.reach('leftHand', null, { owner: PERSON });
    const pinned = place(vrm, 'leftHand');
    posing.reach('rightHand', new Vector3(-2, 1.4, 0));
    posing.reach('hips', new Vector3(-0.6, 0.9, 0));
    run(scene, 0.8);
    expect(place(vrm, 'leftHand').distanceTo(pinned)).toBeLessThan(0.02);
    // Somebody takes the pinned hand along and changes their mind.
    posing.reach('leftHand', new Vector3(0.3, 1.5, 0.3), { owner: PERSON });
    run(scene, 0.4);
    expect(place(vrm, 'leftHand').distanceTo(pinned)).toBeGreaterThan(0.1);
    posing.takeBack('leftHand', PERSON);
    posing.stop();
    run(scene, 0.6);
    expect(posing.held).toMatchObject([{ effector: 'leftHand', owner: null, pinned: true }]);
    expect(place(vrm, 'leftHand').distanceTo(pinned)).toBeLessThan(0.01);
    posing.pin('leftHand', false);
    run(scene, 0.3);
    expect(posing.active).toBe(false);
  });

  it('serves one owner at a time, and the person before a program', async () => {
    const { posing } = await open(humanoidModel('1'));
    const target = new Vector3(0.4, 1.2, 0.3);
    expect(posing.reach('leftHand', target, { owner: 'one' })).toBe(true);
    expect(posing.reach('leftHand', target, { owner: 'two' })).toBe(false);
    expect(posing.reach('leftHand', null, { owner: 'two' })).toBe(false);
    expect(posing.reach('leftHand', target, { owner: PERSON })).toBe(true);
    expect(posing.reach('leftHand', target, { owner: 'one' })).toBe(false);
    expect(posing.reach('leftHand', new Vector3(NaN, 0, 0), { owner: PERSON })).toBe(false);
    expect(posing.held).toMatchObject([{ owner: PERSON }]);
  });

  it('turns a hand as it was asked to', async () => {
    const scene = await open(humanoidModel('0'), true);
    const rotation = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), -0.9);
    scene.posing.reach('rightHand', new Vector3(-0.45, 1.3, 0.3), { rotation: rotation.toArray() });
    run(scene, 0.6);
    const hand = scene.vrm.humanoid.getNormalizedBoneNode('rightHand')!.getWorldQuaternion(new Quaternion());
    expect(hand.multiply(new Quaternion(0, 1, 0, 0)).angleTo(rotation)).toBeLessThan(0.02);
  });
});

/** The pose of a figure with a hand and a foot pinned, and where its parts ended up. */
async function posedFigure(version: '0' | '1'): Promise<{ scene: Scene; saved: SavedPose }> {
  const scene = await open(humanoidModel(version), true);
  const { posing } = scene;
  run(scene, 0.3);
  posing.pin('rightFoot', true);
  const grabs: readonly (readonly [Effector, Vector3])[] = [['leftHand', new Vector3(0.45, 1.5, 0.25)], ['hips', new Vector3(0.05, 0.85, 0)]];
  for (const [part, target] of grabs) posing.reach(part, target);
  run(scene, 0.6);
  for (const [part] of grabs) { posing.pin(part, true); posing.reach(part, null); }
  run(scene, 0.3);
  return { scene, saved: JSON.parse(JSON.stringify(posing.saved())) as SavedPose };
}

describe('a saved pose', () => {
  it.each(VERSIONS.flatMap(from => VERSIONS.map(to => [from, to] as const)))('of a VRM %s comes back on a VRM %s', async (from, to) => {
    const { scene: { vrm: first }, saved } = await posedFigure(from);
    expect(saved.pins.map(({ effector }) => effector).sort()).toEqual(['hips', 'leftHand', 'rightFoot']);
    const scene = await open(humanoidModel(to));
    run(scene, 0.3);
    expect(scene.posing.assume(saved)).toBe(true);
    run(scene, 1);
    const again = scene.posing.saved();
    for (const [name, turn] of Object.entries(saved.bones)) {
      const angle = new Quaternion(...turn).angleTo(new Quaternion(...again.bones[name as VRMHumanBoneName]!));
      expect(angle * 180 / Math.PI, name).toBeLessThan(0.5);
    }
    expect(new Vector3(...again.hips).distanceTo(new Vector3(...saved.hips))).toBeLessThan(0.001);
    expect(again.pins.map(({ effector }) => effector).sort()).toEqual(['hips', 'leftHand', 'rightFoot']);
    for (const part of ['leftHand', 'rightFoot', 'leftFoot', 'hips'] as const) expect(place(scene.vrm, part).distanceTo(place(first, part)), part).toBeLessThan(0.02);
    expect(scene.posing.assume(null)).toBe(true);
    run(scene, 0.6);
    expect(scene.posing.active).toBe(false);
  });

  it('does not change with her breath', async () => {
    const { scene, saved } = await posedFigure('1');
    expect(scene.posing.assume(saved)).toBe(true);
    run(scene, 1);
    for (let moment = 0; moment < 8; moment += 1) {
      run(scene, 0.4);
      for (const [name, turn] of Object.entries(scene.posing.saved().bones)) {
        expect(new Quaternion(...turn).angleTo(new Quaternion(...saved.bones[name as VRMHumanBoneName]!)) * 180 / Math.PI, name).toBeLessThan(0.1);
      }
    }
  });

  it('is refused as a whole when anything in it is wrong', async () => {
    const { saved } = await posedFigure('1');
    const scene = await open(humanoidModel('1'));
    run(scene, 0.1);
    const wrong: readonly unknown[] = [
      undefined, 'pose', {}, { ...saved, schema: 'psfn.pose/2' }, { ...saved, height: 0 }, { ...saved, height: 5e-324, hips: [0, 0, 0], bones: {}, pins: [] }, { ...saved, hips: [0, Infinity, 0] }, { ...saved, hips: [0, 0] },
      { ...saved, bones: { ...saved.bones, head: [0, 0, 0, 1.001] } }, { ...saved, bones: { ...saved.bones, wing: [0, 0, 0, 1] } },
      { ...saved, bones: { ...saved.bones, toString: [0, 0, 0, 1] } }, { ...saved, pins: [{ effector: 'nose', at: [0, 1, 0] }] },
      { ...saved, pins: [saved.pins[0], saved.pins[0]] }, { ...saved, pins: [{ effector: 'leftHand', at: [0, 1, 0], frame: 'root' }] }, { ...saved, pins: [{ effector: 'leftHand', at: [0, 1, 0], turn: [1, 1, 0, 0] }] },
      // Nobody reaches that far.
      { ...saved, pins: [{ effector: 'leftHand', at: [3, 1, 0] }, { effector: 'rightFoot', at: [-0.1, 0.1, 0] }] },
    ];
    for (const one of wrong) expect(scene.posing.assume(one), JSON.stringify(one)).toBe(false);
    expect(scene.posing.active).toBe(false);
  });

  it.each(VERSIONS)('keeps a pin of the room in its place there on a VRM %s, turned as it was, wherever she is put', async (version) => {
    const scene = await open(humanoidModel(version), true);
    const { vrm, posing } = scene;
    const group = new Group().add(vrm.scene);
    const hand = (): Quaternion => vrm.humanoid.getNormalizedBoneNode('leftHand')!.getWorldQuaternion(new Quaternion());
    run(scene, 0.3);
    posing.reach('leftHand', new Vector3(0.4, 1.4, 0.3));
    run(scene, 0.6);
    posing.pin('leftHand', true, { frame: 'world', turned: true });
    posing.reach('leftHand', null);
    posing.pin('rightHand', true);
    run(scene, 0.3);
    const [pinned, turned, own] = [place(vrm, 'leftHand'), hand(), place(vrm, 'rightHand')];
    const saved = JSON.parse(JSON.stringify(posing.saved())) as SavedPose;
    expect(saved.pins.map(({ effector, frame, turn }) => [effector, frame, Boolean(turn)])).toEqual([['leftHand', 'world', true], ['rightHand', undefined, false]]);

    group.position.x += 0.1;
    group.rotateY(0.2);
    group.updateMatrixWorld(true);
    run(scene, 0.6);
    expect(place(vrm, 'leftHand').distanceTo(pinned)).toBeLessThan(0.01);
    expect(hand().angleTo(turned)).toBeLessThan(0.02);
    expect(place(vrm, 'rightHand').distanceTo(own)).toBeGreaterThan(0.05);

    // A program that borrows it turns it as well, and gives it back as it was.
    posing.reach('leftHand', new Vector3(0.4, 1.2, 0.3), { rotation: [0, 0, 0, 1] });
    run(scene, 0.5);
    posing.reach('leftHand', null);
    run(scene, 0.6);
    expect(place(vrm, 'leftHand').distanceTo(pinned)).toBeLessThan(0.01);
    expect(hand().angleTo(turned)).toBeLessThan(0.02);

    const other = await open(humanoidModel('1'));
    run(other, 0.1);
    expect(other.posing.assume(saved)).toBe(true);
    run(other, 1);
    expect(place(other.vrm, 'leftHand').distanceTo(pinned)).toBeLessThan(0.02);
    const far = new Group().add(other.vrm.scene);
    far.position.x = 8;
    far.updateMatrixWorld(true);
    expect(other.posing.takes(saved), 'the pin is out of her reach').toBe(false);
    const turn = [0, 0, 0, 1] as const;
    expect(other.posing.takes(movedPose(saved, { p: [0, 0, 0], q: turn }, { p: [8, 0, 0], q: turn }))).toBe(true);
  });

  it('fits a figure of another size', async () => {
    const { saved } = await posedFigure('1');
    const scene = await open(humanoidModel('1'));
    const half = (three: readonly [number, number, number]): [number, number, number] => [three[0] / 2, three[1] / 2, three[2] / 2];
    expect(scene.posing.assume({ ...saved, height: saved.height / 2, hips: half(saved.hips), pins: saved.pins.map(pin => ({ ...pin, at: half(pin.at) })) })).toBe(true);
    run(scene, 1);
    expect(new Vector3(...scene.posing.saved().hips).distanceTo(new Vector3(...saved.hips))).toBeLessThan(0.001);
  });
});
