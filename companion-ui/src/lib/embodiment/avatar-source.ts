import { avatarFilePath, avatarManifestPath } from '../../../../src/shared/contracts/avatar-manifest.js';
import { EMBODIMENT_EXPRESSIONS, EMBODIMENT_GESTURES } from '../../../../src/shared/contracts/embodiment-action.js';
import type { StageMotion } from './companion.js';
import { AvatarCache, retainAvatarOwner } from './avatar-cache.js';
import { asObject } from './json.js';
import { AvatarModelError, MAX_MODEL_BYTES } from './model-file.js';
import type { DeviceClass } from './quality.js';
import type { EmbodimentStage } from './stage.js';

/**
 * Where a companion's own body comes from: a manifest and files named after their own fingerprints.
 * Nothing here needs three.js, so a page can ask whether there is an avatar before it loads the stage.
 * The files are private to the signed-in person. Only their browser may keep them, as the gateway's
 * headers say; a file never changes, because its fingerprint is its address.
 */

const SCHEMA = 'psfn.avatar/1';
const FINGERPRINT = /^[0-9a-f]{64}$/;
const MOTION_KINDS: readonly unknown[] = ['idle', 'listening', 'thinking', 'talking', 'mood', 'gesture'] satisfies StageMotion['kind'][];
/** Motions fetched at the same time once she is on screen. */
const LANES = 4;

interface AvatarFile {
  readonly sha256: string;
  readonly bytes: number;
}

interface AvatarModel extends AvatarFile {
  readonly id: string;
  readonly deviceClass: DeviceClass;
  readonly variant?: string;
  readonly outfit?: string;
  readonly materialRoles: Readonly<Record<string, string>>;
}

export type AvatarMotion = AvatarFile & Omit<StageMotion, 'data'>;

export interface AvatarManifest {
  readonly name: string;
  readonly models: readonly AvatarModel[];
  readonly motions: readonly AvatarMotion[];
}

/** Opens an address with the page's session. Resolves when the answer begins, not when it is complete. */
export type OpenAvatarFile = (url: string, signal: AbortSignal) => Promise<Response>;

const isFile = (value: Record<string, unknown>): value is Record<string, unknown> & AvatarFile =>
  typeof value.sha256 === 'string' && FINGERPRINT.test(value.sha256)
  && Number.isSafeInteger(value.bytes) && Number(value.bytes) > 0 && Number(value.bytes) <= MAX_MODEL_BYTES;
const isKnown = (value: unknown, vocabulary: readonly unknown[], wanted: boolean): boolean =>
  wanted ? vocabulary.includes(value) : value === undefined;

// A dressed model can use a structured id in a version 1 manifest. It is
// still fetched by its verified digest. The words only label the picker.
function lookLabels(id: string, tier: DeviceClass) {
  const match = /^look--([a-z0-9]+(?:-[a-z0-9]+)*)--([a-z0-9]+(?:-[a-z0-9]+)*)--(desktop|phone)$/.exec(id);
  if (!match || match[3] !== tier) return {};
  const display = (words: string) => words.charAt(0).toUpperCase() + words.slice(1).replaceAll('-', ' ');
  return { variant: display(match[1]!), outfit: display(match[2]!) };
}

export function parseAvatarManifest(value: unknown): AvatarManifest {
  const manifest = asObject(value);
  const { name, models, motions } = manifest ?? {};
  if (manifest?.schema !== SCHEMA || typeof name !== 'string' || !Array.isArray(models) || !Array.isArray(motions)) {
    throw new AvatarModelError('The description of this avatar could not be read.');
  }
  const usable = models.flatMap((entry: unknown): AvatarModel[] => {
    const model = asObject(entry);
    if (!model || !isFile(model) || typeof model.id !== 'string'
      || (model.deviceClass !== 'desktop' && model.deviceClass !== 'phone')) return [];
    const { id, sha256, bytes, deviceClass } = model;
    const roles = Object.entries(asObject(model.materialRoles) ?? {})
      .filter((role): role is [string, string] => typeof role[1] === 'string');
    const { variant, outfit: label } = lookLabels(id, deviceClass);
    const outfit = typeof model.outfit === 'string' && model.outfit.trim() ? model.outfit : label;
    return [{ id, sha256, bytes, deviceClass, variant, outfit, materialRoles: Object.fromEntries(roles) }];
  });
  if (usable.length === 0) throw new AvatarModelError('This avatar does not contain a model that this app can show.');
  return {
    name,
    models: usable,
    // A motion from a newer package that this version does not understand is one she does not use here.
    motions: motions.filter((entry: unknown): entry is AvatarMotion => {
      const motion = asObject(entry);
      return motion !== null && isFile(motion) && typeof motion.id === 'string' && typeof motion.loop === 'boolean'
        && MOTION_KINDS.includes(motion.kind)
        && isKnown(motion.expression, EMBODIMENT_EXPRESSIONS, motion.kind === 'mood')
        && isKnown(motion.gesture, EMBODIMENT_GESTURES, motion.kind === 'gesture');
    }),
  };
}

export class AvatarSource {
  private cache?: AvatarCache;

  constructor(private readonly companionId: string, private readonly open: OpenAvatarFile, private readonly owner?: string) {}

