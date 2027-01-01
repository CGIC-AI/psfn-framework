// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, describe } from 'vitest';
import { parseAvatar } from '../documents/avatar.js';
import { readLook, SIDECARS, type SidecarRole } from './formats.js';
import { missingIn, motionsOf } from './package.js';
import { bytesOf, changed, edit, opened, SAMPLE, sampleFiles, sealed, type Files } from './sample-fixture.js';

type Json = Record<string, unknown>;
const read = (name: string): Uint8Array => readFileSync(join(import.meta.dirname, SAMPLE, name));
const whole = sampleFiles(read);
const json = (role: SidecarRole): Json => JSON.parse(readFileSync(join(import.meta.dirname, SAMPLE, `sidecars/${role}.json`), 'utf8')) as Json;
const ROLES = Object.keys(SIDECARS) as SidecarRole[];
/** What happens to a package after one change, with fingerprints that fit. */
async function after(change: (files: Files) => void, source = whole): Promise<string> {
  const files = new Map(source);
  change(files);
  return opened(await sealed(files)).then(() => 'fine', (error: unknown) => (error as Error).message);
}
const first = <T = Json>(value: unknown): T => (value as T[])[0]!;

describe('sidecar formats', () => {
  it.each(ROLES)('%s: reads the sample, and refuses another version, a field it does not know and one that is missing', (role) => {
    const good = json(role);
    expect(SIDECARS[role](good, role)).toEqual(good);
    expect(() => SIDECARS[role]({ ...good, schema: `psfn.sidecar.${role}/2` }, role)).toThrow(`${role}.schema`);
    expect(() => SIDECARS[role]({ ...good, more: 1 }, role)).toThrow('more');
    for (const field of Object.keys(good)) {
      const { [field]: _gone, ...rest } = good;
      expect(() => SIDECARS[role](rest, role), field).toThrow(field);
    }
    for (const wrong of [null, [], 'text', 3]) expect(() => SIDECARS[role](wrong, role)).toThrow(role);
  });

  it.each<[string, SidecarRole, (one: Json) => void]>([
    ['a bone turned by no rotation', 'body', (one) => { first<{ local: Json }>(one.attachments).local = { p: [0, 0, 0], q: [0, 0, 0, 0] }; }],
    ['a slider beyond 1', 'body', (one) => { first(one.shapes).max = 1.5; }],
    ['a slider that leaves out 0', 'body', (one) => { first(one.shapes).min = 0.2; }],
    ['two sliders of one name', 'body', (one) => { one.shapes = [first(one.shapes), first(one.shapes)]; }],
    ['an empty box', 'body', (one) => { first<{ within: Json[] }>(one.regions).within = [{ from: [0, 0, 0], to: [1, 0, 1] }]; }],
    ['a role nobody knows', 'body', (one) => { (one.materials as Json).Skin = 'glass'; }],
    ['springs that go wild', 'physics', (one) => { first(one.chains).stiffness = { min: 0.5, max: 40 }; }],
    ['a feeling nobody knows', 'expressions', (one) => { (one.aliases as Json).envy = 'sad'; }],
    ['a garment outside of the package', 'outfits', (one) => { first(one.garments).path = '../jacket.glb'; }],
    ['a garment in no slot', 'outfits', (one) => { first(one.garments).slot = 'tail'; }],
    ['a clip that moves her face', 'animations', (one) => { first(one.clips).mask = 'face'; }],
    ['a clip that walks away', 'animations', (one) => { first(one.clips).root = 'free'; }],
    ['a gesture without a name', 'animations', (one) => { delete (one.clips as Json[]).find(({ kind }) => kind === 'gesture')!.gesture; }],
    ['a look that never rests', 'behavior', (one) => { one.eyeContact = 2; }],
    ['a number that is none', 'behavior', (one) => { one.eyeContact = Number.NaN; }],
    ['a touch as large as a room', 'senses', (one) => { first(one.regions).radius = 4; }],
  ])('refuses %s', (_, role, change) => {
    const one = json(role);
    change(one);
    expect(() => SIDECARS[role](one, role)).toThrow(role);
  });

  it('reads a saved look strictly', () => {
    const look = { schema: 'psfn.look/1', rigId: 'psfnSample', garments: ['jacket'], shape: { build: 0.5 }, springs: { hair: { drag: 1.2 } } };
    expect(readLook(look, 'look')).toEqual(look);
    for (const bad of [{ shape: { build: 3 } }, { springs: { hair: { mass: 1 } } }, { springs: { hair: { drag: 100 } } }, { garments: ['jacket', 'jacket'] }, { rigId: '' }]) {
      expect(() => readLook({ ...look, ...bad }, 'look')).toThrow('look');
    }
  });
});

