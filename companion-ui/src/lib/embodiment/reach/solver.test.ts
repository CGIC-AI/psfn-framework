import { describe, expect, it } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import { JOINTS, skeletonOf, Stance, type JointName, type Skeleton, type Turns } from './skeleton.js';
import type { Effector } from './effectors.js';
import { Solver, type Target, type Targets } from './solver.js';

const STEP = 1 / 60;
const HALF: Readonly<Partial<Record<JointName, readonly [number, number, number]>>> = {
  hips: [0, .9, 0], spine: [0, 1, 0], chest: [0, 1.12, 0], upperChest: [0, 1.24, 0], neck: [0, 1.4, 0], head: [0, 1.48, 0],
  leftShoulder: [.03, 1.35, 0], leftUpperArm: [.15, 1.35, 0], leftLowerArm: [.4, 1.35, 0], leftHand: [.64, 1.35, 0],
  leftUpperLeg: [.09, .86, 0], leftLowerLeg: [.09, .47, 0], leftFoot: [.09, .08, -.01],
};
/** A figure of any size that looks along z or against it, with or without the joints some models lack. */
function figure(front: 1 | -1 = 1, size = 1, without: readonly JointName[] = []): { skeleton: Skeleton; motion: Turns } {
  const places = Object.fromEntries(Object.entries(HALF).flatMap(([name, [x, y, z]]) => [1, -1].flatMap((side) => {
    if (side < 0 && !name.startsWith('left')) return [];
    const own = side < 0 ? name.replace('left', 'right') : name;
    return without.includes(own as JointName) ? [] : [[own, new Vector3(x * side * front, y, z * front).multiplyScalar(size)] as const];
  })));
  const skeleton = skeletonOf(front, places)!;
  const turns = skeleton.joints.map(() => new Quaternion());
  const bend = (name: JointName, x: number, y: number, z: number): void => { turns[skeleton.index[name]]!.setFromAxisAngle(new Vector3(x * front, y, z * front).normalize(), Math.hypot(x, y, z)); };
  // Standing at ease: arms down and slightly bent, knees not quite straight.
  for (const [side, way] of [['left', 1], ['right', -1]] as const) {
    bend(`${side}UpperArm`, 0, 0, -1.25 * way);
    bend(`${side}LowerArm`, 0, -0.3 * way, 0);
    bend(`${side}UpperLeg`, -0.05, 0, 0);
    bend(`${side}LowerLeg`, 0.1, 0, 0);
    bend(`${side}Foot`, -0.05, 0, 0);
  }
  return { skeleton, motion: { hips: new Vector3(0, .9 * size, 0), turns } };
}
const empty = ({ joints }: Skeleton): Turns => ({ hips: new Vector3(), turns: joints.map(() => new Quaternion()) });
const goal = (place: Vector3, more: Partial<Target> = {}): Target => ({ place, turn: null, weight: 1, pin: false, ...more });
const FEET = ['leftFoot', 'rightFoot'] as const;

/** Poses a figure by goals that are given as the way from where the motion has each part. */
function posed(made: ReturnType<typeof figure>, moves: Readonly<Partial<Record<Effector, readonly [number, number, number]>>>, { weight = 1, pins = [] as readonly Effector[] } = {}) {
  const { skeleton, motion } = made;
  const was = new Stance(skeleton).read(motion);
  const solver = new Solver(skeleton);
  const at = (part: Effector): Vector3 => was.places[solver.jointOf(part)]!.clone();
  const size = solver.scale / 0.78;
  const targets: Partial<Record<Effector, Target>> = Object.fromEntries(FEET.map(foot => [foot, goal(at(foot), { pin: true, turn: was.turns[solver.jointOf(foot)]! })]));
  for (const [part, [x, y, z]] of Object.entries(moves) as [Effector, readonly [number, number, number]][]) {
    targets[part] = goal(at(part).add(new Vector3(x * skeleton.front, y, z * skeleton.front).multiplyScalar(size)), { weight, pin: pins.includes(part) });
  }
  const into = empty(skeleton);
  for (let step = 0; step < 30; step += 1) solver.solve(motion, targets, { hips: was.turns[0]!, weight: 1 }, STEP, into);
  const now = new Stance(skeleton).read(into);
  const off = (part: Effector): number => now.places[solver.jointOf(part)]!.distanceTo(targets[part]!.place) / size;
  return { now, was, into, off, place: (name: JointName) => now.places[skeleton.index[name]]! };
}

