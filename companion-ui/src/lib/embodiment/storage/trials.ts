import { parseClip } from '../documents/clip.js';
import { GREETING, sampleWorld } from '../documents/fixture.js';
import { resume } from '../documents/snapshot.js';
import type { World } from '../documents/world.js';
import { companionModel } from '../model-fixture.js';
import { digestOf } from './bytes.js';
import FIRST from './first-world.json' with { type: 'json' };
import { openDatabase, transact, type StoreName } from './database.js';
import type { Revision } from './revision.js';
import { WorldStore, type Assets, type SavedWorld, type SaveResult, type WorldWriter } from './store.js';

/*
 * For tests: what storage has to withstand, tried in a real browser. `store.test.ts` runs every trial on a page of its
 * own; each throws when something is not as it should be.
 */
const claim = (holds: unknown, words: string): void => { if (!holds) throw new Error(`Not true: ${words}`); };
/** In whatever order its fields come. A turn may differ in its last digit, because it is brought to length 1 when it is read. */
const written = (value: unknown): string => JSON.stringify(value, (_, one: unknown) => (typeof one === 'number' ? Number(one.toPrecision(12))
  : typeof one === 'object' && one !== null && !Array.isArray(one) ? Object.fromEntries(Object.entries(one).sort(([a], [b]) => (a < b ? -1 : 1))) : one));
const same = (one: unknown, other: unknown, words: string): void => { claim(written(one) === written(other), `${words}: ${written(one)} is ${written(other)}`); };
const plain = (world: World): unknown => ({ ...world, poses: [...world.poses] });

const DB = 'trial';
const open = (more: Parameters<typeof WorldStore.open>[0] = {}): Promise<WorldStore> => WorldStore.open({ name: DB, ...more });
async function begin(): Promise<{ store: WorldStore; world: World; assets: Assets }> {
  const model = companionModel();
  const sha256 = await digestOf(model);
  return { store: await open(), world: sampleWorld({ bytes: model.byteLength, sha256 }), assets: new Map([[sha256, model]]) };
}
/** The same world after she has put something on. */
const dressed = (world: World, garment: string): World => ({ ...world, snapshot: { ...world.snapshot, garments: [garment] } });
async function remodelled(world: World, model: ArrayBuffer): Promise<{ world: World; assets: Assets }> {
  const sha256 = await digestOf(model);
  return {
    world: { ...world, avatar: { ...world.avatar, files: [{ path: 'figure.vrm', sha256 }] }, files: [{ ...world.files[0]!, bytes: model.byteLength, sha256 }] },
    assets: new Map([[sha256, model]]),
  };
}
async function ready(store: WorldStore, id = 'home'): Promise<SavedWorld> {
  const opened = await store.load(id);
  if (opened.state !== 'ready') throw new Error(`The world is ${opened.state}`);
  return opened.saved;
}
const wears = async (store: WorldStore, id = 'home'): Promise<string> => (await ready(store, id)).world.snapshot.garments.join();
/** What came of a save, without the mark that is new each time. */
const told = (result: SaveResult): unknown => ({ ...result, ...(result.ok && { life: undefined }) });
async function started(): Promise<Awaited<ReturnType<typeof begin>> & { writer: WorldWriter }> {
  const all = await begin();
  same(told(await all.store.fork(all.world, all.assets, 'home')), { ok: true, id: 'home', revision: 1 }, 'the first save');
  return { ...all, writer: await all.store.write(await ready(all.store)) };
}
/** Reaches behind the store, as a broken disk or another program would. */
async function behind<T>(stores: StoreName[], run: Parameters<typeof transact<T>>[3]): Promise<T> {
  const db = await openDatabase(DB);
  try { return await transact(db, stores, 'readwrite', run); } finally { db.close(); }
}
/** Puts other documents in the place of those that the first revision names. */
async function replaceDocuments(texts: Readonly<Partial<Record<'snapshot' | 'scene' | 'clip', string>>>): Promise<readonly string[]> {
  const first = await record(1);
  const digests: Record<string, string> = {};
  for (const [kind, text] of Object.entries(texts)) {
    const bytes = new TextEncoder().encode(text);
    const digest = digests[kind] = await digestOf(bytes);
    await behind(['documents'], async (at) => { at('documents').put(bytes.buffer, digest); });
  }
  await behind(['revisions'], async (at) => {
    at('revisions').put({ ...first, snapshot: digests.snapshot ?? first.snapshot, documents: first.documents.map(one => ({ ...one, sha256: digests[one.kind] ?? one.sha256 })) });
  });
  return Object.values(digests);
}
const keys = (name: StoreName): Promise<string[]> => behind([name], store => new Promise((resolve) => {
  const all = store(name).getAllKeys();
  all.onsuccess = () => { resolve(all.result.map(String)); };
}));
const record = (revision: number): Promise<Revision> => behind(['revisions'], store => new Promise((resolve) => {
  const one = store('revisions').get(['home', revision]);
  one.onsuccess = () => { resolve(one.result as Revision); };
}));
/** Something goes wrong in the next transaction that could change `heads`. */
function breakSwap(how: () => void): () => void {
  const { transaction } = IDBDatabase.prototype;
  IDBDatabase.prototype.transaction = function (this: IDBDatabase, names: string | Iterable<string>, mode, options) {
    if (mode === 'readwrite' && [...names].includes('heads')) { IDBDatabase.prototype.transaction = transaction; how(); }
    return transaction.call(this, names, mode, options);
  };
  return () => { IDBDatabase.prototype.transaction = transaction; };
}

