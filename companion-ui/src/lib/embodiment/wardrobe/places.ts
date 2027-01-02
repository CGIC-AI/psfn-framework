import { Object3D, Quaternion, Vector3, type Group } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { AvatarModelError } from '../model-file.js';
import { disposeScenes } from '../resources.js';
import type { BodyRegion, TouchSpot } from '../touch.js';
import type { Transform } from '../world/scene.js';
import type { Attachment, Sidecars } from '../sidecars/formats.js';
import { parse } from './garment.js';

/** What is needed to show a thing on her. */
export interface PlacesPort {
  /** Prepares it for the light it will be seen in. */
  readonly dress: (thing: Object3D) => Promise<void>;
  /** Called when something has come or gone. */
  readonly changed: () => void;
}

/** Further than this from the joint of her head, in metres, nobody has eyes. */
const FACE = 0.3;

/**
 * The places on her that her package names, and where she sees from. They are measured in the room as she stands at rest:
 * x to her left, y up and z ahead of the bone, whatever way the bone itself is turned in the file.
 */
export class Places {
  /** From the joint of her head to where she looks from, as she stands at rest; null leaves it to her eye bones. */
  readonly sight: Vector3 | null;
  private readonly named = new Map<string, Object3D>();
  private readonly felt: readonly { readonly region: BodyRegion; readonly place: Object3D; readonly radius: number }[];
  private readonly fixed = new Map<string, Group>();
  /** What is on its way to a place, the newest for each. */
  private readonly coming = new Map<string, symbol>();
  private gone = false;

  /** Right after she was loaded, while she stands at rest. */
  constructor(vrm: VRM, { body, senses }: Partial<Sidecars>, private readonly port: PlacesPort) {
    vrm.scene.updateMatrixWorld(true);
    const anchors = senses?.anchors ?? [];
    for (const one of [...body?.attachments ?? [], ...anchors]) this.named.set(one.id, placeOn(vrm, one));
    this.felt = (senses?.regions ?? []).map(one => ({ region: one.touch, place: placeOn(vrm, one), radius: one.radius }));
    const eyes = anchors.filter(({ sense }) => sense === 'sight').map(({ local: { p } }) => new Vector3(...p));
    this.sight = eyes.length === 0 ? null : eyes.reduce((sum, eye) => sum.add(eye), new Vector3()).divideScalar(eyes.length).clampLength(0, FACE);
  }

  /** The names of her attachments, and of where she sees and hears. */
  get ids(): readonly string[] { return [...this.named.keys()]; }

  /** Where a place is right now, in the room that she stands in; null for a name that there is not. */
  at(id: string): Transform | null {
    const place = this.named.get(id);
    return place ? { p: place.getWorldPosition(new Vector3()).toArray(), q: place.getWorldQuaternion(new Quaternion()).toArray() } : null;
  }

  /** What counts as a part of her when somebody touches it. */
  get spots(): TouchSpot[] {
    return this.felt.map(({ region, place, radius }) => {
      const at = place.getWorldPosition(new Vector3());
      return { region, from: at, to: at, radius };
    });
  }

  /**
   * Fixes the model of a thing, a GLB, to a place, instead of what was there, or takes that off for null. Of several for one
   * place the last one counts. Rejects when the file cannot be shown, and then everything is as it was.
   */
  async fix(id: string, data: ArrayBuffer | null): Promise<void> {
    const place = this.named.get(id);
    if (!place) throw new AvatarModelError(`There is no place "${id}".`);
    const mine = Symbol(id);
    this.coming.set(id, mine);
    const thing = data && await parse(data);
    try {
      if (thing) await this.port.dress(thing);
    } catch (error) { if (thing) disposeScenes([thing]); throw error; }
    if (this.gone || this.coming.get(id) !== mine) { if (thing) disposeScenes([thing]); return; }
    const before = this.fixed.get(id);
    if (before) disposeScenes([before]);
    this.fixed.delete(id);
    if (thing) {
      thing.traverse((object) => { object.frustumCulled = false; });
      place.add(thing);
      this.fixed.set(id, thing);
    }
    this.port.changed();
  }

  /** Nothing comes any more. What is fixed to her goes with the rest of her scene. */
  dispose(): void { this.gone = true; }
}

/** Something that goes along with a bone and has the size of the room, whatever the scale of the bone. */
function placeOn(vrm: VRM, { bone: name, id, local: { p, q } }: Attachment): Object3D {
  const bone = vrm.humanoid.getRawBoneNode(name as VRMHumanBoneName);
  if (!bone) throw new AvatarModelError(`There is no bone "${name}".`);
  const place = new Object3D();
  place.name = `place ${id}`;
  place.position.copy(bone.getWorldPosition(new Vector3()).add(new Vector3(...p)));
  place.quaternion.set(...q);
  place.updateMatrixWorld(true);
  bone.attach(place);
  return place;
}
