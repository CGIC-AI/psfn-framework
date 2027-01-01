import type { SavedPose } from '@cgic/psfn-embodiment';
import type { Clip, World } from '@cgic/psfn-embodiment/worlds';
import { freeId } from './names.js';

/** Changes of a world that have to do with its poses. Whatever names a pose comes along in the same step. */

const HELD = /^held-\d+$/u;
/** Names of poses that she holds but nobody has saved under a name. `livedIn` gives them the same ones. */
export const isUnsaved = (id: string): boolean => HELD.test(id);

export const clipsWith = ({ clips }: World, pose: string): readonly Clip[] => clips.filter(({ keys }) => keys.some(key => key.pose === pose));

/** Forgets what she once held, was never saved, and nothing names any more. */
function tidy(world: World): World {
  const kept = [...world.poses].filter(([id]) => !isUnsaved(id) || id === world.snapshot.pose || clipsWith(world, id).length > 0);
  return kept.length === world.poses.size ? world : { ...world, poses: new Map(kept) };
}

/** She holds this pose, which has no name yet. */
export function holdPose(world: World, pose: SavedPose): World {
  let number = 1;
  while (world.poses.has(`held-${number}`)) number += 1;
  const id = `held-${number}`;
  return tidy({ ...world, poses: new Map(world.poses).set(id, pose), snapshot: { ...world.snapshot, pose: id } });
}

/** Saves a pose under a name, in place of one that has it, and she holds it. */
export const savePose = (world: World, id: string, pose: SavedPose): World => (
  tidy({ ...world, poses: new Map(world.poses).set(id, pose), snapshot: { ...world.snapshot, pose: id } }));

/** She holds a pose that is saved, or with null goes back to her own movements. */
export function takeSaved(world: World, id: string | null): World {
  const { pose: _before, ...snapshot } = world.snapshot;
  return tidy({ ...world, snapshot: id === null ? snapshot : { ...snapshot, pose: id } });
}

export function renamePose(world: World, from: string, to: string): World {
  const { snapshot } = world;
  return {
    ...world,
    poses: new Map([...world.poses].map(([id, pose]) => [id === from ? to : id, pose])),
    clips: world.clips.map(clip => ({ ...clip, keys: clip.keys.map(key => (key.pose === from ? { ...key, pose: to } : key)) })),
    snapshot: snapshot.pose === from ? { ...snapshot, pose: to } : snapshot,
  };
}

export const copyPose = (world: World, id: string): World => (
  { ...world, poses: new Map(world.poses).set(freeId(id, one => world.poses.has(one)), world.poses.get(id)!) });

/**
 * Removes a pose, and the keys that show it. A motion that loses its first key begins with the next one, and one that
 * loses all of them is gone. If she holds the pose she goes on holding it, without its name.
 */
export function removePose(world: World, id: string): World {
  const pose = world.poses.get(id)!;
  const clips = world.clips.flatMap((clip): Clip[] => {
    const keys = clip.keys.filter(key => key.pose !== id);
    return keys.length === 0 ? [] : [{ ...clip, keys: keys.map((key, at) => (at === 0 ? { ...key, tick: 0 } : key)) }];
  });
  const poses = new Map([...world.poses].filter(([one]) => one !== id));
  const { activity, ...snapshot } = world.snapshot;
  const rest: World = {
    ...world, poses, clips,
    snapshot: { ...snapshot, ...(activity && (activity.of || clips.some(clip => clip.id === activity.clip)) && { activity }) },
  };
  return snapshot.pose === id ? holdPose(rest, pose) : rest;
}
