// @vitest-environment node
import { expect, it } from 'vitest';
import FIRST from '../storage/first-world.json' with { type: 'json' };
import { STUDIO } from '../world/studio.js';
import { parseAvatar } from './avatar.js';
import { parseClip } from './clip.js';
import { armPose, GREETING, sampleWorld } from './fixture.js';
import { readJson, writeJson } from './read.js';
import { firstSnapshot, parseSnapshot, resume } from './snapshot.js';
import { parseTransfer, TRANSFER_SCHEMA } from './transfer.js';
import { readDocument } from './versions.js';
import { brokenReferences, rootOf, type World } from './world.js';

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const [A, B, C] = ['a', 'b', 'c'].map(letter => letter.repeat(64)) as [string, string, string];
const world = sampleWorld({ bytes: 10, sha256: A });
const LOOK = { schema: 'psfn.look/1', rigId: 'sampleRig', garments: ['jacket'], shape: { sleeves: 0.5 }, springs: { hair: { drag: 1.5 } } } as const;
const INDEX = {
  schema: TRANSFER_SCHEMA, worldId: 'home', revision: 3, snapshotHash: B,
  documents: [{ kind: 'avatar', id: 'sample', sha256: C }, { kind: 'scene', id: 'studio', sha256: C }],
  files: [
    { ownerKind: 'avatar', ownerId: 'sample', path: 'figure.vrm', bytes: 10, sha256: A },
    { ownerKind: 'scene', ownerId: 'studio', path: 'lamp.glb', bytes: 20, sha256: B, missing: true },
  ],
};

it.each([
  ['a snapshot', parseSnapshot, world.snapshot], ['a snapshot with everything', parseSnapshot, { ...world.snapshot, name: '我的家 2', looks: { winter: LOOK }, springs: { hair: { drag: 1.5 } }, activity: { clip: 'breathing', until: 5, of: 'avatar' } }], ['the first snapshot', parseSnapshot, firstSnapshot('sample', STUDIO)],
  ['a clip', parseClip, GREETING], ['an avatar', parseAvatar, world.avatar], ['an index', parseTransfer, INDEX],
] as const)('reads %s as it is', (_, parse, value) => { expect(parse(JSON.parse(JSON.stringify(value)))).toEqual(value); });

