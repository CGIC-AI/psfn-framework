import { isPath, type ENDINGS } from '../documents/read.js';
import { asObject } from '../json.js';
import { AvatarModelError } from '../model-file.js';
import { isId, parseTransform, type Transform } from '../world/scene.js';

/**
 * Small readers for files that came from outside. Each of them returns what it has read or says what is wrong and where,
 * because somebody has to repair the file. Nothing is corrected, guessed or left out.
 */
export type Read<T> = (value: unknown, at: string) => T;

export function wrong(at: string, what: string): never { throw new AvatarModelError(`${at}: ${what}`); }

type Maybe<T> = { [Key in keyof T]-?: undefined extends T[Key] ? Key : never }[keyof T];

/** An object with exactly these fields. Those named in `maybe` may be missing. */
export const closed = <T extends object>(fields: { readonly [Key in keyof T]-?: Read<Exclude<T[Key], undefined>> }, maybe: readonly Maybe<T>[] = []): Read<T> => (value, at) => {
  const object = asObject(value) ?? wrong(at, 'is not an object');
  for (const key of Object.keys(object)) if (!Object.hasOwn(fields, key)) wrong(at, `"${key}" is not known here`);
  return Object.fromEntries((Object.keys(fields) as (keyof T & string)[]).flatMap((key) => {
    if (Object.hasOwn(object, key)) return [[key, fields[key](object[key], `${at}.${key}`)]];
    return (maybe as readonly string[]).includes(key) ? [] : wrong(at, `"${key}" is missing`);
  })) as T;
};

export const list = <T>(read: Read<T>, most = 256): Read<readonly T[]> => (value, at) => {
  if (!Array.isArray(value) || value.length > most) return wrong(at, `is not a list of at most ${most}`);
  return value.map((one, index) => read(one, `${at}[${index}]`));
};

/** A list in which nothing comes twice, by `key`. */
export const distinct = <T>(read: Read<T>, key: (one: T) => string, most = 256): Read<readonly T[]> => (value, at) => {
  const all = list(read, most)(value, at);
  const known = new Set<string>();
  all.forEach((one, index) => {
    if (known.has(key(one))) wrong(`${at}[${index}]`, `"${key(one)}" comes twice`);
    known.add(key(one));
  });
  return all;
};

/** An object used as a list of names. */
export const named = <T>(name: Read<string>, read: Read<T>): Read<Readonly<Record<string, T>>> => (value, at) => {
  const entries = Object.entries(asObject(value) ?? wrong(at, 'is not an object'));
  if (entries.length > 256) wrong(at, 'has more than 256 entries');
  return Object.fromEntries(entries.map(([key, one]) => [name(key, at), read(one, `${at}.${key}`)]));
};

export const exactly = <T extends string | number>(wanted: T): Read<T> => (value, at) => (value === wanted ? wanted : wrong(at, `is not ${JSON.stringify(wanted)}`));
export const oneOf = <T extends string>(words: readonly T[]): Read<T> => (value, at) => words.find(word => word === value) ?? wrong(at, `is none of ${words.join(', ')}`);
export const within = (least: number, most: number): Read<number> => (value, at) =>
  (typeof value === 'number' && value >= least && value <= most ? value : wrong(at, `is no number from ${least} to ${most}`));
export const yesNo: Read<boolean> = (value, at) => (typeof value === 'boolean' ? value : wrong(at, 'is neither true nor false'));
/** What the author of a model has called something. */
export const word: Read<string> = (value, at) => (typeof value === 'string' && /^[^\p{Cc}]{1,128}$/u.test(value) && value !== '__proto__' ? value : wrong(at, 'is no name'));
export const id: Read<string> = (value, at) => (isId(value) ? value : wrong(at, 'is no id: a letter, then up to 63 letters, digits, _ or -'));
export const transform: Read<Transform> = (value, at) => parseTransform(value) ?? wrong(at, 'is no transform with "p" in metres and a unit quaternion "q"');

/** A place in the package, as a saved world takes it too. */
export const path = (...endings: readonly (typeof ENDINGS[number])[]): Read<string> => (value, at) => (
  isPath(value) && endings.some(ending => value.endsWith(ending)) ? value : wrong(at, `is no path inside the package to a ${endings.join(' or ')} file`));

/** From the smaller to the larger number. */
export interface Span { readonly min: number; readonly max: number }
export const span = (least: number, most: number): Read<Span> => (value, at) => {
  const read = closed<Span>({ min: within(least, most), max: within(least, most) })(value, at);
  return read.min <= read.max ? read : wrong(at, 'ends before it begins');
};
