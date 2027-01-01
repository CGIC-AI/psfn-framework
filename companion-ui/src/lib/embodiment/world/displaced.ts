import type { Bulk } from './legs.js';
import { Floor, gapTo, obstacleOf, obstaclesIn, type Spot } from './navigate.js';
import type { Standing } from './place.js';
import type { Room } from './room.js';

/** More room than she needs, in metres, so that she can walk away from there. */
const SPARE = 0.03;

/**
 * Where she has to go because something in `changed` is now where she is: the nearest place that is free, `full` when
 * there is none, and null when she can stay. Somebody who sits on the anchor `seat` may be as close to things as people
 * who sit are; only what reaches into her counts, and the seat itself only once it was moved.
 */
export function displaced(room: Room, { radius, height }: Bulk, at: Standing, seat: string | null, changed: ReadonlySet<string>): Standing | 'full' | null {
  const feet: Spot = [at.x, at.z];
  const anchor = seat === null ? null : room.anchor(seat);
  const close = room.objects.some((object) => {
    const obstacle = changed.has(object.id) ? obstacleOf(room, object, height) : null;
    if (!obstacle) return false;
    if (!anchor) return gapTo(obstacle, feet) < radius;
    const { world: { p } } = anchor;
    return gapTo(obstacle, object.id === anchor.object ? feet : [p[0], p[2]]) === 0;
  });
  if (!close) return null;
  const spot = new Floor(room.scene.size, obstaclesIn(room, height), radius + SPARE).nearest(feet);
  return spot ? { x: spot[0], z: spot[1], yaw: at.yaw } : 'full';
}
