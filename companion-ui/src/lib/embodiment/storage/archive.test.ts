// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { ControllerBridge } from '../actions/bridge.js';
import { FakePerformer } from '../actions/performer-fixture.js';
import { ActionScheduler } from '../actions/scheduler.js';
import { parseAvatar } from '../documents/avatar.js';
import { sampleWorld } from '../documents/fixture.js';
import { livedIn, stateOf } from '../documents/lived.js';
import { called, looksIn, withLooks } from '../documents/looks.js';
import { WORLD_LIMITS } from '../documents/transfer.js';
import { readJson, writeJson } from '../documents/read.js';
import type { World } from '../documents/world.js';
import { companionModel, modelBuffer } from '../model-fixture.js';
import { checkFile, readArchive, writeArchive } from './archive.js';
import { digestOf } from './bytes.js';
import FIRST from './first-world.json' with { type: 'json' };
import { checkModel, sizeOfPicture } from './model-limits.js';
import { freeName, pack, parseRevision, REVISION_SCHEMA, sweepable, type Revision } from './revision.js';
import { ArchiveError, writeZip, ZipReader, type ArchiveReason } from './zip.js';

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const MODEL = new Uint8Array(companionModel());
const SHA = await digestOf(MODEL);
const WORLD = sampleWorld({ bytes: MODEL.length, sha256: SHA });

async function saved(world: World = WORLD, model = MODEL): Promise<{ revision: Revision; blobs: Map<string, Uint8Array<ArrayBuffer>> }> {
  const packed = await pack(world);
  if (!packed.ok) throw new Error(JSON.stringify(packed.references));
  return {
    revision: { schema: REVISION_SCHEMA, world: 'home', revision: 4, parent: 3, savedAt: 1000, ...packed.refs },
    blobs: new Map([...packed.documents, [await digestOf(model), model]]),
  };
}
const write = async ({ revision, blobs }: Awaited<ReturnType<typeof saved>>) => writeArchive(revision, async digest => blobs.get(digest)!);

/** The archive of the sample world with something changed: the index, and the entries by name. */
async function tampered(change: (index: Loose, entries: Map<string, Uint8Array<ArrayBuffer>>) => unknown): Promise<Blob> {
  const zip = await ZipReader.open((await write(await saved())).archive, { entries: 512, packed: 1e9, unpacked: 1e9, file: 1e9 });
  const entries = new Map(await Promise.all(zip.names.map(async name => [name, await zip.read(name)] as const)));
  const index = JSON.parse(new TextDecoder().decode(entries.get('index.json'))) as Loose;
  entries.set('index.json', writeJson(index));
  await change(index, entries);
  if (entries.has('index.json') && !index.raw) entries.set('index.json', writeJson(index));
  return writeZip([...entries].map(([name, bytes]) => ({ name, bytes })));
}
/** Puts a document of its own in the place of one in the archive, with everything that names it set right. */
async function swapped(index: Loose, entries: Map<string, Uint8Array<ArrayBuffer>>, kind: string, change: (document: Loose) => unknown): Promise<void> {
  const ref = (index.documents as Loose[]).find(one => one.kind === kind)!;
  const old = kind === 'snapshot' ? index.snapshotHash as string : ref.sha256 as string;
  const document = JSON.parse(new TextDecoder().decode(entries.get(`blobs/${old}`))) as Loose;
  const made = await change(document);
  const bytes = made instanceof Uint8Array ? made as Uint8Array<ArrayBuffer> : writeJson(document);
  entries.delete(`blobs/${old}`);
  const digest = await digestOf(bytes);
  entries.set(`blobs/${digest}`, bytes);
  if (kind === 'snapshot') index.snapshotHash = digest; else ref.sha256 = digest;
}
const reasonOf = (archive: Blob): Promise<ArchiveReason | 'taken'> => readArchive(archive).then(() => 'taken' as const, (error: unknown) => { if (error instanceof ArchiveError) return error.reason; throw error; });

