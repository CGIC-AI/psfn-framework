// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Floor, gapTo, obstaclesIn, type Spot } from './navigate.js';
import { headingOf } from './place.js';
import { Room } from './room.js';
import type { Scene, SceneObject, Turn } from './scene.js';
import { STUDIO } from './studio.js';

const turned = (yaw: number): Turn => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
const box = (id: string, [x, z]: Spot, [width, depth]: Spot, yaw = 0): SceneObject =>
  ({ id, shape: 'box', size: [width, 1, depth], world: { p: [x, 0.5, z], q: turned(yaw) }, mass: 0, anchors: [] });
const roomOf = (...objects: SceneObject[]): Room => new Room({ ...STUDIO, objects } satisfies Scene);
const floorOf = (room: Room, clear = 0.25): Floor => new Floor(room.scene.size, obstaclesIn(room, 1.6), clear);
const long = (way: readonly Spot[]): number => way.slice(1).reduce((sum, [x, z], at) => sum + Math.hypot(x - way[at]![0], z - way[at]![1]), 0);

describe('Room', () => {
  it('takes the anchors along with the object they belong to', () => {
    const room = new Room(STUDIO);
    expect(room.anchor('deskFront')!.world.p.map(at => +at.toFixed(6))).toEqual([1.12, 0, 0]);
    expect(headingOf(room.anchor('deskFront')!.world.q)).toBeCloseTo(Math.PI / 2, 9);
    // The grip is on the side of the cup that is nearest to whoever stands at the desk.
    expect(room.anchor('cupGrip')!.world.p[0]).toBeCloseTo(1.5, 9);
    expect(room.move('cup', { p: [0, 1, 0], q: turned(Math.PI) })).toBe(true);
    expect(room.anchor('cupGrip')!.world.p[2]).toBeCloseTo(0.04, 9);
    expect(room.revision).toBe(1);
    expect(room.move('cup', { p: [Number.NaN, 1, 0], q: turned(0) })).toBe(false);
    expect(room.move('lamp', { p: [0, 1, 0], q: turned(0) })).toBe(false);
    expect(room.revision).toBe(1);
    expect(STUDIO.objects[2]!.world.p).toEqual([1.54, 0.81, 0.12]);
  });
});

