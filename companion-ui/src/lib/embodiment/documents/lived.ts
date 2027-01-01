import { parsePose, type SavedPose } from '../reach/saved-pose.js';
import type { StageState } from '../state.js';
import type { Clip } from './clip.js';
import type { World } from './world.js';

/** How a world was left, for `EmbodimentStage.restore`. */
export function stateOf({ snapshot: { root, posture, seat, garments, shape, props, pose: id, activity }, poses }: World): StageState {
  const pose = id === undefined ? undefined : poses.get(id);
  return { root, posture, garments, shape, props, ...(seat !== undefined && { seat }), ...(pose && { pose }), ...(activity?.of && { idle: activity.clip }) };
}

/**
 * The world as the stage has it now. A pose that is not among its own yet gets a name and comes along. What she does by
 * herself stays as it was. Where nothing has changed, it is saved as the same bytes.
 */
export function livedIn(world: World, { pose, idle: _idle, ...state }: StageState): World {
  const { snapshot: { schema, avatar, scene, name, activity, looks, springs }, poses } = world;
  const same = (one: unknown): string => JSON.stringify(parsePose(one));
  const wanted = pose && same(pose);
  let id = pose && [...poses].find(([, known]) => same(known) === wanted)?.[0];
  const all = new Map<string, SavedPose>(poses);
  if (pose && id === undefined) {
    let number = 1;
    while (poses.has(`held-${number}`)) number += 1;
    all.set(id = `held-${number}`, pose);
  }
  return { ...world, poses: all, snapshot: {
    schema, avatar, scene, ...(name !== undefined && { name }), ...state, ...(id !== undefined && { pose: id }),
    ...(activity && { activity }), ...(looks && { looks }), ...(springs && { springs }),
  } };
}

/**
 * The world with the idle motion that she is in right now, `EmbodimentStage.idle`, to go on with when it is opened again
 * before `until`. Null for a figure that is in none; then nothing is noted.
 */
export function idling(world: World, idle: string | null, until: number): World {
  const { activity: _activity, ...snapshot } = world.snapshot;
  return { ...world, snapshot: idle === null ? snapshot : { ...snapshot, activity: { clip: idle, until, of: 'avatar' } } };
}

/**
 * The motion of this world that she goes on with, for `ClipPlayer.seek` and `play`, once `resume` has seen to it that its
 * time is not over. Null when there is none, and while she sits or holds a pose, because then she cannot play one. An idle
 * motion of her package is not among these: `stateOf` has it, and `restore` begins it, also on a seat.
 */
export function goesOnWith({ snapshot: { activity, posture, pose }, clips }: World): Clip | null {
  if (!activity || activity.of || posture !== 'standing' || pose !== undefined) return null;
  return clips.find(({ id }) => id === activity.clip) ?? null;
}
