import type { VRMHumanBoneName } from '@pixiv/three-vrm';
import { asObject } from '../json.js';
import { EFFECTORS, type Effector } from './effectors.js';
import { inverse, within } from '../world/place.js';
import type { Transform } from '../world/scene.js';

export const POSE_SCHEMA = 'psfn.pose/1';

type Three = readonly [x: number, y: number, z: number];
type Four = readonly [x: number, y: number, z: number, w: number];

/**
 * A place that a part of her keeps, in metres, and with `turn` how it is turned there. Both count from where she stands,
 * or with `frame: 'world'` in the room, where they stay the same for a figure of every size.
 */
export interface SavedPin { readonly effector: Effector; readonly at: Three; readonly turn?: Four; readonly frame?: 'world' }

/**
 * How she holds herself, as a file. Everything is meant for a figure that looks along +z, so that a pose fits models of
 * every version, and lengths belong to a figure whose hips are `height` above the ground.
 */
export interface SavedPose {
  readonly schema: typeof POSE_SCHEMA;
  /** How high her hips are at rest, in metres. */
  readonly height: number;
  /** For what kind of figure it was made. It may fit others as well; a file from before this was written does not say. */
  readonly rig?: string;
  /** How far the hips are from where they rest, in metres. */
  readonly hips: Three;
  /** How each bone is turned from its rest, as unit quaternions. Bones that are missing rest. */
  readonly bones: Readonly<Partial<Record<VRMHumanBoneName, Four>>>;
  readonly pins: readonly SavedPin[];
}

const sides = (...names: string[]): string[] => names.flatMap(name => [`left${name}`, `right${name}`]);
/** Everything a pose may turn. Eyes and jaw belong to her face. */
export const POSED = [
  'hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  ...sides('UpperLeg', 'LowerLeg', 'Foot', 'Toes', 'Shoulder', 'UpperArm', 'LowerArm', 'Hand',
    'ThumbMetacarpal', 'ThumbProximal', 'ThumbDistal',
    ...['Index', 'Middle', 'Ring', 'Little'].flatMap(finger => [`${finger}Proximal`, `${finger}Intermediate`, `${finger}Distal`])),
] as readonly VRMHumanBoneName[];

/** How far the length of a quaternion may be from 1. */
const UNIT = 1e-4;
/** As in `world/scene.ts`: what is this close is kept as it is. */
const EXACT = 1e-12;
/** Hips of a figure are this high above the ground at least and at most, in metres. */
const HEIGHT = [0.01, 100] as const;
/** Nobody is posed further away than this from where she stands, in heights of her hips. */
const FAR = 10;
/** As `rigOf` writes it. */
const RIG = /^[A-Za-z+]{1,300}(?:\/\d{1,4}){1,16}$/u;
/** As large as a room may be, in metres. */
const ROOM = 50;

function numbers(value: unknown, count: number): number[] | null {
  return Array.isArray(value) && value.length === count && value.every(one => typeof one === 'number' && Number.isFinite(one)) ? value as number[] : null;
}
const only = (value: Readonly<Record<string, unknown>>, ...known: string[]): boolean => Object.keys(value).every(key => known.includes(key));
function place(value: unknown, far: number): Three | null {
  const three = numbers(value, 3);
  return three && Math.hypot(...three) <= far ? [three[0]!, three[1]!, three[2]!] : null;
}
function turn(value: unknown): Four | null {
  const four = numbers(value, 4);
  const long = four ? Math.hypot(...four) : 0;
  const length = Math.abs(long - 1) < EXACT ? 1 : long;
  return four && Math.abs(long - 1) <= UNIT ? [four[0]! / length, four[1]! / length, four[2]! / length, four[3]! / length] : null;
}

/** Reads a pose that came from outside. Null when anything in it is wrong; nothing is repaired or left out. */
export function parsePose(value: unknown): SavedPose | null {
  const file = asObject(value);
  const bones = asObject(file?.bones);
  if (!file || file.schema !== POSE_SCHEMA || !bones || !Array.isArray(file.pins) || !only(file, 'schema', 'height', 'rig', 'hips', 'bones', 'pins')) return null;
  const { height, rig } = file;
  if (rig !== undefined && (typeof rig !== 'string' || !RIG.test(rig))) return null;
  if (typeof height !== 'number' || !(height >= HEIGHT[0] && height <= HEIGHT[1])) return null;
  const hips = place(file.hips, FAR * height);
  if (!hips) return null;
  const turns: Partial<Record<VRMHumanBoneName, Four>> = {};
  for (const [name, given] of Object.entries(bones)) {
    const bone = POSED.find(one => one === name);
    const four = turn(given);
    if (!bone || !four) return null;
    turns[bone] = four;
  }
  const pins: SavedPin[] = [];
  for (const given of file.pins as unknown[]) {
    const pin = asObject(given);
    const effector = EFFECTORS.find(one => one === pin?.effector);
    const frame = pin?.frame;
    const at = place(pin?.at, frame === 'world' ? ROOM : FAR * height);
    const four = pin?.turn === undefined ? undefined : turn(pin.turn);
    if (!pin || !only(pin, 'effector', 'at', 'turn', 'frame') || !effector || !at || four === null || (frame !== undefined && frame !== 'world') || pins.some(one => one.effector === effector)) return null;
    pins.push({ effector, at, ...(four && { turn: four }), ...(frame && { frame }) });
  }
  return { schema: POSE_SCHEMA, height, ...(rig !== undefined && { rig }), hips, bones: turns, pins };
}

/** The pose of somebody at `to` whose pins in the room are to her what those of this pose are to somebody at `from`. */
export function movedPose(pose: SavedPose, from: Transform, to: Transform): SavedPose {
  const back = inverse(from);
  const pins = pose.pins.map((pin): SavedPin => {
    if (!pin.frame) return pin;
    const { p, q } = within(to, within(back, { p: pin.at, q: pin.turn ?? [0, 0, 0, 1] }));
    return { ...pin, at: p, ...(pin.turn && { turn: q }) };
  });
  return { ...pose, pins };
}
