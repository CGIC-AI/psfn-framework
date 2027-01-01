import type { VRMHumanBoneName } from '@pixiv/three-vrm';
import { asObject } from '../json.js';
import { EFFECTORS, type Effector } from './effectors.js';

export const POSE_SCHEMA = 'psfn.pose/1';

type Three = readonly [x: number, y: number, z: number];
type Four = readonly [x: number, y: number, z: number, w: number];

/** A place that a part of her keeps, in metres from where she stands. A foot also keeps its turn. */
export interface SavedPin { readonly effector: Effector; readonly at: Three; readonly turn?: Four }

/**
 * How she holds herself, as a file. Everything is meant for a figure that looks along +z, so that a pose fits models of
 * every version, and lengths belong to a figure whose hips are `height` above the ground.
 */
export interface SavedPose {
  readonly schema: typeof POSE_SCHEMA;
  /** How high her hips are at rest, in metres. */
  readonly height: number;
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

function numbers(value: unknown, count: number): number[] | null {
  return Array.isArray(value) && value.length === count && value.every(one => typeof one === 'number' && Number.isFinite(one)) ? value as number[] : null;
}
function place(value: unknown, height: number): Three | null {
  const three = numbers(value, 3);
  return three && Math.hypot(...three) <= FAR * height ? [three[0]!, three[1]!, three[2]!] : null;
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
  if (!file || file.schema !== POSE_SCHEMA || !bones || !Array.isArray(file.pins)) return null;
  const { height } = file;
  if (typeof height !== 'number' || !(height >= HEIGHT[0] && height <= HEIGHT[1])) return null;
  const hips = place(file.hips, height);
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
    const at = place(pin?.at, height);
    const four = pin?.turn === undefined ? undefined : turn(pin.turn);
    if (!effector || !at || four === null || pins.some(one => one.effector === effector)) return null;
    pins.push({ effector, at, ...(four && { turn: four }) });
  }
  return { schema: POSE_SCHEMA, height, hips, bones: turns, pins };
}
