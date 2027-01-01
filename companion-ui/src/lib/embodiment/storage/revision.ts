import type { SavedPose } from '../reach/saved-pose.js';
import { isId, type Scene } from '../world/scene.js';
import type { AvatarDocument } from '../documents/avatar.js';
import type { Clip } from '../documents/clip.js';
import { fields, isDigest, isTime, isWhole, writeJson } from '../documents/read.js';
import { parseDocumentRefs, parseFileRefs, WORLD_LIMITS, type DocumentRef } from '../documents/transfer.js';
import { readDocument, type Migrations } from '../documents/versions.js';
import { brokenReferences, type Reference, type World, type WorldFile } from '../documents/world.js';
import { digestOf } from './bytes.js';

export const REVISION_SCHEMA = 'psfn.revision/1';
/** One saved state of a world. It only names what it consists of, and is never changed. */
export interface Revision {
  readonly schema: typeof REVISION_SCHEMA;
  readonly world: string;
  readonly revision: number;
  /** The one it was made from. 0 for the first. */
  readonly parent: number;
  readonly snapshot: string;
  readonly documents: readonly DocumentRef[];
  readonly files: readonly WorldFile[];
  readonly savedAt: number;
}

export function parseRevision(value: unknown): Revision | null {
  const one = fields(value, ['schema', 'world', 'revision', 'parent', 'snapshot', 'documents', 'files', 'savedAt']);
  const documents = parseDocumentRefs(one?.documents);
  const files = parseFileRefs(one?.files, ['mayShare'], [], ({ mayShare }) => (typeof mayShare === 'boolean' ? { mayShare } : null));
  if (!one || one.schema !== REVISION_SCHEMA || !documents || !files) return null;
  const { world, revision, parent, snapshot, savedAt } = one;
  if (!isId(world) || !isWhole(revision, 1, Number.MAX_SAFE_INTEGER) || !isWhole(parent, 0, revision - 1) || !isDigest(snapshot) || !isTime(savedAt)) return null;
  return { schema: REVISION_SCHEMA, world, revision, parent, snapshot, documents, files, savedAt };
}

/** What a revision consists of: its documents, and its files. */
export const documentsOf = ({ snapshot, documents }: Pick<Revision, 'snapshot' | 'documents'>): readonly string[] => [snapshot, ...documents.map(({ sha256 }) => sha256)];
export const filesOf = ({ files }: Pick<Revision, 'files'>): readonly string[] => files.map(({ sha256 }) => sha256);

export type Packed =
  | { readonly ok: true; readonly refs: Pick<Revision, 'snapshot' | 'documents' | 'files'>; /** By digest. */ readonly documents: ReadonlyMap<string, Uint8Array<ArrayBuffer>> }
  | { readonly ok: false; readonly references: readonly Reference[] };

/** Writes a world down. Whatever could not be read again is not written at all. */
export async function pack(world: World): Promise<Packed> {
  const references = brokenReferences(world);
  if (references.length) return { ok: false, references };
  const documents = new Map<string, Uint8Array<ArrayBuffer>>();
  const write = async (kind: Parameters<typeof readDocument>[0], value: unknown): Promise<string | null> => {
    const bytes = writeJson(value);
    if (bytes.length > WORLD_LIMITS.document || readDocument(kind, bytes).state !== 'read') return null;
    const sha256 = await digestOf(bytes);
    documents.set(sha256, bytes);
    return sha256;
  };
  const named = [
    { kind: 'avatar' as const, id: world.avatar.id, value: world.avatar as unknown }, { kind: 'scene' as const, id: world.scene.id, value: world.scene },
    ...[...world.poses].map(([id, value]) => ({ kind: 'pose' as const, id, value })), ...world.clips.map(value => ({ kind: 'clip' as const, id: value.id, value })),
  ];
  const refs: DocumentRef[] = [];
  for (const { kind, id, value } of named) {
    const sha256 = await write(kind, value);
    if (!sha256) return { ok: false, references: [{ by: kind, id, at: 'document', to: id }] };
    refs.push({ kind, id, sha256 });
  }
  const snapshot = await write('snapshot', world.snapshot);
  // A picture of a thing that is no longer in the room is not worth its space.
  const files = world.files.filter(({ ownerKind, path }) => ownerKind === 'avatar' || world.scene.objects.some(({ asset }) => asset === path));
  const whole = snapshot && parseDocumentRefs(refs) && parseFileRefs(files, ['mayShare'], [], ({ mayShare }) => (typeof mayShare === 'boolean' ? { mayShare } : null));
  if (!whole) return { ok: false, references: [{ by: 'snapshot', id: 'snapshot', at: 'document', to: 'snapshot' }] };
  return { ok: true, refs: { snapshot, documents: refs, files: whole }, documents };
}

