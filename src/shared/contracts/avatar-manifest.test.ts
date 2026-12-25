import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { avatarFilePath, avatarManifestPath, parseAvatarManifest } from './avatar-manifest.js';
import { parseEmbodimentAction } from './embodiment-action.js';

const COMPANION = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const MODEL = {
  id: 'desk',
  file: 'models/desk.vrm',
  sha256: 'a'.repeat(64),
  bytes: 1_200,
  deviceClass: 'desktop',
  materialRoles: { 'Body.001': 'skin', 'Hair front': 'hair' },
};
const MOTION = {
  id: 'glad',
  kind: 'mood',
  expression: 'joy',
  loop: true,
  file: 'motions/glad.vrma',
  sha256: 'b'.repeat(64),
  bytes: 340,
};
const MANIFEST = { schema: 'psfn.avatar/1', name: 'Test figure', models: [MODEL], motions: [MOTION] };

const withModel = (change: Record<string, unknown>) => ({ ...MANIFEST, models: [{ ...MODEL, ...change }] });
const withMotion = (change: Record<string, unknown>) => ({ ...MANIFEST, motions: [{ ...MOTION, ...change }] });

describe('avatar manifest contract', () => {
  it('gives a screen ids, hashes, sizes and roles, and keeps the file names apart', () => {
    const { manifest, files } = parseAvatarManifest(MANIFEST);

    expect(manifest).toEqual({
      schema: 'psfn.avatar/1',
      name: 'Test figure',
      models: [{
        id: 'desk',
        sha256: 'a'.repeat(64),
        bytes: 1_200,
        deviceClass: 'desktop',
        materialRoles: { 'Body.001': 'skin', 'Hair front': 'hair' },
      }],
      motions: [{ id: 'glad', sha256: 'b'.repeat(64), bytes: 340, kind: 'mood', expression: 'joy', loop: true }],
    });
    expect(JSON.stringify(manifest)).not.toMatch(/desk\.vrm|glad\.vrma|models\/|motions\//u);
    expect([...files]).toEqual([
      ['a'.repeat(64), { id: 'desk', file: 'models/desk.vrm', bytes: 1_200 }],
      ['b'.repeat(64), { id: 'glad', file: 'motions/glad.vrma', bytes: 340 }],
    ]);
  });

  it('passes an optional outfit label through without disclosing the model path', () => {
    const { manifest } = parseAvatarManifest(withModel({ outfit: 'Winter coat' }));
    expect(manifest.models[0]?.outfit).toBe('Winter coat');
    expect(manifest.models[0]).not.toHaveProperty('file');
    for (const outfit of [7, '', ' ', 'a'.repeat(49), ' coat', 'two\nlines']) {
      expect(() => parseAvatarManifest(withModel({ outfit }))).toThrow('models[0].outfit');
    }
  });

  it('accepts both examples of docs/channels/embodiment.md', () => {
    const page = readFileSync(new URL('../../../docs/channels/embodiment.md', import.meta.url), 'utf8');
    const [action, manifest, ...others] = [...page.matchAll(/^```json\n(.*?)^```$/gmsu)]
      .map(([, block]) => JSON.parse(block!) as unknown);

    expect(parseEmbodimentAction(action)).toEqual(action);
    expect(parseAvatarManifest(manifest).files.size).toBe(5);
    expect(others).toEqual([]);
  });

  it('names one path for the manifest and one for every file', () => {
    expect(avatarManifestPath(COMPANION)).toBe(`/v1/companions/${COMPANION}/avatar/manifest.json`);
    expect(avatarFilePath(COMPANION, 'a'.repeat(64)))
      .toBe(`/v1/companions/${COMPANION}/avatar/files/${'a'.repeat(64)}`);
  });

  it('lets two entries share one file but never one hash two files', () => {
    const twice = { ...MOTION, id: 'glad-again', expression: 'pride' };
    expect(parseAvatarManifest({ ...MANIFEST, motions: [MOTION, twice] }).files.size).toBe(2);
    expect(() => parseAvatarManifest({ ...MANIFEST, motions: [MOTION, { ...twice, file: 'motions/other.vrma' }] }))
      .toThrow('motions[1] gives one hash to two files');
  });

  it.each([
    '../secret.glb',
    'models/../../secret.glb',
    '/etc/secret.glb',
    './desk.glb',
    'models//desk.glb',
    'models/',
    '.hidden.glb',
    'models/.hidden.glb',
    'models\\desk.glb',
    'models%2fdesk.glb',
    'desk\u0000.glb',
    'desk.glb\n',
    'page.html',
    'desk.glb.svg',
    'desk',
    `${'a'.repeat(200)}.glb`,
    '',
    7,
    undefined,
  ])('refuses the file name %j', file => {
    expect(() => parseAvatarManifest(withModel({ file })))
      .toThrow('models[0].file must be a plain relative name that ends in .glb, .vrm or .vrma');
  });

  it.each([
    ['models[0].sha256', withModel({ sha256: 'A'.repeat(64) })],
    ['models[0].sha256', withModel({ sha256: 'a'.repeat(63) })],
    ['models[0].bytes', withModel({ bytes: 0 })],
    ['models[0].bytes', withModel({ bytes: 1.5 })],
    ['models[0].bytes', withModel({ bytes: '12' })],
    ['models[0].bytes', withModel({ bytes: 64 * 1024 * 1024 + 1 })],
    ['models[0].deviceClass', withModel({ deviceClass: 'watch' })],
    ['models[0].id', withModel({ id: 'Desk/1' })],
    ['a role in models[0].materialRoles', withModel({ materialRoles: { Body: 'Skin colour' } })],
    ['models[0].materialRoles', withModel({ materialRoles: ['skin'] })],
    ['models[0].materialRoles', withModel({ materialRoles: undefined })],
    ['motions[0].kind', withMotion({ kind: 'dance' })],
    ['motions[0].loop', withMotion({ loop: 'yes' })],
    ['motions[0].expression', withMotion({ expression: undefined })],
    ['motions[0].expression', withMotion({ kind: 'idle', expression: 'smug' })],
    ['motions[0].gesture', withMotion({ kind: 'gesture' })],
    ['models[1].id', { ...MANIFEST, models: [MODEL, { ...MODEL, deviceClass: 'phone' }] }],
    ['models', { ...MANIFEST, models: undefined }],
    ['motions[0]', { ...MANIFEST, motions: ['glad'] }],
    ['schema', { ...MANIFEST, schema: 'psfn.avatar/2' }],
    ['name', { ...MANIFEST, name: '' }],
    ['manifest.json', [MANIFEST]],
  ])('refuses a wrong %s', (field, manifest) => {
    expect(() => parseAvatarManifest(manifest)).toThrow(`avatar manifest: ${field} `);
  });

  it('accepts a file of exactly 64 MiB', () => {
    expect(parseAvatarManifest(withModel({ bytes: 64 * 1024 * 1024 })).manifest.models[0]?.bytes)
      .toBe(64 * 1024 * 1024);
  });

  it.each([
    ['manifest.json', { ...MANIFEST, note: 'x' }],
    ['models[0]', withModel({ license: 'x' })],
    ['motions[0]', withMotion({ deviceClass: 'phone' })],
  ])('refuses unknown keys in %s', (field, manifest) => {
    expect(() => parseAvatarManifest(manifest)).toThrow(`avatar manifest: ${field} contains unknown keys`);
  });

  it('names the field that is wrong and never repeats its value', () => {
    let message = '';
    try {
      parseAvatarManifest(withModel({ file: '../private-place/model.glb' }));
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('models[0].file');
    expect(message).not.toContain('private-place');
  });
});