it('takes a whole world there and back', async () => {
  const { revision, blobs } = await saved();
  const { archive, missing } = await write({ revision, blobs });
  expect(missing).toEqual([]);
  const back = await readArchive(archive);
  expect(back.index).toMatchObject({ worldId: 'home', revision: 4, snapshotHash: revision.snapshot, documents: revision.documents });
  expect(back.world.snapshot).toEqual(WORLD.snapshot);
  expect([...back.world.poses.keys()]).toEqual(['low', 'high']);
  expect(back.world.clips).toEqual(WORLD.clips);
  expect(back.files.get(SHA)).toEqual(MODEL);
  // What is bound to this device does not travel.
  const text = new TextDecoder('latin1').decode(await archive.arrayBuffer());
  for (const word of ['mayShare', 'savedAt', 'parent']) expect(text).not.toContain(word);
  expect(await reasonOf(await tampered(() => undefined))).toBe('taken');
});

it('opens an archive of the first version, with everything in it', async () => {
  const { revision, documents } = FIRST;
  const texts = new Map(Object.entries(documents).map(([digest, text]) => [digest, new TextEncoder().encode(text)]));
  const { archive } = await writeArchive(parseRevision(revision)!, async digest => texts.get(digest)!);
  const back = await readArchive(archive);
  expect(back.world).toEqual({ ...WORLD, files: [{ ...revision.files[0], mayShare: false }], avatar: { ...WORLD.avatar, files: [{ path: 'figure.vrm', sha256: revision.files[0]!.sha256 }] } });
  // What came in the old form is handed on as it was.
  for (const [digest, bytes] of back.documents) expect(new TextDecoder().decode(bytes)).toBe(documents[digest as keyof typeof documents]);
});

it('takes her looks, her springs and every name to another device', async () => {
  const look = { schema: 'psfn.look/1', rigId: 'sampleRig', garments: ['jacket'], shape: { sleeves: 1 }, springs: { hair: { stiffness: 2 } } } as const;
  const mine: World = {
    ...called(withLooks(WORLD, { looks: { winter: look }, springs: { hair: { drag: 1.5 } } }), 'Our flat')!,
    scene: { ...WORLD.scene, objects: WORLD.scene.objects.map(one => (one.id === 'cup' ? { ...one, name: 'Best cup' } : one)) },
  };
  const { world } = await readArchive((await write(await saved(mine))).archive);
  expect(world.snapshot.name).toBe('Our flat');
  expect(looksIn(world)).toEqual({ looks: { winter: look }, springs: { hair: { drag: 1.5 } } });
  expect(world.scene.objects.find(({ id }) => id === 'cup')?.name).toBe('Best cup');
});

it('has room for 512 entries, 256 MiB packed and 512 MiB unpacked, and not for more', async () => {
  const MiB = 1024 * 1024;
  expect(WORLD_LIMITS).toEqual({ entries: 512, packed: 256 * MiB, unpacked: 512 * MiB, file: 128 * MiB, document: 2 * MiB });
  const many = (count: number): Promise<Blob> => writeZip(Array.from({ length: count }, (_, at) => ({ name: `blobs/${at}`, bytes: new Uint8Array(100) })));
  expect([await reasonOf(await many(513)), await reasonOf(await many(512))]).toEqual(['tooLarge', 'invalid']);
  // Nobody has to unpack it: the archive itself says how much will come.
  const claiming = async (sizes: readonly number[]): Promise<Blob> => {
    const bytes = new Uint8Array(await (await many(sizes.length)).arrayBuffer());
    const view = new DataView(bytes.buffer);
    let entry = 0;
    for (let at = 0; at < bytes.length - 4; at += 1) if (view.getUint32(at, true) === 0x02014b50) { view.setUint32(at + 24, sizes[entry]!, true); entry += 1; }
    return new Blob([bytes]);
  };
  expect(await reasonOf(await claiming(Array(4).fill(128 * MiB) as number[]))).not.toBe('tooLarge');
  expect(await reasonOf(await claiming([...Array(4).fill(128 * MiB) as number[], 1]))).toBe('tooLarge');
  expect(await reasonOf(await claiming([128 * MiB + 1]))).toBe('tooLarge');
  // So much need not be there for it: the size is looked at first.
  const sized = (size: number): Blob => Object.defineProperties(new Blob(), { size: { value: size }, slice: { value: (from: number, to: number) => new Blob([new Uint8Array(to - from)]) } });
  expect([await reasonOf(sized(256 * MiB + 1)), await reasonOf(sized(256 * MiB))]).toEqual(['tooLarge', 'damaged']);
});

