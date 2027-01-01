import { parsePose, type SavedPose } from '../reach/saved-pose.js';
import type { StageState } from '../state.js';
import type { World } from './world.js';

/** How a world was left, for `EmbodimentStage.restore`. */
export function stateOf({ snapshot: { root, posture, seat, garments, shape, props, pose: id }, poses }: World): StageState {
  const pose = id === undefined ? undefined : poses.get(id);
  return { root, posture, garments, shape, props, ...(seat !== undefined && { seat }), ...(pose && { pose }) };
}

/**
 * The world as the stage has it now. A pose that is not among its own yet gets a name and comes along. What she does by
 * herself stays as it was. Where nothing has changed, it is saved as the same bytes.
 */
export function livedIn(world: World, { pose, ...state }: StageState): World {
  const { snapshot: { schema, avatar, scene, activity }, poses } = world;
  const same = (one: unknown): string => JSON.stringify(parsePose(one));
  const wanted = pose && same(pose);
  let id = pose && [...poses].find(([, known]) => same(known) === wanted)?.[0];
  const all = new Map<string, SavedPose>(poses);
  if (pose && id === undefined) {
    let number = 1;
    while (poses.has(`held-${number}`)) number += 1;
    all.set(id = `held-${number}`, pose);
  }
  return { ...world, poses: all, snapshot: { schema, avatar, scene, ...state, ...(id !== undefined && { pose: id }), ...(activity && { activity }) } };
}
