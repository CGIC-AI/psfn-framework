import type { StageMotion } from '../companion.js';
import { ENDINGS, readJson } from '../documents/read.js';
import { MAX_MODEL_BYTES } from '../model-file.js';
import { checkModel } from '../storage/model-limits.js';
import { SIDECARS, VOWELS, type ClipEntry, type GarmentEntry, type SidecarRole, type Sidecars } from './formats.js';
import { misfit, readNames, type ModelNames } from './model.js';
import { closed, distinct, exactly, id, path, word, wrong, type Read } from './read.js';

/** The list of contents of an avatar, `avatar.json`. Every other file of the package stands in it with its fingerprint. */
export interface AvatarPackageManifest {
  readonly id: string;
  readonly version: 1;
  readonly model: string;
  /** Names the skeleton. Clothes say for which ones they were made. */
  readonly rigId: string;
  readonly license: string;
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
  readonly extensions?: Readonly<Partial<Record<SidecarRole, string>>> | undefined;
}

const MOST_FILES = 512;
const MOST_TEXT = 2 * 1024 * 1024;
const MOST_BYTES = 512 * 1024 * 1024;
const json = path('.json');
const fingerprint: Read<string> = (value, at) => (typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value) ? value : wrong(at, 'is no SHA-256 in small letters'));

const readManifest = closed<AvatarPackageManifest>({
  id, version: exactly(1), model: path('.vrm', '.glb'), rigId: id, license: word,
  // Some file systems take two names for one that differ only in capitals.
  files: distinct(closed<AvatarPackageManifest['files'][number]>({ path: path(...ENDINGS), sha256: fingerprint }), one => one.path.toLowerCase(), MOST_FILES),
  extensions: closed<Readonly<Partial<Record<SidecarRole, string>>>>(
    { body: json, physics: json, expressions: json, outfits: json, animations: json, behavior: json, senses: json }, Object.keys(SIDECARS) as SidecarRole[]),
}, ['extensions']);

/** An avatar whose files are all there, unchanged, and agree with each other. */
export interface AvatarPackage {
  readonly manifest: AvatarPackageManifest;
  readonly model: ArrayBuffer;
  readonly names: ModelNames;
  readonly sidecars: Partial<Sidecars>;
  /** A file of the list, by its path. */
  readonly file: (path: string) => ArrayBuffer;
}

/**
 * Reads a package and checks it as a whole before anything is shown. `open` gets the bytes at a path inside the package;
 * it is never asked for anything that `avatar.json` does not list. Throws an `AvatarModelError` that says what is wrong.
 */
export async function openAvatar(open: (path: string) => Promise<ArrayBuffer>, signal?: AbortSignal): Promise<AvatarPackage> {
  const manifest = readManifest(parse(await open('avatar.json'), 'avatar.json'), 'avatar.json');
  const kept = new Map<string, ArrayBuffer>();
  let bytes = 0;
  for (const { path: name, sha256 } of manifest.files) {
    signal?.throwIfAborted();
    const data = await open(name);
    bytes += data.byteLength;
    if (data.byteLength > MAX_MODEL_BYTES || bytes > MOST_BYTES) wrong(name, 'is too large');
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (digest !== sha256) wrong(name, 'is not the file that avatar.json describes');
    if (/\.(?:vrm|vrma|glb)$/u.test(name)) {
      try { checkModel(data); } catch (error) { wrong(name, error instanceof Error ? error.message : 'cannot be read'); }
    }
    kept.set(name, data);
  }
  signal?.throwIfAborted();
  const file = (name: string, at = 'avatar.json'): ArrayBuffer => kept.get(name) ?? wrong(at, `"${name}" is not listed in avatar.json`);
  const names = readNames(file(manifest.model), manifest.model);
  const sidecars: Partial<Sidecars> = Object.fromEntries(Object.entries(manifest.extensions ?? {}).map(([role, name]) =>
    [role, SIDECARS[role as SidecarRole](parse(file(name), name), name)]));
  check(manifest, names, sidecars, file);
  return { manifest, model: file(manifest.model), names, sidecars, file };
}

