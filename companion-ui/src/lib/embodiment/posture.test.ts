import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Box3, Vector3 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Side } from './hands.js';
import { SAMPLE, Workshop } from './objects/figure-fixture.js';
import { Stoop } from './stoop.js';
import { relaxed } from './upright.js';
import { STUDIO } from './world/studio.js';

const open = () => Workshop.open(name => readFileSync(resolve(import.meta.dirname, 'objects', SAMPLE, name)));
const SIDES = ['left', 'right'] as const;
const legOf = (shop: Workshop, side: Side): readonly [Vector3, Vector3, Vector3] => [shop.bone(`${side}UpperLeg`), shop.bone(`${side}LowerLeg`), shop.bone(`${side}Foot`)];
/** How far the knee that is bent more is bent, in degrees. */
const bend = (shop: Workshop): number => Math.max(...SIDES.map((side) => {
  const [thigh, knee, ankle] = legOf(shop, side);
  return knee.clone().sub(thigh).angleTo(ankle.sub(knee)) * 180 / Math.PI;
}));
const { size, world } = STUDIO.objects.find(({ id }) => id === 'desk')!;
const DESK = new Box3().setFromCenterAndSize(new Vector3(...world.p), new Vector3(...size));
/** How thick a shin and a knee are, in metres. */
const LEG = 0.055;
/** How far her legs are from the desk at least. */
const clear = (shop: Workshop): number => Math.min(...SIDES.flatMap((side) => {
  const [thigh, knee, ankle] = legOf(shop, side);
  return [0.25, 0.5, 0.75, 1].flatMap(share => [thigh.clone().lerp(knee, share), knee.clone().lerp(ankle, share)]).map(place => DESK.distanceToPoint(place) - LEG);
}));

// Her clock follows the real one, and a busy machine would skip parts of what she does.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('how she stands', () => {
  it('leaves a leg that is meant to be straight nearly so, and one that crouches as it is', () => {
    expect(relaxed(0)).toBe(0);
    expect(relaxed(0.02)).toBeLessThan(0.004);
    expect(relaxed(0.08)).toBe(0.08);
    for (let bent = 0; bent < 0.1; bent += 0.001) {
      expect(relaxed(bent)).toBeLessThanOrEqual(bent);
      expect(relaxed(bent + 0.001) - relaxed(bent)).toBeGreaterThanOrEqual(0);
      expect(relaxed(bent + 0.001) - relaxed(bent)).toBeLessThan(0.003);
    }
  });

  it('stands on straight legs while she does nothing, with her feet on the ground', async () => {
    const shop = await open();
    let [most, slid] = [0, 0];
    const foot = shop.bone('leftFoot');
    shop.run(8, () => { most = Math.max(most, bend(shop)); slid = Math.max(slid, Math.abs(shop.bone('leftFoot').y - foot.y)); });
    expect(most).toBeLessThan(17);
    expect(slid).toBeLessThan(0.01);
  });

  it.each(SIDES)('bends over the desk and not at her knees, which stay away from it, with the %s hand', async (side) => {
    const shop = await open();
    let [most, nearest, back] = [0, Infinity, 0];
    const feet = SIDES.map(one => shop.bone(`${one}Foot`));
    let slid = 0;
    let last = shop.bone('hips');
    const look = () => {
      most = Math.max(most, bend(shop));
      nearest = Math.min(nearest, clear(shop));
      SIDES.forEach((one, at) => { slid = Math.max(slid, shop.bone(`${one}Foot`).distanceTo(feet[at]!)); });
      const hips = shop.bone('hips');
      back = Math.max(back, hips.distanceTo(last) * 60);
      last = hips;
    };
    expect(shop.objects.pickUp(side, 'cupGrip')).toBeNull();
    shop.run(4, look);
    expect(shop.objects.state(side)).toBe('succeeded');
    expect(shop.objects.place(side, 'deskPad')).toBeNull();
    shop.run(4, look);
    expect(shop.objects.state(side)).toBe('succeeded');
    expect(most).toBeLessThan(25);
    expect(nearest).toBeGreaterThan(0.05);
    expect(slid).toBeLessThan(0.02);
    // Nothing about her jumps.
    expect(back).toBeLessThan(0.5);
    expect(shop.companion.posing!.held).toEqual([]);
  });

  it('bows to what is in front of her and not to what is behind her or out of reach at her side', async () => {
    const shop = await open();
    const stoop = new Stoop(shop.vrm, shop.companion.size);
    const chest = shop.bone('leftUpperArm');
    /** How far her shoulders come forward for a hand that is led there, in metres. She looks along +x, and her left is at -z. */
    const bows = (x: number, y: number, z: number): number => {
      const goal = chest.clone().add(new Vector3(x, y, z));
      const before = shop.vrm.humanoid.getNormalizedBoneNode('leftUpperArm')!.getWorldPosition(new Vector3()).x;
      for (let step = 0; step < 120; step += 1) { stoop.restore(); stoop.pose(1 / 60, { left: goal, right: null }); }
      const after = shop.vrm.humanoid.getNormalizedBoneNode('leftUpperArm')!.getWorldPosition(new Vector3()).x;
      for (let step = 0; step < 120; step += 1) { stoop.restore(); stoop.pose(1 / 60, null); }
      return after - before;
    };
    expect(bows(0.35, -0.4, 0)).toBeGreaterThan(0.05);
    expect(bows(0.1, -0.2, 0)).toBeLessThan(0.005);
    expect(bows(-0.6, 0, 0)).toBeLessThan(0.005);
    expect(bows(0, 0.1, -0.7)).toBeLessThan(0.03);
  });

  it('keeps her legs away from the desk on her way to it', async () => {
    const shop = await open();
    shop.companion.go({ to: 'seat', target: 'benchSeat' });
    for (let second = 0; second < 15 && shop.companion.posture !== 'seated'; second += 1) shop.run(1);
    expect(shop.companion.posture).toBe('seated');
    shop.companion.go({ to: 'standing' });
    for (let second = 0; second < 8 && shop.companion.posture !== 'standing'; second += 1) shop.run(1);
    shop.companion.go({ to: 'approach', target: 'deskFront' });
    let nearest = Infinity;
    for (let second = 0; second < 15 && shop.companion.going === 'going'; second += 1) shop.run(1, () => { nearest = Math.min(nearest, clear(shop)); });
    expect(shop.companion.going).toBe('there');
    expect(shop.bone('hips').distanceTo(new Vector3(1.12, shop.bone('hips').y, 0))).toBeLessThan(0.05);
    expect(nearest).toBeGreaterThan(0.05);
    expect(bend(shop)).toBeLessThan(20);
  });
});