it('lets nothing of a conversation into an archive', async () => {
  const PRIVATE = { token: 'token-7f31c2', line: 'Spoken words nobody else may read', input: 'Typed words nobody else may read', pcm: btoa(''.repeat(240)) };
  const body = new FakePerformer();
  const scheduler = new ActionScheduler(body);
  const sent: string[] = [];
  let hear: (data: unknown) => void = () => undefined;
  let heard = 0;
  const pieces: unknown[] = [];
  const bridge = new ControllerBridge(scheduler, {
    send: (text) => { sent.push(text); }, onMessage: (listener) => { hear = listener; }, onClose: () => undefined, close: () => undefined,
  }, { token: PRIVATE.token, now: () => 0, allows: { commands: true, text: true, contact: true }, speech: () => ({ receive: (chunk) => { pieces.push(chunk.pcm); return true; } }) });
  const session = (JSON.parse(sent[0]!) as Loose).session as string;
  const say = (kind: string, body: object): void => { hear(JSON.stringify({ v: 1, session, seq: heard += 1, kind, body })); };
  say('welcome', {});
  say('command', { id: 'line', action: 'say', text: PRIVATE.line, mode: 'sound' });
  say('audio', { id: 'line', offset: 0, pcm: PRIVATE.pcm, final: false, cues: [] });
  expect(bridge.tell(PRIVATE.input)).toBe(true);
  scheduler.step();
  // All of it was there.
  expect([sent.join(), pieces, [...body.going.values()]]).toEqual([expect.stringContaining(PRIVATE.input), [PRIVATE.pcm], [PRIVATE.line]]);

  const { archive } = await write(await saved(livedIn(WORLD, stateOf(WORLD))));
  const zip = await ZipReader.open(archive, WORLD_LIMITS);
  const all = (await Promise.all(zip.names.map(async name => new TextDecoder('latin1').decode(await zip.read(name))))).join();
  for (const secret of [...Object.values(PRIVATE), session]) expect(all).not.toContain(secret);
  // Whoever puts it into the state of a world by mistake can save nothing at all.
  for (const more of [{ transcript: [PRIVATE.line] }, { token: PRIVATE.token }, { audio: PRIVATE.pcm }]) {
    expect(await pack({ ...WORLD, snapshot: { ...WORLD.snapshot, ...more } })).toMatchObject({ ok: false });
  }
});

it('takes the whole package of the sample figure along, with its clothes, motions and sidecars', async () => {
  const read = (path: string): Uint8Array<ArrayBuffer> => new Uint8Array(readFileSync(new URL(`../../../../../packages/embodiment/sample/${path}`, import.meta.url)));
  const avatar = parseAvatar(readJson(read('avatar.json')))!;
  const parts = new Map(avatar.files.map(({ path, sha256 }) => [sha256, read(path)]));
  const world: World = {
    ...WORLD, avatar, snapshot: { ...WORLD.snapshot, avatar: avatar.id },
    files: avatar.files.map(({ path, sha256 }) => ({ ownerKind: 'avatar', ownerId: avatar.id, path, sha256, bytes: parts.get(sha256)!.length, mayShare: true })),
  };
  const { revision, blobs } = await saved(world);
  const back = await readArchive((await write({ revision, blobs: new Map([...blobs, ...parts]) })).archive);
  expect(back.world.avatar).toEqual(avatar);
  expect(back.files.size).toBe(parts.size);
  expect(avatar.files.map(({ path }) => path)).toEqual(expect.arrayContaining([avatar.model, ...Object.values(avatar.extensions ?? {})]));
});

