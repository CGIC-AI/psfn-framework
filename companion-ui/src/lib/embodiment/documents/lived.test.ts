import { expect, it } from 'vitest';
import { armPose, sampleWorld } from './fixture.js';
import { livedIn, stateOf } from './lived.js';
import { writeJson } from './read.js';
import { parseSnapshot } from './snapshot.js';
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
