import { called } from '../documents/looks.js';
import type { FileRef } from '../documents/transfer.js';
import { isNewer, type Migrations } from '../documents/versions.js';
import type { Reference, World } from '../documents/world.js';
import { checkFile, readArchive, writeArchive, type Exported } from './archive.js';
import { digestOf } from './bytes.js';
import { ask, openDatabase, transact } from './database.js';
import { documentsOf, filesOf, freeName, pack, parseRevision, REVISION_SCHEMA, sweepable, unpack, type Revision } from './revision.js';
import { ArchiveError } from './zip.js';

/** The bytes of the files of a world, by digest. */
export type Assets = ReadonlyMap<string, ArrayBuffer>;
export interface SavedWorld {
  readonly id: string;
  readonly revision: number;
  /** Which world of this name it is. One that comes after a deleted one counts its revisions from 1 again. */
  readonly life: string;
  /** By the clock on the wall, for `resume`. */
  readonly savedAt: number;
  readonly world: World;
  /** Keep them as long as the world is open: a fork needs them when another page has replaced them meanwhile. */
  readonly assets: Assets;
  /** Something in it came from an older version. The next save writes it anew; what was there stays. */
  readonly migrated: boolean;
}
export type Opened =
  | { readonly state: 'ready'; readonly saved: SavedWorld }
  | { readonly state: 'absent' }
  /** The newest revision cannot be read. `prior` is the one before, if that is whole: offer it, and `restore` it. */
  | { readonly state: 'damaged'; readonly head: number; readonly prior: SavedWorld | null }
  /** A later version of this program has written it. It may be exported, and nothing here touches it. */
  | { readonly state: 'newer' };

export type SaveResult =
  | { readonly ok: true; readonly id: string; readonly revision: number; readonly life: string }
  | { readonly ok: false; readonly reason:
    /** Another page has saved meanwhile. What it has saved stays. */
    | 'conflict'
    /** This page has never had the world to itself, or has lost it. */
    | 'readOnly'
    /** The disk is full. The last save is still there. */
    | 'quota'
    /** The bytes of a file are neither in `assets` nor stored. */
    | 'missing'
    | 'failed' }
  | { readonly ok: false; readonly reason: 'invalid'; readonly references: readonly Reference[] };

export interface WorldEntry {
  readonly id: string;
  readonly revision: number;
  /** What the person calls it. Without a name only the id is there to be shown. */
  readonly name?: string;
}
/** A world that has arrived from elsewhere. It is not in use before `activate`. */
export interface Arrival {
  readonly id: string;
  readonly world: World;
  /** Files that somebody has to `supply` first. */
  readonly missing: readonly FileRef[];
}

const ALL = ['blobs', 'documents', 'revisions', 'heads', 'imports'] as const;
type Plan = Omit<Revision, 'revision' | 'savedAt' | 'schema'>;
/** How far which world of a name has come. */
type State = Pick<SavedWorld, 'revision' | 'life'>;
/** There is no world of this name yet. */
const NOTHING: State = { revision: 0, life: '' };

/** The worlds of this device. */
export class WorldStore {
  private constructor(private readonly db: IDBDatabase, private readonly migrations: Migrations | undefined, private readonly now: () => number) {}

  /** Rejects with a `VersionError` when a later version of this program has changed how worlds are stored. */
  static async open({ name = 'psfn-worlds', migrations, now = Date.now }: { readonly name?: string; readonly migrations?: Migrations; readonly now?: () => number } = {}): Promise<WorldStore> {
    return new WorldStore(await openDatabase(name), migrations, now);
  }
  close(): void { this.db.close(); }

  async worlds(): Promise<{ readonly saved: readonly WorldEntry[]; readonly arrived: readonly string[] }> {
    return transact(this.db, ['heads', 'imports'], 'readonly', async (store) => {
      const [heads, imports] = await Promise.all([ask(store('heads').getAll()), ask(store('imports').getAllKeys())]);
      return { saved: (heads as Head[]).map(({ world, revision, name }) => ({ id: world, revision, ...(name !== undefined && { name }) })), arrived: imports.map(String) };
    });
  }

