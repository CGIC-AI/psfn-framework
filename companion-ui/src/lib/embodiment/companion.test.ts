import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Mesh, Quaternion, Ray, Vector3 } from 'three';
import type { VRM, VRMHumanBoneName, VRMSpringBoneJoint } from '@pixiv/three-vrm';
import type { EmbodimentActionPayload } from './protocol.js';
import { seeded } from './chance.js';
import { Companion, measure } from './companion.js';
import { loadModel } from './load-model.js';
import { SAMPLE, Workshop } from './objects/figure-fixture.js';
import { touchReaction } from '../touch-reactions.js';
import { companionModel, humanoidModel, motionFile, triangleModel } from './model-fixture.js';
import { Lap, Legs, Room, Travel } from './world/index.js';
import { STUDIO } from './world/studio.js';

const signal = new AbortController().signal;
const STEP = 1 / 60;
const WATCHING = new Vector3(0, 1.75, 1.6);

async function open(data = companionModel()): Promise<{ vrm: VRM; companion: Companion }> {
  const model = await loadModel(data, signal);
  const vrm = model.vrm!;
  return { vrm, companion: await Companion.from(model, vrm) };
}
/** Time goes by without a picture of her. */
const pause = (seconds: number): void => { vi.advanceTimersByTime(seconds * 1000); };
function run(companion: Companion, seconds: number, { eye = WATCHING, still = false } = {}): void {
  for (let time = 0; time < seconds - STEP / 2; time += STEP) companion.advance(STEP, eye, still);
}
const place = (vrm: VRM, bone: VRMHumanBoneName): Vector3 => vrm.humanoid.getRawBoneNode(bone)!.getWorldPosition(new Vector3());
/** Where a bone faces in the world. */
const facing = (vrm: VRM, bone: VRMHumanBoneName): Vector3 =>
  new Vector3(0, 0, 1).applyQuaternion(vrm.humanoid.getRawBoneNode(bone)!.getWorldQuaternion(new Quaternion()));
/** Files do not always have turns of length one, and then the angle between two equal ones is not zero. */
const apart = (one: Quaternion, other: Quaternion): number => Math.max(...one.toArray().map((value, at) => Math.abs(value - other.toArray()[at]!)));
const action = (fields: Partial<EmbodimentActionPayload>): EmbodimentActionPayload => ({
  id: 'a', provenance: 'chosen', expression: 'neutral', intensity: 1, holdMs: 1000, timestamp: '2026-01-01T00:00:00.000Z', ...fields,
});

