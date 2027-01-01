// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { changeScene, type RoomEdit } from '../documents/room-edits.js';
import { displaced } from './displaced.js';
import { reachOf } from './place.js';
import { Room } from './room.js';
import type { Scene, Transform, Turn } from './scene.js';
import { STUDIO } from './studio.js';

const AHEAD: Turn = [0, 0, 0, 1];
const edit = (room: Room, change: RoomEdit): string[] => [...room.change(changeScene(room.scene, change)!)];
const ELSEWHERE: Transform = { p: [1.5, 0.81, -0.3], q: AHEAD };

describe('a room that is edited', () => {
  it('keeps everything where it is now but what was edited, and its anchors follow', () => {
    const room = new Room(STUDIO);
    room.move('cup', ELSEWHERE);
    const before = room.revision;
    expect(edit(room, { kind: 'move', id: 'bench', world: { p: [-1, 0.23, -1], q: AHEAD } })).toEqual(['bench']);
    expect(room.revision).toBeGreaterThan(before);
    expect(room.place('cup')).toEqual(ELSEWHERE);
    expect(room.anchor('benchSeat')!.world.p).toEqual([-1, 0.46, -0.95]);
    expect(edit(room, { kind: 'move', id: 'cup', world: { p: [1.5, 0.81, 0.3], q: AHEAD } })).toEqual(['cup']);
    expect(room.place('cup')!.p).toEqual([1.5, 0.81, 0.3]);
  });

  it('lets a thing grow where somebody has carried it', () => {
    const room = new Room(STUDIO);
    room.move('cup', ELSEWHERE);
    expect(edit(room, { kind: 'resize', id: 'cup', size: [0.08, 0.2, 0.08] })).toEqual(['cup']);
    expect(room.place('cup')!.p[1]).toBeCloseTo(0.86, 9);
    expect(room.place('cup')!.p[0]).toBe(1.5);
  });

  it('knows nothing any more of what is gone, and at once what is new', () => {
    const room = new Room(STUDIO);
    expect(edit(room, { kind: 'remove', id: 'cup' })).toEqual([]);
    expect([room.place('cup'), room.anchor('cupGrip'), room.move('cup', ELSEWHERE)]).toEqual([null, null, false]);
    expect([...room.change(STUDIO)]).toEqual(['cup']);
    expect(room.place('cup')).toEqual(STUDIO.objects[2]!.world);
  });
});

it('measures how far something reaches, however it is turned', () => {
  const turn: Turn = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  expect(reachOf({ shape: 'box', size: [1, 2, 3] }, turn).map(one => one.toFixed(6))).toEqual(['1.000000', '0.500000', '1.500000']);
  expect(reachOf({ shape: 'cylinder', size: [1, 4, 1] }, [0, Math.sin(0.3), 0, Math.cos(0.3)]).map(one => one.toFixed(6))).toEqual(['0.500000', '2.000000', '0.500000']);
});

describe('where she goes when something takes her place', () => {
  const bulk = { radius: 0.24, height: 1.65 };
  const here = { x: 0, z: 0, yaw: 1 };
  const withBox = (x: number, y: number, z: number, size: readonly [number, number, number] = [0.5, 0.5, 0.5]): Room => {
    const scene: Scene = { ...STUDIO, objects: [...STUDIO.objects, { id: 'box', shape: 'box', size, world: { p: [x, y, z], q: AHEAD }, mass: 0, anchors: [] }] };
    return new Room(scene);
  };
  const BOX = new Set(['box']);

  it('stays beside it, below it, and next to what was there before', () => {
    expect(displaced(withBox(0.55, 0.25, 0), bulk, here, null, BOX)).toBeNull();
    expect(displaced(withBox(0, 2.5, 0), bulk, here, null, BOX)).toBeNull();
    expect(displaced(withBox(0, 0.25, 0), bulk, here, null, new Set(['cup']))).toBeNull();
  });

  it('takes the nearest place with room around it, and says when there is none', () => {
    const to = displaced(withBox(0.2, 0.25, 0), bulk, here, null, BOX);
    expect(to).toMatchObject({ yaw: 1 });
    if (to === null || to === 'full') throw new Error('unreachable');
    expect(to.x).toBeLessThan(-0.05 - 0.24);
    expect(Math.hypot(to.x, to.z)).toBeLessThan(0.45);
    expect(displaced(withBox(0, 0.5, 0, [6, 1, 6]), bulk, here, null, BOX)).toBe('full');
  });

  it('leaves somebody on a seat alone until something reaches into her or the seat is gone', () => {
    // Her feet are in front of the bench.
    const feet = { x: 0, z: -1.2, yaw: 0 };
    expect(displaced(withBox(0, 0.3, -0.8), bulk, feet, 'benchSeat', BOX)).toBeNull();
    expect(displaced(withBox(0.1, 0.7, -1.6), bulk, feet, 'benchSeat', BOX)).not.toBeNull();
    const room = new Room(STUDIO);
    expect(displaced(room, bulk, feet, 'benchSeat', new Set(edit(room, { kind: 'move', id: 'bench', world: { p: [0, 0.23, -1.7], q: AHEAD } })))).toBeNull();
    expect(displaced(room, bulk, feet, 'benchSeat', new Set(edit(room, { kind: 'move', id: 'bench', world: { p: [0, 0.23, -1.3], q: AHEAD } })))).not.toBeNull();
  });
});
