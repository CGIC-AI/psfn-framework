import { asObject } from '../json.js';

/** Metres, y up. The room's middle is at 0, its floor at y = 0. */
export type Place = readonly [x: number, y: number, z: number];
/** A unit quaternion, x y z w. */
export type Turn = readonly [x: number, y: number, z: number, w: number];
export interface Transform { readonly p: Place; readonly q: Turn }

/**
 * `approach`: where she stands to use the object, looking along +z of the anchor. `seat`: where she sits, +z is the way
 * she looks. `surface`: a free spot to put something down, y is up. `grip`: where a hand takes the object.
 * `focus`: something to look at.
 */
const ANCHOR_KINDS = ['approach', 'seat', 'surface', 'grip', 'focus'] as const;
export type AnchorKind = typeof ANCHOR_KINDS[number];
/** `local` is relative to the centre of its object. */
export interface SceneAnchor { readonly id: string; readonly kind: AnchorKind; readonly local: Transform }

/** A cylinder stands along y, and its x and z extents are equal. */
const SHAPES = ['box', 'cylinder'] as const;
export interface SceneObject {
  readonly id: string;
  /** What the person calls it. Everything else goes by the id, which stays. */
  readonly name?: string;
  readonly shape: typeof SHAPES[number];
  /** Full extents. */
  readonly size: Place;
  /** Of its centre. */
  readonly world: Transform;
  /** Kilograms. 0 never moves. */
  readonly mass: number;
  /** A GLB next to the scene file that is drawn in place of the plain shape. Contact always uses the shape. */
  readonly asset?: string;
  readonly anchors: readonly SceneAnchor[];
}

/** In version 1 things had no names. `documents/versions.ts` reads those too. */
export const SCENE_SCHEMA = 'psfn.scene/2';
export interface Scene {
  readonly schema: typeof SCENE_SCHEMA;
  readonly id: string;
  /** Full width (x) and depth (z) of the floor. */
  readonly size: readonly [width: number, depth: number];
  /** Where she stands first, and where she looks: +z of it. */
  readonly spawn: Transform;
  readonly objects: readonly SceneObject[];
}

export const SCENE_LIMITS = { objects: 128, anchors: 127, extent: 50, mass: 1000 } as const;
/** The person watching; no object or anchor may take this name. */
const RESERVED = 'viewer';
const ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const NAME = /^[^\p{Cc} ](?:[^\p{Cc}]{0,62}[^\p{Cc} ])?$/u;
const ASSET = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]{0,199}\.glb$/u;
const UNIT = 1e-4;
/** Closer than this it is as good as a number can be. Dividing once more would only change the last digit, every time it is read. */
const EXACT = 1e-12;

export const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value) && value !== RESERVED;

/** What a person may call something: up to 64 characters of any script, without a space at either end. */
export const isName = (value: unknown): value is string => typeof value === 'string' && NAME.test(value);

function numbers(value: unknown, count: number, most: number): number[] | null {
  return Array.isArray(value) && value.length === count && value.every(one => typeof one === 'number' && Math.abs(one) <= most) ? value as number[] : null;
}
function only(value: unknown, keys: readonly string[], maybe: readonly string[] = []): Readonly<Record<string, unknown>> | null {
  const object = asObject(value);
  return object && keys.every(key => Object.hasOwn(object, key)) && Object.keys(object).every(key => keys.includes(key) || maybe.includes(key)) ? object : null;
}

/** Null when it is no transform. A turn that is almost of length 1 becomes exactly that; one that is stays the same down to its last digit. */
export function parseTransform(value: unknown): Transform | null {
  const object = only(value, ['p', 'q']);
  const p = numbers(object?.p, 3, SCENE_LIMITS.extent);
  const q = numbers(object?.q, 4, 1 + UNIT);
  const long = q ? Math.hypot(...q) : 0;
  if (!p || !q || Math.abs(long - 1) > UNIT) return null;
  const length = Math.abs(long - 1) < EXACT ? 1 : long;
  return { p: [p[0]!, p[1]!, p[2]!], q: [q[0]! / length, q[1]! / length, q[2]! / length, q[3]! / length] };
}

/** Reads a room that came from outside. Null when anything in it is wrong; nothing is repaired or left out. */
export function parseScene(value: unknown): Scene | null {
  const file = only(value, ['schema', 'id', 'size', 'spawn', 'objects']);
  const size = numbers(file?.size, 2, SCENE_LIMITS.extent);
  const spawn = parseTransform(file?.spawn);
  if (!file || file.schema !== SCENE_SCHEMA || !isId(file.id) || !size || !size.every(one => one >= 1) || !spawn) return null;
  if (!Array.isArray(file.objects) || file.objects.length > SCENE_LIMITS.objects) return null;
  const known = new Set<string>();
  const fresh = (id: unknown): id is string => isId(id) && !known.has(id) && Boolean(known.add(id));
  let anchored = 0;
  const objects: SceneObject[] = [];
  for (const given of file.objects as unknown[]) {
    const object = only(given, ['id', 'shape', 'size', 'world', 'mass', 'anchors'], ['asset', 'name']);
    const extents = numbers(object?.size, 3, SCENE_LIMITS.extent);
    const world = parseTransform(object?.world);
    const shape = SHAPES.find(one => one === object?.shape);
    if (!object || !fresh(object.id) || !extents || !extents.every(one => one >= 0.005) || !world || !shape) return null;
    if (shape === 'cylinder' && Math.abs(extents[0]! - extents[2]!) > 1e-6) return null;
    const { mass, asset, name } = object;
    if (typeof mass !== 'number' || !(mass >= 0 && mass <= SCENE_LIMITS.mass)) return null;
    if (asset !== undefined && !(typeof asset === 'string' && ASSET.test(asset))) return null;
    if (!Array.isArray(object.anchors) || (name !== undefined && !isName(name))) return null;
    const anchors: SceneAnchor[] = [];
    for (const one of object.anchors as unknown[]) {
      const anchor = only(one, ['id', 'kind', 'local']);
      const local = parseTransform(anchor?.local);
      const kind = ANCHOR_KINDS.find(word => word === anchor?.kind);
      if (!anchor || !fresh(anchor.id) || !kind || !local || (anchored += 1) > SCENE_LIMITS.anchors) return null;
      anchors.push({ id: anchor.id, kind, local });
    }
    const count = (kind: AnchorKind): number => anchors.filter(anchor => anchor.kind === kind).length;
    // A seat needs exactly one way to it.
    if (count('seat') > 1 || (count('seat') === 1 && count('approach') !== 1)) return null;
    objects.push({ id: object.id, ...(name !== undefined && { name: name as string }), shape, size: [extents[0]!, extents[1]!, extents[2]!], world, mass, ...(asset !== undefined && { asset }), anchors });
  }
  return { schema: SCENE_SCHEMA, id: file.id, size: [size[0]!, size[1]!], spawn, objects };
}
