import { inspectModel } from '../model-file.js';
import { readJson, writeJson } from '../documents/read.js';
import { parseTransfer, TRANSFER_SCHEMA, WORLD_LIMITS, type TransferFile, type TransferIndex } from '../documents/transfer.js';
import { isNewer } from '../documents/versions.js';
import { digestOf } from './bytes.js';
import { checkModel } from './model-limits.js';
import { documentsOf, unpack, type Revision, type Unpacked } from './revision.js';
import { ArchiveError, writeZip, ZipReader, type ZipEntry } from './zip.js';

const INDEX = 'index.json';
const BLOBS = 'blobs/';

/** Whether a file from elsewhere may be used at all. Throws when it may not. */
export function checkFile(path: string, bytes: Uint8Array<ArrayBuffer>): void {
  const text = /\.(?:json|txt|md)$/u.test(path);
  if (text && bytes.length > WORLD_LIMITS.document) throw new ArchiveError('tooLarge', `"${path}" is too large.`);
  if (path.endsWith('.json') && readJson(bytes) === undefined) throw new ArchiveError('invalid', `"${path}" is no valid JSON.`);
  if (text) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new ArchiveError('invalid', `"${path}" is no text.`); }
    return;
  }
  try {
    const whole = bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
    checkModel(whole);
    if (path.endsWith('.vrm') && !inspectModel(whole).hasVrm) throw new Error('This file is no VRM model.');
  } catch (error) {
    throw new ArchiveError('invalid', `"${path}": ${error instanceof Error ? error.message : 'It cannot be read.'}`);
  }
}

export interface Exported {
  readonly archive: Blob;
  /** Files that are only named in it. Whoever opens it has to have them already. */
  readonly missing: readonly TransferFile[];
}

/** Packs one revision. Its documents go along byte for byte, also those that only a later version can read. */
export async function writeArchive(revision: Revision, bytesOf: (sha256: string) => Promise<Uint8Array<ArrayBuffer>>): Promise<Exported> {
  // The same bytes stay here if one of their owners does not want them passed on.
  const kept = new Set(revision.files.filter(({ mayShare }) => !mayShare).map(({ sha256 }) => sha256));
  const files = revision.files.map(({ mayShare: _mayShare, ...file }): TransferFile => (kept.has(file.sha256) ? { ...file, missing: true } : file));
  const index: TransferIndex = { schema: TRANSFER_SCHEMA, worldId: revision.world, revision: revision.revision, snapshotHash: revision.snapshot, documents: revision.documents, files };
  const entries: ZipEntry[] = [{ name: INDEX, bytes: writeJson(index) }];
  for (const digest of new Set(documentsOf(revision))) entries.push({ name: BLOBS + digest, bytes: await bytesOf(digest) });
  for (const [digest, path] of new Map(files.filter(({ missing }) => !missing).map(one => [one.sha256, one.path]))) {
    const bytes = await bytesOf(digest);
    // What would be refused on the other side is better refused here.
    checkFile(path, bytes);
    entries.push({ name: BLOBS + digest, bytes });
  }
  const size = entries.reduce((sum, { bytes }) => sum + bytes.length, 0);
  const archive = entries.length <= WORLD_LIMITS.entries && size <= WORLD_LIMITS.unpacked ? await writeZip(entries) : null;
  // Nobody could open it again.
  if (!archive || archive.size > WORLD_LIMITS.packed) throw new ArchiveError('tooLarge', 'This world is too large for an archive.');
  return { archive, missing: files.filter(({ missing }) => missing) };
}

export interface Received {
  readonly index: TransferIndex;
  readonly world: Extract<Unpacked, { state: 'read' }>['world'];
  /** By digest. */
  readonly documents: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
  readonly files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
}

/** Reads an archive that came from elsewhere, and checks all of it. Throws an `ArchiveError` and keeps nothing when anything is wrong. */
export async function readArchive(archive: Blob): Promise<Received> {
  const zip = await ZipReader.open(archive, WORLD_LIMITS);
  const names = new Set(zip.names);
  if (!names.has(INDEX)) throw new ArchiveError('invalid', 'The archive has no list of contents.');
  const unpackDocument = async (name: string): Promise<Uint8Array<ArrayBuffer>> => {
    const bytes = await zip.read(name);
    return bytes.length <= WORLD_LIMITS.document ? bytes : Promise.reject(new ArchiveError('tooLarge', `"${name}" is too large.`));
  };
  const list = readJson(await unpackDocument(INDEX));
  if (isNewer(list, 'transfer')) throw new ArchiveError('newer', 'A later version has written this archive.');
  const index = parseTransfer(list);
  if (!index) throw new ArchiveError('invalid', 'The list of contents is not valid.');

  const here = { snapshot: index.snapshotHash, documents: index.documents, files: index.files.filter(({ missing }) => !missing) };
  const wanted = new Set([INDEX, ...[...documentsOf(here), ...here.files.map(({ sha256 }) => sha256)].map(digest => BLOBS + digest)]);
  for (const name of names) if (!wanted.has(name)) throw new ArchiveError('unlisted', `"${name}" is in no list.`);
  for (const name of wanted) if (!names.has(name)) throw new ArchiveError('invalid', `"${name}" is missing.`);

  const checked = async (digest: string, bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> =>
    (await digestOf(bytes) === digest ? bytes : Promise.reject(new ArchiveError('damaged', `"${digest}" is not what it is called.`)));
  const documents = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const digest of documentsOf(here)) if (!documents.has(digest)) documents.set(digest, await checked(digest, await unpackDocument(BLOBS + digest)));
  const read = unpack({ ...here, files: index.files.map(({ missing: _missing, ...file }) => ({ ...file, mayShare: false })) }, digest => documents.get(digest));
  if (read.state === 'newer') throw new ArchiveError('newer', 'A later version has written this archive.');
  if (read.state === 'broken') throw new ArchiveError('invalid', 'The documents in the archive are not valid, or refer to something that is not there.');

  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const { path, sha256, bytes: size } of here.files) {
    const bytes = files.get(sha256) ?? await checked(sha256, await zip.read(BLOBS + sha256));
    if (bytes.length !== size) throw new ArchiveError('invalid', `"${path}" has another size than the list says.`);
    checkFile(path, bytes);
    files.set(sha256, bytes);
  }
  return { index, world: read.world, documents, files };
}
