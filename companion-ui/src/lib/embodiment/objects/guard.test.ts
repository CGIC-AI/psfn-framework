import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { PERSON } from '../reach/posing.js';
import type { Scene, SceneObject } from '../world/scene.js';
import { STUDIO } from '../world/studio.js';
import { SAMPLE, Workshop, type ReadSample } from './figure-fixture.js';

const read: ReadSample = name => readFileSync(resolve(import.meta.dirname, SAMPLE, name));
const RATES = [30, 60, 72, 90, 144] as const;
const DESK = STUDIO.objects.find(({ id }) => id === 'desk')!;
/** The middle of her forearm and of her hand stay at least this far from furniture: most of their own thickness. */
const CLEAR = { arm: 0.028, hand: 0.012 } as const;
/** So much closer an arm gets that forces move, in metres. It never goes through. */
const PRESSED = 0.01;

/** How far a line from one point to another is from a box that is not turned; less than nothing inside. */
function apart({ size, world }: SceneObject, from: Vector3, to: Vector3): number {
  let least = Infinity;
  for (let at = 0; at <= 40; at += 1) {
    const [x, y, z] = from.clone().lerp(to, at / 40).toArray().map((one, axis) => Math.abs(one - world.p[axis]!) - size[axis]! / 2) as [number, number, number];
    const most = Math.max(x, y, z);
    least = Math.min(least, most < 0 ? most : Math.hypot(Math.max(x, 0), Math.max(y, 0), Math.max(z, 0)));
  }
  return least;
}

describe.each(['left', 'right'] as const)('the %s arm at furniture', (side) => {
  const out = side === 'left' ? -1 : 1;
  const open = async (desk: SceneObject, yields: boolean, rate = 60) => {
    const scene: Scene = { ...STUDIO, objects: [desk] };
    const shop = await Workshop.open(read, { scene });
    shop.objects.yields(side, yields);
    /** Leads the wrist somewhere as a person would, and watches every picture on the way. Gives back how far it is from there. */
    const lead = (x: number, y: number, z: number, seconds = 1): number => {
      const goal = new Vector3(x, y, z * out);
      shop.companion.posing!.reach(`${side}Hand`, goal, { owner: PERSON });
      const clear = (less = 0): void => {
        const [elbow, wrist, tip] = [shop.bone(`${side}LowerArm`), shop.bone(`${side}Hand`), shop.bone(`${side}MiddleDistal`)];
        if (!shop.objects.room.poses.has('desk')) return;
        expect(apart(desk, elbow, wrist)).toBeGreaterThan(CLEAR.arm - less);
        expect(apart(desk, wrist, tip)).toBeGreaterThan(CLEAR.hand - less);
      };
      // Each of her own steps, also those that no picture shows. An arm that forces press against the edge is closer for a moment.
      shop.companion.stepped = () => { clear(yields ? PRESSED : 0); };
      for (let picture = 0; picture < Math.round(seconds * rate); picture += 1) {
        // One of them comes a quarter of a second late.
        shop.picture(picture === 5 && rate !== 60 ? 0.25 : 1 / rate, () => { clear(yields ? PRESSED : rate === 60 ? 0 : 0.004); });
      }
      shop.companion.stepped = null;
      return shop.bone(`${side}Hand`).distanceTo(goal);
    };
    return { shop, lead };
  };

  it.each([...RATES.map(rate => ['the pose', false, rate] as const), ...RATES.map(rate => ['forces', true, rate] as const)])('never goes into the desk, slides along it and comes back, led by %s (%s) at %i Hz', async (_, yields, rate) => {
    const { shop, lead } = await open(DESK, yields, rate);
    const { objects } = shop;
    lead(1.5, 0.95, 0.15);
    // Into the top, then along under it: the hand lies on the desk and goes along with what leads it.
    expect(lead(1.5, 0.6, 0.15)).toBeGreaterThan(0.2);
    expect(objects.blocked(side)).toBe(true);
    const before = shop.bone(`${side}Hand`);
    lead(1.5, 0.6, 0.35);
    const after = shop.bone(`${side}Hand`);
    expect((after.z - before.z) * out).toBeGreaterThan(0.1);
    expect(after.y).toBeGreaterThan(0.76);
    lead(1.45, 0.3, 0.3);
    lead(1.25, 0.6, 0.3);
    // Against the front, and from there over the edge.
    expect(lead(1.6, 0.5, 0.2)).toBeGreaterThan(0.2);
    expect(lead(1.6, 0.9, 0.2)).toBeLessThan(0.003);
    expect(lead(1.3, 0.5, 0)).toBeLessThan(0.003);
    expect(objects.blocked(side)).toBe(false);
    lead(1.6, 0.55, 0.1);
    objects.room.remove('desk');
    expect(lead(1.6, 0.55, 0.1)).toBeLessThan(0.003);
    expect(objects.failure(side)).toBeNull();
  });

  it('shows nothing inside the desk between two steps either', async () => {
    const { shop, lead } = await open(DESK, false);
    lead(1.5, 0.95, 0.15);
    for (const [x, y, z] of [[1.5, 0.6, 0.15], [1.5, 0.6, 0.35], [1.6, 0.9, 0.2], [1.6, 0.5, 0.2]] as const) {
      shop.companion.posing!.reach(`${side}Hand`, new Vector3(x, y, z * out), { owner: PERSON });
      for (let picture = 0; picture < 73; picture += 1) shop.picture(1 / 73, () => {
        const [elbow, wrist, tip] = [shop.bone(`${side}LowerArm`), shop.bone(`${side}Hand`), shop.bone(`${side}MiddleDistal`)];
        expect(apart(DESK, elbow, wrist)).toBeGreaterThan(CLEAR.arm - 0.004);
        expect(apart(DESK, wrist, tip)).toBeGreaterThan(CLEAR.hand - 0.004);
      });
    }
    expect(shop.objects.blocked(side)).toBe(true);
  });

  it('does not jump through a thin board', async () => {
    const { shop, lead } = await open({ ...DESK, size: [0.6, 0.02, 1.2], world: { p: [1.7, 0.75, 0], q: [0, 0, 0, 1] }, anchors: [] }, false);
    expect(lead(1.55, 0.95, 0.2)).toBeLessThan(0.003);
    lead(1.55, 0.55, 0.2);
    expect(shop.bone(`${side}Hand`).y).toBeGreaterThan(0.76);
    expect(lead(1.55, 0.95, 0.2)).toBeLessThan(0.003);
  });
});
