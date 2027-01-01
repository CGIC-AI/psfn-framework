// @vitest-environment node
import { expect, it } from 'vitest';
import { armPose, sampleWorld } from './fixture.js';
import { goesOnWith, idling, livedIn, stateOf } from './lived.js';
import { called, looksIn, withLooks } from './looks.js';
import { writeJson } from './read.js';
import { parseSnapshot, resume } from './snapshot.js';
import { brokenReferences } from './world.js';

const text = (value: unknown): string => new TextDecoder().decode(writeJson(value));

it('gives a world to the stage and back without changing a byte', () => {
  const world = sampleWorld({ bytes: 1, sha256: '0'.repeat(64) });
  const back = livedIn(world, stateOf(world));
  expect(text(parseSnapshot(back.snapshot))).toBe(text(parseSnapshot(world.snapshot)));
  expect([...back.poses]).toEqual([...world.poses]);
});

it('gives a new pose a name, and knows it again', () => {
  const world = sampleWorld({ bytes: 1, sha256: '0'.repeat(64) });
  const { pose: _, seat: __, ...state } = stateOf(world);
  const standing = { ...state, posture: 'standing' as const };
  const posed = livedIn(world, { ...standing, pose: armPose(1.234) });
  const id = posed.snapshot.pose!;
  expect(world.poses.has(id)).toBe(false);
  expect(stateOf(posed).pose).toEqual(armPose(1.234));
  expect(brokenReferences(posed)).toEqual([]);
  expect(livedIn(posed, stateOf(posed)).poses.size).toBe(posed.poses.size);
  expect(livedIn(posed, { ...standing, pose: armPose(0.5, { hips: [0, -0.1, 0] }) }).snapshot.pose).not.toBe(id);
  // Without a pose none is named.
  expect('pose' in livedIn(posed, standing).snapshot).toBe(false);
});

it('keeps the name of a world, her looks and her springs while she lives in it', () => {
  const world = sampleWorld({ bytes: 1, sha256: '0'.repeat(64) });
  expect(looksIn(world)).toBeNull();
  const look = { schema: 'psfn.look/1', rigId: 'sampleRig', garments: [], shape: {}, springs: {} } as const;
  const mine = called(withLooks(world, { looks: { winter: look }, springs: { hair: { drag: 1.5 } } }), 'Our flat')!;
  const back = livedIn(mine, stateOf(mine));
  expect(back.snapshot).toMatchObject({ name: 'Our flat', looks: { winter: look }, springs: { hair: { drag: 1.5 } } });
  expect(parseSnapshot(back.snapshot)).toEqual(back.snapshot);
  expect(looksIn(back)).toEqual({ looks: { winter: look }, springs: { hair: { drag: 1.5 } } });
  // Somebody who has thrown away the last one does not get those of the device again.
  expect(looksIn(withLooks(back, { looks: {}, springs: {} }))).toEqual({ looks: {}, springs: {} });
  expect(called(mine, ' Our flat')).toBeNull();
  expect('name' in called(mine, '')!.snapshot).toBe(false);
});

it('goes on with the idle motion she was in until its time is over, and with a motion of the world only while she stands', () => {
  const world = sampleWorld({ bytes: 1, sha256: '0'.repeat(64) });
  const idle = idling(world, 'breathing', 1000);
  expect(brokenReferences(idle)).toEqual([]);
  expect(stateOf(idle).idle).toBe('breathing');
  expect(goesOnWith(idle)).toBeNull();
  expect(stateOf({ ...idle, snapshot: resume(idle.snapshot, 0, 1000).snapshot }).idle).toBeUndefined();
  expect(stateOf(idling(idle, null, 1000)).idle).toBeUndefined();
  // She stays in it however she and the room change meanwhile.
  expect(livedIn(idle, stateOf(idle)).snapshot.activity).toEqual({ clip: 'breathing', until: 1000, of: 'avatar' });

  const { seat: _seat, pose: _pose, ...rest } = world.snapshot;
  const standing = { ...world, snapshot: { ...rest, posture: 'standing' as const } };
  expect(goesOnWith(world)).toBeNull();
  expect(stateOf(world).idle).toBeUndefined();
  expect(goesOnWith({ ...standing, snapshot: { ...standing.snapshot, pose: 'low' } })).toBeNull();
  expect(goesOnWith(standing)?.id).toBe('greeting');
});