  /** Null when this companion has no avatar. */
  async manifest(signal: AbortSignal): Promise<AvatarManifest | null> {
    this.cache = undefined;
    const response = await this.open(avatarManifestPath(this.companionId), signal);
    // A server that does not know the address may answer with the app's own page.
    const json = response.headers.get('content-type')?.toLowerCase().startsWith('application/json') === true;
    if (response.status === 404 || (response.ok && !json)) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) throw new AvatarModelError('The avatar is not available right now.');
    const manifest = parseAvatarManifest(await response.json());
    if (this.owner) {
      // A denied or full device store must not prevent the avatar from loading.
      const ready = await retainAvatarOwner(this.owner, this.companionId, manifest).then(() => true, () => false);
      if (ready) this.cache = new AvatarCache(this.owner, this.companionId);
      signal.throwIfAborted();
    }
    return manifest;
  }

  /** Downloads one file and proves that it is the one the manifest promised. */
  async file(file: AvatarFile, signal: AbortSignal, onBytes?: (count: number) => void): Promise<ArrayBuffer> {
    try { return await this.download(file, signal, onBytes); } catch (error) {
      if (signal.aborted || error instanceof AvatarModelError) throw error;
      throw new AvatarModelError('The connection was interrupted while the avatar was arriving.');
    }
  }

  private async download(file: AvatarFile, signal: AbortSignal, onBytes?: (count: number) => void): Promise<ArrayBuffer> {
    const path = avatarFilePath(this.companionId, file.sha256);
    const cache = this.cache;
    const kept = await cache?.read(file.sha256).catch(() => undefined);
    signal.throwIfAborted();
    if (kept && kept.byteLength === file.bytes && await fingerprint(new Uint8Array(kept)) === file.sha256) {
      signal.throwIfAborted();
      onBytes?.(kept.byteLength);
      return kept;
    }
    const response = await this.open(path, signal);
    const data = await this.verified(response, file, signal, onBytes);
    const policy = response.headers.get('cache-control')?.toLowerCase();
    if (cache && policy?.includes('immutable') && !policy.includes('no-store')) {
      await cache.write(file.sha256, data, signal).catch(() => undefined);
      signal.throwIfAborted();
    }
    return data;
  }

  private async verified(response: Response, { sha256, bytes }: AvatarFile, signal: AbortSignal,
    onBytes?: (count: number) => void): Promise<ArrayBuffer> {
    if (!response.ok || !response.body) throw new AvatarModelError('A part of the avatar could not be downloaded.');
    const data = new Uint8Array(bytes);
    const reader = response.body.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.length > bytes) {
        await reader.cancel();
        throw damaged();
      }
      data.set(value, received);
      received += value.length;
      onBytes?.(value.length);
    }
    signal.throwIfAborted();
    if (received !== bytes || await fingerprint(data) !== sha256) throw damaged();
    signal.throwIfAborted();
    return data.buffer;
  }
}

// The first model in the current tier is the default. Ignore unnamed alternate encodings.
export function wardrobe({ models }: AvatarManifest, device: DeviceClass): readonly AvatarModel[] {
  const tier = models.some(model => model.deviceClass === device) ? device : models[0]?.deviceClass;
  return models.filter(model => model.deviceClass === tier).filter((model, index) => index === 0 || model.variant || model.outfit);
}

/** Resolve only against the current manifest. A phone uses its own file for the same look. */
export function preferredModel(manifest: AvatarManifest, device: DeviceClass, saved?: string): string | undefined {
  const pick = manifest.models.find(model => model.id === saved);
  if (!pick) return undefined;
  const choices = wardrobe(manifest, device);
  const group = choices.filter(model => model.variant === pick.variant);
  return (group.find(model => model.id === saved)
    ?? group.find(model => model.outfit === pick.outfit)
    ?? group[0])?.id;
}

/**
 * Brings her on stage. Resolves when she stands there and moves; the rest of what she can do follows
 * in the background, and a motion that does not arrive is one she does not use.
 */
export async function showAvatar(stage: EmbodimentStage, source: AvatarSource, manifest: AvatarManifest, {
  signal, onProgress, modelId,
}: {
  /** A choice from this device's wardrobe. */
  modelId?: string;
  signal: AbortSignal;
  /** Share of the download, from 0 to 1. */
  onProgress?: (share: number) => void;
}): Promise<void> {
  const choices = wardrobe(manifest, stage.deviceClass);
  const model = modelId === undefined ? choices[0] : choices.find(entry => entry.id === modelId);
  if (!model) throw new AvatarModelError('This outfit is unavailable at the current picture quality.');
  const standing = manifest.motions.filter(motion => motion.kind === 'idle');
  const total = [model, ...standing].reduce((sum, file) => sum + file.bytes, 0);
  let arrived = 0;
  const count = (bytes: number): void => { onProgress?.((arrived += bytes) / total); };
  const fetchMotion = async ({ sha256, bytes, ...motion }: AvatarMotion, onBytes?: typeof count): Promise<StageMotion> =>
    ({ ...motion, data: await source.file({ sha256, bytes }, signal, onBytes) });
  const [data, ...motions] = await Promise.all([
    source.file(model, signal, count), ...standing.map(motion => fetchMotion(motion, count).catch(() => null)),
  ]);
  const { materialRoles } = model;
  await stage.load({ data, motions: motions.filter(motion => motion !== null), materialRoles }, signal);

  const waiting = manifest.motions.filter(motion => motion.kind !== 'idle');
  const lane = async (): Promise<void> => {
    for (let motion = waiting.shift(); motion && !signal.aborted; motion = waiting.shift()) {
      await fetchMotion(motion).then(ready => stage.addMotions([ready], signal)).catch(() => undefined);
    }
  };
  for (let index = 0; index < LANES; index += 1) void lane();
}

const damaged = (): AvatarModelError => new AvatarModelError('A part of the avatar arrived damaged. Try again.');

async function fingerprint(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
