import {
  editRoom, parseScene, roomProblems, rootOf, startProblems, type AnchorKind, type Edited, type RoomProblem, type Scene, type SceneAnchor, type SceneObject, type Transform,
  type World,
} from '@cgic/psfn-embodiment/worlds';
import { title } from '../words.js';
import { secondsOf } from './clip-steps.js';
import { freeId } from './names.js';
import { degreesOf, turnedPlace, turnOf } from './turns.js';

/** What the room panel adds to `editRoom`: new things, a place for them, the room itself, and words for what does not work. */

const still = (x: number, y: number, z: number): Transform => ({ p: [x, y, z], q: [0, 0, 0, 1] });
export const NEW_THINGS = ['box', 'cylinder', 'seat'] as const;
export type NewThing = typeof NEW_THINGS[number];
/** Her feet are this far in front of the edge before she sits down, in metres. */
const IN_FRONT = 0.4;

export const ownerOf = (scene: Scene, id: string | null): SceneObject | undefined => (
  scene.objects.find(object => object.id === id || object.anchors.some(anchor => anchor.id === id)));

/** Objects and anchors share their names. */
export const isTaken = ({ objects }: Scene) => (id: string): boolean => objects.some(object => object.id === id || object.anchors.some(anchor => anchor.id === id));

/** A seat on top of an object, and where she stands in front of it. */
function seatOn(size: SceneObject['size'], name: string, taken: (id: string) => boolean): readonly SceneAnchor[] {
  const seat = freeId(`${name}-seat`, taken);
  const front = freeId(`${name}-front`, id => id === seat || taken(id));
  return [
    { id: seat, kind: 'seat', local: still(0, size[1] / 2, 0.05) },
    { id: front, kind: 'approach', local: still(0, -size[1] / 2, size[2] / 2 + IN_FRONT) },
  ];
}

export function newThing(scene: Scene, kind: NewThing): SceneObject {
  const taken = isTaken(scene);
  const id = freeId(kind, taken);
  const size = ({ box: [0.5, 0.5, 0.5], cylinder: [0.4, 0.6, 0.4], seat: [0.6, 0.45, 0.5] } as const)[kind];
  return {
    id, shape: kind === 'cylinder' ? 'cylinder' : 'box', size, world: still(0, size[1] / 2, 0), mass: 0,
    anchors: kind === 'seat' ? seatOn(size, id, taken) : [],
  };
}

/** One more anchor for an object. A seat brings its approach along, if there is none yet. */
export function withAnchor(scene: Scene, object: SceneObject, kind: AnchorKind): readonly SceneAnchor[] {
  const taken = isTaken(scene);
  const { anchors, size } = object;
  if (kind === 'seat') return [...anchors, ...seatOn(size, object.id, taken).filter(one => one.kind === 'seat' || !anchors.some(anchor => anchor.kind === 'approach'))];
  const local = kind === 'approach' ? still(0, -size[1] / 2, size[2] / 2 + IN_FRONT) : kind === 'grip' ? still(0, 0, size[2] / 2) : still(0, size[1] / 2, 0);
  return [...anchors, { id: freeId(`${object.id}-${kind}`, taken), kind, local }];
}

/** Why an object cannot have these anchors; null when it can. */
export function anchorsWrong(anchors: readonly SceneAnchor[]): string | null {
  const count = (kind: AnchorKind): number => anchors.filter(anchor => anchor.kind === kind).length;
  if (count('seat') > 1) return 'Only one seat fits on an object.';
  return count('seat') === 1 && count('approach') !== 1 ? 'A seat needs exactly one place to stand in front of it. Remove the seat first.' : null;
}

