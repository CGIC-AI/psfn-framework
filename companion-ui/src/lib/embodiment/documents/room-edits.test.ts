// @vitest-environment node
import { expect, it } from 'vitest';
import { parseScene, type SceneObject } from '../world/scene.js';
import { STUDIO } from '../world/studio.js';
import { sampleWorld } from './fixture.js';
import { History } from './history.js';
import { changeScene, editRoom, roomProblems, startProblems, type RoomEdit } from './room-edits.js';
import { brokenReferences } from './world.js';

const world = sampleWorld({ bytes: 10, sha256: 'a'.repeat(64) });
const standing = { ...world, snapshot: { ...world.snapshot, posture: 'standing' as const, seat: undefined } };
const STOOL: SceneObject = { id: 'stool', shape: 'cylinder', size: [0.4, 0.5, 0.4], world: { p: [-2, 0.25, 0], q: [0, 0, 0, 1] }, mass: 0, anchors: [] };
const find = (scene: typeof STUDIO, id: string): SceneObject => scene.objects.find(object => object.id === id)!;

it('adds, moves, resizes, weighs and removes without touching the room it began with', () => {
  const before = JSON.stringify(STUDIO);
  const edits: RoomEdit[] = [
    { kind: 'add', object: STOOL }, { kind: 'move', id: 'stool', world: { p: [-2, 0.25, 1], q: [0, 0, 0, 1] } },
    { kind: 'weigh', id: 'stool', mass: 3 }, { kind: 'resize', id: 'stool', size: [0.5, 0.7, 0.5] },
    { kind: 'anchors', id: 'stool', anchors: [{ id: 'stoolTop', kind: 'surface', local: { p: [0, 0.35, 0], q: [0, 0, 0, 1] } }] },
  ];
  const after = edits.reduce((scene, edit) => changeScene(scene, edit)!, STUDIO);
  expect(find(after, 'stool')).toMatchObject({ size: [0.5, 0.7, 0.5], mass: 3, anchors: [{ id: 'stoolTop' }] });
  expect(find(after, 'stool').world.p[1]).toBeCloseTo(0.35, 9);
  expect(parseScene(after)).not.toBeNull();
  expect(changeScene(after, { kind: 'remove', id: 'stool' })).toEqual(STUDIO);
  expect(JSON.stringify(STUDIO)).toBe(before);
});

it('keeps the anchors of a bench that grows on its top, on the floor and as far in front of it', () => {
  const bench = find(changeScene(STUDIO, { kind: 'resize', id: 'bench', size: [1.2, 0.6, 0.9] })!, 'bench');
  const [seat, front] = bench.anchors;
  expect(bench.world.p[1] - 0.3).toBeCloseTo(0, 9);
  expect(seat!.local.p[1]).toBeCloseTo(0.3, 9);
  expect(seat!.local.p[2]).toBeCloseTo(0.1, 9);
  expect(front!.local.p[1]).toBeCloseTo(-0.3, 9);
  expect(front!.local.p[2] - 0.45).toBeCloseTo(0.62 - 0.225, 9);
});

it.each<[string, RoomEdit]>([
  ['a name that is taken', { kind: 'add', object: { ...STOOL, id: 'cupGrip' } }],
  ['something that is not there', { kind: 'remove', id: 'sofa' }],
  ['no size', { kind: 'resize', id: 'desk', size: [0.6, 0, 1.2] }],
  ['an oval cup', { kind: 'resize', id: 'cup', size: [0.1, 0.1, 0.2] }],
  ['a seat without a way to it', { kind: 'anchors', id: 'desk', anchors: [{ id: 'top', kind: 'seat', local: { p: [0, 0.4, 0], q: [0, 0, 0, 1] } }] }],
])('refuses %s', (_, edit) => { expect(editRoom(standing, edit)).toEqual({ ok: false, reason: 'invalid' }); });

it('gives a thing a name that a person can read, and takes it away again, while its id stays', () => {
  const named = changeScene(STUDIO, { kind: 'name', id: 'cup', name: 'Blaue Tasse' })!;
  expect(parseScene(named)).toEqual(named);
  expect(find(named, 'cup')).toEqual({ ...find(STUDIO, 'cup'), name: 'Blaue Tasse' });
  expect(changeScene(named, { kind: 'name', id: 'cup', name: '' })).toEqual(STUDIO);
  expect(editRoom(standing, { kind: 'name', id: 'cup', name: 'two\nlines' })).toEqual({ ok: false, reason: 'invalid' });
});

it('refuses a place that cannot be', () => {
  const stool = (x: number, y: number, z: number) => editRoom(standing, { kind: 'add', object: { ...STOOL, world: { p: [x, y, z], q: [0, 0, 0, 1] } } });
  expect(roomProblems(STUDIO)).toEqual([]);
  expect(stool(2.95, 0.25, -2)).toMatchObject({ reason: 'noPlace', problems: [{ id: 'stool', reason: 'outside' }] });
  expect(stool(-2, 0.1, 0)).toMatchObject({ reason: 'noPlace', problems: [{ id: 'stool', reason: 'belowFloor' }] });
  expect(stool(0.3, 0.25, 0)).toMatchObject({ reason: 'noPlace', problems: [{ id: 'spawn', reason: 'noRoomToStand' }] });
  // In front of the bench nobody could sit down any more.
  expect(stool(0, 0.25, -1)).toMatchObject({ reason: 'noPlace', problems: [{ id: 'benchFront', reason: 'noRoomToStand' }] });
  expect(stool(0, 2.5, 0).ok).toBe(true);
  // A room that came with a fault can still be edited, and mended.
  const blocked = { ...standing, scene: changeScene(STUDIO, { kind: 'add', object: { ...STOOL, world: { p: [0, 0.25, -1], q: [0, 0, 0, 1] } } })! };
  expect(editRoom(blocked, { kind: 'weigh', id: 'cup', mass: 1 }).ok).toBe(true);
});

