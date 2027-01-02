import type { PropPlace } from './documents/snapshot.js';
import type { Room } from './world/room.js';
import type { Scene, Transform } from './world/scene.js';
import type { Standing } from './world/place.js';
import type { SavedPose } from './reach/saved-pose.js';

/**
 * How she and her room are, as far as a page may keep it: no movement, no touch, and nothing in her hands. It is what a
 * snapshot in `documents/` holds, with the pose itself in place of its name.
 */
export interface StageState {
  /** Where she is, or was last held up if she is on her way, and where she looks: +z of it. */
  readonly root: Transform;
  readonly posture: 'standing' | 'seated';
  /** The anchor she sits on, exactly while she is seated. */
  readonly seat?: string;
  /** What she wears over her own clothes, and how she is built. */
  readonly garments: readonly string[];
  readonly shape: Readonly<Record<string, number>>;
  /** What stands somewhere else than the scene has it. A thing that is in her hand is meant where it last stood. */
  readonly props: readonly PropPlace[];
  /** The saved pose that she holds instead of her own motion. */
  readonly pose?: SavedPose;
  /** The idle motion of hers that she begins with, as in `EmbodimentStage.idle`. Only for `restore`; one that she does not know is left out. */
  readonly idle?: string;
}

/** Closer than this is the same place: a thing sinks a little when it is set down. In metres and radians. */
const SAME = { way: 1e-3, turn: 0.01 } as const;

export function isSame({ p, q }: Transform, { p: at, q: turn }: Transform): boolean {
  const along = Math.abs(q.reduce((sum, one, axis) => sum + one * turn[axis]!, 0));
  return Math.hypot(p[0] - at[0], p[1] - at[1], p[2] - at[2]) < SAME.way && 2 * Math.acos(Math.min(1, along)) < SAME.turn;
}

export const rootAt = ({ x, z, yaw }: Standing): Transform => ({ p: [x, 0, z], q: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] });

/**
 * What in a room stands elsewhere than the scene has it. `rest` tells where a thing is when nobody holds it. What is
 * still where `before` had it is given back as it was there, so that a room nobody touched is the same down to the last digit.
 */
export function movedIn({ scene }: Room, rest: (id: string) => Transform, before: readonly PropPlace[]): readonly PropPlace[] {
  return scene.objects.flatMap(({ id, mass, world }) => {
    const now = rest(id);
    if (mass === 0 || isSame(now, world)) return [];
    const known = before.find(one => one.id === id);
    return [known && isSame(known.world, now) ? known : { id, world: now }];
  });
}

/** Why this room cannot take a state; null when it can. Garments and the pose are for her to judge. */
export function misplaced({ root: { p: [x, , z] }, posture, seat, props }: StageState, scene: Scene | null): string | null {
  const objects = scene?.objects ?? [];
  if ((posture === 'seated') !== (seat !== undefined)) return 'sitting and a seat belong together';
  if (seat !== undefined && !objects.some(({ anchors }) => anchors.some(({ id, kind }) => id === seat && kind === 'seat'))) return `there is no seat "${seat}"`;
  const lost = props.find(({ id }) => !objects.some(object => object.id === id && object.mass > 0));
  if (lost) return `there is no "${lost.id}" to put in its place`;
  if (scene && (Math.abs(x) > scene.size[0] / 2 || Math.abs(z) > scene.size[1] / 2)) return 'the figure would be outside of the room';
  return null;
}
