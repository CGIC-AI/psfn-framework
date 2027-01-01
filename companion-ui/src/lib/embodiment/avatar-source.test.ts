// @vitest-environment node

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AvatarSource, parseAvatarManifest, preferredModel, showAvatar, wardrobe, type AvatarMotion } from './avatar-source.js';
import type { StageMotion } from './companion.js';
import type { EmbodimentStage, StageModel } from './stage.js';

const body = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);
const named = (text: string) => ({ sha256: createHash('sha256').update(text).digest('hex'), bytes: body(text).length });
const model = (id: string, deviceClass: 'desktop' | 'phone') => ({ id, deviceClass, materialRoles: { Skin: 'skin' }, ...named(id) });
const motion = (id: string, kind: StageMotion['kind'], more: Partial<AvatarMotion> = {}) => ({ id, kind, loop: kind !== 'gesture', ...more, ...named(id) });
const MANIFEST = {
  schema: 'psfn.avatar/1',
  name: 'Nova',
  models: [model('large', 'desktop'), model('small', 'phone')],
  motions: [motion('stand', 'idle'), motion('joy-body', 'mood', { expression: 'joy' }), motion('wave-hand', 'gesture', { gesture: 'wave' })],
};

/** Answers every fingerprint of the manifest with its own content, or with what a test puts there instead. */
function server(answers: Record<string, () => Response> = {}) {
  const files = new Map([...MANIFEST.models, ...MANIFEST.motions].map(({ sha256, id }) => [sha256, id]));
  const open = vi.fn(async (url: string, _signal: AbortSignal) => {
    const name = files.get(url.split('/').at(-1)!) ?? 'manifest';
    return answers[name]?.() ?? (name === 'manifest' ? Response.json(MANIFEST) : new Response(body(name)));
  });
  return { open, source: new AvatarSource('nova', open) };
}

const signal = () => new AbortController().signal;

describe('the description of an avatar', () => {
  it('is read from the address of the companion', async () => {
    const { open, source } = server();
    const manifest = await source.manifest(signal());
    expect(open).toHaveBeenCalledWith('/v1/companions/nova/avatar/manifest.json', expect.any(AbortSignal));
    expect(manifest?.models.map(({ id, deviceClass }) => [id, deviceClass])).toEqual([['large', 'desktop'], ['small', 'phone']]);
    expect(manifest?.motions.map(({ id }) => id)).toEqual(['stand', 'joy-body', 'wave-hand']);
  });

  it.each([
    ['a 404', () => new Response('nothing here', { status: 404 })],
    ['the page of the app', () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })],
  ])('means that there is no avatar when the answer is %s', async (_, answer) => {
    await expect(server({ manifest: answer }).source.manifest(signal())).resolves.toBeNull();
  });

  it.each([401, 500])('does not mistake a refusal (%i) for a companion without an avatar', async (status) => {
    await expect(server({ manifest: () => Response.json({}, { status }) }).source.manifest(signal())).rejects.toThrow(/not available/);
  });

  it('leaves out motions that this version does not understand', () => {
    const { motions } = parseAvatarManifest({ ...MANIFEST, motions: [
      ...MANIFEST.motions,
      motion('juggle', 'gesture', { gesture: 'juggle' as 'wave' }), motion('which-mood', 'mood'), motion('swim', 'swimming' as 'idle'),
      { ...motion('short', 'idle'), sha256: 'abc' }, { ...motion('huge', 'idle'), bytes: 1e12 }, null,
    ] });
    expect(motions.map(({ id }) => id)).toEqual(['stand', 'joy-body', 'wave-hand']);
  });

  it.each([
    ['another schema', { ...MANIFEST, schema: 'psfn.avatar/2' }],
    ['no model', { ...MANIFEST, models: [] }],
    ['only damaged models', { ...MANIFEST, models: [{ ...model('large', 'desktop'), sha256: '../../secret' }] }],
    ['something else', 'hello'],
  ])('refuses %s', (_, value) => {
    expect(() => parseAvatarManifest(value)).toThrow();
  });
});

