import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { Companion } from '../companion.js';
import { armPose } from '../documents/fixture.js';
import { loadModel } from '../load-model.js';
import { humanoidModel, motionFile } from '../model-fixture.js';
import type { SavedPose } from './saved-pose.js';

const signal = new AbortController().signal;
const WATCHING = new Vector3(0, 1.75, 1.6);
const FEET = ['leftFoot', 'rightFoot'] as const;
/** The ankles of the fixture are so high, and nobody knows its toes, so the ball is where the engine guesses it. */
const ANKLE = 0.1;
const BALL = 0.14;
const VERSIONS = ['0', '1'] as const;

async function open(version: '0' | '1'): Promise<{ vrm: VRM; companion: Companion }> {
  const model = await loadModel(humanoidModel(version), signal);
  const companion = await Companion.from(model, model.vrm!, { random: () => 0.5 });
  await companion.learn([{ id: 'sway', kind: 'idle', loop: true, data: motionFile({ seconds: 2, lift: 0.3 }) }], signal);
  for (let step = 0; step < 20; step += 1) companion.advance(1 / 60, WATCHING, false);
  return { vrm: model.vrm!, companion };
}
/** The lowest point of each foot: its heel, its ball or the ankle as if it stood flat. */
function lowest({ humanoid, scene, meta }: VRM): number {
  scene.updateMatrixWorld();
  return Math.min(...FEET.flatMap((foot) => {
    const bone = humanoid.getNormalizedBoneNode(foot)!;
    const ankle = bone.getWorldPosition(new Vector3());
    const ball = new Vector3(0, -ANKLE, meta.metaVersion === '0' ? -BALL : BALL).applyQuaternion(bone.getWorldQuaternion(new Quaternion())).add(ankle);
    return [ankle.y - ANKLE, ball.y];
  }));
}
const pose = (more: Partial<SavedPose>): SavedPose => armPose(0, { height: 1, pins: [], ...more });
const pitch = (angle: number) => [Math.sin(angle / 2), 0, 0, Math.cos(angle / 2)] as const;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('the soles of a posed figure', () => {
  it.each(VERSIONS.flatMap(version => [30, 60, 144].map(rate => [version, rate] as const)))('stay on the ground when a VRM %s lowers her hips and nobody has pinned her feet, at %i Hz', async (version, rate) => {
    const { vrm, companion } = await open(version);
    const hips = (): number => vrm.humanoid.getRawBoneNode('hips')!.getWorldPosition(new Vector3()).y;
    for (const wanted of [pose({ hips: [0, -0.3, 0] }), pose({ hips: [0.05, -0.1, 0.05] }), null]) {
      expect(companion.assume(wanted)).toBe(true);
      for (let step = 0; step < rate; step += 1) {
        companion.advance(1 / rate, WATCHING, false);
        expect(lowest(vrm), `${step}`).toBeGreaterThan(-0.002);
      }
      if (wanted) expect(hips()).toBeCloseTo(1 + wanted.hips[1], 2);
    }
  });

  it.each(VERSIONS)('do not go through it when a VRM %s points her toes down', async (version) => {
    const { vrm, companion } = await open(version);
    expect(companion.assume(pose({ bones: { leftFoot: pitch(0.7), rightFoot: pitch(0.7) } }))).toBe(true);
    for (let step = 0; step < 60; step += 1) companion.advance(1 / 60, WATCHING, false);
    expect(lowest(vrm)).toBeGreaterThan(-0.002);
    // High enough above the ground she may point them as she likes.
    companion.assume(pose({ hips: [0, 0.1, 0], bones: { leftFoot: pitch(0.7), rightFoot: pitch(0.7) } }));
    for (let step = 0; step < 60; step += 1) companion.advance(1 / 60, WATCHING, false);
    expect(vrm.humanoid.getNormalizedBoneNode('leftFoot')!.quaternion.angleTo(new Quaternion())).toBeCloseTo(0.7, 2);
  });

  it('come with the pose when it is saved', async () => {
    const { companion } = await open('1');
    companion.assume(pose({ hips: [0, -0.3, 0] }));
    const saved = companion.posing!.saved();
    expect(saved.hips[1]).toBeCloseTo(-0.3, 2);
    expect(new Quaternion(...saved.bones.leftLowerLeg!).angleTo(new Quaternion())).toBeGreaterThan(0.5);
  });

  it('refuse a pin that is in the ground, and lift one that is hardly in it', async () => {
    const { vrm, companion } = await open('1');
    const pinned = (y: number, frame?: 'world'): SavedPose => pose({ pins: [{ effector: 'leftFoot', at: [0.1, y, 0], turn: [0, 0, 0, 1], ...(frame && { frame }) }] });
    for (const frame of [undefined, 'world'] as const) {
      expect(companion.assume(pinned(0.02, frame))).toBe(false);
      expect(companion.assume(pinned(0.08, frame))).toBe(true);
      for (let step = 0; step < 60; step += 1) companion.advance(1 / 60, WATCHING, false);
      expect(lowest(vrm)).toBeGreaterThan(-0.002);
    }
  });
});