it('only names a file that nobody has allowed to travel, also when one of its owners has', async () => {
  const withLamp: World = {
    ...WORLD, scene: { ...WORLD.scene, objects: WORLD.scene.objects.map(one => (one.id === 'cup' ? { ...one, asset: 'cup.glb' } : one)) },
    files: [{ ...WORLD.files[0]!, mayShare: false }, { ...WORLD.files[0]!, ownerKind: 'scene', ownerId: 'studio', path: 'cup.glb' }],
  };
  const { archive, missing } = await write(await saved(withLamp));
  expect(missing.map(({ path, sha256, missing: gone }) => [path, sha256, gone])).toEqual([['figure.vrm', SHA, true], ['cup.glb', SHA, true]]);
  const back = await readArchive(archive);
  expect(back.files.size).toBe(0);
  expect((await ZipReader.open(archive, { entries: 512, packed: 1e9, unpacked: 1e9, file: 1e9 })).names).not.toContain(`blobs/${SHA}`);
});

it.each<[string, Parameters<typeof tampered>[0], ArchiveReason]>([
  ['no list of contents', (_, entries) => entries.delete('index.json'), 'invalid'],
  ['something that is in no list', (_, entries) => entries.set('setup.js', writeJson(1)), 'unlisted'],
  ['a blob that is in no list', (_, entries) => entries.set(`blobs/${'0'.repeat(64)}`, writeJson(1)), 'unlisted'],
  ['an archive in the archive', async (_, entries) => entries.set('more.zip', new Uint8Array(await (await writeZip([])).arrayBuffer())), 'unlisted'],
  ['a blob that is not there', (index, entries) => entries.delete(`blobs/${index.snapshotHash}`), 'invalid'],
  ['a missing file that is there', (index) => { index.files[0].missing = true; }, 'unlisted'],
  ['other bytes than it says', (index, entries) => entries.set(`blobs/${index.snapshotHash}`, writeJson({})), 'damaged'],
  ['another size than it says', (index) => { index.files[0].bytes += 1; }, 'invalid'],
  ['a field that nobody knows', (index) => { index.script = 'x'; }, 'invalid'],
  ['a path that leads out', (index) => { index.files[0].path = '../figure.vrm'; }, 'invalid'],
  ['a list of a later version', (index) => { index.schema = 'psfn.transfer/2'; }, 'newer'],
  ['a key that comes twice', (index, entries) => { index.raw = true; entries.set('index.json', new TextEncoder().encode(new TextDecoder().decode(entries.get('index.json')).replace('{', '{"worldId":"other",'))); }, 'invalid'],
  ['a list that is too long', (index, entries) => { index.raw = true; entries.set('index.json', new Uint8Array(2 * 1024 * 1024 + 1)); }, 'tooLarge'],
  ['a seat that is not in the room', (index, entries) => swapped(index, entries, 'snapshot', (one) => { one.seat = 'sofa'; }), 'invalid'],
  ['a clip with a pose that is not there', (index, entries) => swapped(index, entries, 'clip', (one) => { one.keys[0].pose = 'other'; }), 'invalid'],
  ['a document under another name', (index, entries) => swapped(index, entries, 'clip', (one) => { one.id = 'other'; }), 'invalid'],
  ['a document of a later version', (index, entries) => swapped(index, entries, 'clip', (one) => { one.schema = 'psfn.clip/2'; }), 'newer'],
  ['a document that is an archive', (index, entries) => swapped(index, entries, 'clip', async () => new Uint8Array(await (await writeZip([])).arrayBuffer())), 'invalid'],
  ['a clip where the room should be', (index) => { index.documents[1].sha256 = index.documents[4].sha256; }, 'unlisted'],
])('refuses %s', async (_, change, reason) => { expect(await reasonOf(await tampered(change))).toBe(reason); });

it('refuses a model that reaches out of the file, and says which', async () => {
  const outside = new Uint8Array(modelBuffer({ asset: { version: '2.0' }, buffers: [{ uri: 'https://example.org/a.bin', byteLength: 4 }], extensions: { VRMC_vrm: {} } }));
  const sha256 = await digestOf(outside);
  const archive = await tampered(async (index, entries) => {
    entries.delete(`blobs/${SHA}`);
    entries.set(`blobs/${sha256}`, outside);
    Object.assign(index.files[0], { sha256, bytes: outside.length });
    await swapped(index, entries, 'avatar', (one) => { one.files[0].sha256 = sha256; });
  });
  await expect(readArchive(archive)).rejects.toMatchObject({ reason: 'invalid', message: expect.stringMatching(/^"figure.vrm": .*external/u) as string });
});