describe('a file of an avatar', () => {
  const [large] = MANIFEST.models;

  it('arrives complete', async () => {
    const { open, source } = server();
    const seen: number[] = [];
    const data = await source.file(large!, signal(), count => seen.push(count));
    expect(new TextDecoder().decode(data)).toBe('large');
    expect(seen.reduce((sum, count) => sum + count, 0)).toBe(5);
    expect(open).toHaveBeenCalledWith(`/v1/companions/nova/avatar/files/${large!.sha256}`, expect.any(AbortSignal));
  });

  it.each([['other content', 'LARGE'], ['too little', 'larg'], ['too much', 'larger']])('is refused with %s', async (_, content) => {
    const { source } = server({ large: () => new Response(body(content)) });
    await expect(source.file(large!, signal())).rejects.toThrow(/damaged/);
  });

  it('is refused when the server does not have it', async () => {
    const { source } = server({ large: () => new Response('gone', { status: 404 }) });
    await expect(source.file(large!, signal())).rejects.toThrow(/could not be downloaded/);
  });

  it.each([
    ['before', () => { throw new TypeError('Failed to fetch'); }],
    ['while', () => new Response(new ReadableStream({ pull(stream) { stream.error(new TypeError('network error')); } }))],
  ])('tells of a connection that broke %s it was arriving', async (_, answer) => {
    await expect(server({ large: answer }).source.file(large!, signal())).rejects.toThrow(/connection was interrupted/);
  });

  it('does not call it a broken connection when nobody waits any more', async () => {
    const life = new AbortController();
    const { source } = server({ large: () => { life.abort(); return new Response(body('large')); } });
    await expect(source.file(large!, life.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('showAvatar', () => {
  function stage(deviceClass: 'desktop' | 'phone') {
    const loaded: StageModel[] = [];
    const learned: string[] = [];
    const handle = {
      deviceClass,
      load: vi.fn(async (next: StageModel) => { loaded.push(next); }),
      addMotions: vi.fn(async (motions: readonly StageMotion[]) => { learned.push(...motions.map(({ id }) => id)); }),
    };
    return { loaded, learned, stage: handle as unknown as EmbodimentStage };
  }

  it('shows the model for this device with what it needs to stand, then teaches it the rest', async () => {
    const { loaded, learned, stage: handle } = stage('phone');
    const progress: number[] = [];
    await showAvatar(handle, server().source, parseAvatarManifest(MANIFEST), { signal: signal(), onProgress: share => progress.push(share) });
    expect(new TextDecoder().decode(loaded[0]!.data as ArrayBuffer)).toBe('small');
    expect(loaded[0]).toMatchObject({ materialRoles: { Skin: 'skin' }, motions: [{ id: 'stand', kind: 'idle', loop: true }] });
    expect(progress.at(-1)).toBeCloseTo(1);
    await vi.waitFor(() => { expect([...learned].sort()).toEqual(['joy-body', 'wave-hand']); });
  });

  it('does without a motion that does not arrive', async () => {
    const { learned, stage: handle } = stage('desktop');
    await showAvatar(handle, server({ 'joy-body': () => new Response('no', { status: 500 }) }).source, parseAvatarManifest(MANIFEST), { signal: signal() });
    await vi.waitFor(() => { expect(learned).toEqual(['wave-hand']); });
  });

  it('shows her even when the motion she stands with arrived damaged', async () => {
    const { loaded, stage: handle } = stage('desktop');
    await showAvatar(handle, server({ stand: () => new Response(body('STAND')) }).source, parseAvatarManifest(MANIFEST), { signal: signal() });
    expect(loaded[0]!.motions).toEqual([]);
  });

  it('takes the other model when none was made for this device', async () => {
    const { loaded, stage: handle } = stage('phone');
    await showAvatar(handle, server().source, parseAvatarManifest({ ...MANIFEST, models: [MANIFEST.models[0]] }), { signal: signal() });
    expect(new TextDecoder().decode(loaded[0]!.data as ArrayBuffer)).toBe('large');
  });

  it('stops asking for files once nobody waits for them', async () => {
    const { open, source } = server();
    const { stage: handle } = stage('desktop');
    const life = new AbortController();
    vi.mocked(handle.load).mockImplementation(async () => { life.abort(); });
    await showAvatar(handle, source, parseAvatarManifest(MANIFEST), { signal: life.signal });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(open.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual([MANIFEST.models[0]!.sha256, MANIFEST.motions[0]!.sha256]);
  });

  it('groups dressed models by id and matches the chosen outfit across quality tiers', () => {
    const manifest = parseAvatarManifest({ ...MANIFEST, models: [
      model('first', 'desktop'), model('first-small', 'phone'),
      model('look--painted--wool-coat--desktop', 'desktop'),
      model('look--painted--wool-coat--phone', 'phone'),
      model('look--painted--linen--desktop', 'desktop'),
      model('look--other--fleece--phone', 'desktop'),
      { ...model('look--other--shirt--phone', 'phone'), outfit: 'T-shirt' },
    ] });
    expect(wardrobe(manifest, 'desktop').map(option => [option.variant, option.outfit])).toEqual([
      [undefined, undefined], ['Painted', 'Wool coat'], ['Painted', 'Linen'],
    ]);
    expect(wardrobe(manifest, 'phone').at(-1)?.outfit).toBe('T-shirt');
    expect(preferredModel(manifest, 'phone', 'look--painted--wool-coat--desktop')).toBe('look--painted--wool-coat--phone');
    expect(preferredModel(manifest, 'phone', 'look--painted--linen--desktop')).toBe('look--painted--wool-coat--phone');
    expect(preferredModel(manifest, 'desktop', 'look--other--shirt--phone')).toBeUndefined();
    expect(preferredModel(manifest, 'desktop', 'missing')).toBeUndefined();
  });

  it('offers named outfits in the active tier and downloads only the one chosen', async () => {
    const large = MANIFEST.models[0]!;
    const small = MANIFEST.models[1]!;
    const manifest = parseAvatarManifest({ ...MANIFEST, models: [
      large, { ...small, deviceClass: 'desktop', outfit: 'Evening' }, model('spare', 'desktop'), model('pocket', 'phone'),
    ] });
    const { loaded, stage: handle } = stage('desktop');
    const { open, source } = server();
    expect(wardrobe(manifest, 'desktop').map(m => m.id)).toEqual(['large', 'small']);
    expect(wardrobe(manifest, 'phone').map(m => m.id)).toEqual(['pocket']);
    await showAvatar(handle, source, manifest, { signal: signal(), modelId: 'small' });
    expect(new TextDecoder().decode(loaded[0]!.data as ArrayBuffer)).toBe('small');
    expect(open.mock.calls.some(([url]) => url.endsWith(large.sha256))).toBe(false);
    await expect(showAvatar(handle, source, manifest, { signal: signal(), modelId: 'pocket' })).rejects.toThrow(/quality/);
    expect(loaded).toHaveLength(1);
  });
});