describe('Solver', () => {
  it.each([[1, 1], [-1, 1], [1, 0.12], [-1, 3]] as const)('brings a hand where it can go and leaves the feet, facing %i at size %f', (front, size) => {
    const made = figure(front, size);
    const reachable: (readonly [number, number, number])[] = [[-.3, .5, .3], [-.5, .2, .1], [.1, .3, .35], [-.2, .9, .1], [.3, .5, .3], [-.1, -.35, .45], [-.5, .45, 0]];
    for (const move of reachable) {
      const { off } = posed(made, { rightHand: move });
      expect(off('rightHand'), String(move)).toBeLessThan(0.02);
      for (const foot of FEET) expect(off(foot), String(move)).toBeLessThan(0.001);
    }
  });

  it('works without collarbones, upper chest and neck', () => {
    const { off } = posed(figure(1, 1, ['leftShoulder', 'rightShoulder', 'upperChest', 'neck']), { leftHand: [.1, .6, .3], head: [0, -.06, .08] });
    expect(off('leftHand')).toBeLessThan(0.02);
    expect(off('head')).toBeLessThan(0.02);
  });

  it('stretches, leans and stays standing when the goal is out of reach, and no bone grows', () => {
    const made = figure();
    for (const move of [[-3, .5, 0], [0, .4, 4], [0, 5, 0], [.2, .1, -3]] as const) {
      const { off, now, into } = posed(made, { rightHand: move });
      expect(off('rightHand')).toBeGreaterThan(0.5);
      for (const foot of FEET) expect(off(foot), String(move)).toBeLessThan(0.001);
      made.skeleton.joints.forEach(({ parent, offset }, joint) => {
        if (parent >= 0) expect(now.places[joint]!.distanceTo(now.places[parent]!)).toBeCloseTo(offset.length(), 6);
      });
      for (const turn of into.turns) expect(turn.length()).toBeCloseTo(1, 6);
    }
  });

  it('turns the chest along with a hand that is pulled sideways', () => {
    const { now, was } = posed(figure(), { rightHand: [-.9, .5, .1] });
    const chest = JOINTS.indexOf('upperChest');
    expect(now.turns[chest]!.angleTo(was.turns[chest]!)).toBeGreaterThan(0.08);
  });

  it('serves several goals at once: both hands, the hips and the head', () => {
    const { off } = posed(figure(), { leftHand: [.1, .5, .35], rightHand: [-.15, .6, .1], hips: [.06, -.12, 0] });
    for (const part of ['leftHand', 'rightHand', 'hips'] as const) expect(off(part), part).toBeLessThan(0.02);
    expect(posed(figure(), { head: [.12, -.1, .15] }).off('head')).toBeLessThan(0.02);
  });

  it('lets a pin win against a hand that pulls the other way', () => {
    const { off } = posed(figure(), { leftHand: [.1, .4, .3], rightHand: [-2, .4, 0], hips: [-.5, 0, 0] }, { pins: ['leftHand'] });
    expect(off('leftHand')).toBeLessThan(0.02);
    expect(off('rightHand')).toBeGreaterThan(0.3);
  });

  it('keeps a pinned hand in its place while the other one is torn around far out of reach', () => {
    const { skeleton, motion } = figure();
    const was = new Stance(skeleton).read(motion);
    const [left, right] = [was.places[skeleton.index.leftHand]!.clone(), was.places[skeleton.index.rightHand]!.clone()];
    const feet = Object.fromEntries(FEET.map(foot => [foot, goal(was.places[skeleton.index[foot]]!.clone(), { pin: true, turn: was.turns[skeleton.index[foot]]!.clone() })]));
    const solver = new Solver(skeleton);
    const into = empty(skeleton);
    let sum = 0;
    const steps = 600;
    for (let step = 0; step < steps; step += 1) {
      const way = step / 60 * 2;
      const pull = right.clone().add(new Vector3(Math.sin(way * 1.3) * 1.5, 0.3 + Math.sin(way * 0.9) * 0.8, 0.4 + Math.cos(way) * 1.1));
      solver.solve(motion, { ...feet, leftHand: goal(left, { pin: true }), rightHand: goal(pull) }, { hips: was.turns[0]!, weight: 1 }, STEP, into);
      sum += new Stance(skeleton).read(into).places[skeleton.index.leftHand]!.distanceTo(left);
    }
    expect(sum / steps).toBeLessThan(0.006);
  });

  it('bends knees and elbows only the way they go', () => {
    const made = figure();
    for (const moves of [{ hips: [0, -.35, 0] }, { rightHand: [0, .1, .4] }, { leftFoot: [0, .4, .3] }, { leftFoot: [.3, .3, 0] }] as const) {
      const { place } = posed(made, moves);
      for (const side of ['left', 'right'] as const) {
        const middle = place(`${side}UpperLeg`).clone().lerp(place(`${side}Foot`), 0.5);
        expect(place(`${side}LowerLeg`).z).toBeGreaterThan(middle.z - 1e-6);
        const arm = place(`${side}UpperArm`).clone().lerp(place(`${side}Hand`), 0.5);
        expect(place(`${side}LowerArm`).y).toBeLessThan(arm.y + 0.05);
      }
    }
  });

  it('gives the motion back untouched when a goal has no weight', () => {
    const made = figure();
    const { into } = posed(made, { rightHand: [-2, 1, 1], head: [1, 0, 0], hips: [0, -1, 0], leftFoot: [0, 1, 1] }, { weight: 0 });
    into.turns.forEach((turn, joint) => { expect(turn.angleTo(made.motion.turns[joint]!), JOINTS[joint]).toBeLessThan(1e-6); });
    expect(into.hips.distanceTo(made.motion.hips)).toBeLessThan(1e-9);
  });

  it('never turns a joint further than it goes, wherever she is pulled', () => {
    const made = figure();
    const { skeleton, motion } = made;
    const { index } = skeleton;
    const wild = [[0, 0.02, 0], [0, 0.465, 0], [-5, 0, 0], [5, 2, -3], [0, -5, 0], [0, 5, -5], [0.5, 0.4, -0.4], [0.2, -0.2, 5]] as const;
    for (const one of wild) for (const moves of [{ rightHand: one }, { head: one }, { rightFoot: one }, { hips: one }, { leftHand: one, rightHand: [-one[0], one[1], -one[2]] as const }]) {
      const { into, now } = posed(made, moves);
      for (const name of ['leftLowerArm', 'rightLowerArm', 'leftLowerLeg', 'rightLowerLeg'] as const) {
        const end = name.replace('LowerArm', 'Hand').replace('LowerLeg', 'Foot') as JointName;
        const top = name.replace('Lower', 'Upper') as JointName;
        const rod = (from: JointName, to: JointName): Vector3 => now.places[index[to]]!.clone().sub(now.places[index[from]]!);
        expect(rod(top, name).angleTo(rod(name, end)), name).toBeLessThan(2.61);
      }
      // Hips, back and collarbones share a bend that one of them could not do alone.
      for (const [name, most] of [['spine', 0.5], ['chest', 0.5], ['upperChest', 0.5], ['neck', 0.6], ['leftShoulder', 0.55], ['rightShoulder', 0.55], ['leftFoot', 1.1], ['rightFoot', 1.1]] as const) {
        expect(into.turns[index[name]]!.angleTo(motion.turns[index[name]]!), `${name} ${String(one)}`).toBeLessThan(most);
      }
    }
  });

  it('turns no upper arm and no thigh around itself further than it goes, however the motion has it', () => {
    /** How far elbow or knee is turned around the limb, seen from how it hangs in front of her without a twist. */
    const twist = (now: Stance, index: Skeleton['index'], side: 'left' | 'right', part: 'Arm' | 'Leg'): number => {
      const way = side === 'left' ? 1 : -1;
      const aim = (part === 'Arm' ? new Vector3(0.35 * way, -0.3, 0.9) : new Vector3(0.08 * way, -0.87, 0.48)).normalize();
      const bend = part === 'Arm' ? new Vector3(0.3 * way, -1, 0) : new Vector3(0.1 * way, 0.48, 0.87);
      const root = now.turns[index[part === 'Arm' ? 'upperChest' : 'hips']]!.clone().invert();
      const rod = (to: JointName): Vector3 => now.places[index[to]]!.clone().sub(now.places[index[`${side}Upper${part}`]]!).applyQuaternion(root);
      const along = rod(part === 'Arm' ? `${side}Hand` : `${side}Foot`).normalize();
      const plain = bend.addScaledVector(aim, -bend.dot(aim)).applyQuaternion(new Quaternion().setFromUnitVectors(aim, along));
      const middle = rod(`${side}Lower${part}`).projectOnPlane(along);
      return plain.angleTo(middle);
    };
    for (const [part, end, most, turn, moves] of [
      ['Arm', 'Hand', 1.5, 2.6, [[0.1, 0.4, 0.35], [-0.2, 0.9, 0.1], [0.05, 0.25, 0.15], [-0.1, 0.2, 0.2], [0, 0.3, -0.1]]],
      ['Leg', 'Foot', 0.75, 1.5, [[0, 0.35, 0.35], [-0.15, 0.4, 0.2], [0.05, 0.3, 0.3]]],
    ] as const) for (const side of ['left', 'right'] as const) for (const way of [1, -1]) {
      const made = figure();
      const { skeleton, motion } = made;
      // Elbow or knee bent by a right angle, and the whole limb wrung around its upper half.
      motion.turns[skeleton.index[`${side}Lower${part}`]]!.setFromAxisAngle(part === 'Arm' ? new Vector3(0, side === 'left' ? -1 : 1, 0) : new Vector3(1, 0, 0), 1.2);
      const rod = part === 'Arm' ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
      motion.turns[skeleton.index[`${side}Upper${part}`]]!.multiply(new Quaternion().setFromAxisAngle(rod, turn * way));
      const was = new Stance(skeleton).read(motion);
      const at = was.places[skeleton.index[`${side}${end}`]]!;
      if (way === 1) expect(twist(was, skeleton.index, side, part), `${side}${part}`).toBeGreaterThan(most);
      for (const move of moves) {
        const solver = new Solver(skeleton);
        const into = empty(skeleton);
        const aside = new Vector3(move[0] * (side === 'left' ? -1 : 1), move[1], move[2]);
        for (let step = 0; step < 60; step += 1) solver.solve(motion, { [`${side}${end}`]: goal(at.clone().add(aside)) }, null, STEP, into);
        expect(twist(solver.stance, skeleton.index, side, part), `${side}${part} ${String(move)}`).toBeLessThanOrEqual(most + 0.01);
      }
    }
  });

  it('never jumps while a goal goes through her shoulder, behind her back, over her head and out of reach', () => {
    for (const front of [1, -1] as const) {
      const { skeleton, motion } = figure(front);
      const was = new Stance(skeleton).read(motion);
      const solver = new Solver(skeleton);
      const [into, last] = [empty(skeleton), empty(skeleton)];
      const shoulder = was.places[skeleton.index.rightUpperArm]!;
      const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 1], [1, 0, -1]] as const;
      let most = 0;
      for (const axis of axes) for (const [radius, aside] of [[0.3, 0], [0.45, 0.02], [0.9, 0], [0.25, 0.25]] as const) {
        solver.rest();
        const around = new Vector3(...axis).normalize();
        const arm = new Vector3(0.3, -0.5, 0.2).cross(around).normalize();
        for (let step = 0; step < 240; step += 1) {
          const place = arm.clone().applyAxisAngle(around, step / 120 * Math.PI).multiplyScalar(radius).addScaledVector(around, aside).add(shoulder);
          // Every other round it goes straight through the joint.
          if (radius === 0.3) place.lerp(shoulder, Math.abs(Math.sin(step / 60 * Math.PI)));
          const targets: Targets = { rightHand: goal(place) };
          solver.solve(motion, targets, null, STEP, into);
          into.turns.forEach((turn, joint) => {
            expect(Number.isFinite(turn.x + turn.y + turn.z + turn.w)).toBe(true);
            if (step > 1) most = Math.max(most, turn.angleTo(last.turns[joint]!));
            last.turns[joint]!.copy(turn);
          });
        }
      }
      expect(most * 180 / Math.PI).toBeLessThan(24);
    }
  });
});
