import { SkinnedMesh, type Object3D } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { AvatarModelError } from '../model-file.js';
import { readLook, type GarmentEntry, type MaterialRole, type Outfit, type SavedLook, type ShapeRange, type SpringTuning } from '../sidecars/formats.js';
import { clash, type AvatarPackage } from '../sidecars/package.js';
import { Chains } from './chains.js';
import { Cover } from './cover.js';
import { loadGarment, type Garment } from './garment.js';
import { Shaped } from './shaped.js';

/** What a wardrobe needs from whoever shows her. */
export interface WardrobePort {
  /** Prepares new clothes for the light they will be seen in. They are not on her yet. */
  readonly dress: (root: Object3D, roles: Readonly<Record<string, MaterialRole>>) => Promise<void>;
  /**
   * Calls `swap` between two pictures, while she stands at rest and no simulation holds her meshes, and then lets hands,
   * hair and cloth learn her new outside. She is not drawn before that is done. When it rejects, it is called again with
   * the way back.
   */
  readonly refit: (swap: () => void) => Promise<void>;
}

interface State { readonly garments: readonly Garment[]; readonly shape: Readonly<Record<string, number>> }

/**
 * Her clothes and her build. What the model itself wears always stays below and is hidden only where something opaque lies
 * over it. A change happens as a whole or not at all, and one after the other.
 */
export class Wardrobe {
  private readonly garments: ReadonlyMap<string, GarmentEntry>;
  private readonly body: readonly Shaped[];
  private readonly cover: Cover;
  private readonly chains: Chains;
  private readonly life = new AbortController();
  private state: State = { garments: [], shape: {} };
  private working: Promise<unknown> = Promise.resolve();

  /** Right after she was loaded, while she stands at rest and before anything simulates her. */
  constructor(private readonly vrm: VRM, private readonly avatar: AvatarPackage, private readonly port: WardrobePort) {
    const { body, outfits, physics } = avatar.sidecars;
    this.garments = new Map(outfits?.garments.map(garment => [garment.id, garment]));
    vrm.scene.updateMatrixWorld(true);
    this.cover = new Cover(vrm.scene, body?.regions ?? []);
    const names = this.sliders.map(({ id, morph }) => [id, morph] as const);
    const meshes: SkinnedMesh[] = [];
    vrm.scene.traverse((object) => { if (object instanceof SkinnedMesh && this.sliders.some(({ morph }) => object.morphTargetDictionary?.[morph] !== undefined)) meshes.push(object); });
    this.body = meshes.map(mesh => new Shaped(mesh, names));
    this.chains = new Chains(vrm, physics?.chains ?? []);
  }

  get choices(): readonly GarmentEntry[] { return [...this.garments.values()]; }
  get sliders(): readonly ShapeRange[] { return this.avatar.sidecars.body?.shapes ?? []; }
  get presets(): readonly (Outfit & { readonly id: string })[] { return this.avatar.sidecars.outfits?.presets ?? []; }
  /** What she wears over her own clothes, and how she is built. */
  get outfit(): Outfit { return { garments: this.state.garments.map(({ entry }) => entry.id), shape: this.state.shape }; }

  /**
   * Gives her these garments, or this shape, or both. Rejects, and leaves everything as it was, when something does not fit,
   * cannot be read or cannot be shown.
   */
  wear(next: Partial<Outfit>): Promise<void> { return this.queue(() => this.change({ ...this.outfit, ...next })); }

  /** Puts a garment on, in place of whatever she wears there. */
  putOn(id: string): Promise<void> {
    return this.queue(() => {
      const { garments, shape } = this.outfit;
      const slot = this.garments.get(id)?.slot;
      return this.change({ garments: [...garments.filter(one => this.garments.get(one)?.slot !== slot), id], shape });
    });
  }

  takeOff(id: string): Promise<void> { return this.queue(() => this.change({ ...this.outfit, garments: this.outfit.garments.filter(one => one !== id) })); }

  /** Changes how her chains swing, at once. An empty object is as the file has it. */
  tune(springs: Readonly<Record<string, SpringTuning>>): void { this.chains.tune(springs); }

  /** Everything a person has chosen, as JSON. */
  saved(): SavedLook { return { schema: 'psfn.look/1', rigId: this.avatar.manifest.rigId, ...this.outfit, springs: this.chains.tuning }; }

  /** Takes a saved look, which may come from outside. */
  async assume(look: unknown): Promise<void> {
    const { rigId, garments, shape, springs } = readLook(look, 'look');
    if (rigId !== this.avatar.manifest.rigId) throw new AvatarModelError(`This look was made for the rig "${rigId}".`);
    this.chains.check(springs);
    await this.queue(async () => {
      await this.change({ garments, shape });
      this.chains.tune(springs);
    });
  }

  /** No change follows any more. What she wears goes with the rest of her scene. */
  dispose(): void { this.life.abort(new DOMException('She has left.', 'AbortError')); }

  private queue(task: () => Promise<void>): Promise<void> {
    const result = this.working.then(() => { this.life.signal.throwIfAborted(); return task(); });
    this.working = result.catch(() => undefined);
    return result;
  }

  private async change({ garments, shape }: Outfit): Promise<void> {
    const why = clash(garments, shape, this.garments, this.sliders);
    if (why) throw new AvatarModelError(`She cannot wear that: ${why}.`);
    const { port, life: { signal } } = this;
    const before = this.state;
    const fresh: Garment[] = [];
    try {
      const worn: Garment[] = [];
      for (const id of garments) {
        const known = before.garments.find(({ entry }) => entry.id === id);
        if (known) { worn.push(known); continue; }
        const entry = this.garments.get(id)!;
        const garment = await loadGarment(entry, this.avatar.file(entry.path), this.vrm, signal);
        fresh.push(garment);
        worn.push(garment);
        await port.dress(garment.root, entry.materials);
        signal.throwIfAborted();
      }
      const after = { garments: worn, shape };
      try { await port.refit(() => { this.show(after); }); } catch (error) {
        // She goes back even if her hands and hair do not learn of it.
        await port.refit(() => { this.show(before); }).catch(() => { this.show(before); });
        throw error;
      }
      for (const garment of before.garments) if (!worn.includes(garment)) garment.dispose();
    } catch (error) {
      for (const garment of fresh) garment.dispose();
      throw error;
    }
  }

  /** All of a change at once, so that no picture shows half of it. */
  private show(state: State): void {
    for (const { root } of this.state.garments) root.removeFromParent();
    for (const { root, shaped } of state.garments) {
      for (const mesh of shaped) mesh.take(state.shape);
      this.vrm.scene.add(root);
    }
    for (const mesh of this.body) mesh.take(state.shape);
    this.cover.hide(new Set(state.garments.flatMap(({ opaque, entry }) => (opaque ? entry.covers : []))));
    this.state = state;
  }
}
