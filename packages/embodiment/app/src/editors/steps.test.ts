import { expect, it } from 'vitest';
import { brokenReferences, editRoom, parseClip, parseScene, type Clip, type World } from '@cgic/psfn-embodiment/worlds';
import { addKey, copyKey, dropKey, moveKey, removeClip, renameClip, setLength, strangeTo, withoutFocus } from './clip-steps.js';
import { fakeWorld } from './fake-stage.js';
import { freeId, idOf } from './names.js';
import { holdPose, isUnsaved, removePose, renamePose, savePose, takeSaved } from './pose-steps.js';
import { NEW_THINGS, newThing, settled, sizeRoom, warningOf, whyNot, withAnchor } from './room-steps.js';

const { world } = fakeWorld();
const pose = world.poses.get('arm-up')!;
const greeting = world.clips[0]!;
/** The references of the fake to files are whole as well, so nothing at all may be broken. */
const isWhole = (one: World): void => {
  expect(brokenReferences(one)).toEqual([]);
  for (const clip of one.clips) expect(parseClip(clip)).toEqual(clip);
};
const ticks = (clip: Clip | string): readonly number[] | string => (typeof clip === 'string' ? clip : clip.keys.map(({ tick }) => tick));

it('makes names that a file can have', () => {
  expect(['Arme hoch!', 'Ärmel', '3 cups', 'viewer', '%%'].map(idOf)).toEqual(['Arme-hoch', 'Armel', 'cups', 'viewer-1', '']);
  expect(freeId('box', id => ['box', 'box-2'].includes(id))).toBe('box-3');
});

it('keeps only the newest pose that nobody has named', () => {
  const held = holdPose(holdPose(holdPose(world, pose), pose), pose);
  expect([...held.poses.keys()].filter(isUnsaved)).toEqual([held.snapshot.pose]);
  const saved = savePose(held, 'hello', pose);
  expect([...saved.poses.keys()]).toEqual(['arm-low', 'arm-up', 'hello']);
  expect(takeSaved(saved, null).snapshot).not.toHaveProperty('pose');
  for (const one of [held, saved]) isWhole(one);
});

it('takes everything along that names a pose', () => {
  const now = takeSaved(world, 'arm-low');
  const renamed = renamePose(now, 'arm-low', 'calm');
  expect(renamed.snapshot.pose).toBe('calm');
  expect(renamed.clips[0]!.keys.map(key => key.pose)).toEqual(['calm', 'arm-up', 'calm']);
  isWhole(renamed);
  const removed = removePose(now, 'arm-low');
  expect(removed.clips[0]!.keys).toMatchObject([{ tick: 0, pose: 'arm-up' }]);
  expect(isUnsaved(removed.snapshot.pose!)).toBe(true);
  isWhole(removed);
  const none = removePose({ ...removed, snapshot: { ...removed.snapshot, activity: { clip: 'greeting', until: 9 } } }, 'arm-up');
  expect(none.clips).toEqual([]);
  expect(none.snapshot).not.toHaveProperty('activity');
  isWhole(none);
});

it('moves a key between its neighbours and never past them', () => {
  expect(ticks(moveKey(greeting, 1, 500))).toEqual([0, 89, 90]);
  expect(ticks(moveKey(greeting, 1, -5))).toEqual([0, 1, 90]);
  expect(ticks(moveKey(greeting, 2, 500))).toEqual([0, 60, 120]);
  expect(ticks(moveKey(greeting, 0, 30))).toEqual([0, 60, 90]);
});

it('adds, duplicates and deletes keys', () => {
  const added = addKey(greeting, world.poses, 30, 'arm-low') as Clip;
  expect(added.keys[1]).toMatchObject({ tick: 30, pose: 'arm-low', focus: 'viewer' });
  expect(added.keys[1]!.expressions.find(({ id }) => id === 'joy')!.weight).toBeCloseTo(0.6);
  expect(addKey(greeting, world.poses, 60, 'arm-low')).toMatch(/already/u);
  expect(ticks(copyKey(greeting, 1, 100))).toEqual([0, 60, 90, 100]);
  expect(ticks(copyKey(greeting, 1, 60))).toEqual([0, 60, 75, 90]);
  expect(copyKey(moveKey(greeting, 1, 89) as Clip, 1, 89)).toMatch(/no room/u);
  expect(ticks(dropKey(greeting, 1))).toEqual([0, 90]);
  expect(dropKey(greeting, 0)).toMatch(/begins/u);
});