const refuses = (name: string, parse: (value: unknown) => unknown, good: unknown, changes: readonly (readonly [string, (value: Loose) => void])[]): void => {
  it.each(changes)(`refuses ${name} with %s`, (_, change) => {
    const value = structuredClone(good) as Loose;
    change(value);
    expect(parse(value)).toBeNull();
  });
};
refuses('a snapshot', parseSnapshot, world.snapshot, [
  ['another version', (s) => { s.schema = 'psfn.snapshot/3'; }],
  ['a field that must never be saved', (s) => { s.transcript = []; }],
  ['a speed', (s) => { s.props[0].velocity = [0, 0, 0]; }],
  ['a seat while she stands', (s) => { s.posture = 'standing'; }],
  ['no seat while she sits', (s) => { delete s.seat; }],
  ['a posture in the middle of a step', (s) => { s.posture = 'walking'; }],
  ['the same thing in two places', (s) => { s.props.push(s.props[0]); }],
  ['the same garment twice', (s) => { s.garments.push('jacket'); }],
  ['a slider that is no number', (s) => { s.shape.sleeves = '1'; }],
  ['a slider without a name', (s) => { s.shape[''] = 0; }],
  ['a root that is no place', (s) => { s.root.p[1] = Number.NaN; }],
  ['a time that is none', (s) => { s.activity.until = -1; }],
  ['a motion of nobody', (s) => { s.activity.of = 'scene'; }],
  ['a name that ends in a space', (s) => { s.name = 'Home '; }],
  ['a name over two lines', (s) => { s.name = 'Home\nsweet'; }],
  ['a look that is none', (s) => { s.looks = { winter: { ...LOOK, shape: { build: 3 } } }; }],
  ['a look without a name', (s) => { s.looks = { '': LOOK }; }],
  ['more looks than anybody has', (s) => { s.looks = Object.fromEntries(Array.from({ length: 65 }, (_, at) => [`look${at}`, LOOK])); }],
  ['a spring that goes wild', (s) => { s.springs = { hair: { stiffness: 40 } }; }],
]);
refuses('a clip', parseClip, GREETING, [
  ['no keys', (c) => { c.keys = []; }],
  ['a first key that comes late', (c) => { c.keys[0].tick = 1; }],
  ['keys out of order', (c) => { c.keys.reverse(); }],
  ['two keys at once', (c) => { c.keys[2].tick = 60; }],
  ['a key after the end', (c) => { c.duration = 89; }],
  ['no length', (c) => { c.duration = 0; }],
  ['more than a minute', (c) => { c.duration = 3601; }],
  ['half a step', (c) => { c.keys[1].tick = 60.5; }],
  ['an expression twice', (c) => { c.keys[1].expressions[1].id = 'joy'; }],
  ['a weight that is none', (c) => { c.keys[1].expressions[1].weight = '1'; }],
  ['a pose inside instead of its name', (c) => { c.keys[0].pose = armPose(0); }],
]);
refuses('an avatar', parseAvatar, world.avatar, [
  ['a path that leads out', (a) => { a.model = '../figure.vrm'; }],
  ['an address', (a) => { a.model = 'https://example.org/figure.vrm'; }],
  ['a model that is a program', (a) => { a.model = 'figure.js'; }],
  ['a model that is not listed', (a) => { a.files = []; }],
  ['a file listed twice', (a) => { a.files.push({ ...a.files[0], path: 'FIGURE.vrm' }); }],
  ['an extension that is not listed', (a) => { a.extensions = { body: 'body.json' }; }],
  ['another version', (a) => { a.version = 2; }],
  ['no licence', (a) => { a.license = ''; }],
]);
refuses('an index', parseTransfer, INDEX, [
  ['no scene', (i) => { i.documents.pop(); }],
  ['two avatars', (i) => { i.documents.push({ kind: 'avatar', id: 'other', sha256: A }); }],
  ['the same document twice', (i) => { i.documents.push(i.documents[0]); }],
  ['a kind that nobody knows', (i) => { i.documents[0].kind = 'script'; }],
  ['a digest in capitals', (i) => { i.snapshotHash = 'B'.repeat(64); }],
  ['an absolute path', (i) => { i.files[0].path = '/figure.vrm'; }],
  ['a path of another system', (i) => { i.files[0].path = 'C:\\figure.vrm'; }],
  ['two paths that are one on some disks', (i) => { i.files.push({ ...i.files[0], path: 'Figure.vrm' }); }],
  ['a file that is too large', (i) => { i.files[0].bytes = 128 * 1024 * 1024 + 1; }],
  ['one digest with two lengths', (i) => { i.files.push({ ...i.files[0], path: 'b.glb', bytes: 11 }); }],
  ['the same bytes here and missing', (i) => { i.files.push({ ...i.files[0], path: 'b.glb', missing: true }); }],
  ['a grant of its own', (i) => { i.files[0].mayShare = true; }],
  ['a missing file that is not', (i) => { i.files[1].missing = false; }],
  ['the revision before the first', (i) => { i.revision = 0; }],
]);

it('reads no JSON that says something twice, whatever the key is written like', () => {
  const read = (text: string): unknown => readJson(new TextEncoder().encode(text));
  expect(read('{"a":{"b":1},"c":{"b":"{\\"a\\":1,"}}')).toEqual({ a: { b: 1 }, c: { b: '{"a":1,' } });
  for (const text of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '[{"x":{"k":1,"k":1}}]', '{"a":1', '\uFEFF{}']) expect(read(text)).toBeUndefined();
  expect(readJson(new Uint8Array([0x22, 0xff, 0x22]))).toBeUndefined();
  expect(read(JSON.stringify({ long: 'x'.repeat(2_000_000) }))).toBeTruthy();
});

it('finds nothing wrong with a whole world', () => { expect(brokenReferences(world)).toEqual([]); });
it.each<[string, Partial<World> | ((w: World) => Partial<World>), string, string]>([
  ['another avatar', w => ({ avatar: { ...w.avatar, id: 'other' } }), 'avatar', 'sample'],
  ['another room', w => ({ scene: { ...w.scene, id: 'other' } }), 'scene', 'studio'],
  ['a seat that is gone', w => ({ scene: { ...w.scene, objects: w.scene.objects.slice(1) } }), 'seat', 'benchSeat'],
  ['a seat that is none', w => ({ snapshot: { ...w.snapshot, seat: 'benchFront' } }), 'seat', 'benchFront'],
  ['a carried desk', w => ({ snapshot: { ...w.snapshot, props: [{ id: 'desk', world: w.scene.spawn }] } }), 'props', 'desk'],
  ['a pose that is gone', { poses: new Map([['low', armPose(0)]]) }, '60 pose', 'high'],
  ['something to look at that is gone', w => ({ scene: { ...w.scene, objects: w.scene.objects.slice(0, 2) }, snapshot: { ...w.snapshot, props: [] } }), '60 focus', 'cupGrip'],
  ['an activity that is gone', { clips: [] }, 'activity', 'greeting'],
  ['two clips of one name', { clips: [GREETING, GREETING] }, 'id', 'greeting'],
  ['no model', { files: [] }, 'files', 'figure.vrm'],
  ['another model than she had', w => ({ files: [{ ...w.files[0]!, sha256: B }] }), 'files', 'figure.vrm'],
  ['a shape without its file', w => ({ scene: { ...w.scene, objects: [{ ...w.scene.objects[0]!, asset: 'bench.glb' }, ...w.scene.objects.slice(1)] } }), 'asset', 'bench.glb'],
  ['a file of somebody else', w => ({ files: [...w.files, { ...w.files[0]!, ownerId: 'other', path: 'b.glb' }] }), 'owner', 'other'],
])('names what leads nowhere: %s', (_, change, at, to) => {
  const broken = brokenReferences({ ...world, ...(typeof change === 'function' ? change(world) : change) });
  expect(broken.map(one => [one.at, one.to])).toContainEqual([at, to]);
});

