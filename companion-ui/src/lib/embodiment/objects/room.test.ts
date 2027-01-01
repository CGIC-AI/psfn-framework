import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vector3 } from 'three';
import { expect, it } from 'vitest';
import { changeScene, type RoomEdit } from '../documents/room-edits.js';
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

const edited = (edit: RoomEdit, scene: Scene = STUDIO): Scene => changeScene(scene, edit)!;
const stands = (room: ObjectRoom, id: string): number => room.poses.get(id)!.place.y;

it('builds only what an edit has changed, and goes on with everything else', async () => {
  const room = await ObjectRoom.open(STUDIO);
  steps(room, 20);
  const [cup, pose] = [room.props.get('cup')!, room.poses.get('desk')!];
  const box: SceneObject = { id: 'box', shape: 'box', size: [0.1, 0.1, 0.1], world: { p: [0, 0.5, 1], q: [0, 0, 0, 1] }, mass: 1, anchors: [] };
  const scene = edited({ kind: 'resize', id: 'desk', size: [0.6, 0.5, 1.2] }, edited({ kind: 'add', object: box }));
  room.change(scene, id => scene.objects.find(object => object.id === id)!.world);
  room.put('desk', scene.objects[1]!.world);
  room.settle(new Set(['desk', 'box']));
  expect([room.props.get('cup'), room.poses.get('desk')]).toEqual([cup, pose]);
  steps(room, 90);
  // The desk is lower now, and the cup with it.
  expect(stands(room, 'cup')).toBeCloseTo(0.55, 2);
  expect(stands(room, 'box')).toBeCloseTo(0.05, 2);
  // What weighs nothing stands still from now on, also in the air.
  const light = edited({ kind: 'weigh', id: 'box', mass: 0 }, scene);
  room.change(light, id => light.objects.find(object => object.id === id)!.world);
  expect([room.props.has('box'), room.poses.has('box')]).toEqual([false, true]);
  room.change(STUDIO, () => box.world);
  expect(room.poses.has('box')).toBe(false);
  room.dispose();
});

it('sets a thing down on top of what has come into its place, and wakes what stood on a thing that was moved', async () => {
  const tray: SceneObject = { id: 'tray', shape: 'box', size: [0.4, 0.04, 0.4], world: { p: [0, 0.48, -1.6], q: [0, 0, 0, 1] }, mass: 2, anchors: [] };
  const room = await ObjectRoom.open({ ...STUDIO, objects: [...STUDIO.objects, tray] });
  room.put('cup', { p: [0, 0.55, -1.6], q: [0, 0, 0, 1] });
  steps(room, 200);
  expect(room.props.get('cup')!.body.isSleeping()).toBe(true);
  room.put('tray', { p: [0, 0.02, 1.6], q: [0, 0, 0, 1] });
  room.settle(new Set(['tray']));
  steps(room, 90);
  expect(stands(room, 'cup')).toBeCloseTo(0.51, 2);
  // The desk is pushed to where the cup stands. Inside of it the cup would be thrown about.
  room.put('bench', { p: [0, 0.23, 2], q: [0, 0, 0, 1] });
  room.put('desk', { p: [0, 0.38, -1.6], q: [0, 0, 0, 1] });
  room.settle(new Set(['bench', 'desk']));
  let highest = 0;
  for (let step = 0; step < 90; step += 1) { room.step(); highest = Math.max(highest, stands(room, 'cup')); }
  expect(stands(room, 'cup')).toBeCloseTo(0.81, 2);
  expect(highest).toBeLessThan(0.82);
  room.dispose();
});