it('does not cut keys off when a motion gets shorter', () => {
  expect(setLength(greeting, 1)).toBe('The last key is at 1.50 s. Move or delete it first.');
  expect(setLength(greeting, 1.5)).toMatchObject({ duration: 90 });
  expect(setLength(greeting, 61)).toMatch(/60 seconds/u);
});

it('lets what she does by herself follow the name of its motion', () => {
  const busy = { ...world, snapshot: { ...world.snapshot, activity: { clip: 'greeting', until: 9 } } };
  const renamed = renameClip(busy, 'greeting', 'hello');
  expect(renamed.snapshot.activity!.clip).toBe('hello');
  expect(removeClip(renamed, 'hello').snapshot).not.toHaveProperty('activity');
  isWhole(renamed);
});

it('says what a motion from elsewhere needs', () => {
  const empty = { ...world, poses: new Map(), scene: { ...world.scene, objects: [] } };
  expect(strangeTo(empty, greeting)).toEqual({ poses: ['arm-low', 'arm-up'], focus: ['cupGrip'] });
  expect(withoutFocus(greeting, ['cupGrip']).keys.map(({ focus }) => focus)).toEqual(['viewer', undefined, undefined]);
});

it.each(NEW_THINGS)('puts a new %s where there is room for it', (kind) => {
  const object = settled(world, newThing(world.scene, kind))!;
  const result = editRoom(world, { kind: 'add', object });
  expect(result.ok).toBe(true);
  // Not on top of her, not where it hides her from somebody in front of her, and not inside anything.
  expect(Math.abs(Math.atan2(object.world.p[0], object.world.p[2]))).toBeGreaterThan(0.9);
  expect(Math.hypot(object.world.p[0], object.world.p[2])).toBeGreaterThan(0.6);
  for (const { world: { p }, size } of world.scene.objects) expect(Math.hypot(p[0] - object.world.p[0], p[2] - object.world.p[2])).toBeGreaterThan(Math.hypot(size[0], size[2]) / 2);
});

it('puts several things beside each other', () => {
  let now = world;
  for (let count = 0; count < 5; count += 1) {
    const result = editRoom(now, { kind: 'add', object: settled(now, newThing(now.scene, 'box'))! });
    if (!result.ok) throw new Error(result.reason);
    now = result.world;
  }
  const boxes = now.scene.objects.slice(3).map(({ world: { p } }) => p);
  for (const one of boxes) for (const other of boxes) if (one !== other) expect(Math.hypot(one[0] - other[0], one[2] - other[2])).toBeGreaterThan(Math.hypot(0.5, 0.5));
});

it('finds no place in a room that is full', () => {
  const block = { ...newThing(world.scene, 'box'), size: [6, 1, 6] as const };
  expect(settled(world, block)).toBeNull();
});

it('gives a seat its approach, and keeps the one that is there', () => {
  const desk = world.scene.objects.find(({ id }) => id === 'desk')!;
  expect(withAnchor(world.scene, desk, 'seat').map(({ kind }) => kind)).toEqual(['approach', 'surface', 'seat']);
  const cup = world.scene.objects.find(({ id }) => id === 'cup')!;
  expect(withAnchor(world.scene, cup, 'seat').map(({ kind }) => kind)).toEqual(['grip', 'seat', 'approach']);
});

it('says of a room that is opened when she cannot begin where it says', () => {
  const { world: { scene } } = fakeWorld();
  expect(warningOf(scene)).toBeNull();
  const first = scene.objects[0]!;
  const { p: [x, , z], q } = scene.spawn;
  const onHer = { ...scene, objects: [...scene.objects, { ...first, id: 'crate', size: [0.5, 1, 0.5] as const, world: { p: [x, 0.5, z] as const, q }, anchors: [] }] };
  expect(warningOf(onHer)).toMatch(/\w+ .+\.$/u);
});

it('refuses a room that is too small for what is in it, or for her', () => {
  const small = sizeRoom(world, { size: [6, 3] });
  expect(small).toMatchObject({ ok: false, reason: 'noPlace' });
  expect(whyNot(small as never)).toMatch(/^Bench would be outside of the room\./u);
  const aside = { ...world, snapshot: { ...world.snapshot, root: { p: [0, 0, 2.8] as const, q: [0, 0, 0, 1] as const } } };
  expect(whyNot(sizeRoom(aside, { size: [6, 5] }) as never)).toBe('The figure itself would be outside of the room.');
  const large = sizeRoom(world, { size: [8, 7] });
  expect(large.ok && parseScene(large.world.scene)?.size).toEqual([8, 7]);
  expect(whyNot(sizeRoom(world, { spawn: { p: [1.7, 0, 0], q: [0, 0, 0, 1] } }) as never)).toMatch(/no room to stand/u);
});
