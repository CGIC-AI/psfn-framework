// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { Vector3 } from 'three';
import { loadModel } from '../load-model.js';
import { humanoidModel } from '../model-fixture.js';
import { SAMPLE, Workshop } from '../objects/figure-fixture.js';
import { Lap } from './lap.js';
import { Room } from './room.js';
import { STUDIO } from './studio.js';

it('pushes loose cloth out of her legs and up onto the seat, and leaves it alone elsewhere', async () => {
  const vrm = (await loadModel(humanoidModel('1'), new AbortController().signal)).vrm!;
  vrm.scene.updateMatrixWorld();
  const lap = new Lap(vrm, 0.06);
  lap.follow(new Room(STUDIO), 'benchSeat');
  const [collider] = lap.group.colliders;
  const way = new Vector3();
  const deep = (x: number, y: number, z: number): number => collider!.shape.calculateCollision(collider!.colliderMatrix, new Vector3(x, y, z), 0.01, way);
  // Just below the top of the bench.
  expect(deep(0.4, 0.4, -1.6)).toBeCloseTo(-0.09, 6);
  expect(way.toArray()).toEqual([0, 1, 0]);
  // A little behind its front edge and far below: forwards is nearer.
  expect(deep(0.4, 0.05, -1.38)).toBeCloseTo(-0.035, 6);
  expect(way.z).toBeCloseTo(1);
  expect(deep(0.4, 0.6, -1.6)).toBeCloseTo(0);
  const knee = vrm.humanoid.getRawBoneNode('leftLowerLeg')!.getWorldPosition(new Vector3());
  expect(deep(knee.x, knee.y, knee.z + 0.05)).toBeLessThan(-0.04);
  expect(way.z).toBeCloseTo(1);
  // The same for cloth that only knows round volumes: the top of the seat is at the same height.
  const rolls = lap.volumes.slice(-4);
  for (const [x, y, , radius, far, , , same] of rolls as [number, number, number, number, number, number, number, number][]) {
    expect(y + radius).toBeCloseTo(0.48, 6);
    expect(same).toBe(radius);
    expect(Math.abs(x - far) + 2 * radius).toBeCloseTo(1.24, 6);
  }
});

it('lays a skirt over her knees and onto the seat, and lets it hang again when she is up', async () => {
  const shop = await Workshop.open(name => readFileSync(resolve(import.meta.dirname, '../objects', SAMPLE, name)));
  const { companion, room, vrm } = shop;
  const hems = [...Array(12).keys()].map(line => vrm.scene.getObjectByName(`skirt-${line + 1}-5`)!);
  const places = (): Vector3[] => { vrm.scene.updateMatrixWorld(); return hems.map(hem => hem.getWorldPosition(new Vector3())); };
  const hanging = places();
  expect(companion.go({ to: 'seat', target: 'benchSeat' })).toBe(true);
  shop.run(12);
  expect(companion.posture).toBe('seated');
  const lying = places();
  const bench = room.place('bench')!.p;
  const [top, front] = [0.46, bench[2] + 0.225];
  // The front falls over her knees, and nothing hangs into the bench.
  const knee = shop.bone('leftLowerLeg');
  expect(lying[0]!.z).toBeGreaterThan(knee.z);
  expect(lying[0]!.z).toBeGreaterThan(front + 0.1);
  for (const { x, y, z } of lying) expect(y > top || Math.abs(x) > 0.6 || Math.abs(z - bench[2]) > 0.225).toBe(true);
  expect(companion.go({ to: 'standing' })).toBe(true);
  shop.run(5);
  expect(companion.posture).toBe('standing');
  const around = (all: readonly Vector3[], share: (one: Vector3) => number): number => Math.max(...all.map(share)) - Math.min(...all.map(share));
  const again = places();
  expect(Math.abs(Math.max(...again.map(({ y }) => y)) - Math.max(...hanging.map(({ y }) => y)))).toBeLessThan(0.05);
  expect(around(again, ({ y }) => y)).toBeLessThan(0.1);
});

it('moves the ears and the tail of the sample with what she feels, and keeps the tail out of the bench and her legs while she sits', async () => {
  const shop = await Workshop.open(name => readFileSync(resolve(import.meta.dirname, '../objects', SAMPLE, name)));
  const { companion, room, vrm } = shop;
  const place = (name: string): Vector3 => { vrm.scene.updateMatrixWorld(); return vrm.scene.getObjectByName(name)!.getWorldPosition(new Vector3()); };
  const feel = (expression: 'neutral' | 'joy' | 'sadness' | 'fear'): { readonly tail: number; readonly ear: number } => {
    companion.act({ id: `${expression} ${companion.posture}`, timestamp: '', provenance: 'chosen', expression, intensity: 1, holdMs: 60_000 } as Parameters<typeof companion.act>[0]);
    shop.run(3);
    // How high the tail ends over where it grows, and how far the tip of an ear stands out above its root.
    return { tail: place('tail-7').y - place('tail-1').y, ear: vrm.scene.getObjectByName('ear-left-1')!.localToWorld(new Vector3(0, 0.1, 0)).y - place('ear-left-1').y };
  };
  const calm = feel('neutral');
  const joy = feel('joy');
  expect(joy.tail).toBeGreaterThan(calm.tail + 0.08);
  expect(feel('sadness').tail).toBeLessThan(calm.tail - 0.03);
  expect(feel('fear').ear).toBeLessThan(calm.ear - 0.01);

  feel('neutral');
  expect(companion.go({ to: 'seat', target: 'benchSeat' })).toBe(true);
  shop.run(12);
  expect(companion.posture).toBe('seated');
  const [, , deep] = room.place('bench')!.p;
  const links = [2, 3, 4, 5, 6, 7];
  for (const feeling of ['neutral', 'joy', 'sadness', 'fear'] as const) {
    feel(feeling);
    shop.run(2, () => {
      const [hip, knee] = [shop.bone('leftUpperLeg'), shop.bone('leftLowerLeg')];
      for (const link of links) {
        const { x, y, z } = place(`tail-${link}`);
        // It is about 4 cm thick around its bones, and furniture is felt to its own surface.
        if (Math.abs(x) < 0.6 && Math.abs(z - deep) < 0.225) expect(y, `${feeling}: tail-${link}`).toBeGreaterThan(0.46 + 0.02);
        expect(y > hip.y - 0.1 && z > Math.min(hip.z + 0.05, knee.z), `${feeling}: tail-${link} lies in her lap`).toBe(false);
      }
    });
  }
}, 30_000);