function parse(data: ArrayBuffer, at: string): unknown {
  if (data.byteLength > MOST_TEXT) wrong(at, 'is too large');
  const value = readJson(data);
  return value === undefined ? wrong(at, 'is not valid JSON, or says something twice') : value;
}

/** Every name in a sidecar has to mean something in the model or in another sidecar. */
function check(manifest: AvatarPackageManifest, names: ModelNames, sidecars: Partial<Sidecars>, file: (path: string, at?: string) => ArrayBuffer): void {
  const { body, physics, expressions, outfits, animations, behavior, senses } = sidecars;
  const inside = (role: SidecarRole): string => manifest.extensions?.[role] ?? role;
  const need = (role: SidecarRole, known: ReadonlySet<string>, what: string, wanted: Iterable<string>): void => {
    for (const name of wanted) if (!known.has(name)) wrong(inside(role), `there is no ${what} "${name}"`);
  };
  const shapes = new Map(body?.shapes.map(shape => [shape.id, shape]));
  if (body) {
    need('body', names.materials, 'material', [...Object.keys(body.materials), ...body.regions.map(({ material }) => material)]);
    need('body', new Set(Object.keys(body.materials)), 'role for the material', names.materials);
    need('body', names.bones, 'bone', body.attachments.map(({ bone }) => bone));
    need('body', names.nodes, 'node', body.joints.map(({ node }) => node));
    need('body', names.morphs, 'shape key', body.shapes.map(({ morph }) => morph));
  }
  need('physics', names.springs, 'swinging joint', physics?.chains.flatMap(({ roots }) => roots) ?? []);
  if (expressions) {
    need('expressions', names.expressions, 'expression', [...Object.values(expressions.aliases), ...Object.values(expressions.vowels).flatMap(mix => Object.keys(mix))]);
  }
  for (const name of Object.values(expressions?.aliases ?? {})) if (/^(?:blink|look)/u.test(name) || VOWELS.some(vowel => vowel === name)) wrong(inside('expressions'), `"${name}" shows no feeling`);
  for (const mix of Object.values(expressions?.vowels ?? {})) for (const name of Object.keys(mix)) if (/^(?:blink|look)/u.test(name)) wrong(inside('expressions'), `"${name}" is no shape for a mouth`);
  const places = [...body?.attachments ?? [], ...senses?.anchors ?? []].map(one => one.id);
  const twice = places.find((name, at) => places.indexOf(name) !== at);
  if (twice !== undefined) wrong(inside('senses'), `"${twice}" is the name of two places on her`);
  if (senses?.anchors.some(({ sense, bone }) => sense === 'sight' && bone !== 'head')) wrong(inside('senses'), 'she sees from somewhere else than her head');
  const clips = new Set(animations?.clips.map(({ id: clip }) => clip));
  for (const { path: name } of animations?.clips ?? []) file(name, inside('animations'));
  need('behavior', clips, 'clip', Object.keys(behavior?.idle ?? {}));
  need('behavior', new Set(animations?.clips.flatMap(({ gesture }) => gesture ?? [])), 'clip for the gesture', behavior?.gestures ?? []);
  need('senses', names.bones, 'bone', [...senses?.anchors ?? [], ...senses?.regions ?? []].map(({ bone }) => bone));
  if (!outfits) return;
  const at = inside('outfits');
  need('outfits', new Set(body?.regions.map(region => region.id)), 'region in the body sidecar', outfits.garments.flatMap(({ covers }) => covers));
  need('outfits', new Set(shapes.keys()), 'slider in the body sidecar', [...outfits.garments.flatMap(one => Object.keys(one.shapes)), ...outfits.presets.flatMap(({ shape }) => Object.keys(shape))]);
  for (const garment of outfits.garments) checkGarment(garment, readNames(file(garment.path, at), garment.path), manifest.rigId, names, at);
  const garments = new Map(outfits.garments.map(garment => [garment.id, garment]));
  for (const { id: preset, garments: worn, shape } of outfits.presets) {
    const why = clash(worn, shape, garments, body?.shapes ?? []);
    if (why) wrong(`${at}: preset "${preset}"`, why);
  }
}

