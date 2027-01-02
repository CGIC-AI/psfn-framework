import { describe, expect, it } from 'vitest';
import { POSED, POSE_SCHEMA, parsePose } from './reach/saved-pose.js';
import { isSame, misplaced, movedIn, rootAt, type StageState } from './state.js';
import { Room } from './world/room.js';
import { parseTransform, type Transform } from './world/scene.js';
import { STUDIO } from './world/studio.js';

const CUP = STUDIO.objects.find(({ id }) => id === 'cup')!.world;
const ELSEWHERE: Transform = { p: [1.5, 0.81, -0.3], q: [0, 0, 0, 1] };
const HERE: StageState = { root: rootAt({ x: 0, z: 0, yaw: 1 }), posture: 'standing', garments: [], shape: {}, props: [] };

describe('The state of the stage', () => {
  it('takes the same place for the same, also with the opposite quaternion', () => {
    const { p, q: [x, y, z, w] } = CUP;
    expect(isSame(CUP, { p: [p[0] + 0.0005, p[1], p[2]], q: [-x, -y, -z, -w] })).toBe(true);
    expect(isSame(CUP, { p: [p[0] + 0.002, p[1], p[2]], q: CUP.q })).toBe(false);
    expect(isSame(CUP, { p, q: [0, Math.sin(0.8), 0, Math.cos(0.8)] })).toBe(false);
  });

  it('tells only what stands elsewhere, and keeps the numbers of what nobody touched since', () => {
    const room = new Room(STUDIO);
    const where = (cup: Transform) => (id: string): Transform => id === 'cup' ? cup : STUDIO.objects.find(one => one.id === id)!.world;
    expect(movedIn(room, where(CUP), [])).toEqual([]);
    expect(movedIn(room, where(ELSEWHERE), [])).toEqual([{ id: 'cup', world: ELSEWHERE }]);
    const before = { id: 'cup', world: ELSEWHERE };
    const sunk: Transform = { ...ELSEWHERE, p: [1.5, 0.8098, -0.3] };
    expect(movedIn(room, where(sunk), [before])[0]).toBe(before);
  });

  it.each<[string, Partial<StageState>, RegExp | null]>([
    ['one that fits', { props: [{ id: 'cup', world: ELSEWHERE }] }, null],
    ['a seat', { posture: 'seated', seat: 'benchSeat' }, null],
    ['sitting on nothing', { posture: 'seated' }, /seat belong together/u],
    ['a seat while standing', { seat: 'benchSeat' }, /seat belong together/u],
    ['a seat that is none', { posture: 'seated', seat: 'deskPad' }, /no seat "deskPad"/u],
    ['a thing that is not there', { props: [{ id: 'vase', world: ELSEWHERE }] }, /no "vase"/u],
    ['furniture that moves', { props: [{ id: 'desk', world: ELSEWHERE }] }, /no "desk"/u],
    ['a place behind the wall', { root: rootAt({ x: 4, z: 0, yaw: 0 }) }, /outside/u],
  ])('judges %s', (_, change, answer) => {
    const why = misplaced({ ...HERE, ...change }, STUDIO);
    if (answer) expect(why).toMatch(answer); else expect(why).toBeNull();
  });

  it('reads back to the last digit what it has written, however often', () => {
    for (let yaw = -3; yaw < 3; yaw += 0.0137) {
      const root = rootAt({ x: 1, z: yaw, yaw });
      expect(parseTransform(JSON.parse(JSON.stringify(root)))).toEqual(root);
      const pose = { schema: POSE_SCHEMA, height: 0.8, hips: [0, 0.8, 0], bones: { [POSED[1]!]: root.q }, pins: [] };
      expect(parsePose(JSON.parse(JSON.stringify(pose)))).toEqual(pose);
    }
  });
});