it('puts her below her seat, wherever the bench stands', () => {
  const scene = { ...STUDIO, objects: [{ ...STUDIO.objects[0]!, world: { p: [1, 0.23, 1] as const, q: [0, Math.SQRT1_2, 0, Math.SQRT1_2] as const } }, ...STUDIO.objects.slice(1)] };
  const root = rootOf(world.snapshot, scene);
  // The seat is 5 cm in front of the middle, and the bench now looks along +x.
  root.p.forEach((value, at) => { expect(value).toBeCloseTo([1.05, 0, 1][at]!, 9); });
  expect(root.q[1]).toBeCloseTo(Math.SQRT1_2, 9);
  expect(rootOf(firstSnapshot('sample', STUDIO), STUDIO)).toEqual(STUDIO.spawn);
});

it('ends an activity once when its time has passed', () => {
  const { snapshot } = world;
  expect(resume(snapshot, 900_000, 999_999)).toEqual({ snapshot, expired: false, clockWrong: false });
  const back = resume(snapshot, 900_000, 1_000_000);
  expect([back.expired, back.clockWrong, back.snapshot.activity]).toEqual([true, false, undefined]);
  expect(parseSnapshot(back.snapshot)).toEqual(back.snapshot);
  expect(resume(back.snapshot, 1_000_000, 2_000_000).expired).toBe(false);
});
it('says so when the clock is wrong', () => {
  expect(resume(world.snapshot, 900_000, 100)).toMatchObject({ expired: false, clockWrong: true });
  expect(resume(world.snapshot, 900_000, 900_000 - 30_000).clockWrong).toBe(false);
  expect(resume(world.snapshot, 900_000, 1e13)).toMatchObject({ expired: true, clockWrong: true });
});

it('tells what is newer from what is broken, and brings up to date what is older', () => {
  const old = { schema: 'psfn.clip/0', id: 'greeting', duration: 120, frames: GREETING.keys };
  const bytes = writeJson(old);
  const migrations = { 'psfn.clip/0': ({ frames, ...rest }: Record<string, unknown>) => ({ ...rest, schema: 'psfn.clip/1', keys: frames }) };
  expect(readDocument('clip', bytes, migrations)).toEqual({ state: 'read', value: GREETING, migrated: true });
  expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(old);
  expect(readDocument('clip', writeJson(GREETING))).toMatchObject({ state: 'read', migrated: false });
  expect(readDocument('clip', bytes).state).toBe('broken');
  // A step that does not get further would go on forever.
  expect(readDocument('clip', bytes, { 'psfn.clip/0': same => same }).state).toBe('broken');
  expect(readDocument('clip', bytes, { 'psfn.clip/0': () => { throw new Error('no'); } }).state).toBe('broken');
  expect(readDocument('clip', writeJson({ schema: 'psfn.clip/2', anything: true })).state).toBe('newer');
  expect(readDocument('avatar', writeJson({ ...world.avatar, version: 2 })).state).toBe('newer');
  expect(readDocument('avatar', writeJson(world.avatar)).state).toBe('read');
  expect(readDocument('clip', writeJson({ ...GREETING, schema: 'psfn.scene/1' })).state).toBe('broken');
});
it('reads the first version of a snapshot and of a room, and nothing newer than its own', () => {
  const old = Object.values(FIRST.documents).map(text => JSON.parse(text) as Loose);
  for (const [kind, now] of [['snapshot', world.snapshot], ['scene', world.scene]] as const) {
    const first = old.find(({ schema }) => schema === `psfn.${kind}/1`)!;
    expect(readDocument(kind, writeJson(first))).toEqual({ state: 'read', value: now, migrated: true });
    // What only the second version may say does not come in through the first either, when it is wrong.
    expect(readDocument(kind, writeJson({ ...first, more: 1 })).state).toBe('broken');
    expect(readDocument(kind, writeJson({ ...first, schema: `psfn.${kind}/3` })).state).toBe('newer');
  }
});
