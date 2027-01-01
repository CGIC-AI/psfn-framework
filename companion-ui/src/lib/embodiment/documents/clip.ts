import { VIEWER } from '../actions/catalog.js';
import { isId } from '../world/scene.js';
import { fields, isShare, isWhole, list } from './read.js';

export const CLIP_SCHEMA = 'psfn.clip/1';
/** In steps of 1/60 s. */
export const LONGEST_CLIP = 3600;
const MOST_EXPRESSIONS = 48;

export interface ExpressionWeight { readonly id: string; /** 0 to 1. */ readonly weight: number }
export interface ClipKey {
  readonly tick: number;
  /** A saved pose of the same world. */
  readonly pose: string;
  /** An anchor of the room she looks at from here on, or `viewer`. */
  readonly focus?: string;
  /** What is missing here weighs nothing. */
  readonly expressions: readonly ExpressionWeight[];
}

/**
 * A motion made of saved poses. The specification ties it to one rig; ours does not, because a saved pose fits every
 * figure. Movement that was baked elsewhere comes as VRMA instead.
 */
export interface Clip {
  readonly schema: typeof CLIP_SCHEMA;
  readonly id: string;
  /** Steps of 1/60 s. */
  readonly duration: number;
  /** The first one is at 0, and each comes after the one before. */
  readonly keys: readonly ClipKey[];
}

function parseExpression(value: unknown): ExpressionWeight | null {
  const one = fields(value, ['id', 'weight']);
  return one && isId(one.id) && isShare(one.weight) ? { id: one.id, weight: one.weight } : null;
}
function parseKey(value: unknown): ClipKey | null {
  const key = fields(value, ['tick', 'pose', 'expressions'], ['focus']);
  const expressions = list(key?.expressions, MOST_EXPRESSIONS, parseExpression, one => one.id);
  if (!key || !expressions || !isWhole(key.tick, 0, LONGEST_CLIP) || !isId(key.pose)) return null;
  const { tick, pose, focus } = key;
  if (focus !== undefined && focus !== VIEWER && !isId(focus)) return null;
  return { tick, pose, ...(focus !== undefined && { focus: focus as string }), expressions };
}

export function parseClip(value: unknown): Clip | null {
  const file = fields(value, ['schema', 'id', 'duration', 'keys']);
  if (!file || file.schema !== CLIP_SCHEMA || !isId(file.id) || !isWhole(file.duration, 1, LONGEST_CLIP)) return null;
  const keys = list(file.keys, file.duration + 1, parseKey, one => String(one.tick));
  if (!keys?.length || keys[0]!.tick !== 0 || keys.at(-1)!.tick > file.duration || keys.some(({ tick }, at) => at > 0 && tick <= keys[at - 1]!.tick)) return null;
  return { schema: CLIP_SCHEMA, id: file.id, duration: file.duration, keys };
}
