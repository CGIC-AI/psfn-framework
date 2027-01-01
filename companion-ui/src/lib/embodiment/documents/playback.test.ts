// @vitest-environment node
import { Quaternion } from 'three';
import { expect, it } from 'vitest';
import { parsePose, type SavedPose } from '../reach/saved-pose.js';
import { armPose, GREETING } from './fixture.js';
import { sampleClip } from './playback.js';

const poses = new Map([['low', armPose(0)], ['high', armPose(2, { hips: [0, -0.2, 0], pins: [{ effector: 'leftFoot', at: [0.3, 0.08, 0], turn: [0, 1, 0, 0] }, { effector: 'rightHand', at: [0, 1, 0.3] }] })]]);
const at = (tick: number, from: ReadonlyMap<string, SavedPose> = poses, clip = GREETING) => sampleClip(clip, from, tick)!;
const angle = (pose: SavedPose): number => 2 * Math.acos(pose.bones.rightUpperArm![3]);

it('moves straight between two keys, and is exactly the pose at each', () => {
  expect(at(0).pose).toEqual(poses.get('low'));
  expect(at(60).pose).toEqual(poses.get('high'));
  const quarter = at(15);
  expect(angle(quarter.pose)).toBeCloseTo(0.5, 9);
  expect(quarter.pose.hips[1]).toBeCloseTo(-0.05, 9);
  expect(quarter.expressions.get('joy')).toBeCloseTo(0.4, 9);
  // It is not in the first key, so it rises from nothing, and falls to nothing afterwards.
  expect(quarter.expressions.get('surprise')).toBeCloseTo(0.125, 9);
  expect(at(75).expressions.get('surprise')).toBeCloseTo(0.25, 9);
  expect(parsePose(JSON.parse(JSON.stringify(quarter.pose)))).not.toBeNull();
});

it('goes the shorter way round, also when the same turn is written the other way', () => {
  const [x, y, z, w] = armPose(2).bones.rightUpperArm!;
  const flipped = new Map([...poses, ['high', armPose(2, { bones: { rightUpperArm: [-x, -y, -z, -w] } })]]);
  const [a, b] = [poses, flipped].map(from => new Quaternion().fromArray(at(30, from).pose.bones.rightUpperArm!));
  expect(a!.angleTo(b!)).toBeLessThan(1e-7);
  expect(a!.angleTo(new Quaternion())).toBeCloseTo(1, 7);
});

it('changes pins and gaze at the keys, and moves a pin that stays', () => {
  const pins = (tick: number): string[] => at(tick).pose.pins.map(({ effector }) => effector);
  expect([pins(59.9), pins(60), pins(89.9), pins(90)]).toEqual([['leftFoot'], ['leftFoot', 'rightHand'], ['leftFoot', 'rightHand'], ['leftFoot']]);
  expect(at(30).pose.pins[0]!.at[0]).toBeCloseTo(0.2, 9);
  expect(at(75).pose.pins[1]!.at).toEqual([0, 1, 0.3]);
  expect([0, 59, 60, 90].map(tick => at(tick).focus)).toEqual(['viewer', 'viewer', 'cupGrip', null]);
});

it('shows the same after scrubbing as in passing, and holds the last key until the end', () => {
  const passing = Array.from({ length: 121 }, (_, tick) => at(tick));
  for (const tick of [119, 3, 60, 61, 59, 0, 88]) expect(at(tick)).toEqual(passing[tick]);
  expect(at(120)).toEqual(at(90));
  expect([at(-5), at(500)]).toEqual([at(0), at(120)]);
});

it('keeps one size when the poses come from figures of several', () => {
  const tall = armPose(2, { height: 1.8, hips: [0, -0.4, 0], pins: [{ effector: 'leftFoot', at: [0.2, 0.16, 0], turn: [0, 0, 0, 1] }] });
  const mixed = new Map([['low', armPose(0)], ['high', tall]]);
  expect(at(60, mixed).pose).toMatchObject({ height: 0.9, hips: [0, -0.2, 0] });
  expect(at(60, mixed).pose.pins[0]!.at).toEqual([0.1, 0.08, 0]);
  expect(at(30, mixed).pose.hips[1]).toBeCloseTo(-0.1, 9);
});

it('shows nothing when a pose is missing', () => { expect(sampleClip(GREETING, new Map([['low', armPose(0)]]), 10)).toBeNull(); });

it('leaves a pin of the room where it is for a figure of every size, and never mixes it with one of hers', () => {
  const fixed = armPose(0, { height: 1.8, pins: [{ effector: 'leftHand', at: [1, 1, 1], frame: 'world' }] });
  const clip = { ...GREETING, duration: 60, keys: [{ tick: 0, pose: 'low', expressions: [] }, { tick: 20, pose: 'fixed', expressions: [] }, { tick: 40, pose: 'own', expressions: [] }] };
  const own = armPose(0, { pins: [{ effector: 'leftHand', at: [0, 1, 0] }] });
  const all = new Map([['low', armPose(0)], ['fixed', fixed], ['own', own]]);
  for (const tick of [20, 30]) expect(sampleClip(clip, all, tick)!.pose.pins).toEqual(fixed.pins);
});