  /** Reads the newest revision and checks every byte of it. */
  async load(id: string): Promise<Opened> {
    const { head: found, records } = await transact(this.db, ['heads', 'revisions'], 'readonly', async store => ({
      head: await ask(store('heads').get(id)) as Head | undefined, records: await ask(store('revisions').getAll(rangeOf(id))) as unknown[],
    }));
    if (!found) return { state: 'absent' };
    const { revision: head, life } = found;
    const newest = await this.read(records.find(one => (one as Partial<Revision>).revision === head));
    if (newest === 'newer') return { state: 'newer' };
    if (newest) return { state: 'ready', saved: { ...newest, life } };
    for (const record of records.filter(one => (one as Partial<Revision>).revision !== head).reverse()) {
      const prior = await this.read(record);
      if (prior && prior !== 'newer') return { state: 'damaged', head, prior: { ...prior, life } };
    }
    return { state: 'damaged', head, prior: null };
  }

  /** Goes back to the revision before one that is damaged, as a revision of its own. */
  async restore(id: string, { head, prior }: Extract<Opened, { state: 'damaged' }>): Promise<SaveResult> {
    if (!prior) return { ok: false, reason: 'missing' };
    return this.commit(prior.world, prior.assets, { id, expected: { revision: head, life: prior.life }, parent: prior.revision });
  }

  /** Writes a world as a new one beside all others, called `near` or nearly so: the first save, or the work of a page that came too late. */
  async fork(world: World, assets: Assets, near: string): Promise<SaveResult> {
    for (;;) {
      const id = freeName(near, await this.taken());
      const result = await this.commit(world, assets, { id, expected: NOTHING, parent: 0 });
      if (result.ok || result.reason !== 'conflict') return result;
    }
  }

  /** Asks for the sole right to save a world that this page has loaded in this revision, or a new one from revision 0. Without it the writer only reads. */
  async write({ id, revision, life = '' }: Pick<SavedWorld, 'id' | 'revision' | 'life'> | { readonly id: string; readonly revision: 0; readonly life?: undefined }): Promise<WorldWriter> {
    const release = await lock(`${this.db.name} ${id}`);
    return new WorldWriter((world, assets, expected) => this.commit(world, assets, { id, expected, parent: expected.revision }), id, { revision, life }, release);
  }

  /** Gives a world that is not open another name, as a revision of its own. Empty takes it away. Whoever has it open changes it there, with `called`. */
  async rename(id: string, name: string): Promise<SaveResult> {
    const found = await this.load(id);
    if (found.state !== 'ready') return { ok: false, reason: 'missing' };
    const world = called(found.saved.world, name);
    if (!world) return { ok: false, reason: 'invalid', references: [{ by: 'snapshot', id: 'snapshot', at: 'name', to: name }] };
    const writer = await this.write(found.saved);
    try { return await writer.save(world, found.saved.assets); } finally { await writer.release(); }
  }

  /** Deletes a world and everything that only it needs, or an arrival that is not wanted. */
  async remove(id: string): Promise<void> {
    await transact(this.db, ['heads', 'revisions', 'imports'], 'readwrite', async (store) => {
      await Promise.all([ask(store('heads').delete(id)), ask(store('revisions').delete(rangeOf(id))), ask(store('imports').delete(id))]);
    });
    await this.sweep();
  }