function checkGarment(garment: GarmentEntry, names: ModelNames, rigId: string, body: ModelNames, at: string): void {
  const where = `${at}: garment "${garment.id}"`;
  if (!garment.rigs.includes(rigId)) wrong(where, `was not made for the rig "${rigId}"`);
  const why = misfit(names.rig, body.rig);
  if (why) wrong(where, `does not fit her skeleton: ${why}`);
  if (names.rig.size === 0) wrong(where, 'hangs on no skeleton');
  for (const material of names.materials) {
    if (!Object.hasOwn(garment.materials, material)) wrong(where, `says nothing about its material "${material}"`);
    if (body.materials.has(material)) wrong(where, `calls a material "${material}", as the model does`);
    if (garment.covers.length > 0 && !names.opaque.has(material)) wrong(where, `hides what is below, but one can look through "${material}"`);
  }
  for (const material of Object.keys(garment.materials)) if (!names.materials.has(material)) wrong(where, `has no material "${material}"`);
  for (const { morph } of Object.values(garment.shapes)) if (morph !== undefined && !names.morphs.has(morph)) wrong(where, `has no shape key "${morph}"`);
}

/** Why these garments cannot be worn together in this shape; null when they can. */
export function clash(worn: readonly string[], shape: Readonly<Record<string, number>>, garments: ReadonlyMap<string, GarmentEntry>, sliders: Sidecars['body']['shapes']): string | null {
  const slots = new Map<string, string>();
  const among = ({ min, max }: { readonly min: number; readonly max: number }, value: number): boolean => value >= min && value <= max;
  for (const [name, value] of Object.entries(shape)) {
    const slider = sliders.find(one => one.id === name);
    if (!slider) return `there is no slider "${name}"`;
    if (!among(slider, value)) return `"${name}" goes from ${slider.min} to ${slider.max}, and not to ${value}`;
  }
  for (const name of worn) {
    const garment = garments.get(name);
    if (!garment) return `there is no garment "${name}"`;
    const other = slots.get(garment.slot);
    if (other !== undefined) return `"${other}" and "${name}" are worn in the same place`;
    slots.set(garment.slot, name);
    for (const [slider, value] of Object.entries(shape)) {
      const range = garment.shapes[slider];
      if (value !== 0 && !(range && among(range, value))) return `"${name}" does not fit when "${slider}" is ${value}`;
    }
  }
  return null;
}

/** The motions of a package, as the stage takes them. */
export const motionsOf = ({ sidecars, file }: AvatarPackage): readonly StageMotion[] =>
  (sidecars.animations?.clips ?? []).map(({ path: name, mask: _mask, root: _root, ...motion }: ClipEntry) => ({ ...motion, data: file(name) }));

/** What a figure has to do without, for whoever wonders why. All of it is allowed. */
export function missingIn({ bones, expressions, springs }: ModelNames, { expressions: said }: Partial<Sidecars> = {}): readonly string[] {
  const without = (known: ReadonlySet<string>, wanted: readonly string[]): boolean => !wanted.some(name => known.has(name));
  return [
    ...(without(bones, ['leftEye', 'rightEye']) ? ['eye bones: she turns only her head to look at somebody'] : []),
    ...(without(expressions, VOWELS) && Object.keys(said?.vowels ?? {}).length === 0 ? ['mouth shapes: her lips stay closed while she speaks'] : []),
    ...(without(expressions, ['blink', 'blinkLeft', 'blinkRight']) ? ['a blink'] : []),
    ...(without(bones, ['leftIndexProximal', 'rightIndexProximal']) ? ['finger bones: her hands keep their shape'] : []),
    ...(springs.size === 0 ? ['springs: nothing about her swings'] : []),
  ];
}

