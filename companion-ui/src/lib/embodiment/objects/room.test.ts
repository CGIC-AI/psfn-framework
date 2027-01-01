import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vector3 } from 'three';
import { expect, it } from 'vitest';
import type { Scene, SceneObject } from '../world/scene.js';
import { STUDIO } from '../world/studio.js';
import { ObjectRoom } from './room.js';

const CUP = STUDIO.objects.find(({ id }) => id === 'cup')!;
const steps = (room: ObjectRoom, count: number): void => { for (let step = 0; step < count; step += 1) room.step(); };

it('loads Rapier only for a room', () => {
  const files = readdirSync(import.meta.dirname).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'));
  const loads = files.flatMap(file => readFileSync(resolve(import.meta.dirname, file), 'utf8').split('\n')
    .filter(line => line.includes('@dimforge') && !line.startsWith('import type') && !line.startsWith('export type')).map(line => `${file}: ${line.trim()}`));
  expect(loads).toEqual(["room.ts: const rapier = await import('@dimforge/rapier3d-compat');"]);
});

it('leaves what stands where it stands, and lets fall what has nothing below', async () => {
  const floating: SceneObject = { ...CUP, id: 'ball', world: { p: [0, 0.5, 1], q: [0, 0, 0, 1] }, anchors: [] };
  const scene: Scene = { ...STUDIO, objects: [...STUDIO.objects, floating] };
  const room = await ObjectRoom.open(scene);
  steps(room, 120);
  for (const { id, world } of STUDIO.objects) expect(room.poses.get(id)!.place.distanceTo(new Vector3(...world.p))).toBeLessThan(0.002);
  expect(room.poses.get('ball')!.place.y).toBeCloseTo(0.05, 2);
  // Without the desk the cup falls too; nobody had it in the hand, so it stays on the floor.
  room.remove('desk');
  expect(room.poses.has('desk')).toBe(false);
  steps(room, 120);
  expect(room.poses.get('cup')!.place.y).toBeLessThan(0.1);
  room.dispose();
});

it('calls a thing settled after twelve slow steps in a row, and not before', async () => {
  const room = await ObjectRoom.open(STUDIO);
  steps(room, 20);
  const cup = room.props.get('cup')!;
  const hand = room.world.createRigidBody(room.rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(1.45, 0.81, 0.12));
  room.tie(cup, hand);
  steps(room, 2);
  room.release(cup);
  let [calm, fast] = [0, 0];
  for (let step = 0; step < 60 && !room.rests(cup); step += 1) {
    room.step();
    const { x, y, z } = cup.body.linvel();
    if (Math.hypot(x, y, z) < 0.05) calm += 1; else [calm, fast] = [0, fast + 1];
  }
  expect([calm, fast < 48]).toEqual([12, true]);
  room.dispose();
});

it('brings back a thing whose place is no number any more', async () => {
  const room = await ObjectRoom.open(STUDIO);
  steps(room, 20);
  const cup = room.props.get('cup')!;
  cup.body.setTranslation({ x: NaN, y: 0, z: 0 }, true);
  steps(room, 30);
  expect(cup.pose.place.distanceTo(new Vector3(...CUP.world.p))).toBeLessThan(0.002);
  // It moves like any other thing again.
  cup.body.setLinvel({ x: 0, y: 2, z: 0 }, true);
  let highest = 0;
  for (let step = 0; step < 90; step += 1) { room.step(); highest = Math.max(highest, cup.pose.place.y); }
  expect(highest).toBeGreaterThan(0.95);
  expect(cup.pose.place.y).toBeCloseTo(0.81, 2);
  room.dispose();
});
