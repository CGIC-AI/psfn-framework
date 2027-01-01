import { asObject } from '../json.js';
import { parsePose, type SavedPose } from '../reach/saved-pose.js';
import { parseScene, type Scene } from '../world/scene.js';
import { parseAvatar, type AvatarDocument } from './avatar.js';
import { parseClip, type Clip } from './clip.js';
import { readJson } from './read.js';
import { parseSnapshot, type Snapshot } from './snapshot.js';

interface Documents { snapshot: Snapshot; avatar: AvatarDocument; scene: Scene; pose: SavedPose; clip: Clip }
const PARSERS: { readonly [Name in keyof Documents]: (value: unknown) => Documents[Name] | null } = {
  snapshot: parseSnapshot, avatar: parseAvatar, scene: parseScene, pose: parsePose, clip: parseClip,
};
/** The version of each format that is written today. */
const CURRENT = 1;

/** For `psfn.clip/0`, what makes it a `psfn.clip/1`. Each step gets a copy and returns a new document. */
export type Migrations = Readonly<Record<string, (old: Record<string, unknown>) => unknown>>;
/** So far every format is in its first version. */
const MIGRATIONS: Migrations = {};

const versionOf = (value: unknown, kind: string): number | null => {
  const version = asObject(value)?.version;
  if (kind === 'avatar') return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : null;
  const [, name, number] = /^psfn\.([a-z]+)\/(\d{1,6})$/u.exec(String(asObject(value)?.schema)) ?? [];
  return name === kind ? Number(number) : null;
};
/** Something that a later version of this program has written. It is not broken, and nobody here may change it. */
export const isNewer = (value: unknown, kind: string): boolean => (versionOf(value, kind) ?? 0) > CURRENT;

export type ReadDocument<T> =
  /** `migrated`: it was of an older version. What is stored stays as it is; the next save writes the new one beside it. */
  | { readonly state: 'read'; readonly value: T; readonly migrated: boolean }
  | { readonly state: 'newer' | 'broken' };

export function readDocument<Name extends keyof Documents>(kind: Name, bytes: BufferSource, migrations: Migrations = MIGRATIONS): ReadDocument<Documents[Name]> {
  let value = readJson(bytes);
  if (isNewer(value, kind)) return { state: 'newer' };
  let migrated = false;
  for (let version = versionOf(value, kind); version !== null && version < CURRENT; version += 1) {
    const step = Object.hasOwn(migrations, `psfn.${kind}/${version}`) ? migrations[`psfn.${kind}/${version}`] : undefined;
    if (!step) return { state: 'broken' };
    try { value = step(structuredClone(value) as Record<string, unknown>); } catch { return { state: 'broken' }; }
    if (versionOf(value, kind) !== version + 1) return { state: 'broken' };
    migrated = true;
  }
  const document = PARSERS[kind](value);
  return document ? { state: 'read', value: document, migrated } : { state: 'broken' };
}