  /** Packs the newest revision, or an older one. Rejects with an `ArchiveError` when it is too large, and when something of it is gone. */
  async export(id: string, revision?: number): Promise<Exported> {
    const record = await transact(this.db, ['heads', 'revisions'], 'readonly', async (store) => {
      const at = revision ?? (await ask(store('heads').get(id)) as Head | undefined)?.revision;
      return at === undefined ? undefined : ask(store('revisions').get([id, at])) as Promise<unknown>;
    });
    const known = parseRevision(record);
    if (!known) throw new ArchiveError(isNewer(record, 'revision') ? 'newer' : 'damaged', 'This revision cannot be read.');
    const documents = new Set(documentsOf(known));
    return writeArchive(known, async (digest) => {
      const bytes = (await this.bytes(documents.has(digest) ? [digest] : [], documents.has(digest) ? [] : [digest])).get(digest);
      return bytes ? new Uint8Array(bytes) : Promise.reject(new ArchiveError('damaged', 'Something that belongs to this revision is gone.'));
    });
  }

  /** Takes in an archive without using it. Rejects with an `ArchiveError`, and then nothing has changed. */
  async receive(archive: Blob): Promise<Arrival> {
    const { index, documents, files } = await readArchive(archive);
    for (;;) {
      const world = freeName(index.worldId, await this.taken());
      const record: Revision = {
        schema: REVISION_SCHEMA, world, revision: 1, parent: 0, snapshot: index.snapshotHash, documents: index.documents, savedAt: this.now(),
        // That it came here says nothing about passing it on again.
        files: index.files.map(({ missing: _missing, ...file }) => ({ ...file, mayShare: false })),
      };
      const fresh = await transact(this.db, ALL, 'readwrite', async (store) => {
        if (await ask(store('heads').getKey(world)) !== undefined || await ask(store('imports').getKey(world)) !== undefined) return false;
        for (const [digest, bytes] of documents) await ask(store('documents').put(bytes.buffer, digest));
        for (const [digest, bytes] of files) await ask(store('blobs').put(bytes.buffer, digest));
        await ask(store('imports').add(record));
        return true;
      });
      if (fresh) return (await this.arrival(world))!;
    }
  }

  /** What has arrived under this name, to look at before it is used. Null when nothing has, or when it is damaged. */
  async arrival(id: string): Promise<Arrival | null> {
    const record = await this.arrived(id);
    if (!record) return null;
    const documents = await this.bytes(documentsOf(record), []);
    const read = unpack(record, digest => documents.get(digest), this.migrations);
    const here = new Set((await transact(this.db, ['blobs'], 'readonly', store => ask(store('blobs').getAllKeys()))).map(String));
    return read.state === 'read' ? { id, world: read.world, missing: read.world.files.filter(({ sha256 }) => !here.has(sha256)).map(({ mayShare: _mayShare, ...file }) => file) } : null;
  }

  /** Hands in a file that an archive has only named. False when it is none of those. */
  async supply(id: string, bytes: ArrayBuffer): Promise<boolean> {
    const digest = await digestOf(bytes);
    const file = (await this.arrived(id))?.files.find(({ sha256 }) => sha256 === digest);
    if (!file) return false;
    checkFile(file.path, new Uint8Array(bytes));
    return transact(this.db, ['blobs', 'imports'], 'readwrite', async (store) => {
      if (await ask(store('imports').getKey(id)) === undefined) return false;
      await ask(store('blobs').put(bytes, digest));
      return true;
    });
  }

  /** Makes an arrival a world like the others. Nothing changes as long as a file is missing. */
  async activate(id: string): Promise<SaveResult> {
    const record = await this.arrived(id);
    const whole = record && await this.read(record);
    if (!whole || whole === 'newer') return { ok: false, reason: 'missing' };
    return this.attempt(() => this.swap(record, NOTHING, true, whole.world.snapshot.name));
  }

  private async arrived(id: string): Promise<Revision | null> {
    return parseRevision(await transact(this.db, ['imports'], 'readonly', store => ask(store('imports').get(id)) as Promise<unknown>));
  }

  private async taken(): Promise<ReadonlySet<string>> {
    const { saved, arrived } = await this.worlds();
    return new Set([...saved.map(({ id }) => id), ...arrived]);
  }