describe('avatar package', () => {
  it('opens the sample as it lies in the repository', async () => {
    const asked: string[] = [];
    const contents = JSON.parse(new TextDecoder().decode(read('avatar.json'))) as { files: { path: string }[] };
    const avatar = await opened(new Map(['avatar.json', ...contents.files.map(({ path }) => path)].map(path => [path, read(path)])), asked);
    expect(Object.keys(avatar.sidecars).sort()).toEqual([...ROLES].sort());
    expect(avatar.names.bones.size).toBe(55);
    expect(asked).toEqual(['avatar.json', ...contents.files.map(({ path }) => path)]);
    const motions = motionsOf(avatar);
    expect(motions).toHaveLength(13);
    expect(motions.every(({ data }) => data instanceof ArrayBuffer && data.byteLength > 1000)).toBe(true);
    expect(missingIn(avatar.names)).toEqual([]);
  });

  it('takes a figure without eye bones and mouth shapes, and says so', async () => {
    const avatar = await opened(await sealed(sampleFiles(read, 'sparse/')));
    expect(missingIn(avatar.names).map(text => text.split(':')[0])).toEqual(['eye bones', 'mouth shapes']);
    expect(motionsOf(avatar)).toEqual([]);
  });

  it('refuses a file that was changed, and one that is not there', async () => {
    const files = await sealed(whole);
    const broken = new Uint8Array(files.get('garments/jacket.glb')!);
    broken[broken.length - 1]! ^= 1;
    await expect(opened(new Map([...files, ['garments/jacket.glb', broken]]))).rejects.toThrow('garments/jacket.glb: is not the file that avatar.json describes');
    const less = new Map(files);
    less.delete('motions/wave.vrma');
    await expect(opened(less)).rejects.toThrow('motions/wave.vrma');
  });

  it.each(['../secret.json', '/etc/hosts.json', 'a/../../b.json', 'a\\b.json', 'https://example.org/a.json', 'a//b.json', './a.json', 'a%2e%2e.json', 'C:/a.json'])('never asks for %s', async (path) => {
    const files = await sealed(whole);
    edit(files, 'avatar.json', (contents) => { (contents.files as Json[]).push({ path, sha256: '0'.repeat(64) }); });
    const asked: string[] = [];
    await expect(opened(files, asked)).rejects.toThrow('avatar.json');
    expect(asked).toEqual(['avatar.json']);
  });

  it.each(['LICENSE', 'preview.png', 'notes.TXT'])('takes no %s, which a saved world could not keep either', async (path) => {
    expect(await after((files) => { files.set(path, bytesOf('text')); })).toMatch(/avatar\.json\.files\[\d+\]\.path: is no path inside the package to a \.glb or /u);
    const files = new Map(whole);
    for (const kept of ['LICENSE.txt', 'notes.md']) files.set(kept, bytesOf('text'));
    const { manifest } = await opened(await sealed(files));
    expect(parseAvatar(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
  });

  it.each(['figure.vrm', 'garments/jacket.glb', 'motions/wave.vrma'])('refuses a picture in %s that would fill the memory, before anything reads it', async (path) => {
    const picture = new Uint8Array(33);
    picture.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(picture.buffer).setUint32(16, 60_000);
    new DataView(picture.buffer).setUint32(20, 60_000);
    const uri = `data:image/png;base64,${Buffer.from(picture).toString('base64')}`;
    expect(await after((files) => { files.set(path, changed(files.get(path)!, (one) => { one.images = [{ uri }]; })); })).toBe(`${path}: The model has a picture with more than 4096 points on a side.`);
  });

  it('refuses a list of contents that says too much, too little or something twice', async () => {
    for (const [change, where] of [
      [(one: Json) => { one.version = 2; }, 'version'], [(one: Json) => { one.author = 'x'; }, 'author'], [(one: Json) => { delete one.license; }, 'license'],
      [(one: Json) => { (one.extensions as Json).weather = 'sidecars/body.json'; }, 'weather'],
      [(one: Json) => { (one.files as Json[]).push({ path: 'FIGURE.vrm', sha256: '0'.repeat(64) }); }, 'files'],
      [(one: Json) => { one.model = 'other.vrm'; }, 'other.vrm'],
      [(one: Json) => { (one.extensions as Json).body = 'sidecars/other.json'; }, 'sidecars/other.json'],
    ] as const) {
      const files = await sealed(whole);
      edit(files, 'avatar.json', change);
      await expect(opened(files), where).rejects.toThrow(where);
    }
  });

  it.each<[string, string, (one: Json) => void, string]>([
    ['bone', 'body', (one) => { first(one.attachments).bone = 'leftWing'; }, 'there is no bone "leftWing"'],
    ['material', 'body', (one) => { first(one.regions).material = 'Cape'; }, 'there is no material "Cape"'],
    ['material without a role', 'body', (one) => { delete (one.materials as Json).Knit; }, 'there is no role for the material "Knit"'],
    ['shape key', 'body', (one) => { first(one.shapes).morph = 'taller'; }, 'there is no shape key "taller"'],
    ['spring', 'physics', (one) => { first<{ roots: string[] }>(one.chains).roots = ['hips']; }, 'there is no swinging joint "hips"'],
    ['expression', 'expressions', (one) => { (one.aliases as Json).joy = 'grin'; }, 'there is no expression "grin"'],
    ['clip', 'behavior', (one) => { one.idle = { dancing: 1 }; }, 'there is no clip "dancing"'],
    ['clip file', 'animations', (one) => { first(one.clips).path = 'motions/none.vrma'; }, '"motions/none.vrma" is not listed'],
    ['region', 'outfits', (one) => { first(one.garments).covers = ['wings']; }, 'there is no region in the body sidecar "wings"'],
    ['garment shape key', 'outfits', (one) => { first(one.garments).shapes = { build: { min: -1, max: 1, morph: 'none' } }; }, 'has no shape key "none"'],
    ['garment in a preset', 'outfits', (one) => { first(one.presets).garments = ['cape']; }, 'there is no garment "cape"'],
  ])('refuses a %s that does not exist', async (_, role, change, message) => {
    expect(await after(files => { edit(files, `sidecars/${role}.json`, change); })).toContain(message);
  });

  it('refuses clothes that were made for somebody else, whatever they claim', async () => {
    const outfits = 'sidecars/outfits.json';
    expect(await after(files => { edit(files, outfits, (one) => { first(one.garments).rigs = ['otherRig']; }); })).toContain('was not made for the rig "psfnSample"');
    // The sparse figure has shorter arms. Dungarees do not notice; a jacket does.
    const sparse = (garment: string) => (files: Files): void => {
      const [jacket, dungarees] = json('outfits').garments as [Json, Json];
      const one = garment === 'jacket' ? jacket : dungarees;
      files.set(outfits, bytesOf({ schema: 'psfn.sidecar.outfits/1', presets: [], garments: [{ ...one, rigs: ['psfnSampleSparse'], covers: [], shapes: {} }] }));
      files.set(one.path as string, whole.get(one.path as string)!);
      edit(files, 'avatar.json', (contents) => { (contents.extensions as Json).outfits = outfits; });
    };
    const other = sampleFiles(read, 'sparse/');
    expect(await after(sparse('jacket'), other)).toMatch(/"\w+" stands somewhere else/u);
    expect(await after(sparse('dungarees'), other)).toBe('fine');
  });

  it('refuses a garment that hides what one could see through it, and weights that tear it apart', async () => {
    const jacket = 'garments/jacket.glb';
    expect(await after(files => { files.set(jacket, changed(files.get(jacket)!, (one) => { first(one.materials).alphaMode = 'BLEND'; })); })).toContain('one can look through "Jacket"');
    expect(await after(files => {
      const bytes = new Uint8Array(files.get(jacket)!);
      const view = new DataView(bytes.buffer);
      const size = view.getUint32(12, true);
      const one = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + size))) as { meshes: { primitives: { attributes: { WEIGHTS_0: number } }[] }[]; accessors: { bufferView: number }[]; bufferViews: { byteOffset: number }[] };
      const from = 28 + size + one.bufferViews[one.accessors[one.meshes[0]!.primitives[0]!.attributes.WEIGHTS_0]!.bufferView]!.byteOffset;
      for (let at = 0; at < 16; at += 1) bytes[from + at] = 0;
      files.set(jacket, bytes);
    })).toContain('weights add up to 0.00');
  });
});
