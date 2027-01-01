import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Quaternion, Vector3 } from 'three';
import type { VRMHumanBoneName } from '@pixiv/three-vrm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Side } from './hands.js';
import { SAMPLE, Workshop } from './objects/figure-fixture.js';

const open = () => Workshop.open(name => readFileSync(resolve(import.meta.dirname, 'objects', SAMPLE, name)));
const other = (side: Side): Side => (side === 'left' ? 'right' : 'left');
const local = (shop: Workshop, name: VRMHumanBoneName): Quaternion => shop.vrm.humanoid.getNormalizedBoneNode(name)!.quaternion.clone();
/** How far two turns are apart, which an angle between single numbers does not tell below a degree. */
const apart = (one: Quaternion, two: Quaternion): number => Math.hypot(one.x - two.x, one.y - two.y, one.z - two.z, one.w - two.w);
/** How high a wrist is over its shoulder at most, and how long the gesture takes, in seconds. */
function make(shop: Workshop, side: Side, each: () => void = () => undefined): { readonly high: number; readonly seconds: number } {
  let [high, steps] = [-Infinity, 0];
  expect(shop.companion.arms.play('wave', side)).toBe(true);
  while (shop.companion.arms.state(side) === 'playing' && steps < 600) {
    shop.picture(1 / 60, () => {
      high = Math.max(high, shop.bone(`${side}Hand`).y - shop.bone(`${side}UpperArm`).y);
      each();
    });
    steps += 1;
  }
  return { high, seconds: steps / 60 };
}
// Her clock follows the real one, which does not pass alike for two figures in one test.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('a gesture of one arm', () => {
  it('offers both hands for what arms do, and none for what she has no motion for', async () => {
    const { companion: { arms } } = await open();
    expect(arms.hands('wave')).toEqual(['left', 'right']);
    expect(arms.hands('shrug')).toEqual(['left', 'right']);
    expect(arms.hands('nod')).toEqual([]);
    expect(arms.play('nod', 'left')).toBe(false);
    expect(arms.state('left')).toBe('none');
  });

  it.each(['left', 'right'] as const)('waves with the %s hand and leaves the other arm, hips and legs alone', async (side) => {
    const [waving, calm] = [await open(), await open()];
    let most = 0;
    const { high, seconds } = make(waving, side, () => {
      calm.picture(1 / 60);
      for (const name of [`${other(side)}UpperArm`, `${other(side)}LowerArm`, 'hips', 'leftUpperLeg', 'rightUpperLeg'] as const) {
        most = Math.max(most, apart(local(waving, name), local(calm, name)));
      }
    });
    expect(high).toBeGreaterThan(0.1);
    expect(seconds).toBeGreaterThan(1.5);
    expect(most).toBeLessThan(1e-4);
    expect(waving.companion.arms.state(side)).toBe('over');
    // And back to the very pose that the motion has for this arm.
    waving.run(0.1); calm.run(0.1);
    expect(apart(local(waving, `${side}LowerArm`), local(calm, `${side}LowerArm`))).toBeLessThan(1e-4);
  });

  it('is the same with either hand, in a mirror', async () => {
    const paths = await Promise.all((['left', 'right'] as const).map(async (side) => {
      const shop = await open();
      const path: Vector3[] = [];
      make(shop, side, () => {
        const way = shop.bone(`${side}Hand`).sub(shop.bone(`${side}LowerArm`));
        // She looks along +x, so z is her side.
        path.push(way.setZ(side === 'left' ? -way.z : way.z));
      });
      return path;
    }));
    const [left, right] = [paths[0]!, paths[1]!];
    expect(left.length).toBe(right.length);
    const middle = Math.round(left.length / 2);
    expect(left[middle]!.distanceTo(right[middle]!)).toBeLessThan(0.05);
  });

  it('moves no faster than an arm does, also when it is broken off and begun anew', async () => {
    const shop = await open();
    let [last, fastest] = [shop.bone('leftHand'), 0];
    const look = () => { const now = shop.bone('leftHand'); fastest = Math.max(fastest, now.distanceTo(last) * 60); last = now; };
    shop.companion.arms.play('wave', 'left');
    shop.run(1, look);
    shop.companion.arms.drop('left');
    expect(shop.companion.arms.state('left')).toBe('playing');
    shop.run(0.15, look);
    shop.companion.arms.play('wave', 'left');
    shop.run(0.5, look);
    shop.companion.arms.drop('left');
    shop.run(0.5, look);
    expect(shop.companion.arms.state('left')).toBe('none');
    expect(fastest).toBeLessThan(4);
  });

  it('waves while the other hand picks up a cup and carries it', async () => {
    const shop = await open();
    shop.companion.arms.play('wave', 'left');
    expect(shop.objects.pickUp('right', 'cupGrip')).toBeNull();
    shop.run(3);
    expect(shop.objects.state('right')).toBe('succeeded');
    const held = shop.objects.poses.get('cup')!.place.clone();
    let most = 0;
    const { high } = make(shop, 'left', () => { most = Math.max(most, shop.objects.poses.get('cup')!.place.distanceTo(held)); });
    expect(high).toBeGreaterThan(0.1);
    expect(most).toBeLessThan(0.03);
    expect(shop.objects.holds('right')).toBe('cup');
  });

  it.each(['left', 'right'] as const)('waves with the %s hand on a seat and stays on it', async (side) => {
    const shop = await open();
    shop.companion.go({ to: 'seat', target: 'benchSeat' });
    for (let second = 0; second < 15 && shop.companion.posture !== 'seated'; second += 1) shop.run(1);
    expect(shop.companion.posture).toBe('seated');
    shop.run(1);
    const [hips, lap] = [shop.bone('hips'), shop.bone(`${other(side)}Hand`)];
    const { high } = make(shop, side);
    expect(high).toBeGreaterThan(0.1);
    expect(shop.companion.seat).toBe('benchSeat');
    expect(shop.bone('hips').distanceTo(hips)).toBeLessThan(0.02);
    expect(shop.bone(`${other(side)}Hand`).distanceTo(lap)).toBeLessThan(0.05);
  });
});