it('refuses an edit that leaves her no way to a place, and allows it again with a gap', () => {
  // From wall to wall in front of the bench, with and without a door.
  const wall = (width: number, x: number): RoomEdit => ({ kind: 'add', object: { id: 'wall', shape: 'box', size: [width, 2, 0.1], world: { p: [x, 1, -0.5], q: [0, 0, 0, 1] }, mass: 0, anchors: [] } });
  expect(editRoom(standing, wall(6, 0))).toEqual({ ok: false, reason: 'noPlace', problems: [{ id: 'benchFront', reason: 'noWay' }] });
  expect(editRoom(standing, wall(5.4, 0.3)).ok).toBe(true);
  // A wall that came with the room is not the fault of the next edit.
  const walled = { ...standing, scene: changeScene(STUDIO, wall(6, 0))! };
  expect(editRoom(walled, { kind: 'weigh', id: 'cup', mass: 1 }).ok).toBe(true);
});

it('says of a room that comes from elsewhere what is in her way and what will fall', () => {
  expect(startProblems(STUDIO)).toEqual([]);
  const onSpawn = changeScene(STUDIO, { kind: 'add', object: { ...STOOL, world: { p: [0.1, 0.25, 0], q: [0, 0, 0, 1] } } })!;
  expect(startProblems(onSpawn)).toEqual([{ id: 'spawn', reason: 'noRoomToStand' }]);
  const floating = changeScene(STUDIO, { kind: 'move', id: 'cup', world: { p: [1.54, 1.2, 0.12], q: [0, 0, 0, 1] } })!;
  expect(startProblems(floating)).toEqual([{ id: 'cup', reason: 'noSupport' }]);
  expect(startProblems(changeScene(STUDIO, { kind: 'move', id: 'cup', world: { p: [2.2, 0.81, 0], q: [0, 0, 0, 1] } })!)).toEqual([{ id: 'cup', reason: 'noSupport' }]);
  expect(startProblems(changeScene(STUDIO, { kind: 'move', id: 'cup', world: { p: [-1, 0.05, 0], q: [0, 0, 0, 1] } })!)).toEqual([]);
});

it('never takes away the seat she sits on', () => {
  const occupied = { ok: false, reason: 'occupied', seat: 'benchSeat' };
  for (const clear of [false, true]) {
    expect(editRoom(world, { kind: 'remove', id: 'bench' }, clear)).toEqual(occupied);
    expect(editRoom(world, { kind: 'anchors', id: 'bench', anchors: [] }, clear)).toEqual(occupied);
  }
  expect(editRoom(standing, { kind: 'remove', id: 'bench' }).ok).toBe(true);
});

it('names what refers to a thing before it goes, and takes it along only when told to', () => {
  const edit: RoomEdit = { kind: 'remove', id: 'cup' };
  expect(editRoom(world, edit)).toEqual({ ok: false, reason: 'referenced', references: [
    { by: 'snapshot', id: 'snapshot', at: 'props', to: 'cup' }, { by: 'clip', id: 'greeting', at: '60 focus', to: 'cupGrip' },
  ] });
  const cleared = editRoom(world, edit, true);
  if (!cleared.ok) throw new Error(cleared.reason);
  expect(brokenReferences(cleared.world)).toEqual([]);
  expect(cleared.world.clips[0]!.keys.map(({ focus }) => focus)).toEqual(['viewer', undefined, undefined]);
  // A cup that nobody can lift any more cannot have been carried away.
  expect(editRoom(world, { kind: 'weigh', id: 'cup', mass: 0 })).toMatchObject({ reason: 'referenced', references: [{ at: 'props' }] });
});

it('puts a thing that was carried away where the editor puts it', () => {
  const moved = editRoom(world, { kind: 'move', id: 'cup', world: { p: [1.6, 0.81, 0.3], q: [0, 0, 0, 1] } });
  expect(moved.ok && moved.world.snapshot.props).toEqual([]);
  const larger = editRoom(world, { kind: 'resize', id: 'cup', size: [0.08, 0.14, 0.08] });
  expect(larger.ok && larger.world.snapshot.props[0]!.world.p[1]).toBeCloseTo(0.83, 9);
});

it('takes back geometry and references in one step', () => {
  const history = new History(world);
  const edited = editRoom(world, { kind: 'remove', id: 'cup' }, true);
  if (edited.ok) history.commit(edited.world);
  expect(history.value.scene.objects).toHaveLength(2);
  expect(history.undo()).toBe(true);
  expect(history.value).toBe(world);
  expect(history.redo()).toBe(true);
  expect(history.value.snapshot.props).toEqual([]);
  expect(brokenReferences(history.value)).toEqual([]);
});

it('keeps a hundred steps, and forgets what was undone once something else is done', () => {
  const history = new History(0);
  for (let step = 1; step <= 130; step += 1) history.commit(step);
  let undone = 0;
  while (history.undo()) undone += 1;
  expect([undone, history.value]).toEqual([100, 30]);
  history.redo();
  history.commit(31);
  expect([history.canRedo, history.canUndo]).toEqual([true, true]);
  history.commit(7);
  expect([history.canRedo, history.redo(), history.value]).toEqual([false, false, 7]);
});
