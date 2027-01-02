import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Quaternion, Vector3 } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { Companion } from '../companion.js';
import { loadModel } from '../load-model.js';
import { companionModel, humanoidModel, motionFile } from '../model-fixture.js';
import { PERSON, Posing } from './posing.js';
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
/** Called after each of her own steps, also those that no picture shows, with where a joint is then. */
function atEachStep({ posing, vrm }: Scene, check: (at: (bone: VRMHumanBoneName) => Vector3) => void): void {
  const solve = posing.solve.bind(posing);
  vi.spyOn(posing, 'solve').mockImplementation((dt, walking) => {
    solve(dt, walking);
    vrm.scene.updateMatrixWorld(true);
    check(bone => vrm.humanoid.getNormalizedBoneNode(bone)!.getWorldPosition(new Vector3()));
  });
}
const wave = { id: 'w', provenance: 'chosen', expression: 'neutral', intensity: 1, holdMs: 2000, timestamp: '2026-01-01T00:00:00.000Z', gesture: 'wave' } as const;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('Posing', () => {
  it('lends a pinned hand to no program, and one that leads it already goes on until it lets go', async () => {
    const scene = await open(humanoidModel('1'), true);
    const { vrm, posing } = scene;
    run(scene, 0.5);
    posing.pin('rightHand', true);
    const pinned = place(vrm, 'rightHand');
    expect(posing.reach('rightHand', new Vector3(-0.35, 1.35, 0.4))).toBe(false);
    run(scene, 0.5, { each: () => { expect(place(vrm, 'rightHand').distanceTo(pinned)).toBeLessThan(0.005); } });
    expect(posing.held).toMatchObject([{ effector: 'rightHand', owner: null, pinned: true }]);

    posing.reach('leftHand', new Vector3(0.35, 1.3, 0.35));
    posing.pin('leftHand', true);
    expect(posing.reach('leftHand', new Vector3(0.35, 1.2, 0.35))).toBe(true);
    expect(posing.reach('leftHand', null)).toBe(true);
    expect(posing.reach('leftHand', new Vector3(0.35, 1.3, 0.35))).toBe(false);
  });

  it('pins a part where it got and not where it was asked to be', async () => {
    const scene = await open(humanoidModel('1'), true);
    const { vrm, posing } = scene;
    posing.reach('rightHand', new Vector3(-3, 1.5, 0), { owner: PERSON });
    run(scene, 1);
    const got = place(vrm, 'rightHand');
    posing.pin('rightHand', true, { frame: 'world' });
    // A file never has a pin in it that she misses.
    expect(new Vector3(...posing.saved().pins[0]!.at).distanceTo(got)).toBeLessThan(0.02);
    posing.reach('rightHand', null, { owner: PERSON });
    run(scene, 1);
    expect(new Vector3(...posing.parts.get('rightHand')!.target!.p).distanceTo(got)).toBeLessThan(0.01);
    expect(posing.held[0]!.missing).toBeLessThan(0.01);
  });

  it('says where a part got that misses its target, and how it is turned there', async () => {
    const scene = await open(humanoidModel('0'), true);
    const { vrm, posing } = scene;
    const rotation = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), 0.4).toArray();
    posing.reach('rightHand', new Vector3(-3, 1.5, 0), { rotation });
    run(scene, 1);
    const { actual, missing } = posing.held[0]!;
    expect(new Vector3(...actual.p).distanceTo(place(vrm, 'rightHand'))).toBeLessThan(1e-6);
    expect(new Vector3(...actual.p).distanceTo(new Vector3(-3, 1.5, 0))).toBeCloseTo(missing, 6);
    expect(new Quaternion(...actual.q).angleTo(new Quaternion(...rotation))).toBeLessThan(0.02);
  });

  it('takes a share of the turn apart from the place, and lets go by itself when its time is over', async () => {
    const scene = await open(humanoidModel('1'), true);
    const { vrm, posing } = scene;
    const target = new Vector3(-0.45, 1.3, 0.3);
    const turned = (): Quaternion => vrm.humanoid.getNormalizedBoneNode('rightHand')!.getWorldQuaternion(new Quaternion());
    const rotation = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), -0.9);
    const angle = async (turnWeight: number): Promise<number> => {
      posing.reach('rightHand', target, { rotation: rotation.toArray(), turnWeight });
      run(scene, 0.6);
      expect(place(vrm, 'rightHand').distanceTo(target)).toBeLessThan(0.02);
      return turned().angleTo(rotation);
    };
    const free = await angle(0);
    expect(await angle(0.5)).toBeLessThan(free * 0.6);
    expect(await angle(0.5)).toBeGreaterThan(free * 0.3);
    expect(await angle(1)).toBeLessThan(0.02);

    posing.reach('rightHand', target, { seconds: 0.5 });
    run(scene, 0.4);
    // Asking again begins anew.
    posing.reach('rightHand', target, { seconds: 0.5 });
    run(scene, 0.4);
    expect(posing.held).toHaveLength(1);
    run(scene, 0.15);
    expect(posing.held).toHaveLength(0);
    run(scene, 0.3);
    expect(posing.active).toBe(false);
  });

  it('takes no figure whose bones are mirrored or stretched, and one of any even size', async () => {
    const figureOf = async (change: (vrm: VRM) => void): Promise<Posing | null> => {
      const { vrm } = await loadModel(humanoidModel('1'), signal);
      change(vrm!);
      return Posing.of(vrm!, { floor: 0, knees: 0.5, hips: 0.9, shoulders: 1.4, eyes: 1.6, crown: 1.75, halfWidth: 0.3, x: 0, z: 0 } as Parameters<typeof Posing.of>[1]);
    };
    expect(await figureOf(() => undefined)).not.toBeNull();
    expect(await figureOf(({ scene }) => { scene.scale.setScalar(0.4); })).not.toBeNull();
    for (const scale of [[1, 1.2, 1], [-1, 1, 1], [1, 1, 0]] as const) {
      expect(await figureOf(({ humanoid }) => { humanoid.getRawBoneNode('leftLowerArm')!.scale.fromArray(scale); }), String(scale)).toBeNull();
    }
    expect(await figureOf(({ scene }) => { scene.scale.set(1, 1.1, 1); })).toBeNull();
  });

  it('stands on a higher sole without longer legs', async () => {
    const stand = async (sole: number): Promise<{ readonly ankle: number; readonly legs: readonly number[] }> => {
      const { vrm, companion } = await open(humanoidModel('1'));
      const figure = { ...(companion as unknown as { readonly figure: Parameters<typeof Posing.of>[1] }).figure };
      const posing = Posing.of(vrm!, { ...figure, floor: figure.floor - sole })!;
      posing.reach('leftFoot', new Vector3(0.15, -2, 0.2));
      posing.reach('hips', new Vector3(0, 0.7, 0));
      for (let step = 0; step < 60; step += 1) { posing.restore(); posing.begin(1 / 60); posing.solve(1 / 60); vrm.humanoid.update(); }
      const at = (bone: VRMHumanBoneName): Vector3 => place(vrm, bone);
      return { ankle: at('leftFoot').y - figure.floor + sole, legs: [at('leftUpperLeg').distanceTo(at('leftLowerLeg')), at('leftLowerLeg').distanceTo(at('leftFoot'))] };
    };
    const [flat, high] = [await stand(0), await stand(0.05)];
    expect(high.ankle - flat.ankle).toBeCloseTo(0.05, 3);
    high.legs.forEach((long, at) => { expect(long).toBeCloseTo(flat.legs[at]!, 6); });
  });

  it.each(VERSIONS)('keeps the head of a VRM %s where it is pinned while she looks here and there, and eases back when there is nothing to look at', async (version) => {
    const scene = await open(humanoidModel(version));
    const { vrm, posing, companion } = scene;
    const facing = (): Vector3 => new Vector3(0, 0, 1).applyQuaternion(vrm.humanoid.getNormalizedBoneNode('head')!.getWorldQuaternion(new Quaternion()));
    run(scene, 2);
    const ahead = facing();
    posing.pin('head', true);
    const pinned = place(vrm, 'head');
    for (const at of [new Vector3(2, 1.5, 1), new Vector3(-2, 1.2, 1), new Vector3(0.5, 2.6, 1)]) {
      companion.focus = at;
      run(scene, 1.5, { each: () => { expect(place(vrm, 'head').distanceTo(pinned)).toBeLessThan(0.005); } });
      expect(facing().angleTo(ahead)).toBeGreaterThan(0.15);
    }
    companion.focus = null;
    let last = facing();
    run(scene, 3, { each: () => {
      // No leap on the way back: at most 4 degrees from one picture to the next.
      expect(facing().angleTo(last)).toBeLessThan(0.07);
      last = facing();
      expect(place(vrm, 'head').distanceTo(pinned)).toBeLessThan(0.005);
    } });
    expect(facing().angleTo(ahead)).toBeLessThan(0.15);
    // Pinned with its turn it does not follow at all; only her eyes do.
    posing.pin('head', true, { turned: true });
    const turned = facing();
    companion.focus = new Vector3(2, 1.5, 1);
    run(scene, 1.5, { each: () => { expect(facing().angleTo(turned)).toBeLessThan(0.03); } });
  });

  it.each(VERSIONS.flatMap(version => RATES.map(rate => [version, rate] as const)))('brings a hand of a VRM %s to a target at %i Hz while both feet stand', async (version, rate) => {
    const scene = await open(humanoidModel(version), true);
    const { vrm, posing, companion } = scene;
    run(scene, 0.5, { rate });
    let [steps, holding] = [0, null as Vector3 | null];
    let stood: readonly Vector3[] = [];
    atEachStep(scene, (at) => {
      steps += 1;
      FEET.forEach((foot, side) => { if (stood[side]) expect(at(foot).distanceTo(stood[side])).toBeLessThan(0.01); });
      if (holding) expect(at('rightHand').distanceTo(holding)).toBeLessThan(0.02);
    });
    for (const [x, y, z] of [[-0.35, 1.35, 0.4], [-0.55, 1.1, 0.1], [-0.1, 0.8, 0.5]] as const) {
      const feet = FEET.map(foot => place(vrm, foot));
      stood = feet;
      const target = new Vector3(x, y, z);
      expect(posing.reach('rightHand', target)).toBe(true);
      run(scene, 0.5, { rate, each: () => {
        FEET.forEach((foot, at) => { expect(place(vrm, foot).distanceTo(feet[at]!)).toBeLessThan(0.01); });
      } });
      // The motion below goes on, and she still holds on to it. One picture takes far too long: 15 steps, of which she makes up for six.
      holding = target;
      steps = 0;
      companion.advance(0.25, WATCHING, false);
      expect(steps).toBe(6);
      run(scene, 0.3, { rate, each: () => {
        expect(place(vrm, 'rightHand').distanceTo(target), `${x} ${y} ${z}`).toBeLessThan(0.02);
        FEET.forEach((foot, at) => { expect(place(vrm, foot).distanceTo(feet[at]!)).toBeLessThan(0.01); });
      } });
      expect(posing.held).toMatchObject([{ effector: 'rightHand', owner: 'program', pinned: false }]);
      expect(posing.held[0]!.missing).toBeLessThan(0.02);
      holding = null;
      stood = [];
      posing.reach('rightHand', null);
      run(scene, 0.4, { rate });
    }
  });

  it.each(VERSIONS.flatMap(version => RATES.map(rate => [version, rate] as const)))('pulls a VRM %s by both hands at once further than she can go at %i Hz, and says what is missing', async (version, rate) => {
    const scene = await open(humanoidModel(version), true);
    const { vrm, posing } = scene;
    run(scene, 0.3, { rate });
    const arm = (side: 'left' | 'right', at: (bone: VRMHumanBoneName) => Vector3): number => at(`${side}UpperArm`).distanceTo(at(`${side}LowerArm`)) + at(`${side}LowerArm`).distanceTo(at(`${side}Hand`));
    const joints = names(vrm).map(name => vrm.humanoid.getNormalizedBoneNode(name)!);
    let last = joints.map(({ quaternion }) => quaternion.clone());
    atEachStep(scene, (at) => {
      for (const side of ['left', 'right'] as const) expect(arm(side, at)).toBeCloseTo(0.55, 5);
      joints.forEach(({ quaternion }, joint) => { expect(quaternion.angleTo(last[joint]!) * 180 / Math.PI).toBeLessThan(25); });
      last = joints.map(({ quaternion }) => quaternion.clone());
    });
    const shown = (): void => { for (const side of ['left', 'right'] as const) expect(arm(side, bone => place(vrm, bone))).toBeCloseTo(0.55, 5); };
    posing.reach('leftHand', new Vector3(0.4, 1.3, 0.35));
    posing.reach('rightHand', new Vector3(-3, 1.5, 0));
    run(scene, 0.5, { rate, each: shown });
    scene.companion.advance(0.25, WATCHING, false);
    run(scene, 0.5, { rate, each: shown });
    const [left, right] = posing.held;
    // The one that could be reached alone gives way a little, as it would if two people pulled.
    expect(left!.missing).toBeLessThan(0.1);
    expect(right!.missing).toBeGreaterThan(1);
    expect(place(vrm, 'rightHand').x).toBeLessThan(-0.75);
  });

  it.each(RATES)('goes back into a gesture that began while she was held at %i Hz, and leaves nothing behind but a pin', async (rate) => {
    const [touched, alone] = [await open(companionModel(), true), await open(companionModel(), true)];
    for (const scene of [touched, alone]) run(scene, 0.4, { rate });
    touched.posing.reach('rightHand', new Vector3(-0.3, 1.2, 0.45));
    touched.posing.reach('head', new Vector3(0.1, 1.55, 0.15));
    for (const scene of [touched, alone]) { run(scene, 0.4, { rate }); scene.companion.act(wave); run(scene, 0.5, { rate }); }
    expect(place(touched.vrm, 'rightHand').distanceTo(place(alone.vrm, 'rightHand'))).toBeGreaterThan(0.1);
    touched.posing.reach('rightHand', null);
    touched.posing.reach('head', null);
    let last = place(touched.vrm, 'rightHand');
    run(touched, 0.25, { rate, each: () => {
      const now = place(touched.vrm, 'rightHand');
      expect(now.distanceTo(last)).toBeLessThan(0.15 * 60 / Math.min(rate, 60));
      last = now;
    } });
    run(alone, 0.25, { rate });
    for (const scene of [touched, alone]) scene.companion.advance(0.25, WATCHING, false);
    expect(touched.posing.active).toBe(false);
    // Her gaze saw her head elsewhere for a while; that heals by itself.
    for (const scene of [touched, alone]) run(scene, 6, { rate });
    const free = turns(alone.vrm);
    turns(touched.vrm).forEach((turn, at) => { expect(turn.angleTo(free[at]!), names(alone.vrm)[at]).toBeLessThan(0.002); });
    expect(place(touched.vrm, 'hips').distanceTo(place(alone.vrm, 'hips'))).toBeLessThan(1e-6);
    // A pin stays through all of it.
    touched.posing.pin('leftHand', true);
    const pinned = place(touched.vrm, 'leftHand');
    touched.posing.reach('rightHand', new Vector3(-0.3, 1.2, 0.45));
    run(touched, 0.3, { rate });
    touched.companion.act({ ...wave, id: 'again' });
    touched.posing.reach('rightHand', null);
    run(touched, 1, { rate, each: () => { expect(place(touched.vrm, 'leftHand').distanceTo(pinned)).toBeLessThan(0.02); } });
    expect(touched.posing.held).toMatchObject([{ effector: 'leftHand', pinned: true }]);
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

  it('is given up without what is pinned in it', async () => {
    const { scene, saved } = await posedFigure('1');
    const arm = (): Quaternion => scene.vrm.humanoid.getNormalizedBoneNode('rightUpperArm')!.quaternion;
    const free = arm().clone();
    expect(scene.posing.assume({ ...saved, bones: { ...saved.bones, rightUpperArm: [0, 0, Math.sin(0.5), Math.cos(0.5)] } })).toBe(true);
    run(scene, 1);
    expect(arm().angleTo(free)).toBeGreaterThan(0.5);
    const hand = place(scene.vrm, 'leftHand');
    expect(scene.posing.assume(null, true)).toBe(true);
    run(scene, 1.5);
    expect(scene.posing.held.map(({ effector, pinned }) => [effector, pinned]).sort()).toEqual([['hips', true], ['leftHand', true], ['rightFoot', true]]);
    expect(place(scene.vrm, 'leftHand').distanceTo(hand)).toBeLessThan(0.03);
    expect(arm().angleTo(free)).toBeLessThan(0.25);
    for (const part of ['hips', 'leftHand', 'rightFoot'] as const) scene.posing.pin(part, false);
    run(scene, 0.8);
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
      undefined, 'pose', {}, { ...saved, schema: 'psfn.pose/2' }, { ...saved, mood: 'glad' }, { ...saved, pins: [{ effector: 'leftHand', at: [0, 1, 0], force: 1 }] }, { ...saved, height: 0 }, { ...saved, height: 5e-324, hips: [0, 0, 0], bones: {}, pins: [] }, { ...saved, hips: [0, Infinity, 0] }, { ...saved, hips: [0, 0] },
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

    // The person who takes it along turns it as well, and gives it back as it was.
    posing.reach('leftHand', new Vector3(0.4, 1.2, 0.3), { owner: PERSON, rotation: [0, 0, 0, 1] });
    run(scene, 0.5);
    expect(place(vrm, 'leftHand').distanceTo(pinned)).toBeGreaterThan(0.1);
    posing.reach('leftHand', null, { owner: PERSON });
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

  it('says for which figure it was made, and leaves a held pose untouched when another one is refused', async () => {
    const { scene, saved } = await posedFigure('1');
    const { posing, vrm } = scene;
    const old: Record<string, unknown> = { ...saved };
    delete old.rig;
    expect(posing.fit(saved)).toEqual({ fit: 'same' });
    expect(posing.fit(old)).toEqual({ fit: 'fits' });
    expect(posing.fit({ ...saved, rig: saved.rig!.replace(/\d+$/u, long => String(Number(long) + 9)) })).toEqual({ fit: 'fits' });
    expect(posing.fit({ ...saved, rig: 7 })).toEqual({ fit: 'refused', reason: 'broken' });
    const far = { ...saved, pins: [{ effector: 'leftHand', at: [3, 1, 0] }] };
    expect(posing.fit(far)).toEqual({ fit: 'refused', reason: 'outOfReach' });
    // The same kind of figure faces the other way in an older file.
    const { posing: other } = await open(humanoidModel('0'));
    expect(other.fit(saved)).toEqual({ fit: 'same' });

    expect(posing.assume(saved)).toBe(true);
    run(scene, 1);
    const [before, bones, pins] = [JSON.stringify(posing.saved()), turns(vrm), JSON.stringify(posing.held.map(({ effector, pinned, frame }) => [effector, pinned, frame]))];
    for (const wrong of [far, { ...saved, height: 0 }]) expect(posing.assume(wrong)).toBe(false);
    expect(JSON.stringify(posing.saved())).toBe(before);
    expect(JSON.stringify(posing.held.map(({ effector, pinned, frame }) => [effector, pinned, frame]))).toBe(pins);
    scene.companion.advance(0, WATCHING, false);
    turns(vrm).forEach((turn, at) => { expect(turn.angleTo(bones[at]!)).toBeLessThan(1e-3); });
  });

  it('keeps a pinned foot at the ankle, which is the joint and not the sole', async () => {
    const { scene: { vrm }, saved } = await posedFigure('1');
    const { at } = saved.pins.find(({ effector }) => effector === 'rightFoot')!;
    expect(new Vector3(...at).distanceTo(place(vrm, 'rightFoot'))).toBeLessThan(0.002);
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