it('takes text only for text, and JSON only when it says nothing twice', () => {
  const text = (words: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(words);
  expect(() => checkFile('LICENSE.txt', text('Free for all'))).not.toThrow();
  expect(() => checkFile('body.json', text('{"a":1}'))).not.toThrow();
  expect(() => checkFile('LICENSE.txt', Uint8Array.from([0x50, 0x4b, 0xff]))).toThrow(/no text/u);
  expect(() => checkFile('body.json', text('{"a":1,"a":2}'))).toThrow(/JSON/u);
  expect(() => checkFile('notes.md', new Uint8Array(2 * 1024 * 1024 + 1))).toThrow(/large/u);
  expect(() => checkFile('figure.vrm', new Uint8Array(model()))).toThrow(/no VRM/u);
});

const png = (width: number, height: number): Uint8Array<ArrayBuffer> => { const bytes = new Uint8Array(24); const view = new DataView(bytes.buffer); view.setUint32(0, 0x89504e47); view.setUint32(16, width); view.setUint32(20, height); return bytes; };
/** One triangle with a picture. */
function model(change: (document: Loose) => void = () => undefined, picture = png(64, 64), index = [0, 1, 2]): ArrayBuffer {
  const body = new Uint8Array(48 + picture.length);
  body.set(new Uint8Array(Uint16Array.from(index).buffer), 36);
  body.set(picture, 48);
  const document = {
    asset: { version: '2.0' }, buffers: [{ byteLength: body.length }], nodes: [{ mesh: 0 }], skins: [{ joints: [0] }],
    bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }, { buffer: 0, byteOffset: 48, byteLength: picture.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], images: [{ bufferView: 2, mimeType: 'image/png' }],
  };
  change(document);
  return modelBuffer(document, body);
}
it('lets a sound model pass', () => {
  expect(() => checkModel(model())).not.toThrow();
  expect(() => checkModel(companionModel({ skirt: true }))).not.toThrow();
  expect(() => checkModel(model((m) => { m.nodes = Array(4096).fill({}); m.skins = [{ joints: Array.from({ length: 256 }, (_, at) => at) }]; }, png(4096, 4096)))).not.toThrow();
});
it.each<[string, RegExp, () => ArrayBuffer]>([
  ['too many nodes', /nodes/u, () => model((m) => { m.nodes = Array(4097).fill({}); })],
  ['too many joints in two skins', /joints/u, () => model((m) => { m.skins = [0, 200].map(from => ({ joints: Array.from({ length: 200 }, (_, at) => from + at) })); })],
  ['a picture that is too large', /picture/u, () => model(undefined, png(4097, 1))],
  ['too many large pictures', /memory/u, () => model((m) => { m.images = Array(4).fill(m.images[0]); }, png(4096, 4096))],
  ['a picture of an unknown kind', /picture/u, () => model(undefined, new Uint8Array(24))],
  ['numbers after the end', /ends/u, () => model((m) => { m.accessors[0].count = 4; })],
  ['numbers after the end by their distance', /ends/u, () => model((m) => { m.bufferViews[0].byteStride = 16; })],
  ['a view after the end', /ends/u, () => model((m) => { m.bufferViews[2].byteLength += 100; })],
  ['a length that is none', /sense/u, () => model((m) => { m.bufferViews[0].byteLength = -1; })],
  ['endless zeros', /memory/u, () => model((m) => { m.accessors.push({ componentType: 5126, count: 1e9, type: 'VEC4' }); })],
  ['endless numbers out of a few packed ones', /memory/u, () => model((m) => { m.bufferViews[0].extensions = { EXT_meshopt_compression: { buffer: 0, byteLength: 4, byteStride: 16, count: 1e8 } }; })],
  ['a point that is not there', /points/u, () => model(undefined, undefined, [0, 1, 3])],
])('refuses a model with %s', (_, words, make) => { expect(() => checkModel(make())).toThrow(words); });