// The computer's clock stands still unless a test moves it, so that a slow machine changes nothing.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('Companion', () => {
  it('uses her own resting stance for portraits and offers one-off actions as stills', async () => {
    const { companion } = await open();
    await companion.learn([
      { id: 'rest', kind: 'idle', loop: true, data: motionFile() },
      { id: 'touch-hair', kind: 'idle', loop: false, data: motionFile({ lift: 1.2 }) },
    ], signal);
    const { poses } = companion;
    poses.choose('portrait');
    expect(poses.layer?.motion.id).toBe('rest');
    expect(poses.choices.map(item => item.label)).toEqual(['Natural', 'Portrait', 'Head tilt', 'Hands up', 'Touch hair']);
    poses.choose('motion:touch-hair', 1);
    expect(poses.layer?.time).toBeLessThan(1);
    expect(poses.layer?.time).toBeGreaterThan(0.99);
    poses.choose('absent');
    expect(poses.selected).toBe('motion:touch-hair');
  });

  it.each(['0', '1'] as const)('holds a portrait pose on a bare VRM %s without stopping speech', async version => {
    const { vrm, companion } = await open(humanoidModel(version));
    const hands = () => (['left', 'right'] as const).map(side => place(vrm, `${side}Hand`));
    run(companion, 0.2);
    const before = hands();
    companion.poses.choose('cheer');
    companion.setTurn('talking');
    companion.mouth.hear(() => 0.7);
    run(companion, 0.5);
    const raised = hands();
    raised.forEach((hand, i) => expect(hand.y).toBeGreaterThan(before[i]!.y + 0.6));
    expect(companion.mouth.open).toBeGreaterThan(0);
    run(companion, 1);
    hands().forEach((hand, i) => expect(hand.distanceTo(raised[i]!)).toBeLessThan(1e-5));
    companion.poses.choose('');
    run(companion, 0.1);
    hands().forEach((hand, i) => expect(hand.distanceTo(before[i]!)).toBeLessThan(0.04));
  });

  it('holds a chosen frame of a loaded gesture, including in reduced motion, and resumes the conversation', async () => {
    const { companion, vrm } = await open();
    await companion.learn([{ id: 'gesture-wave', kind: 'gesture', gesture: 'wave', loop: false,
      data: motionFile({ seconds: 2, lift: 1.4 }) }], signal);
    const wave = companion.poses.choices.find(choice => choice.label === 'Wave')!;
    companion.poses.choose(wave.id);
    run(companion, 0.2, { still: true });
    const lifted = place(vrm, 'rightHand');
    expect(companion.liftedHands()).toHaveLength(1);
    companion.act(action({ expression: 'joy', holdMs: 1000 }));
    run(companion, 3);
    expect(place(vrm, 'rightHand').distanceTo(lifted)).toBeLessThan(1e-5);
    companion.poses.choose(wave.id, 0.2);
    run(companion, 0.1, { still: true });
    expect(place(vrm, 'rightHand').distanceTo(lifted)).toBeGreaterThan(0.1);
    companion.poses.choose('');
    run(companion, 0.1);
    expect(companion.liftedHands()).toBeNull();
  });

  it.each(['0', '1'] as const)('stands with her arms down when a VRM %s comes without motions', async (version) => {
    const { vrm, companion } = await open(humanoidModel(version));
    run(companion, 0.1);
    for (const side of ['left', 'right'] as const) {
      expect(place(vrm, `${side}Hand`).y).toBeLessThan(place(vrm, `${side}UpperArm`).y - 0.4);
      expect(place(vrm, `${side}Hand`).z).toBeGreaterThan(place(vrm, `${side}UpperArm`).z);
    }
  });

  it.each(['0', '1'] as const)('plants alternating feet on a VRM %s and restores the standing pose', async (version) => {
    const { vrm, companion } = await open(humanoidModel(version));
    run(companion, 0.1);
    const bones = ['hips', 'leftFoot', 'rightFoot'] as const;
    const rest = bones.map(bone => place(vrm, bone));
    const length = 0.4;
    for (const [step, support, swing] of [[0, 'leftFoot', 'rightFoot'], [1, 'rightFoot', 'leftFoot']] as const) {
      for (const phase of [0, 0.25, 0.5, 0.75, 1]) {
        companion.advance(STEP, WATCHING, false, { steps: step + phase, length, weight: 1 });
        const foot = place(vrm, support);
        // The body moves forward while the planted foot stays on the same spot in the room.
        expect(foot.z + phase * length).toBeCloseTo(length / 2, 5);
        expect(foot.y).toBeCloseTo(rest[1]!.y, 5);
        expect(facing(vrm, support).y).toBeCloseTo(0, 5);
        if (phase === 0.5) expect(place(vrm, swing).y).toBeGreaterThan(foot.y + 0.04);
      }
    }
    run(companion, 0.1);
    bones.forEach((bone, i) => expect(place(vrm, bone).distanceTo(rest[i]!)).toBeLessThan(1e-6));
  });

  it('keeps talking, waving and responding to touch during a walk', async () => {
    const { vrm, companion } = await open();
    await companion.learn([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: motionFile({ seconds: 2, lift: 1.4 }) }], signal);
    companion.setTurn('talking');
    companion.mouth.hear(() => 0.8);
    companion.act(action({ gesture: 'wave', expression: 'joy', holdMs: 2000 }));
    for (let frame = 1; frame <= 60; frame += 1) {
      companion.advance(STEP, WATCHING, false, { steps: frame / 24, length: 0.4, weight: 1 });
    }
    expect(place(vrm, 'rightFoot').y).toBeGreaterThan(place(vrm, 'leftFoot').y + 0.04);
    expect(companion.liftedHands()).toHaveLength(1);
    expect(vrm.expressionManager!.getValue('joy')).toBeGreaterThan(0.5);
    expect(vrm.expressionManager!.getValue('aa')).toBeGreaterThan(0.1);
    const head = place(vrm, 'head');
    expect(companion.touched(new Ray(WATCHING, head.sub(WATCHING).normalize()))).toBe('lips');
  });

  it('meets the eyes of the person watching, wherever they stand', async () => {
    const { vrm, companion } = await open();
    companion.act(action({ gaze: 'partner', holdMs: 30_000 }));
    for (const eye of [new Vector3(0, 1.75, 1.2), new Vector3(0.6, 1.9, 1.2), new Vector3(-0.5, 1.5, 1.5)]) {
      const angles: number[] = [];
      run(companion, 1.5, { eye });
      for (let step = 0; step < 120; step += 1) {
        companion.advance(STEP, eye, false);
        angles.push(facing(vrm, 'leftEye').angleTo(eye.clone().sub(place(vrm, 'leftEye'))) * 180 / Math.PI);
      }
      angles.sort((a, b) => a - b);
      expect(angles[60]).toBeLessThan(2.5);
      // Both eyes meet on one point instead of staring past it in parallel.
      expect(facing(vrm, 'leftEye').x).toBeLessThan(facing(vrm, 'rightEye').x - 0.02);
    }
  });

  it('turns the head only part of the way and never lets the turn add up', async () => {
    const { vrm, companion } = await open();
    companion.act(action({ gaze: 'partner', holdMs: 30_000 }));
    run(companion, 20, { eye: new Vector3(1.2, 1.78, 1.6) });
    const yaw = Math.atan2(facing(vrm, 'head').x, facing(vrm, 'head').z) * 180 / Math.PI;
    expect(yaw).toBeGreaterThan(8);
    expect(yaw).toBeLessThan(20);
  });

  it('plays a motion that arrives while she is on screen, and returns to rest after a gesture', async () => {
    const { vrm, companion } = await open();
    run(companion, 0.5);
    const lowered = place(vrm, 'rightHand').y;
    await companion.learn([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: motionFile({ seconds: 2, lift: 1.4 }) }], signal);
    companion.act(action({ gesture: 'wave' }));
    expect(companion.liftedHands()).toEqual([]);
    run(companion, 0.4);
    // Half way up the arm only passes by.
    expect(place(vrm, 'rightHand').y).toBeGreaterThan(place(vrm, 'rightLowerArm').y);
    expect(companion.liftedHands()).toEqual([]);
    run(companion, 0.6);
    expect(place(vrm, 'rightHand').y).toBeGreaterThan(lowered + 0.6);
    // The camera has to see how far she reaches, fingers included.
    expect(companion.liftedHands()).toHaveLength(1);
    expect(companion.liftedHands()![0]!.y).toBeGreaterThan(place(vrm, 'rightHand').y);
    run(companion, 2);
    expect(place(vrm, 'rightHand').y).toBeCloseTo(lowered, 1);
    expect(companion.liftedHands()).toBeNull();
  });

  it('does not ask for room while she only talks with her hands', async () => {
    const { vrm, companion } = await open();
    await companion.learn([{ id: 'talk', kind: 'talking', loop: true, data: motionFile({ seconds: 2, lift: 1.4 }) }], signal);
    companion.setTurn('talking');
    run(companion, 1);
    expect(place(vrm, 'rightHand').y).toBeGreaterThan(place(vrm, 'rightLowerArm').y);
    expect(companion.liftedHands()).toBeNull();
  });

  it.each([
    ['stands on her own feet in a motion made on longer legs, and can still leave the ground', { rise: 0.08, hop: 0.2 }, [0, 0.2]],
    ['comes up when the other legs were shorter', { rise: -0.05 }, [0, 0]],
    ['is left where she is by a motion in which she does not stand', { rise: 0.4 }, [0.4, 0.4]],
  ])('%s', async (_, made, [lowest = 0, highest = 0]) => {
    const { vrm, companion } = await open();
    const standing = place(vrm, 'leftFoot').y;
    await companion.learn([{ id: 'idle', kind: 'idle', loop: true, data: motionFile({ seconds: 1, ...made }) }], signal);
    run(companion, 1);
    const heights: number[] = [];
    for (let step = 0; step < 60; step += 1) {
      companion.advance(STEP, WATCHING, false);
      heights.push(place(vrm, 'leftFoot').y - standing);
    }
    expect(Math.min(...heights)).toBeCloseTo(lowest, 2);
    expect(Math.max(...heights)).toBeCloseTo(highest, 2);
  });

  it('swings the same way however slowly the frames come', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const tips: Vector3[] = [];
    for (const steps of [1, 2, 6]) {
      const { vrm, companion } = await open();
      companion.act(action({ expression: 'joy', holdMs: 3000 }));
      for (let done = 0; done < 48; done += steps) companion.advance(steps * STEP, WATCHING, false);
      tips.push(vrm.scene.getObjectByName('tail-tip')!.getWorldPosition(new Vector3()));
    }
    vi.restoreAllMocks();
    expect(tips[1]!.distanceTo(tips[0]!)).toBeLessThan(1e-6);
    expect(tips[2]!.distanceTo(tips[0]!)).toBeLessThan(1e-6);
  });

  it('lives the same life on every screen, and shows each picture at its own moment', async () => {
    const live = async (rates: readonly number[]): Promise<{ shown: number[]; end: Quaternion[] }> => {
      let chance = 7;
      const model = await loadModel(companionModel(), signal);
      const vrm = model.vrm!;
      const companion = await Companion.from(model, vrm, { random: () => (chance = (chance * 16807) % 2147483647) / 2147483647 });
      await companion.learn([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: motionFile({ seconds: 1, lift: 1.4 }) }], signal);
      companion.act(action({ gesture: 'wave', expression: 'joy', holdMs: 3000 }));
      const shown: number[] = [];
      for (const rate of rates) for (let frame = 0; frame < rate; frame += 1) {
        companion.advance(1 / rate, WATCHING, false);
        shown.push(place(vrm, 'leftHand').y);
      }
      const end: Quaternion[] = [];
      vrm.scene.traverse((object) => { end.push(object.quaternion.clone()); });
      return { shown, end };
    };
    const usual = await live([60, 60, 60]);
    for (const rates of [[30, 30, 30], [72, 72, 72], [90, 90, 90], [144, 144, 144], [60, 144, 30]]) {
      const { shown, end } = await live(rates);
      end.forEach((turn, at) => { expect(apart(turn, usual.end[at]!), `part ${at} at ${rates}`).toBeLessThan(1e-4); });
      if (rates[0] !== 144) continue;
      // Between two steps no picture shows the same as the one before it, and none jumps.
      const moves = shown.slice(20, 80).map((height, at) => Math.abs(height - shown[19 + at]!));
      const most = Math.max(...usual.shown.slice(8, 34).map((height, at) => Math.abs(height - usual.shown[7 + at]!)));
      expect(Math.min(...moves)).toBeGreaterThan(0);
      expect(Math.max(...moves)).toBeLessThan(most * 0.6);
    }
  });

  it.each([30, 60, 72, 90, 144])('takes 600 steps in ten seconds at %i Hz, also while she keeps still', async (rate) => {
    for (const still of [false, true]) {
      const { companion } = await open();
      for (let frame = 0; frame < rate * 10; frame += 1) companion.advance(1 / rate, WATCHING, still);
      expect([companion.steps, companion.dropped], `still ${still}`).toEqual([600, 0]);
    }
  });

  it('leaves out and counts what a picture comes too late for, and loses neither the rest nor the time', async () => {
    const { companion } = await open();
    await companion.learn([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: motionFile({ seconds: 1, lift: 1.4 }) }], signal);
    companion.advance(STEP, WATCHING, false);
    companion.act(action({ gesture: 'wave' }));
    // 15 steps and a half.
    companion.advance(15.5 * STEP, WATCHING, false);
    expect([companion.steps, companion.dropped]).toEqual([7, 9]);
    companion.advance(0.5 * STEP, WATCHING, false);
    expect([companion.steps, companion.dropped]).toEqual([8, 9]);
    expect(companion.gesture).toBe('playing');
    // Longer than all of it lasts.
    companion.advance(3600, WATCHING, false);
    expect(companion.steps).toBe(14);
    expect(companion.dropped).toBeGreaterThan(215_000);
    // She only has to come back from it.
    run(companion, 2);
    expect(companion.gesture).toBe('over');
  });

  it('comes back from an hour that nobody drew with one step at most, and without what was asked for before', async () => {
    const { companion } = await open();
    await companion.learn([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: motionFile({ seconds: 2, lift: 1.4 }) }], signal);
    companion.act(action({ gesture: 'wave' }));
    run(companion, 0.5);
    const { steps } = companion;
    pause(3600);
    companion.advance(0, WATCHING, false);
    expect(companion.steps - steps).toBeLessThanOrEqual(1);
    expect(companion.gesture).toBe('over');
  });

  it('lets things fall as fast on every screen for somebody who wants no motion', async () => {
    const falls: number[] = [];
    for (const rate of [30, 60, 144]) {
      const shop = await Workshop.open(name => readFileSync(resolve(import.meta.dirname, 'objects', SAMPLE, name)));
      shop.objects.pickUp('left', 'cupGrip');
      shop.run(3);
      const height = (): number => shop.objects.poses.get('cup')!.place.y;
      const from = height();
      shop.objects.drop('left');
      let time = 0;
      for (; time < 2 && from - height() < 0.05; time += 1 / rate) shop.companion.advance(1 / rate, WATCHING, true);
      falls.push(time);
    }
    const [slow, usual, fast] = falls;
    expect(usual).toBeGreaterThan(0.05);
    expect(Math.abs(fast! - usual!)).toBeLessThan(0.02);
    expect(Math.abs(slow! - usual!)).toBeLessThan(0.04);
  });

  it('begins the same life again from the same seed, and another one from another', async () => {
    const live = async (seed: number): Promise<(() => Quaternion[])> => {
      const model = await loadModel(companionModel(), signal);
      let random = seeded(seed);
      const companion = await Companion.from(model, model.vrm!, { random: () => random() });
      await companion.learn([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: motionFile({ seconds: 1, lift: 1.4 }) }], signal);
      let lived = false;
      return () => {
        if (lived) { random = seeded(seed); companion.reset(); }
        lived = true;
        companion.act(action({ gesture: 'wave', expression: 'joy', holdMs: 3000 }));
        // It ends in the middle of things.
        run(companion, 5);
        companion.posing?.pin('leftHand', true);
        companion.poses.choose('cheer');
        const turns: Quaternion[] = [];
        model.vrm!.scene.traverse((object) => { turns.push(object.quaternion.clone()); });
        expect(companion.steps).toBe(300);
        run(companion, 0.5);
        return turns;
      };
    };
    const [one, other] = [await live(5), await live(6)];
    const first = one();
    const farthest = (turns: readonly Quaternion[]): number => Math.max(...turns.map((turn, at) => apart(turn, first[at]!)));
    expect(farthest(one())).toBeLessThan(1e-6);
    expect(farthest(one())).toBeLessThan(1e-6);
    expect(farthest((await live(5))())).toBeLessThan(1e-6);
    expect(farthest(other())).toBeGreaterThan(1e-3);
  });

  it('fits a motion to her once and never reads its file again, however often she makes it', async () => {
    const { vrm, companion } = await open();
    const data = motionFile({ seconds: 1, lift: 1.4 });
    await companion.learn([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data }], signal);
    new Uint8Array(data).fill(0);
    const heights = ['first', 'second'].map((id) => {
      companion.act(action({ id, gesture: 'wave' }));
      run(companion, 0.5);
      const height = place(vrm, 'rightHand').y;
      run(companion, 3);
      return height - place(vrm, 'rightHand').y;
    });
    expect(Math.min(...heights)).toBeGreaterThan(0.2);
  });

  it('keeps pinned feet where they are in the pictures between two steps, however fast her hips are led', async () => {
    const { vrm, companion } = await open(humanoidModel('1'));
    run(companion, 0.5);
    const feet = ['leftFoot', 'rightFoot'] as const;
    for (const foot of feet) companion.posing!.pin(foot, true);
    const at = (): Vector3[] => { vrm.scene.updateMatrixWorld(); return feet.map(foot => place(vrm, foot)); };
    const planted = at();
    const hips = place(vrm, 'hips');
    const off = (): number => Math.max(...at().map((foot, side) => foot.distanceTo(planted[side]!)));
    let [inSteps, inPictures, moved] = [0, 0, 0];
    companion.stepped = () => { inSteps = Math.max(inSteps, off()); };
    for (let frame = 0; frame < 144 * 2; frame += 1) {
      const turn = frame / 144 * Math.PI * 2;
      companion.reach('hips', hips.clone().add(new Vector3(Math.sin(turn) * 0.12, -0.12 + Math.cos(turn) * 0.08, 0)), { owner: 'person' });
      companion.advance(1 / 144, WATCHING, false);
      inPictures = Math.max(inPictures, off());
      moved = Math.max(moved, place(vrm, 'hips').distanceTo(hips));
    }
    expect(moved).toBeGreaterThan(0.1);
    expect(inSteps).toBeLessThan(0.01);
    expect(inPictures - inSteps).toBeLessThan(0.001);
  });

  it('keeps a led hand on its mark and both feet on theirs in every single step, also in those of a picture that took 250 ms', async () => {
    const { vrm, companion } = await open(humanoidModel('1'));
    run(companion, 0.5);
    const at = (bone: VRMHumanBoneName): Vector3 => { vrm.scene.updateMatrixWorld(); return place(vrm, bone); };
    const feet = (['leftFoot', 'rightFoot'] as const).map(foot => [foot, at(foot)] as const);
    const target = new Vector3(-0.35, 1.35, 0.4);
    companion.reach('rightHand', target, { owner: 'program' });
    let steps = 0;
    let arrived = false;
    companion.stepped = () => {
      steps += 1;
      for (const [foot, planted] of feet) expect(at(foot).distanceTo(planted)).toBeLessThan(0.01);
      if (arrived) expect(at('rightHand').distanceTo(target)).toBeLessThan(0.02);
    };
    run(companion, 0.5);
    arrived = true;
    companion.advance(0.25, WATCHING, false);
    expect(steps).toBe(36);
    expect(companion.dropped).toBe(9);
    run(companion, 0.3);
    expect(steps).toBe(54);
  });

  it('lets two runs of the same gesture blend into each other', async () => {
    const { vrm, companion } = await open();
    await companion.learn([{ id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: motionFile({ seconds: 2, lift: 1.4 }) }], signal);
    companion.act(action({ gesture: 'wave' }));
    run(companion, 1);
    let before = place(vrm, 'rightHand');
    companion.act(action({ id: 'b', gesture: 'wave' }));
    let largest = 0;
    for (let step = 0; step < 40; step += 1) {
      companion.advance(STEP, WATCHING, false);
      const now = place(vrm, 'rightHand');
      largest = Math.max(largest, now.distanceTo(before));
      before = now;
    }
    expect(largest).toBeLessThan(0.08);
  });

  it('nods with the head alone while the eyes stay on their mark', async () => {
    const { vrm, companion } = await open();
    companion.act(action({ gesture: 'nod', gaze: 'partner', holdMs: 3000 }));
    let lowest = 0;
    let stray = 0;
    run(companion, 0.1);
    for (let step = 0; step < 60; step += 1) {
      companion.advance(STEP, WATCHING, false);
      lowest = Math.min(lowest, facing(vrm, 'head').y);
      stray = Math.max(stray, facing(vrm, 'leftEye').angleTo(WATCHING.clone().sub(place(vrm, 'leftEye'))));
    }
    expect(lowest).toBeLessThan(-0.12);
    expect(stray).toBeLessThan(0.12);
  });

  it('lets hair slide over her surface alone while she rises from a mood, and only then', async () => {
    const model = await loadModel(companionModel(), signal);
    const joints = (): VRMSpringBoneJoint[] => [...model.vrm!.springBoneManager!.joints];
    const shoulder = { colliders: [] };
    for (const joint of joints()) joint.colliderGroups = [shoulder];
    const companion = await Companion.from(model, model.vrm!);
    const all = joints().map(joint => joint.colliderGroups.length);
    await companion.learn([{ id: 'sorrow', kind: 'mood', expression: 'grief', loop: false, data: motionFile({ seconds: 1 }) }], signal);
    companion.act(action({ expression: 'grief', pose: 'mood' }));

    run(companion, 0.6);
    expect(joints().every(joint => joint.colliderGroups.includes(shoulder))).toBe(true);
    run(companion, 0.5);
    expect(joints().map(joint => joint.colliderGroups.length)).toEqual(all.map(count => count - 1));
    expect(joints().some(joint => joint.colliderGroups.includes(shoulder))).toBe(false);
    run(companion, 0.5);
    expect(joints().every(joint => joint.colliderGroups.includes(shoulder))).toBe(true);
  });

  it.each([true, false])('puts her somewhere else without her tail swinging there from the old place: %s', async (forgets) => {
    const { vrm, companion } = await open();
    const room = { room: new Room(STUDIO), Lap, Legs, Travel };
    const hips = vrm.humanoid.getRawBoneNode('hips')!;
    const tail = (): Vector3 => hips.worldToLocal(vrm.scene.getObjectByName('tail-tip')!.getWorldPosition(new Vector3()));
    expect(companion.enter(room, { x: 0, z: -0.9, yaw: 0 })).toBe(true);
    run(companion, 2);
    const before = tail();
    if (!forgets) vi.spyOn(vrm.springBoneManager!, 'reset').mockImplementation(() => undefined);
    companion.enter(room, { x: 1, z: 0.6, yaw: 2 });
    let most = 0;
    for (let count = 0; count < 30; count += 1) {
      companion.advance(STEP, WATCHING, false);
      most = Math.max(most, tail().distanceTo(before));
    }
    expect(hips.getWorldPosition(new Vector3()).x).toBeGreaterThan(0.8);
    if (forgets) expect(most).toBeLessThan(0.05);
    else expect(most).toBeGreaterThan(0.2);
  });

  it.each([['a page in the background', 0], ['a machine that draws one picture a second', 1]])('lets go on time on %s', async (_, frame) => {
    const { vrm, companion } = await open();
    const joy = (): number => vrm.expressionManager!.getValue('joy')!;
    const live = (seconds: number): void => {
      if (frame === 0) pause(seconds);
      else for (let time = 0; time < seconds; time += frame) { pause(frame); companion.advance(frame, WATCHING, false); }
      run(companion, 1);
    };
    companion.act(action({ expression: 'joy', holdMs: 30_000, keepMs: 300_000 }));
    live(290);
    expect(joy()).toBeCloseTo(1, 3);
    // She is still doing something of her own, so a touch has to wait.
    expect(companion.react({ expression: 'love', intensity: 1, holdMs: 1000 })).toBe(false);
    live(10);
    expect(joy()).toBe(0);
  });

  it('knows after a pause that a hold is over, and gives a new one all its time', async () => {
    const { vrm, companion } = await open();
    companion.act(action({ expression: 'joy', holdMs: 5000 }));
    pause(600);
    expect(companion.react({ expression: 'love', intensity: 1, holdMs: 1000 })).toBe(true);
    pause(600);
    companion.act(action({ id: 'b', expression: 'joy', holdMs: 5000 }));
    run(companion, 4);
    expect(vrm.expressionManager!.getValue('joy')).toBeCloseTo(1, 3);
  });

  it('knows it as well when the clock of the device was set back in the meantime', async () => {
    const { vrm, companion } = await open();
    companion.act(action({ expression: 'joy', holdMs: 60_000 }));
    vi.setSystemTime(Date.now() - 3_600_000);
    run(companion, 1);
    expect(vrm.expressionManager!.getValue('joy')).toBeCloseTo(1, 3);
    pause(60);
    run(companion, 1);
    expect(vrm.expressionManager!.getValue('joy')).toBe(0);
  });

  it('is not found in a posture whose expression has left her face while she was away', async () => {
    const { vrm, companion } = await open();
    run(companion, 0.5);
    await companion.learn([{ id: 'delight', kind: 'mood', expression: 'joy', loop: false, data: motionFile({ seconds: 4, lift: 1.4 }) }], signal);
    const lowered = place(vrm, 'rightHand').y;
    companion.act(action({ expression: 'joy', pose: 'mood', holdMs: 4000 }));
    run(companion, 1.5);
    expect(place(vrm, 'rightHand').y).toBeGreaterThan(lowered + 0.6);
    pause(4);
    // Her arm needs a moment on its way down, but not the rest of the motion.
    run(companion, 1.2);
    expect(vrm.expressionManager!.getValue('joy')).toBe(0);
    expect(place(vrm, 'rightHand').y).toBeCloseTo(lowered, 1);
  });

  it('joins in a motion that arrives while she holds it already', async () => {
    const { vrm, companion } = await open();
    companion.act(action({ motion: 'dance', holdMs: 30_000, keepMs: 600_000 }));
    run(companion, 1);
    const lowered = place(vrm, 'rightHand').y;
    await companion.learn([{ id: 'dance', kind: 'gesture', gesture: 'celebrate', loop: true, data: motionFile({ seconds: 4, lift: 1.4 }) }], signal);
    run(companion, 2);
    expect(place(vrm, 'rightHand').y).toBeGreaterThan(lowered + 0.6);
  });

  it('holds still for a person who asked for less motion, but still shows how she feels', async () => {
    const { vrm, companion } = await open();
    run(companion, 1, { still: true });
    const before = [place(vrm, 'leftHand'), place(vrm, 'head')];
    companion.act(action({ expression: 'joy', gesture: 'nod' }));
    expect(companion.expressing).toBe(true);
    run(companion, 0.6, { still: true });
    expect(vrm.expressionManager!.getValue('joy')).toBeCloseTo(1, 3);
    expect(place(vrm, 'leftHand').distanceTo(before[0]!)).toBeLessThan(1e-6);
    expect(place(vrm, 'head').distanceTo(before[1]!)).toBeLessThan(1e-6);
  });

  it('lets the picture stand still only once her ears and tail are where she wants them', async () => {
    const { vrm, companion } = await open();
    const tail = (): Vector3 => vrm.scene.getObjectByName('tail-tip')!.getWorldPosition(new Vector3()).sub(place(vrm, 'hips'));
    run(companion, 1, { still: true });
    expect(companion.expressing).toBe(false);
    companion.act(action({ tail: 'up', holdMs: 30_000 }));
    // What is drawn is what a person sees: nothing is drawn after the face, ears and tail have come to rest.
    let drawn = tail();
    for (let time = 0; time < 5; time += STEP) {
      companion.advance(STEP, WATCHING, true);
      if (companion.expressing) drawn = tail();
    }
    expect(companion.expressing).toBe(false);
    expect(drawn.y).toBeGreaterThan(-0.1);
    expect(drawn.distanceTo(tail())).toBeLessThan(0.01);
  });

  it('tells the places of her face and body apart', async () => {
    const { vrm, companion } = await open();
    companion.advance(STEP, WATCHING, true);
    const eyes = place(vrm, 'leftEye').add(place(vrm, 'rightEye')).multiplyScalar(0.5);
    const from = (target: Vector3): Ray => {
      const origin = new Vector3(0, 1.6, 3);
      return new Ray(origin, target.clone().sub(origin).normalize());
    };
    expect(companion.touched(from(eyes.clone().add(new Vector3(0, 0.12, 0))))).toBe('head');
    const size = place(vrm, 'head').distanceTo(place(vrm, 'hips')) / 0.48;
    const ahead = (across: number, up: number) => companion.touched(new Ray(new Vector3(eyes.x + across * size, eyes.y + up * size, 3), new Vector3(0, 0, -1)));
    expect([ahead(0, 0.045), ahead(0, -0.033), ahead(0.042, -0.045), ahead(-0.042, -0.045), ahead(0, -0.058), ahead(0, -0.085)])
      .toEqual(['forehead', 'nose', 'cheek', 'cheek', 'lips', 'chin']);
    expect(companion.touched(from(place(vrm, 'chest')))).toBe('chest');
    expect(companion.touched(from(place(vrm, 'leftLowerArm')))).toBe('arm');
    expect(companion.touched(from(place(vrm, 'rightUpperArm')))).toBe('shoulder');
    expect(companion.touched(from(place(vrm, 'leftFoot')))).toBe('foot');
    const middle = place(vrm, 'hips').lerp(place(vrm, 'neck'), 0.27);
    expect(companion.touched(from(middle))).toBe('belly');
    expect(companion.touched(from(place(vrm, 'hips')))).toBe('body');
    expect(companion.touched(new Ray(middle.clone().setZ(-3), new Vector3(0, 0, 1)))).toBe('back');
    const seat = place(vrm, 'hips').add(new Vector3(0.1, -0.08, 0)).setZ(-3);
    expect(companion.touched(new Ray(seat, new Vector3(0, 0, 1)))).toBe('butt');
    for (const side of ['left', 'right'] as const) expect(companion.touched(from(place(vrm, `${side}Hand`)))).toBe('hand');
    expect(companion.touched(from(eyes.clone().add(new Vector3(0.6, 0, 0))))).toBeNull();
    expect(companion.touched(from(new Vector3(0, 2.05, 0)))).toBeNull();
    // From behind there is no cheek to kiss.
    const behind = new Vector3(0.042, eyes.y - 0.045, -3);
    expect(companion.touched(new Ray(behind, new Vector3(0, 0, 1)))).toBe('head');
  });

  it.each([true, false])('feels a touch on ears and tail only where she has them (%s)', async (moods) => {
    const { vrm, companion } = await open(companionModel({ moods }));
    companion.advance(STEP, WATCHING, true);
    const named = (name: string): Vector3 => vrm.scene.getObjectByName(name)!.getWorldPosition(new Vector3());
    const at = (target: Vector3, z: number): Ray => new Ray(new Vector3(target.x, target.y, z), new Vector3(0, 0, -Math.sign(z)));
    const ear = named('ear').add(new Vector3(0, 0.03, 0));
    expect(companion.touched(at(ear, 3))).toBe(moods ? 'ear' : 'head');
    const tail = named('tail-mid');
    // It hangs behind her, so from the front her body is in the way.
    expect(companion.touched(at(tail, -3))).toBe(moods ? 'tail' : 'body');
    expect(companion.touched(at(tail, 3))).toBe('body');
    // Another hand or ear on the far side of her is not what a finger meets.
    const through = new Ray(ear.clone().setX(-3).setY(place(vrm, 'leftEye').y), new Vector3(1, 0, 0));
    expect(companion.touched(through)).toBe('head');
  });

  it('shows the face of a clip instead of her own, and still blinks and talks', async () => {
    const { vrm, companion } = await open();
    const weight = (name: string): number => vrm.expressionManager!.getExpression(name)!.weight;
    companion.act(action({ expression: 'grief', holdMs: 10_000 }));
    run(companion, 1);
    expect(weight('grief')).toBeGreaterThan(0.9);
    companion.mask = () => new Map([['joy', 0.6]]);
    companion.mouth.hear(() => 0.7);
    let blinked = 0;
    for (let step = 0; step < 60 * 12; step += 1) {
      companion.advance(STEP, WATCHING, false);
      blinked = Math.max(blinked, weight('blink'));
      expect([weight('joy'), weight('grief')]).toEqual([0.6, 0]);
    }
    expect(companion.mouth.open).toBeGreaterThan(0);
    expect(blinked).toBeGreaterThan(0.9);
    companion.mask = null;
    run(companion, 0.1);
    expect(weight('joy')).toBe(0);
  });

  describe('with hands that nobody thinks of', () => {
    const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'] as const;
    const bends = (vrm: VRM, side: 'left' | 'right'): number[] => FINGERS.map(finger =>
      2 * Math.acos(Math.min(1, Math.abs(vrm.humanoid.getNormalizedBoneNode(`${side}${finger}Proximal`)!.quaternion.w))) * 180 / Math.PI);
    function watch(vrm: VRM, companion: Companion, side: 'left' | 'right', seconds: number, still = false): { each: number[]; between: number } {
      const seen = Array.from({ length: seconds * 10 }, () => { run(companion, 0.1, { still }); return bends(vrm, side); });
      const range = (values: number[]): number => Math.max(...values) - Math.min(...values);
      return { each: FINGERS.map((_, at) => range(seen.map(one => one[at]!))), between: range(seen.map(one => one[1]! - one[4]!)) };
    }

    it.each(['0', '1'] as const)('moves every finger by itself, and both thumbs rest in the hand, on a VRM %s', async (version) => {
      const { vrm, companion } = await open(humanoidModel(version));
      for (const side of ['left', 'right'] as const) {
        const { each, between } = watch(vrm, companion, side, 10);
        for (const range of each) expect(range).toBeGreaterThan(2);
        expect(between).toBeGreaterThan(2);
      }
      // The same way round on both sides: what is across one palm is across the other.
      run(companion, 0.1);
      const [left, right] = (['left', 'right'] as const).map(side => vrm.humanoid.getNormalizedBoneNode(`${side}ThumbMetacarpal`)!.quaternion);
      expect(Math.sign(left!.y)).toBe(-Math.sign(right!.y));
    });

    it.each([['forms', false], ['holds like a fist', true]])('leaves a hand alone that a motion %s, and lets the other one live', async (_, held) => {
      const { vrm, companion } = await open();
      await companion.learn([{ id: 'paws', kind: 'idle', loop: true, data: motionFile({ seconds: 20, grip: 1.6, held }) }], signal);
      run(companion, 2);
      expect(watch(vrm, companion, 'right', 5).each[4]).toBeLessThan(0.01);
      expect(watch(vrm, companion, 'left', 5).each[4]).toBeGreaterThan(1);
    });

    it('keeps them still for a person who asked for that, and in a photo pose', async () => {
      const { vrm, companion } = await open();
      expect(Math.max(...watch(vrm, companion, 'left', 2, true).each)).toBeLessThan(0.01);
      companion.poses.choose('portrait');
      run(companion, 1);
      expect(Math.max(...watch(vrm, companion, 'left', 2).each)).toBeLessThan(0.01);
    });

    it('closes the hand that is held, and not the other', async () => {
      const { vrm, companion } = await open();
      run(companion, 0.5);
      const hand = place(vrm, 'leftHand');
      companion.feel(new Ray(new Vector3(hand.x, hand.y, 3), new Vector3(0, 0, -1)));
      run(companion, 2);
      // All fingers together around the one that holds it.
      expect(Math.max(...watch(vrm, companion, 'left', 2).each.slice(1))).toBeLessThan(0.5);
      expect(Math.max(...watch(vrm, companion, 'right', 8).each.slice(1))).toBeGreaterThan(1);
    });
  });

  it('shows in her cheeks and eyes what a touch does to her', async () => {
    const after = async (touch: Parameters<typeof touchReaction>[0]) => {
      const { vrm, companion } = await open();
      companion.react(touchReaction(touch));
      run(companion, 1.2);
      // A blink may pass by, so this is the widest that her eyes are open.
      const lids = Math.min(...Array.from({ length: 30 }, () => { run(companion, STEP); return vrm.expressionManager!.getValue('blink')!; }));
      return { blush: companion.blush, lids };
    };
    expect((await after({ kind: 'poke', region: 'butt' })).blush).toBeGreaterThan(0.6);
    // Her smile closes them the rest of the way.
    expect((await after({ kind: 'kiss', region: 'lips' })).lids).toBeGreaterThan(0.8);
    const long = await after({ kind: 'petting', region: 'ear', durationMs: 9_000, again: true });
    expect(long.lids).toBeGreaterThan(0.35);
    expect(long.lids).toBeLessThan(0.55);
  });

  it('blushes and lowers her lids for as long as she wants to', async () => {
    const { vrm, companion } = await open();
    companion.act(action({ eyes: 'closed', blush: 'deep', holdMs: 4_000 }));
    run(companion, 3);
    expect(companion.blush).toBeGreaterThan(0.95);
    expect(vrm.expressionManager!.getValue('blink')).toBeGreaterThan(0.95);
    pause(4);
    run(companion, 0.1);
    expect(companion.expressing).toBe(true);
    run(companion, 12);
    expect(companion.blush).toBeLessThan(0.05);
  });

  describe('with a hand on her head', () => {
    /** Turn of the head against how her motion holds it, in degrees: towards her left shoulder, and downward. */
    const tilted = (vrm: VRM): number => {
      const up = new Vector3(0, 1, 0).applyQuaternion(vrm.humanoid.getNormalizedBoneNode('head')!.getWorldQuaternion(new Quaternion()));
      return Math.atan2(up.x, up.y) * 180 / Math.PI;
    };
    const handAt = (vrm: VRM, side: number, up = 0.1): Ray => {
      const head = place(vrm, 'head');
      return new Ray(new Vector3(head.x + side, head.y + up, 3), new Vector3(0, 0, -1));
    };
    /** As the stage does it: the finger stays where it is in the room. */
    const hold = (companion: Companion, ray: Ray | null, seconds: number, still = false): void => {
      for (let time = 0; time < seconds; time += STEP) { companion.feel(ray); companion.advance(STEP, WATCHING, still); }
    };
    beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0.99); });
    afterEach(() => { vi.restoreAllMocks(); });

    it.each(['0', '1'] as const)('leans into it on both sides, and lets go softly, on a VRM %s', async (version) => {
      const { vrm, companion } = await open(humanoidModel(version));
      run(companion, 1);
      const rest = tilted(vrm);
      for (const side of [1, -1]) {
        hold(companion, handAt(vrm, side * 0.09), 1.5);
        expect(companion.hand).not.toBeNull();
        const lean = (tilted(vrm) - rest) * side;
        expect(lean).toBeGreaterThan(4);
        expect(lean).toBeLessThan(13);
      }
      const before = tilted(vrm);
      hold(companion, null, STEP / 2);
      expect(companion.hand).toBeNull();
      expect(Math.abs(tilted(vrm) - before)).toBeLessThan(0.5);
      hold(companion, null, 4);
      expect(Math.abs(tilted(vrm) - rest)).toBeLessThan(0.3);
    });

    it('keeps her eyes on the person meanwhile', async () => {
      const { vrm, companion } = await open();
      companion.act(action({ gaze: 'partner', holdMs: 30_000 }));
      hold(companion, handAt(vrm, 0.09), 2);
      expect(facing(vrm, 'leftEye').angleTo(WATCHING.clone().sub(place(vrm, 'leftEye')))).toBeLessThan(0.1);
    });

    it('stays still in a still picture and in a photo pose', async () => {
      const { vrm, companion } = await open();
      run(companion, 1, { still: true });
      let rest = tilted(vrm);
      hold(companion, handAt(vrm, 0.09), 1, true);
      expect(companion.hand).not.toBeNull();
      expect(tilted(vrm)).toBeCloseTo(rest, 5);
      companion.poses.choose('portrait');
      run(companion, 0.5);
      rest = tilted(vrm);
      hold(companion, handAt(vrm, 0.09), 1);
      expect(tilted(vrm)).toBeCloseTo(rest, 3);
    });

    it('no longer leans into a finger that has slid off her, but keeps it for loose cloth and hair until she is gone', async () => {
      const { vrm, companion } = await open();
      run(companion, 0.5);
      companion.feel(handAt(vrm, 0.05));
      expect(companion.hand).toBeInstanceOf(Ray);
      const rest = tilted(vrm);
      hold(companion, handAt(vrm, 0.8), 1);
      expect(Math.abs(tilted(vrm) - rest)).toBeLessThan(0.5);
      expect(companion.hand).toBeInstanceOf(Ray);
      companion.dispose();
      expect(companion.hand).toBeNull();
    });
  });
});

it('feels a touch on ears that stand high above the head', async () => {
  const model = await loadModel(companionModel(), signal);
  model.gltf.scene.traverse((object) => { if (object instanceof Mesh) object.geometry.boundingBox?.max.setY(2.15); });
  const companion = await Companion.from(model, model.vrm!);
  companion.advance(STEP, WATCHING, true);
  expect(companion.touched(new Ray(new Vector3(0, 2.05, 3), new Vector3(0, 0, -1)))).toBe('head');
});

describe('measure', () => {
  it('reads the figure from the rig', async () => {
    const { gltf, vrm } = await loadModel(companionModel(), signal);
    expect(measure(gltf.scene, vrm)).toMatchObject({ x: 0, z: 0, floor: 0, hips: 1 });
    expect(measure(gltf.scene, vrm).eyes).toBeCloseTo(1.78, 5);
    expect(measure(gltf.scene, vrm).crown).toBeCloseTo(1.9, 5);
  });

  it('falls back to the bounds of a plain object', async () => {
    const { gltf } = await loadModel(triangleModel(), signal);
    expect(measure(gltf.scene, null)).toMatchObject({ floor: 0, hips: 1, crown: 2, halfWidth: 1 });
  });
});
