import type { StageState } from '@cgic/psfn-embodiment';
import type { Snapshot, World } from '@cgic/psfn-embodiment/worlds';

const isSame = (one: unknown, other: unknown): boolean => one === other || JSON.stringify(one) === JSON.stringify(other);

/**
 * The world with her and the things where they are now. The very same one when nothing is different. What she wears, how
 * she is built and which pose she takes change only by an edit: whoever edits shows it first, and here it would be taken
 * for something that was so before. A pose that she has given up, for example to sit down, is gone.
 */
export function settled(world: World, { root, posture, seat, props, pose }: StageState): World {
  const { seat: _seat, pose: held, ...rest } = world.snapshot;
  const snapshot: Snapshot = { ...rest, root, posture, props, ...(seat !== undefined && { seat }), ...(held !== undefined && pose && { pose: held }) };
  const fields = ['root', 'posture', 'seat', 'props', 'pose'] as const;
  return fields.every(field => isSame(world.snapshot[field], snapshot[field])) ? world : { ...world, snapshot };
}

/** Changes `now` in the way in which `from` became `to`, and leaves everything else as it is now. */
export function carryOver(now: World, from: World, to: World): World {
  const pick = <Key extends 'scene' | 'clips' | 'files' | 'avatar'>(key: Key): World[Key] => (isSame(from[key], to[key]) ? now[key] : to[key]);
  const scene = pick('scene');
  const differs = (...fields: (keyof Snapshot)[]): boolean => fields.some(field => !isSame(from.snapshot[field], to.snapshot[field]));
  const take = (...fields: (keyof Snapshot)[]): Snapshot => (differs(...fields) ? to : now).snapshot;
  const seats = scene.objects.flatMap(({ anchors }) => anchors).filter(({ kind }) => kind === 'seat').map(({ id }) => id);
  const place = take('root', 'posture', 'seat');
  const { pose } = take('pose');
  const seated = place.seat !== undefined && seats.includes(place.seat);
  const held = pose === undefined ? undefined : to.poses.get(pose) ?? now.poses.get(pose);
  const { activity } = take('activity');
  const { name } = take('name');
  const { looks, springs } = take('looks', 'springs');
  return {
    avatar: pick('avatar'), scene, clips: pick('clips'), files: pick('files'),
    poses: held && !to.poses.has(pose!) ? new Map([...to.poses, [pose!, held]]) : to.poses,
    snapshot: {
      schema: now.snapshot.schema, avatar: pick('avatar').id, scene: scene.id, root: place.root,
      ...(seated ? { posture: 'seated' as const, seat: place.seat } : { posture: 'standing' as const }),
      garments: take('garments').garments, shape: take('shape').shape,
      props: take('props').props.filter(({ id }) => scene.objects.some(object => object.id === id && object.mass > 0)),
      ...(held && { pose: pose! }), ...(activity && { activity }),
      ...(name !== undefined && { name }), ...(looks && { looks }), ...(springs && { springs }),
    },
  };
}
