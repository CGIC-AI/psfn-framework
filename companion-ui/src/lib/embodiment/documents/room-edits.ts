import { VIEWER } from '../actions/catalog.js';
import { parseScene, type Place, type Scene, type SceneAnchor, type SceneObject, type Transform } from '../world/scene.js';
import { Floor, obstaclesIn } from '../world/navigate.js';
import { rotate, within } from '../world/place.js';
import { Room as LivingRoom } from '../world/room.js';
import type { Reference, World } from './world.js';

export type RoomEdit =
  | { readonly kind: 'add'; readonly object: SceneObject }
  | { readonly kind: 'move'; readonly id: string; readonly world: Transform }
  /** It goes on standing where it stood, and its anchors stay on its sides. */
  | { readonly kind: 'resize'; readonly id: string; readonly size: Place }
  | { readonly kind: 'weigh'; readonly id: string; readonly mass: number }
  | { readonly kind: 'anchors'; readonly id: string; readonly anchors: readonly SceneAnchor[] }
  /** An empty name takes it away again. */
  | { readonly kind: 'name'; readonly id: string; readonly name: string }
  | { readonly kind: 'remove'; readonly id: string };

/** Where she needs room to stand, in metres around the point and above the floor. */
const BODY = { radius: 0.2, height: 1.9 } as const;
/** Something may be this far inside the floor or outside the room, in metres. */
const SLACK = 0.01;

/** What is wrong with a place although the file is in order. `id` is the object, the anchor or `spawn`. */
export interface RoomProblem {
  readonly id: string;
  readonly reason: 'outside' | 'belowFloor' | 'noRoomToStand' | 'noWay'
    /** Only a room that somebody opens has this. In one that is open, what has nothing below it falls. */
    | 'noSupport';
}

export function roomProblems(scene: Scene): readonly RoomProblem[] {
  const { size: [width, depth], spawn, objects } = scene;
  const problems: RoomProblem[] = [];
  const inside = ([x, , z]: Place, slack: number): boolean => Math.abs(x) <= width / 2 + slack && Math.abs(z) <= depth / 2 + slack;
  for (const object of objects) {
    const corners = [-1, 1].flatMap(x => [-1, 1].flatMap(y => [-1, 1].map(z => (
      within(object.world, { p: [x * object.size[0] / 2, y * object.size[1] / 2, z * object.size[2] / 2], q: [0, 0, 0, 1] }).p))));
    if (!corners.every(corner => inside(corner, SLACK))) problems.push({ id: object.id, reason: 'outside' });
    if (corners.some(([, y]) => y < -SLACK)) problems.push({ id: object.id, reason: 'belowFloor' });
  }
  const standing = [{ id: 'spawn', at: spawn.p }, ...objects.flatMap(({ world, anchors }) => (
    anchors.filter(({ kind }) => kind === 'approach').map(({ id, local }) => ({ id, at: within(world, local).p }))))];
  for (const { id, at } of standing) {
    if (!inside(at, 0)) problems.push({ id, reason: 'outside' });
    else if (objects.some(object => covers(object, at))) problems.push({ id, reason: 'noRoomToStand' });
  }
  if (problems.some(({ id }) => id === 'spawn')) return problems;
  // As she walks herself, from where she starts.
  const floor = new Floor(scene.size, obstaclesIn(new LivingRoom(scene), BODY.height), BODY.radius);
  for (const { id, at: [x, , z] } of standing) {
    if (!problems.some(one => one.id === id) && !floor.path([spawn.p[0], spawn.p[2]], [x, z])) problems.push({ id, reason: 'noWay' });
  }
  return problems;
}

/** What somebody should know about a room before she comes into it: all of `roomProblems`, and what hangs in the air. */
export function startProblems(scene: Scene): readonly RoomProblem[] {
  const falls = scene.objects.filter(object => object.mass > 0 && !stands(object, scene.objects));
  return [...roomProblems(scene), ...falls.map(({ id }) => ({ id, reason: 'noSupport' as const }))];
}

/** Whether the floor or something else is right below the middle of an object. */
function stands(object: SceneObject, others: readonly SceneObject[]): boolean {
  const { p: [x, y, z], q } = object.world;
  const half = object.size.map(extent => extent / 2) as [number, number, number];
  const bottom = y - half.reduce((sum, extent, axis) => sum + Math.abs(rotate(q, axis === 0 ? [1, 0, 0] : axis === 1 ? [0, 1, 0] : [0, 0, 1])[1]) * extent, 0);
  return bottom <= SLACK || others.some(other => other !== object && holds(other, [x, bottom - SLACK, z]));
}
function holds({ world: { p, q }, size, shape }: SceneObject, [x, y, z]: Place): boolean {
  const local = rotate([-q[0], -q[1], -q[2], q[3]], [x - p[0], y - p[1], z - p[2]]);
  const within = ([0, 1, 2] as const).every(axis => Math.abs(local[axis]) <= size[axis] / 2);
  return within && (shape === 'box' || Math.hypot(local[0], local[2]) <= size[0] / 2);
}

/** Whether she would stand inside this object. She is taken for a column of points. */
function covers({ world, size, shape }: SceneObject, [x, , z]: Place): boolean {
  const { p, q } = world;
  for (let y = 0.1; y < BODY.height; y += 0.1) {
    const local = rotate([-q[0], -q[1], -q[2], q[3]], [x - p[0], y - p[1], z - p[2]]);
    if (Math.abs(local[1]) > size[1] / 2) continue;
    const away = shape === 'cylinder'
      ? Math.max(0, Math.hypot(local[0], local[2]) - size[0] / 2)
      : Math.hypot(Math.max(0, Math.abs(local[0]) - size[0] / 2), Math.max(0, Math.abs(local[2]) - size[2] / 2));
    if (away < BODY.radius) return true;
  }
  return false;
}