it('knows the size of every kind of picture', () => {
  const bytes = (...parts: (string | number[])[]): Uint8Array<ArrayBuffer> => Uint8Array.from(parts.flatMap(part => (typeof part === 'string' ? [...part].map(letter => letter.charCodeAt(0)) : part)));
  const gap = [0, 0, 0, 0];
  expect(sizeOfPicture(png(300, 200))).toEqual([300, 200]);
  expect(sizeOfPicture(bytes([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc2, 0, 17, 8, 0, 200, 1, 44]))).toEqual([300, 200]);
  expect(sizeOfPicture(bytes('RIFF', gap, 'WEBPVP8 ', gap, [0, 0, 0, 0x9d, 1, 0x2a, 44, 1, 200, 0]))).toEqual([300, 200]);
  expect(sizeOfPicture(bytes('RIFF', gap, 'WEBPVP8L', gap, [0x2f, 43, 193, 49, 0]))).toEqual([300, 200]);
  expect(sizeOfPicture(bytes('RIFF', gap, 'WEBPVP8X', gap, gap, [43, 1, 0, 199, 0, 0]))).toEqual([300, 200]);
  expect(sizeOfPicture(bytes(gap, 'ftypavif', gap, 'ispe', gap, [0, 0, 1, 44, 0, 0, 0, 200]))).toEqual([300, 200]);
  expect([sizeOfPicture(bytes([0xff, 0xd8, 0xff])), sizeOfPicture(new Uint8Array())]).toEqual([null, null]);
});

it('writes nothing down that it could not read again', async () => {
  expect(await pack({ ...WORLD, clips: [] })).toMatchObject({ ok: false, references: [{ at: 'activity' }] });
  expect(await pack({ ...WORLD, clips: [{ ...WORLD.clips[0]!, duration: 0 }] })).toEqual({ ok: false, references: [{ by: 'clip', id: 'greeting', at: 'document', to: 'greeting' }] });
  const { revision } = await saved();
  expect(parseRevision(structuredClone(revision))).toEqual(revision);
  for (const change of [{ parent: 4 }, { revision: 0 }, { savedAt: -1 }, { schema: 'psfn.revision/2' }, { socket: 'x' }]) expect(parseRevision({ ...revision, ...change })).toBeNull();
});
it('keeps only files that something still shows', async () => {
  const lamp = { ...WORLD.files[0]!, ownerKind: 'scene' as const, ownerId: 'studio', path: 'lamp.glb' };
  expect((await saved({ ...WORLD, files: [...WORLD.files, lamp] })).revision.files).toEqual(WORLD.files);
});

it('sweeps away what no kept revision and no arrival needs, and nothing when it cannot know', async () => {
  const { revision } = await saved();
  const at = (world: string, number: number, parent: number, snapshot: string): Revision => ({ ...revision, world, revision: number, parent, snapshot: snapshot.repeat(64) });
  const all = [at('a', 1, 0, '1'), at('a', 2, 1, '2'), at('a', 3, 2, '3'), at('b', 1, 0, '4')];
  const shared = revision.documents.map(({ sha256 }) => sha256);
  const stored = ['1', '2', '3', '4', '5', '6'].map(one => one.repeat(64)).concat(shared, SHA);
  const old = sweepable(all, new Map([['a', 3]]), [at('c', 1, 0, '5')], stored);
  expect(old.revisions.map(one => [one.world, one.revision])).toEqual([['a', 1], ['b', 1]]);
  expect(old.digests.map(one => one[0])).toEqual(['1', '4', '6']);
  // After a recovery the revision it was made from stays, and the damaged one goes.
  expect(sweepable([...all, at('a', 4, 2, '6')], new Map([['a', 4]]), [], stored).revisions.map(one => [one.world, one.revision])).toEqual([['a', 1], ['a', 3], ['b', 1]]);
  expect(sweepable([...all, { ...all[0], schema: 'psfn.revision/2' }], new Map(), [], stored)).toEqual({ revisions: [], digests: [] });
});
it('finds a name that is free and not too long', () => {
  expect(freeName('home', new Set())).toBe('home');
  expect(freeName('home', new Set(['home', 'home-2']))).toBe('home-3');
  const long = 'h'.repeat(64);
  expect(freeName(long, new Set([long]))).toBe(`${'h'.repeat(62)}-2`);
});