export const TRIALS = {
  async 'keeps a world as it is, and drops what is older than the revision before'() {
    const { store, world, assets, writer } = await started();
    for (const garment of ['coat', 'scarf', 'hat']) same((await writer.save(dressed(world, garment), assets)).ok, true, garment);
    store.close();
    const again = await open();
    const saved = await ready(again);
    same([saved.revision, saved.migrated], [4, false], 'the revision');
    same(plain(saved.world), plain(dressed(world, 'hat')), 'the world');
    same(new Uint8Array([...saved.assets.values()][0]!), new Uint8Array([...assets.values()][0]!), 'the model');
    same(await keys('revisions'), ['home,3', 'home,4'], 'revisions');
    // Avatar, room, two poses and a clip are shared; only the snapshots differ.
    same((await keys('documents')).length, 7, 'documents');
  },

  async 'keeps the last save when it is stopped between staging and the swap'() {
    const { store, world, writer } = await started();
    breakSwap(() => { throw new Error('The browser is gone'); });
    same(await writer.save(dressed(world, 'coat'), new Map()), { ok: false, reason: 'failed' }, 'the save');
    same((await keys('documents')).length, 7, 'documents, one of them staged for nothing');
    same([await wears(store), (await ready(store)).revision], ['jacket', 1], 'what is saved');
    // The right to write is still there, and the next save tidies up.
    same(told(await writer.save(dressed(world, 'scarf'), new Map())), { ok: true, id: 'home', revision: 2 }, 'the next save');
    same((await keys('documents')).length, 7, 'documents');
  },

  async 'never overwrites what somebody else has saved, and keeps the late work as a fork'() {
    const { store, world, assets, writer } = await started();
    const late = await open();
    const loaded = await ready(late);
    const second = await late.write(loaded);
    same([writer.canWrite, second.canWrite], [true, false], 'who may write');
    same(await second.save(dressed(world, 'late'), loaded.assets), { ok: false, reason: 'readOnly' }, 'the second writer');
    // Where there are no locks the transaction alone decides.
    delete (Navigator.prototype as { locks?: unknown }).locks;
    claim(!('locks' in navigator), 'there are no locks');
    const unlocked = await late.write(loaded);
    same((await writer.save(dressed(world, 'first'), assets)).ok, true, 'the first writer');
    same([unlocked.canWrite, await unlocked.save(dressed(world, 'late'), loaded.assets), unlocked.canWrite], [true, { ok: false, reason: 'conflict' }, false], 'the late writer');
    same(await wears(store), 'first', 'the world');
    same(told(await late.fork(dressed(world, 'late'), loaded.assets, 'home')), { ok: true, id: 'home-2', revision: 1 }, 'the fork');
    same([await wears(store), await wears(store, 'home-2')], ['first', 'late'], 'both worlds');
  },

  async 'lets the next page write once the first has let go'() {
    const { store, world, assets, writer } = await started();
    const second = await open();
    same((await second.write(await ready(second))).canWrite, false, 'while the first holds it');
    await writer.release();
    const next = await second.write(await ready(second));
    same(told(await next.save(dressed(world, 'coat'), assets)), { ok: true, id: 'home', revision: 2 }, 'the next writer');
    same(await writer.save(world, assets), { ok: false, reason: 'readOnly' }, 'the first');
    same(await wears(store), 'coat', 'the world');
  },

  async 'saves one after the other when it is asked twice at once'() {
    const { store, world, assets, writer } = await started();
    const results = await Promise.all(['coat', 'scarf'].map(garment => writer.save(dressed(world, garment), assets)));
    same(results.map(one => one.ok && one.revision), [2, 3], 'the revisions');
    same(await wears(store), 'scarf', 'the world');
  },

  async 'brings files again that another page has swept away while they were staged'() {
    const { store, world, assets, writer } = await started();
    const other = await remodelled(world, companionModel({ skirt: true }));
    const { sha256 } = other.world.files[0]!;
    let swept = 0;
    const { transaction } = IDBDatabase.prototype;
    // Just before the swap somebody else removes what nobody names yet.
    IDBDatabase.prototype.transaction = function (this: IDBDatabase, names: string | Iterable<string>, mode, options) {
      if (swept === 0 && mode === 'readwrite' && [...names].includes('heads')) { swept += 1; transaction.call(this, ['blobs'], 'readwrite').objectStore('blobs').delete(sha256); }
      return transaction.call(this, names, mode, options);
    };
    same(told(await writer.save(other.world, other.assets)), { ok: true, id: 'home', revision: 2 }, 'the save');
    same(swept, 1, 'swept');
    same((await ready(store)).assets.has(sha256), true, 'the model');
    claim(assets.size === 1, 'the old one is not asked for');
  },

  async 'refuses what does not fit together, and files that nobody has'() {
    const { store, world, assets, writer } = await started();
    const broken = await writer.save({ ...world, clips: [] }, assets);
    same(broken, { ok: false, reason: 'invalid', references: [{ by: 'snapshot', id: 'snapshot', at: 'activity', to: 'greeting' }] }, 'a missing clip');
    const sha256 = 'f'.repeat(64);
    const lost: World = { ...world, avatar: { ...world.avatar, files: [{ path: 'figure.vrm', sha256 }] }, files: [{ ...world.files[0]!, sha256 }] };
    same(await writer.save(lost, assets), { ok: false, reason: 'missing' }, 'a missing model');
    same(await writer.save(lost, new Map([[sha256, [...assets.values()][0]!]])), { ok: false, reason: 'missing' }, 'a model that is another one');
    same((await ready(store)).revision, 1, 'the world');
  },

  async 'offers the revision before when the newest is damaged'() {
    const { store, world, assets, writer } = await started();
    await writer.save(dressed(world, 'coat'), assets);
    const { snapshot } = await record(2);
    await behind(['documents'], async (at) => { at('documents').put(new TextEncoder().encode('{}').buffer, snapshot); });
    const opened = await store.load('home');
    if (opened.state !== 'damaged' || !opened.prior) throw new Error(`The world is ${opened.state}`);
    same([opened.head, opened.prior.revision, opened.prior.world.snapshot.garments], [2, 1, ['jacket']], 'what is offered');
    // Nothing is decided before somebody takes the offer.
    same((await store.load('home')).state, 'damaged', 'afterwards');
    same(told(await store.restore('home', opened)), { ok: true, id: 'home', revision: 3 }, 'the recovery');
    same([await wears(store), await keys('revisions')], ['jacket', ['home,1', 'home,3']], 'the world');
    same(await writer.save(world, assets), { ok: false, reason: 'conflict' }, 'a page that still has the damaged one');
  },

  async 'says so when a file is gone, or is not what it was'() {
    const { store, world, assets } = await started();
    const [[sha256, model]] = [...assets] as [[string, ArrayBuffer]];
    const bad = new Uint8Array(model.slice(0));
    bad[bad.length - 1]! ^= 1;
    await behind(['blobs'], async (at) => { at('blobs').put(bad.buffer, sha256); });
    same(await store.load('home'), { state: 'damaged', head: 1, prior: null }, 'one wrong bit');
    await behind(['blobs'], async (at) => { at('blobs').clear(); });
    same(await store.load('home'), { state: 'damaged', head: 1, prior: null }, 'the world');
    same(await store.load('elsewhere'), { state: 'absent' }, 'another one');
    claim(world.files.length === 1, 'there was a file');
  },

  async 'leaves alone what a later version has written, and still hands it out'() {
    const { store, world, assets, writer } = await started();
    await writer.save(dressed(world, 'coat'), assets);
    await writer.release();
    const bytes = new TextEncoder().encode(JSON.stringify({ schema: 'psfn.clip/2', id: 'greeting', curves: [] }));
    const sha256 = await digestOf(bytes);
    const newest = await record(2);
    const changed = { ...newest, documents: newest.documents.map(one => (one.kind === 'clip' ? { ...one, sha256 } : one)) };
    await behind(['documents', 'revisions'], async (at) => { at('documents').put(bytes.buffer, sha256); at('revisions').put(changed); });
    same(await store.load('home'), { state: 'newer' }, 'a newer clip');
    const { archive } = await store.export('home');
    claim(new TextDecoder('latin1').decode(await archive.arrayBuffer()).includes(sha256), 'the archive has it');
    await behind(['revisions'], async (at) => { at('revisions').put({ ...changed, schema: 'psfn.revision/2', more: true }); });
    same(await store.load('home'), { state: 'newer' }, 'a newer record');
    // Somebody else's save must not sweep away what that record needs.
    const before = await keys('documents');
    same((await store.fork(world, assets, 'other')).ok, true, 'another world');
    const after = await keys('documents');
    claim(before.every(key => after.includes(key)), 'all is still there');
  },

  async 'brings an older document up to date beside the old one'() {
    const { store, world, assets, writer } = await started();
    const old = new TextEncoder().encode(JSON.stringify({ schema: 'psfn.clip/0', id: 'greeting', duration: 120, frames: GREETING.keys }));
    const sha256 = await digestOf(old);
    const first = await record(1);
    await behind(['documents', 'revisions'], async (at) => {
      at('documents').put(old.buffer, sha256);
      at('revisions').put({ ...first, documents: first.documents.map(one => (one.kind === 'clip' ? { ...one, sha256 } : one)) });
    });
    same((await store.load('home')).state, 'damaged', 'without a way to read it');
    const able = await open({ migrations: { 'psfn.clip/0': ({ frames, ...rest }) => ({ ...rest, schema: 'psfn.clip/1', keys: frames }) } });
    const saved = await ready(able);
    same([saved.migrated, saved.world.clips], [true, [parseClip(GREETING)]], 'the clip');
    claim((await keys('documents')).includes(sha256), 'loading changes nothing');
    await writer.release();
    same(told(await (await able.write(saved)).save(saved.world, assets)), { ok: true, id: 'home', revision: 2 }, 'the save');
    same((await ready(able)).migrated, false, 'the new one');
    claim((await keys('documents')).includes(sha256), 'the old one is kept with the revision before');
    claim(world.clips.length === 1, 'there was one clip');
  },

  async 'goes on with the open world when an older document cannot be brought up to date'() {
    const { world, assets, writer } = await started();
    const text = JSON.stringify({ schema: 'psfn.clip/0', id: 'greeting', frames: [] });
    const [digest] = await replaceDocuments({ clip: text });
    const everything = async (): Promise<unknown> => [await record(1), ...await Promise.all((['blobs', 'documents', 'heads'] as const).map(keys))];
    const before = await everything();
    const broken = await open({ migrations: { 'psfn.clip/0': () => { throw new Error('This step does not work'); } } });
    same(await broken.load('home'), { state: 'damaged', head: 1, prior: null }, 'the world');
    same(await everything(), before, 'what is stored');
    const bytes = await behind(['documents'], store => new Promise<ArrayBuffer>((resolve) => {
      const one = store('documents').get(digest!);
      one.onsuccess = () => { resolve(one.result as ArrayBuffer); };
    }));
    same(new TextDecoder().decode(bytes), text, 'the old document');
    // Whoever has it open works on, and saves a whole world again.
    same([writer.canWrite, told(await writer.save(dressed(world, 'coat'), assets))], [true, { ok: true, id: 'home', revision: 2 }], 'the open one');
    same(await wears(broken), 'coat', 'afterwards');
  },

  async 'reads what the first version has saved, and writes it anew'() {
    const { store, world, assets, writer } = await started();
    const old = (kind: string): string => Object.values(FIRST.documents).find(text => text.includes(`"psfn.${kind}/1"`))!;
    const digests = await replaceDocuments({ snapshot: old('snapshot'), scene: old('scene') });
    const saved = await ready(store);
    same([saved.migrated, plain(saved.world)], [true, plain(world)], 'the old world');
    same((await writer.save(saved.world, assets)).ok, true, 'the save');
    same((await ready(store)).migrated, false, 'the new one');
    const kept = await keys('documents');
    claim(digests.every(one => kept.includes(one)), 'the old ones are kept with the revision before');
  },

  async 'gives a world another name and keeps its id'() {
    const { store, world, assets, writer } = await started();
    same((await store.worlds()).saved, [{ id: 'home', revision: 1 }], 'without a name');
    same(await store.rename('home', 'Our flat'), { ok: false, reason: 'readOnly' }, 'while somebody has it open');
    await writer.release();
    same(told(await store.rename('home', 'Our flat')), { ok: true, id: 'home', revision: 2 }, 'the new name');
    same((await store.worlds()).saved, [{ id: 'home', revision: 2, name: 'Our flat' }], 'in the list');
    const saved = await ready(store);
    same([saved.world.snapshot.name, saved.world.snapshot.garments], ['Our flat', world.snapshot.garments], 'in the world');
    same(await store.rename('home', 'Our\nflat'), { ok: false, reason: 'invalid', references: [{ by: 'snapshot', id: 'snapshot', at: 'name', to: 'Our\nflat' }] }, 'a name over two lines');
    same(await store.rename('elsewhere', 'Our flat'), { ok: false, reason: 'missing' }, 'a world that is not there');
    const next = await store.write(saved);
    claim(next.canWrite, 'nobody holds it any more');
    await next.save(saved.world, assets);
    await next.release();
    // It goes along, and there it is known before the world is opened.
    const there = await WorldStore.open({ name: 'there' });
    await there.receive((await store.export('home')).archive);
    await there.activate('home');
    same((await there.worlds()).saved, [{ id: 'home', revision: 1, name: 'Our flat' }], 'elsewhere');
    same(told(await store.rename('home', '')), { ok: true, id: 'home', revision: 4 }, 'without a name again');
    same((await store.worlds()).saved, [{ id: 'home', revision: 4 }], 'in the list again');
  },

  async 'refuses a database of a later version and leaves it as it is'() {
    (await open()).close();
    await new Promise<void>((resolve, reject) => {
      const later = indexedDB.open(DB, 2);
      later.onupgradeneeded = () => { later.result.createObjectStore('more'); };
      later.onsuccess = () => { later.result.close(); resolve(); };
      later.onerror = () => reject(later.error);
    });
    same(await open().then(() => 'opened', (error: Error) => error.name), 'VersionError', 'opening it');
  },

  async 'moves a world to a place that has never seen it'() {
    const { store, world, writer } = await started();
    const { archive, missing } = await store.export('home');
    same(missing, [], 'nothing is missing');
    const there = await WorldStore.open({ name: 'there' });
    const arrival = await there.receive(archive);
    same([arrival.id, arrival.missing], ['home', []], 'the arrival');
    same(plain({ ...arrival.world, files: world.files }), plain(world), 'the preview');
    same([await there.load('home'), (await there.worlds()).arrived], [{ state: 'absent' }, ['home']], 'before it is used');
    same(told(await there.activate('home')), { ok: true, id: 'home', revision: 1 }, 'taking it in');
    const saved = await ready(there);
    same([saved.world.snapshot.seat, saved.world.snapshot.props, saved.world.snapshot.garments, saved.world.clips], [world.snapshot.seat, world.snapshot.props, world.snapshot.garments, world.clips], 'her seat, the cup, her clothes and motions');
    same(saved.world.files[0]!.mayShare, false, 'nobody here has said that it may go further');
    const back = resume(saved.world.snapshot, saved.savedAt, Date.now());
    same([back.expired, back.clockWrong], [true, false], 'what she did is over');
    // The same archive once more becomes a world beside it.
    same((await there.receive(archive)).id, 'home-2', 'a second time');
    await there.remove('home-2');
    same((await there.worlds()), { saved: [{ id: 'home', revision: 1 }], arrived: [] }, 'after it was turned down');
    same(writer.canWrite, true, 'the first place');
  },

  async 'names a file that may not travel, and waits until somebody brings it'() {
    const { store, world, assets } = await begin();
    await store.fork({ ...world, files: [{ ...world.files[0]!, mayShare: false }] }, assets, 'home');
    const { archive, missing } = await store.export('home');
    const sha256 = world.files[0]!.sha256;
    same(missing.map(one => [one.path, one.sha256, one.missing]), [['figure.vrm', sha256, true]], 'what is missing');
    const there = await WorldStore.open({ name: 'there' });
    same((await there.receive(archive)).missing.map(one => one.sha256), [sha256], 'at the other end');
    same([await there.activate('home'), (await there.load('home')).state], [{ ok: false, reason: 'missing' }, 'absent'], 'without it');
    same(await there.supply('home', companionModel({ skirt: true })), false, 'another model');
    // Somebody else's save does not take the waiting one apart.
    const other = await remodelled(world, companionModel({ skirt: true }));
    same((await there.fork(other.world, other.assets, 'other')).ok, true, 'another world');
    await there.remove('other');
    same((await there.arrival('home'))?.missing.length, 1, 'the one that waits');
    same(await there.supply('home', [...assets.values()][0]!), true, 'the model');
    same([(await there.arrival('home'))?.missing, (await there.activate('home')).ok], [[], true], 'with it');
    same((await ready(there)).world.snapshot.garments, ['jacket'], 'her clothes');
  },

  async 'keeps its worlds when an archive is refused'() {
    const { store, writer } = await started();
    const before = await Promise.all((['blobs', 'documents', 'revisions', 'heads', 'imports'] as const).map(keys));
    const good = new Uint8Array(await (await store.export('home')).archive.arrayBuffer());
    for (const at of [20, 200, good.length >> 1, good.length - 30]) {
      const bad = good.slice();
      bad[at] = bad[at]! ^ 0xff;
      same(await store.receive(new Blob([bad])).then(() => 'taken', (error: Error) => error.name), 'ArchiveError', `a wrong byte at ${at}`);
    }
    same(await Promise.all((['blobs', 'documents', 'revisions', 'heads', 'imports'] as const).map(keys)), before, 'what is stored');
    same([await wears(store), writer.canWrite], ['jacket', true], 'the world');
  },

  async 'does not write over another world that has taken the name of a deleted one'() {
    const { store, world, assets, writer } = await started();
    const { archive } = await store.export('home');
    const other = await open();
    await other.remove('home');
    same((await other.receive(archive)).id, 'home', 'the same name again');
    same(told(await other.activate('home')), { ok: true, id: 'home', revision: 1 }, 'and the same number');
    same([await writer.save(dressed(world, 'late'), assets), writer.canWrite], [{ ok: false, reason: 'conflict' }, false], 'the page that had the old one');
    same(await wears(store), 'jacket', 'the new one');
    // Whoever has loaded the new one goes on with it.
    const next = await other.write(await ready(other));
    for (const garment of ['coat', 'scarf']) same((await next.save(dressed(world, garment), assets)).ok, true, garment);
    same(await wears(store), 'scarf', 'afterwards');
  },
};

/** For trials that need more than one page or a small disk. */
const TOOLS = { begin, open, ready, dressed, breakSwap };
declare global { interface Window { trials: typeof TRIALS; tools: typeof TOOLS } }
if (typeof window !== 'undefined') Object.assign(window, { trials: TRIALS, tools: TOOLS });