  private async commit(world: World, assets: Assets, { id, expected, parent }: { readonly id: string; readonly expected: State; readonly parent: number }): Promise<SaveResult> {
    const packed = await pack(world);
    if (!packed.ok) return { ok: false, reason: 'invalid', references: packed.references };
    const plan: Plan = { world: id, parent, ...packed.refs };
    return this.attempt(async () => {
      for (let tries = 0; ; tries += 1) {
        const staged = await this.stage(plan, packed.documents, assets);
        if (!staged) return { ok: false, reason: 'missing' };
        const result = await this.swap({ ...plan, schema: REVISION_SCHEMA, revision: expected.revision + 1, savedAt: this.now() }, expected, false, world.snapshot.name);
        // Another page may have swept away what nobody named yet.
        if (result.ok || result.reason !== 'missing' || tries === 3) return result;
      }
    });
  }

  /** Puts everything a revision will name where nobody sees it yet. False when a file is nowhere to be had. */
  private async stage({ files }: Plan, documents: ReadonlyMap<string, Uint8Array<ArrayBuffer>>, assets: Assets): Promise<boolean> {
    const here = new Set((await transact(this.db, ['blobs'], 'readonly', store => ask(store('blobs').getAllKeys()))).map(String));
    const needed = new Map<string, ArrayBuffer>();
    for (const { sha256, bytes } of files) {
      if (here.has(sha256) || needed.has(sha256)) continue;
      const asset = assets.get(sha256);
      if (!asset || asset.byteLength !== bytes || await digestOf(asset) !== sha256) return false;
      needed.set(sha256, asset);
    }
    await transact(this.db, ['blobs', 'documents'], 'readwrite', async (store) => {
      for (const [digest, bytes] of needed) await ask(store('blobs').put(bytes, digest));
      for (const [digest, bytes] of documents) await ask(store('documents').put(bytes.buffer, digest));
    });
    return true;
  }

  /** The moment in which a new revision becomes the newest. Until then, and when it fails, the one before is. */
  private async swap(record: Revision, expected: State, arrived: boolean, name: string | undefined): Promise<SaveResult> {
    const { world: id, revision } = record;
    return transact(this.db, ALL, 'readwrite', async (store): Promise<SaveResult> => {
      const head = await ask(store('heads').get(id)) as Head | undefined;
      const waiting = await ask(store('imports').getKey(id)) !== undefined;
      const same = head ? head.revision === expected.revision && head.life === expected.life : expected.revision === 0;
      if (!same || waiting !== arrived) return { ok: false, reason: 'conflict' };
      const keys = [...documentsOf(record).map(digest => store('documents').getKey(digest)), ...filesOf(record).map(digest => store('blobs').getKey(digest))];
      if ((await Promise.all(keys.map(ask))).includes(undefined)) return { ok: false, reason: 'missing' };
      await ask(store('revisions').add(record));
      const life = head?.life ?? crypto.randomUUID();
      await ask(store('heads').put({ world: id, revision, life, ...(name !== undefined && { name }) } satisfies Head));
      if (arrived) await ask(store('imports').delete(id));
      return { ok: true, id, revision, life };
    });
  }

  private async attempt(save: () => Promise<SaveResult>): Promise<SaveResult> {
    let result: SaveResult;
    try { result = await save(); } catch (error) {
      return { ok: false, reason: error instanceof Error && error.name === 'QuotaExceededError' ? 'quota' : 'failed' };
    }
    // It is saved, whether or not the tidying works.
    if (result.ok) await this.sweep().catch(() => undefined);
    return result;
  }