/** On a side it stays on that side, beyond it it keeps its distance, and inside it keeps its share. */
function along(at: number, before: number, after: number): number {
  const beyond = Math.abs(at) - before / 2;
  return beyond >= 0 ? Math.sign(at) * (after / 2 + beyond) : at * after / before;
}

function changed(object: SceneObject, edit: Exclude<RoomEdit, { kind: 'add' | 'remove' }>): SceneObject {
  switch (edit.kind) {
    case 'move': return { ...object, world: edit.world };
    case 'weigh': return { ...object, mass: edit.mass };
    case 'anchors': return { ...object, anchors: edit.anchors };
    case 'name': {
      const { name: _name, ...nameless } = object;
      return edit.name === '' ? nameless : { ...nameless, name: edit.name };
    }
    case 'resize': {
      const { size } = edit;
      const anchors = object.anchors.map(({ local: { p, q }, ...anchor }) => (
        { ...anchor, local: { p: [along(p[0], object.size[0], size[0]), along(p[1], object.size[1], size[1]), along(p[2], object.size[2], size[2])] as const, q } }));
      return { ...object, size, world: raised(object.world, (size[1] - object.size[1]) / 2), anchors };
    }
  }
}
const raised = (world: Transform, by: number): Transform => within(world, { p: [0, by, 0], q: [0, 0, 0, 1] });

/** The room after this edit, or null when there is no such object or it would be no valid room. */
export function changeScene(scene: Scene, edit: RoomEdit): Scene | null {
  const edited = edit.kind === 'add' ? edit.object.id : edit.id;
  if (edit.kind !== 'add' && !scene.objects.some(({ id }) => id === edited)) return null;
  const objects = edit.kind === 'add' ? [...scene.objects, edit.object]
    : edit.kind === 'remove' ? scene.objects.filter(({ id }) => id !== edited)
      : scene.objects.map(object => (object.id === edited ? changed(object, edit) : object));
  const room = parseScene({ ...scene, objects });
  // What was not edited stays the very same, down to the last digit of its turn.
  return room && { ...scene, objects: room.objects.map(object => scene.objects.find(({ id }) => id === object.id && id !== edited) ?? object) };
}

/** The parts of a world that an edit of its room can touch. */
export type Room = Pick<World, 'scene' | 'snapshot' | 'clips'>;
export type Edited<T extends Room> =
  | { readonly ok: true; readonly world: T }
  | { readonly ok: false; readonly reason: 'invalid' }
  /** She sits on it. */
  | { readonly ok: false; readonly reason: 'occupied'; readonly seat: string }
  | { readonly ok: false; readonly reason: 'noPlace'; readonly problems: readonly RoomProblem[] }
  /** Others name what would be gone. Ask, and edit again with `clear`. */
  | { readonly ok: false; readonly reason: 'referenced'; readonly references: readonly Reference[] };

/**
 * Edits the room together with everything that refers to it, or changes nothing. `clear` takes the references along that
 * would lead nowhere; without it they are reported. A seat she sits on stays in any case.
 */
export function editRoom<T extends Room>(world: T, edit: RoomEdit, clear = false): Edited<T> {
  const scene = changeScene(world.scene, edit);
  if (!scene) return { ok: false, reason: 'invalid' };
  const { snapshot, clips } = world;
  const anchors = new Map(scene.objects.flatMap(object => object.anchors).map(({ id, kind }) => [id, kind]));
  const { seat } = snapshot;
  if (seat && anchors.get(seat) !== 'seat') return { ok: false, reason: 'occupied', seat };

  // What was wrong before is not the fault of this edit.
  const before = roomProblems(world.scene);
  const problems = roomProblems(scene).filter(({ id, reason }) => !before.some(one => one.id === id && one.reason === reason));
  if (problems.length) return { ok: false, reason: 'noPlace', problems };

  const lostProp = (id: string): boolean => !scene.objects.some(object => object.id === id && object.mass > 0);
  const lostFocus = (focus: string | undefined): focus is string => focus !== undefined && focus !== VIEWER && !anchors.has(focus);
  const references: Reference[] = [
    ...snapshot.props.filter(({ id }) => lostProp(id)).map(({ id }) => ({ by: 'snapshot' as const, id: 'snapshot', at: 'props', to: id })),
    ...clips.flatMap(({ id, keys }) => keys.flatMap(({ tick, focus }) => (lostFocus(focus) ? [{ by: 'clip' as const, id, at: `${tick} focus`, to: focus }] : []))),
  ];
  if (references.length && !clear) return { ok: false, reason: 'referenced', references };

  const props = snapshot.props.filter(({ id }) => !lostProp(id)).flatMap((prop) => {
    if (edit.kind === 'add' || prop.id !== edit.id) return [prop];
    // Where somebody puts it now counts more than where it was carried to.
    if (edit.kind === 'move') return [];
    if (edit.kind !== 'resize') return [prop];
    const old = world.scene.objects.find(({ id }) => id === edit.id)!;
    return [{ ...prop, world: raised(prop.world, (edit.size[1] - old.size[1]) / 2) }];
  });
  const keep = clips.map(clip => (clip.keys.some(({ focus }) => lostFocus(focus))
    ? { ...clip, keys: clip.keys.map(({ focus, ...key }) => (focus === undefined || lostFocus(focus) ? key : { ...key, focus })) } : clip));
  return { ok: true, world: { ...world, scene, snapshot: { ...snapshot, props }, clips: keep } };
}
