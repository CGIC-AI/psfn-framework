import { expect, it } from 'vitest';
import { brokenReferences } from '@cgic/psfn-embodiment/worlds';
import { fromArchive, fromFolder, fromModel, nameFrom } from './candidate.js';
import { readNotes } from './model-notes.js';

/** A GLB with nothing but its description. */
function glb(description: object): ArrayBuffer {
  const json = JSON.stringify({ asset: { version: '2.0' }, ...description });
  const text = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4));
  const bytes = new Uint8Array(20 + text.length);
  const head = new DataView(bytes.buffer);
  [0x46546c67, 2, bytes.length, text.length, 0x4e4f534a].forEach((word, at) => { head.setUint32(at * 4, word, true); });
  bytes.set(text, 20);
  return bytes.buffer;
}
const named = (path: string, content = '{}'): File => Object.defineProperty(new File([content], path.split('/').at(-1)!), 'webkitRelativePath', { value: path });
/** The one of jsdom cannot give its bytes. */
const file = (data: ArrayBuffer, name: string): File => ({ name, arrayBuffer: async () => data }) as File;

it('makes names that a document accepts', () => {
  expect(['Zoë & friends', '2 Cats', '  ', 'a'.repeat(99)].map(nameFrom)).toEqual(['Zoe-friends', 'Cats', 'figure', 'a'.repeat(48)]);
});

it('reads who made a model and whether it may be passed on', () => {
  const meta = { name: 'Juno', authors: ['One', 'Two'], licenseUrl: 'https://example.org/licence', allowRedistribution: true };
  expect(readNotes(glb({ extensions: { VRMC_vrm: { meta } } }))).toMatchObject({
    title: 'Juno', license: 'https://example.org/licence', lines: ['Made by One, Two.', 'Licence: https://example.org/licence', 'Its author allows to pass it on.'],
  });
  expect(readNotes(glb({ extensions: { VRM: { meta: { title: 'Old', licenseName: 'CC0' } } } }))).toMatchObject({ title: 'Old', license: 'CC0' });
  expect(readNotes(new ArrayBuffer(3))).toMatchObject({ title: null, license: 'Not stated' });
});

it('makes a whole world around a single file', async () => {
  const { world, assets, title } = await fromModel(file(glb({}), 'My figure.GLB'));
  expect(title).toBe('My figure');
  expect(world.avatar).toMatchObject({ id: 'My-figure', model: 'figure.glb' });
  expect(brokenReferences(world)).toEqual([]);
  expect([...assets.keys()]).toEqual([world.files[0]!.sha256]);
  expect(world.files[0]!.mayShare).toBe(false);
});

it('leaves it to the person whether a figure may be passed on, whatever its file says', async () => {
  const meta = { name: 'Juno', authors: ['One'], licenseUrl: 'https://example.org/licence', allowRedistribution: true };
  const { world, notes } = await fromModel(file(glb({ extensions: { VRMC_vrm: { meta } } }), 'figure.vrm'));
  expect(notes).toContain('Its author allows to pass it on.');
  expect(world.files.map(({ mayShare }) => mayShare)).toEqual([false]);
});

it('refuses what is no figure, in words', async () => {
  await expect(fromModel(file(new ArrayBuffer(1), 'photo.png'))).rejects.toThrow('.vrm or .glb');
  await expect(fromFolder([named('things/readme.txt')], () => undefined)).rejects.toThrow('no avatar.json');
  await expect(fromArchive(new Blob(['this is no archive, but long enough']), () => undefined)).rejects.toThrow('choose the folder instead');
});

it('refuses a figure that could never be exported again, and says why', async () => {
  const extensions = { VRMC_vrm: {} };
  await expect(fromModel(file(glb({ extensions }), 'figure.VRM'))).resolves.toMatchObject({ title: 'figure' });
  await expect(fromModel(file(glb({ extensions, nodes: Array(4097).fill({}) }), 'figure.vrm'))).rejects.toThrow('more than 4096 nodes');
  await expect(fromModel(file(glb({}), 'figure.vrm'))).rejects.toThrow('no VRM');
});