  private async sweep(): Promise<void> {
    await transact(this.db, ALL, 'readwrite', async (store) => {
      const [revisions, heads, imports, blobs, documents] = await Promise.all([
        ask(store('revisions').getAll()), ask(store('heads').getAll()), ask(store('imports').getAll()), ask(store('blobs').getAllKeys()), ask(store('documents').getAllKeys()),
      ]);
      const newest = new Map((heads as Head[]).map(({ world, revision }) => [world, revision]));
      const old = sweepable(revisions as unknown[], newest, imports as unknown[], [...blobs, ...documents].map(String));
      await Promise.all([
        ...old.revisions.map(({ world, revision }) => ask(store('revisions').delete([world, revision]))),
        ...old.digests.flatMap(digest => [ask(store('blobs').delete(digest)), ask(store('documents').delete(digest))]),
      ]);
    });
  }

  /** Null when something of it is missing or is not what it was. */
  private async read(record: unknown): Promise<Omit<SavedWorld, 'life'> | 'newer' | null> {
    if (isNewer(record, 'revision')) return 'newer';
    const known = parseRevision(record);
    if (!known) return null;
    const documents = await this.bytes(documentsOf(known), []);
    const assets = await this.bytes([], filesOf(known));
    const read = unpack(known, digest => documents.get(digest), this.migrations);
    if (read.state === 'newer') return 'newer';
    if (read.state === 'broken' || !known.files.every(({ sha256, bytes }) => assets.get(sha256)?.byteLength === bytes)) return null;
    return { id: known.world, revision: known.revision, savedAt: known.savedAt, world: read.world, assets, migrated: read.migrated };
  }

  /** Only those whose bytes are still what their name says. */
  private async bytes(documents: readonly string[], files: readonly string[]): Promise<ReadonlyMap<string, ArrayBuffer>> {
    const found = await transact(this.db, ['documents', 'blobs'], 'readonly', async store => Promise.all([
      ...[...new Set(documents)].map(async digest => [digest, await ask(store('documents').get(digest)) as unknown] as const),
      ...[...new Set(files)].map(async digest => [digest, await ask(store('blobs').get(digest)) as unknown] as const),
    ]));
    const whole = new Map<string, ArrayBuffer>();
    for (const [digest, bytes] of found) if (bytes instanceof ArrayBuffer && await digestOf(bytes) === digest) whole.set(digest, bytes);
    return whole;
  }
}

/** The name is that of the snapshot, so that a list of worlds does not have to read them. */
interface Head extends State { readonly world: string; readonly name?: string }
const rangeOf = (id: string): IDBKeyRange => IDBKeyRange.bound([id], [id, []]);

type Release = () => Promise<void>;
/** Holds the name for this page until it is released or the page is gone. Null when another one has it. */
async function lock(name: string): Promise<Release | null> {
  // Without locks the comparison in the transaction still keeps anybody from overwriting.
  if (!('locks' in navigator)) return async () => undefined;
  return new Promise((resolve, reject) => {
    const over: Promise<void> = navigator.locks.request(name, { ifAvailable: true }, async (held) => {
      if (held) await new Promise<void>((letGo) => { resolve(() => { letGo(); return over; }); });
      else resolve(null);
    }).then(() => undefined);
    over.catch(reject);
  });
}

/** Saves one world, one revision after the other. */
export class WorldWriter {
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly commit: (world: World, assets: Assets, expected: State) => Promise<SaveResult>,
    readonly id: string, private at: State, private letGo: Release | null,
  ) {}

  get revision(): number { return this.at.revision; }
  /** False: another page edits this world, or has saved it meanwhile. Load it again, or `fork` what has been done here. */
  get canWrite(): boolean { return this.letGo !== null; }

  save(world: World, assets: Assets): Promise<SaveResult> {
    const result = this.last.then(async (): Promise<SaveResult> => {
      if (!this.letGo) return { ok: false, reason: 'readOnly' };
      const saved = await this.commit(world, assets, this.at);
      if (saved.ok) this.at = saved;
      else if (saved.reason === 'conflict') await this.release();
      return saved;
    });
    this.last = result.catch(() => undefined);
    return result;
  }

  /** Lets another page write, or this one anew. Resolves when it can. */
  async release(): Promise<void> {
    const { letGo } = this;
    this.letGo = null;
    await letGo?.();
  }
}