/** Puts a new object down as near to her as there is room, rather at her side than in front of her, where it would hide her. Null when the room is full. */
export function settled(world: World, object: SceneObject): SceneObject | null {
  const { scene, snapshot } = world;
  const { p: [x, , z], q } = rootOf(snapshot, scene);
  const wide = (one: SceneObject): number => Math.hypot(one.size[0], one.size[2]) / 2;
  const free = ({ world: { p } }: SceneObject): boolean => scene.objects.every(other => (
    Math.hypot(other.world.p[0] - p[0], other.world.p[2] - p[2]) > wide(other) + wide(object)));
  const [ahead, , aside] = turnedPlace(q, [0, 0, 1]);
  const heading = Math.atan2(ahead, aside);
  const nearest = wide(object) + 0.6;
  for (let away = nearest; away < Math.hypot(...scene.size); away += 0.4) {
    for (const angle of [2, -2, 1, -1, 3, -3, 4, -4, 0, 5, -5, 6]) {
      const way = heading + angle * Math.PI / 6;
      const at: SceneObject = { ...object, world: { p: [x + Math.sin(way) * away, object.size[1] / 2, z + Math.cos(way) * away], q: turnOf([0, way / Math.PI * 180 + 180, 0]) } };
      if (free(at) && editRoom(world, { kind: 'add', object: at }).ok) return at;
    }
  }
  return null;
}

/** Changes the floor and where she starts. Everything else has to fit in there as it did before. */
export function sizeRoom(world: World, change: Partial<Pick<Scene, 'size' | 'spawn'>>): Edited<World> {
  const scene = parseScene({ ...world.scene, ...change });
  if (!scene) return { ok: false, reason: 'invalid' };
  const before = roomProblems(world.scene);
  const [width, depth] = scene.size;
  const { p: [x, , z] } = rootOf(world.snapshot, scene);
  const problems: RoomProblem[] = roomProblems(scene).filter(({ id, reason }) => !before.some(one => one.id === id && one.reason === reason));
  if (Math.abs(x) > width / 2 || Math.abs(z) > depth / 2) problems.push({ id: HER, reason: 'outside' });
  for (const { id, world: { p } } of world.snapshot.props) if (Math.abs(p[0]) > width / 2 || Math.abs(p[2]) > depth / 2) problems.push({ id, reason: 'outside' });
  return problems.length ? { ok: false, reason: 'noPlace', problems } : { ok: true, world: { ...world, scene } };
}
/** No object can have this name. */
const HER = 'the figure itself';

/** Forgets files of the room that no object shows any more. */
export function withoutSpareFiles(world: World): World {
  const files = world.files.filter(({ ownerKind, path }) => ownerKind !== 'scene' || world.scene.objects.some(({ asset }) => asset === path));
  return files.length === world.files.length ? world : { ...world, files };
}

function problem({ id, reason }: RoomProblem): string {
  const name = id === 'spawn' ? 'The place where the figure starts' : title(id);
  if (reason === 'outside') return `${name} would be outside of the room.`;
  if (reason === 'noWay') return `${name}: there would be no way to it.`;
  if (reason === 'noSupport') return `${name} hangs in the air and will fall.`;
  return reason === 'belowFloor' ? `${name} would reach through the floor.` : `${name}: there would be no room to stand there.`;
}

/** What the person should know about a room that has been opened; null when everything in it is in order. */
export function warningOf(scene: Scene): string | null {
  const problems = startProblems(scene);
  return problems.length > 0 ? `Something in this room is not right. ${[...new Set(problems.map(problem))].join(' ')}` : null;
}

type Refused = Extract<Edited<World>, { ok: false }>;
export function whyNot(refused: Exclude<Refused, { reason: 'referenced' }>): string {
  if (refused.reason === 'occupied') return `The figure sits on ${title(refused.seat)}. Let it stand up first.`;
  return refused.reason === 'invalid' ? 'The room cannot have that.' : [...new Set(refused.problems.map(problem))].join(' ');
}

/** What an edit would take along, one line each. */
export const losses = ({ references }: Extract<Refused, { reason: 'referenced' }>): readonly string[] => references.map(({ by, id, at, to }) => (
  by === 'clip' ? `In the motion ${title(id)} the eyes are on ${title(to)}, from ${secondsOf(Number.parseInt(at, 10))} on.` : `${title(to)} has been carried to another place.`));

/** The way she looks on the floor, in degrees. */
export const headingOf = (q: Transform['q']): number => degreesOf(q)[1];
