import type { Object3D } from 'three';

export type Side = 'left' | 'right';
export interface ReadName {
  /** The words of the name in small letters, without side, prefixes and numbers. */
  readonly words: readonly string[];
  readonly side: Side | null;
  /** The last number in it, such as the joint of a finger. */
  readonly number: number | null;
}

/** What programs put in front of the names of their bones. */
const NOISE = new Set(['mixamorig', 'bip', 'valvebiped', 'j', 'cc', 'base', 'def', 'org', 'sk', 'armature', 'bone', 'jnt', 'joint', 'b', 'c', 'sec', 'adj']);
const SIDES: Readonly<Record<string, Side>> = { left: 'left', l: 'left', 左: 'left', right: 'right', r: 'right', 右: 'right' };

/** The loader takes dots and colons out of names and keeps the original next to them. */
export const nameOf = (object: Object3D): string => typeof object.userData.name === 'string' ? object.userData.name : object.name;

/** Takes apart what people call a bone or a shape: `mixamorig:LeftForeArm`, `forearm.L`, `Bip01 L Forearm`, `lowerarm_l`. */
export function readName(name: string): ReadName {
  const parts = name.normalize('NFKC')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/([左右])/gu, ' $1 ').replace(/(\d+)/gu, ' $1 ')
    .toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  let side: Side | null = null;
  let number: number | null = null;
  const words: string[] = [];
  for (const part of parts) {
    if (part in SIDES) side ??= SIDES[part]!;
    else if (/^\d+$/u.test(part)) number = Number(part);
    else if (!NOISE.has(part)) words.push(part);
  }
  return { words, side, number };
}