export type Unpacked =
  | { readonly state: 'read'; readonly world: World; readonly migrated: boolean }
  /** `newer`: a later version of this program has written it. It can only be exported. */
  | { readonly state: 'newer' }
  | { readonly state: 'broken' };

/** Reads a world again. `bytesOf` has checked the bytes of each digest. */
export function unpack({ snapshot, documents, files }: Pick<Revision, 'snapshot' | 'documents' | 'files'>, bytesOf: (sha256: string) => BufferSource | undefined, migrations?: Migrations): Unpacked {
  let avatar: AvatarDocument | undefined;
  let scene: Scene | undefined;
  const poses = new Map<string, SavedPose>();
  const clips: Clip[] = [];
  let [migrated, newer, broken] = [false, false, false];
  const read = <Name extends Parameters<typeof readDocument>[0]>(kind: Name, sha256: string) => {
    const bytes = bytesOf(sha256);
    const one = bytes ? readDocument(kind, bytes, migrations) : { state: 'broken' as const };
    if (one.state === 'read') { migrated ||= one.migrated; return one.value; }
    if (one.state === 'newer') newer = true; else broken = true;
    return undefined;
  };
  for (const { kind, id, sha256 } of documents) {
    if (kind === 'pose') { const pose = read(kind, sha256); if (pose) poses.set(id, pose); continue; }
    const one = kind === 'avatar' ? avatar = read(kind, sha256) : kind === 'scene' ? scene = read(kind, sha256) : read(kind, sha256);
    if (one && one.id !== id) broken = true;
    if (one && kind === 'clip') clips.push(one as Clip);
  }
  const now = read('snapshot', snapshot);
  if (newer) return { state: 'newer' };
  if (broken || !avatar || !scene || !now) return { state: 'broken' };
  const world: World = { snapshot: now, avatar, scene, poses, clips, files };
  return brokenReferences(world).length ? { state: 'broken' } : { state: 'read', world, migrated };
}

/** What may go: revisions that are neither the newest of their world nor the one that was made from, and whatever nobody names any more. */
export function sweepable(revisions: readonly unknown[], heads: ReadonlyMap<string, number>, imports: readonly unknown[], stored: readonly string[]): { readonly revisions: readonly Revision[]; readonly digests: readonly string[] } {
  const known = revisions.map(parseRevision);
  const waiting = imports.map(parseRevision);
  // Nobody knows what a record of a later version still needs.
  if ([...known, ...waiting].includes(null)) return { revisions: [], digests: [] };
  const all = known as readonly Revision[];
  const kept = all.filter(({ world, revision }) => {
    const head = heads.get(world);
    return revision === head || all.some(one => one.world === world && one.revision === head && one.parent === revision);
  });
  const needed = new Set([...kept, ...waiting as readonly Revision[]].flatMap(one => [...documentsOf(one), ...filesOf(one)]));
  return { revisions: all.filter(one => !kept.includes(one)), digests: stored.filter(digest => !needed.has(digest)) };
}

/** `home`, or else `home-2`, `home-3` and so on. */
export function freeName(near: string, taken: ReadonlySet<string>): string {
  for (let count = 1; ; count += 1) {
    const ending = count === 1 ? '' : `-${count}`;
    const name = near.slice(0, 64 - ending.length) + ending;
    if (!taken.has(name)) return name;
  }
}