describe('Floor', () => {
  it('measures the way past a turned box and past a round one', () => {
    const [turnedBox, round] = obstaclesIn(roomOf(box('a', [0, 0], [1, 1], Math.PI / 4), { ...STUDIO.objects[2]!, size: [0.4, 1, 0.4], world: { p: [2, 0.5, 0], q: turned(1) } }), 1.6);
    expect(gapTo(turnedBox!, [0, 2])).toBeCloseTo(2 - Math.SQRT1_2, 6);
    expect(gapTo(turnedBox!, [-3, 1], [3, 1])).toBeCloseTo(1 - Math.SQRT1_2, 6);
    expect(gapTo(turnedBox!, [-3, 0], [3, 0])).toBe(0);
    expect(gapTo(turnedBox!, [0.1, 0])).toBe(0);
    expect(gapTo(round!, [2, 2])).toBeCloseTo(1.8, 6);
  });

  it('sees over a carpet and under a lamp', () => {
    const flat = { ...box('rug', [0, 0], [1, 1]), size: [1, 0.01, 1], world: { p: [0, 0.005, 0], q: turned(0) } } as const;
    const high = { ...box('lamp', [0, 0], [1, 1]), world: { p: [0, 2.4, 0], q: turned(0) } } as const;
    expect(obstaclesIn(roomOf(flat, high), 1.6)).toEqual([]);
  });

  it('goes straight where it can, and otherwise around with room on every side', () => {
    const table = box('table', [0, 0], [2, 1]);
    const room = roomOf(table);
    expect(floorOf(room).path([-2, 2], [2, 2])).toEqual([[-2, 2], [2, 2]]);
    const [from, to] = [[-2, 0.1], [2, 0]] as const;
    const way = floorOf(room).path(from, to)!;
    expect(way[0]).toEqual(from);
    expect(way.at(-1)).toEqual(to);
    way.slice(1).forEach((spot, at) => { expect(gapTo(obstaclesIn(room, 1.6)[0]!, way[at]!, spot)).toBeGreaterThan(0.245); });
    // Around two corners, and not much longer than a string would be.
    expect(way.length).toBeLessThanOrEqual(5);
    expect(long(way)).toBeLessThan(4.7);
    expect(floorOf(roomOf(table)).path(from, to)).toEqual(way);
    // Something in a far corner has no say in it.
    expect(floorOf(roomOf(box('far', [2.8, 2.8], [0.1, 0.1]), table)).path(from, to)).toEqual(way);
  });

  it('keeps exactly the room she is given at every corner it goes around, and takes the same one of two equal ways', () => {
    const table = box('table', [0, 0], [2, 1]);
    const obstacle = obstaclesIn(roomOf(table), 1.6)[0]!;
    for (const [radius, spare] of [[0.2, 0.03], [0.275, 0.03]] as const) {
      const way = floorOf(roomOf(table), radius + spare).path([-2, 0], [2, 0])!;
      const gaps = way.slice(1).map((spot, at) => gapTo(obstacle, way[at]!, spot));
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(radius + spare);
      // No further out than the width of a cell.
      expect(Math.min(...gaps)).toBeLessThan(radius + spare + 0.1);
      // Above and below the table are equally long; the cell with the smaller number decides.
      const corners = way.slice(1, -1).map(([, z]) => Math.sign(z));
      expect(new Set(corners)).toEqual(new Set([-1]));
      expect(floorOf(roomOf(table), radius + spare).path([-2, 0], [2, 0])).toEqual(way);
    }
  });

  it('never squeezes between two things that touch at a corner, and finds no way out of a closed room', () => {
    const wall = (...gaps: boolean[]): SceneObject[] => gaps.flatMap((open, at) => open ? [] : [box(`w${at}`, [0, -2.5 + at], [0.2, 1])]);
    expect(floorOf(roomOf(...wall(false, false, false, false, false, false))).path([-1, 0], [1, 0])).toBeNull();
    const through = floorOf(roomOf(...wall(false, false, true, false, false, false))).path([-1, 2], [1, 2])!;
    expect(through.some(([x, z]) => Math.abs(x) < 0.5 && z > -0.9 && z < 0)).toBe(true);
    // Half a metre is less than she needs.
    expect(floorOf(roomOf(...wall(false, false, true, false, false, false)), 0.51).path([-1, 2], [1, 2])).toBeNull();
    expect(floorOf(roomOf(box('a', [-0.5, -1.5], [1, 3]), box('b', [0.5, 1.5], [1, 3])), 0.05).path([-0.5, 0.5], [0.5, -0.5])).toBeNull();
  });

  it('refuses a goal that is too close to something or to the wall, and can leave such a spot', () => {
    const room = roomOf(box('table', [0, 0], [2, 1]));
    expect(floorOf(room).path([-2, 0], [0, 0.7])).toBeNull();
    expect(floorOf(room).path([-2, 0], [2.9, 0])).toBeNull();
    const way = floorOf(room).path([0, 0.6], [0, -1])!;
    expect(gapTo(obstaclesIn(room, 1.6)[0]!, way[0]!, way[1]!)).toBeGreaterThan(0.099);
    expect(floorOf(room).path([0, 0], [0, 2])).toBeNull();
  });

  it('reaches both places of the studio with the widest figure', () => {
    const room = new Room(STUDIO);
    const floor = floorOf(room, 0.275);
    for (const id of ['benchFront', 'deskFront']) {
      const { p: [x, , z] } = room.anchor(id)!.world;
      expect(floor.path([-1.5, 1.5], [x, z]), id).not.toBeNull();
    }
  });
});
