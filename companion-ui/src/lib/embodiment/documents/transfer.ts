import { isId } from '../world/scene.js';
import { fields, isDigest, isPath, isWhole, KINDS, list, type Kind } from './read.js';

/** What one world may be made of, here and in an archive. Bytes. */
export const WORLD_LIMITS = {
  /** Entries of an archive, its index included. */
  entries: 512,
  packed: 256 * 1024 * 1024,
  unpacked: 512 * 1024 * 1024,
  file: 128 * 1024 * 1024,
  document: 2 * 1024 * 1024,
} as const;

/** One version of one document. */
export interface DocumentRef { readonly kind: Kind; readonly id: string; readonly sha256: string }
/** One file that a document needs, next to which it lies at `path`. */
export interface FileRef {
  readonly ownerKind: 'avatar' | 'scene';
  readonly ownerId: string;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export function parseDocumentRefs(value: unknown): readonly DocumentRef[] | null {
  const all = list(value, WORLD_LIMITS.entries, (given): DocumentRef | null => {
    const one = fields(given, ['kind', 'id', 'sha256']);
    const kind = KINDS.find(word => word === one?.kind);
    return one && kind && isId(one.id) && isDigest(one.sha256) ? { kind, id: one.id, sha256: one.sha256 } : null;
  }, one => `${one.kind} ${one.id}`);
  const count = (kind: Kind): number => all?.filter(one => one.kind === kind).length ?? 0;
  return count('avatar') === 1 && count('scene') === 1 ? all : null;
}

/** `more` are the keys that only this list has; `read` adds them. */
export function parseFileRefs<T>(value: unknown, more: readonly string[], maybe: readonly string[], read: (given: Readonly<Record<string, unknown>>) => T | null): readonly (FileRef & T)[] | null {
  const all = list(value, WORLD_LIMITS.entries, (given): (FileRef & T) | null => {
    const one = fields(given, ['ownerKind', 'ownerId', 'path', 'bytes', 'sha256', ...more], maybe);
    const extra = one && read(one);
    if (!one || !extra || (one.ownerKind !== 'avatar' && one.ownerKind !== 'scene')) return null;
    const { ownerKind, ownerId, path, bytes, sha256 } = one;
    if (!isId(ownerId) || !isPath(path) || !isWhole(bytes, 1, WORLD_LIMITS.file) || !isDigest(sha256)) return null;
    return { ownerKind, ownerId, path, bytes, sha256, ...extra };
  }, one => `${one.ownerKind} ${one.ownerId} ${one.path.toLowerCase()}`);
  const sizes = new Map<string, number>();
  // The same bytes cannot have two lengths.
  return all?.every(({ sha256, bytes }) => (sizes.get(sha256) ?? bytes) === bytes && sizes.set(sha256, bytes)) ? all : null;
}

export const TRANSFER_SCHEMA = 'psfn.transfer/1';
/** A file with `missing` is not in the archive: nobody has said that it may be passed on. Its digest says which one is meant. */
export type TransferFile = FileRef & { readonly missing?: true };

/** The `index.json` of a world that travels as an archive. Everything else in it is `blobs/<sha256>`. */
export interface TransferIndex {
  readonly schema: typeof TRANSFER_SCHEMA;
  readonly worldId: string;
  readonly revision: number;
  readonly snapshotHash: string;
  readonly documents: readonly DocumentRef[];
  readonly files: readonly TransferFile[];
}

export function parseTransfer(value: unknown): TransferIndex | null {
  const index = fields(value, ['schema', 'worldId', 'revision', 'snapshotHash', 'documents', 'files']);
  if (!index || index.schema !== TRANSFER_SCHEMA || !isId(index.worldId) || !isWhole(index.revision, 1, Number.MAX_SAFE_INTEGER) || !isDigest(index.snapshotHash)) return null;
  const documents = parseDocumentRefs(index.documents);
  const files = parseFileRefs<{ readonly missing?: true }>(index.files, [], ['missing'], ({ missing }) => (missing === undefined ? {} : missing === true ? { missing } : null));
  if (!documents || !files) return null;
  // The same bytes cannot be both here and missing.
  if (files.some(one => one.missing && files.some(other => other.sha256 === one.sha256 && !other.missing))) return null;
  const { worldId, revision, snapshotHash } = index;
  return { schema: TRANSFER_SCHEMA, worldId, revision, snapshotHash, documents, files };
}
