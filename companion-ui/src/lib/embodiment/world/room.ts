import { within } from './place.js';
import type { AnchorKind, Scene, SceneObject, Transform } from './scene.js';

/** An anchor and where it is right now. */
export interface RoomAnchor { readonly id: string; readonly kind: AnchorKind; readonly object: string; readonly world: Transform }

/**
 * A scene that lives: where everything in it is now. Whoever moves an object says so here; the picture, the way around
 * it and its anchors follow. The scene itself stays as it was read.
 */
export class Room {
  /** Rises with every object that moves. */
  revision = 0;
  private readonly places: Map<string, Transform>;
  private readonly known: ReadonlyMap<string, SceneObject>;

  constructor(readonly scene: Scene) {
    this.known = new Map(scene.objects.map(object => [object.id, object]));
    this.places = new Map(scene.objects.map(({ id, world }) => [id, world]));
  }

  get objects(): readonly SceneObject[] { return this.scene.objects; }

  /** Where the centre of an object is. Null when there is no such object. */
  place(id: string): Transform | null { return this.places.get(id) ?? null; }

  /** False when there is no such object, or it is no place. */
  move(id: string, { p, q }: Transform): boolean {
    const length = Math.hypot(...q);
    if (!this.known.has(id) || !p.every(Number.isFinite) || !(Math.abs(length - 1) < 0.01)) return false;
    this.places.set(id, { p: [p[0], p[1], p[2]], q: [q[0] / length, q[1] / length, q[2] / length, q[3] / length] });
    this.revision += 1;
    return true;
  }

  get anchors(): readonly RoomAnchor[] {
    return this.objects.flatMap(({ id: object, anchors }) =>
      anchors.map(({ id, kind, local }) => ({ id, kind, object, world: within(this.places.get(object)!, local) })));
  }

  anchor(id: string): RoomAnchor | null { return this.anchors.find(anchor => anchor.id === id) ?? null; }
}
