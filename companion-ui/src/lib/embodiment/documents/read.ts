import { asObject } from '../json.js';

/*
 * The documents a world is made of, after section 7 of the specification. Its JSON schema files were not supplied, so
 * the exact fields are ours. A document names its format as `schema: 'psfn.clip/1'`, like the saved pose and the room do,
 * where the specification has `version: 1`; only `avatar.json` keeps that. Every parser answers null when anything is wrong; nothing is repaired.
 */

/** Everything in a world that has a name and a version. */
export const KINDS = ['avatar', 'scene', 'pose', 'clip'] as const;
export type Kind = typeof KINDS[number];

/** All of these keys, perhaps some of the others, and none besides. */
export function fields(value: unknown, keys: readonly string[], maybe: readonly string[] = []): Readonly<Record<string, unknown>> | null {
  const object = asObject(value);
  return object && keys.every(key => Object.hasOwn(object, key)) && Object.keys(object).every(key => keys.includes(key) || maybe.includes(key)) ? object : null;
}

/** Reads every entry of a list, or none. `keyOf` names what may not come twice. */
export function list<T>(value: unknown, most: number, read: (one: unknown) => T | null, keyOf: (one: T) => string): readonly T[] | null {
  if (!Array.isArray(value) || value.length > most) return null;
  const known = new Set<string>();
  const all: T[] = [];
  for (const given of value as unknown[]) {
    const one = read(given);
    if (one === null || known.has(keyOf(one))) return null;
    known.add(keyOf(one));
    all.push(one);
  }
  return all;
}

export const isWhole = (value: unknown, low: number, high: number): value is number => Number.isSafeInteger(value) && (value as number) >= low && (value as number) <= high;
export const isShare = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1;
/** A time as the clock on the wall has it, in milliseconds since 1970. */
export const isTime = (value: unknown): value is number => isWhole(value, 0, 8.64e15);
/** SHA-256 in small hexadecimal letters. It says which bytes are meant, and never that somebody may have them. */
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);

/** Kinds of file that a world may have. None of them runs. */
export const ENDINGS = ['.glb', '.vrm', '.vrma', '.json', '.txt', '.md'] as const;
/** Where a file lies next to the document it belongs to. It cannot lead out of there, and looks the same on every file system. */
export const isPath = (value: unknown): value is string => typeof value === 'string' && value.length <= 200
  && value.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u.test(part)) && ENDINGS.some(ending => value.endsWith(ending));

/** JSON.parse would silently keep the last of them. The text has to be valid JSON. */
function repeatsKey(json: string): boolean {
  const open: Set<string>[] = [];
  for (const [token, colon] of json.matchAll(/"(?:[^"\\]+|\\.)*"(\s*:)?|[{}]/gu)) {
    if (token === '{') open.push(new Set());
    else if (token === '}') open.pop();
    else if (colon !== undefined) {
      const key = JSON.parse(token.slice(0, -colon.length)) as string;
      const keys = open.at(-1)!;
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

/** Undefined when these bytes are no JSON, or JSON that says something twice. */
export function readJson(bytes: BufferSource): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    return repeatsKey(text) ? undefined : value;
  } catch {
    return undefined;
  }
}

/** The bytes that are stored, hashed and passed on. */
export const writeJson = (value: unknown): Uint8Array<ArrayBuffer> => new TextEncoder().encode(JSON.stringify(value));
