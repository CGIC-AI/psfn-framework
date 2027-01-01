import { within } from './place.js';
import type { AnchorKind, Scene, SceneObject, Transform } from './scene.js';

/** An anchor and where it is right now. */
export interface RoomAnchor { readonly id: string; readonly kind: AnchorKind; readonly object: string; readonly world: Transform }

/**
 * A scene that lives: where everything in it is now. Whoever moves an object says so here; the picture, the way around
 * it and its anchors follow. The scene itself stays as it was read, until somebody edits the room.
 */
export class Room {
  /** Rises with every object that moves, and with every edit. */
  revision = 0;
  private places: Map<string, Transform>;
  private current: Scene;

  constructor(scene: Scene) {
    this.current = scene;
    this.places = placesOf(scene);
  }

  get scene(): Scene { return this.current; }

  /**
   * Takes over the room after an edit. What the edit has not moved stays where it is now, which may be elsewhere than the
   * scene has it. Gives back what is new, or has another place or another shape.
   */
  change(scene: Scene): ReadonlySet<string> {
    const { current: before, places } = this;
    const changed = new Set<string>();
    const next = placesOf(scene);
    for (const { id, world, size, shape } of scene.objects) {
      const old = before.objects.find(object => object.id === id);
      const place = places.get(id);
      if (!old || !place) { changed.add(id); continue; }
      const same = shape === old.shape && size.every((extent, axis) => extent === old.size[axis]);
      // What has only grown goes on standing where somebody has carried it.
      const raise: Transform = { p: [0, (size[1] - old.size[1]) / 2, 0], q: [0, 0, 0, 1] };
      const stays = isNear(world, within(old.world, raise));
      if (stays) next.set(id, same ? place : within(place, raise));
      if (!same || !stays) changed.add(id);
    }
    this.current = scene;
    this.places = next;
    this.revision += 1;
    return changed;
  }

  get objects(): readonly SceneObject[] { return this.scene.objects; }

  /** Where the centre of an object is. Null when there is no such object. */
  place(id: string): Transform | null { return this.places.get(id) ?? null; }

  /** False when there is no such object, or it is no place. */
  move(id: string, { p, q }: Transform): boolean {
    const length = Math.hypot(...q);
    if (!this.places.has(id) || !p.every(Number.isFinite) || !(Math.abs(length - 1) < 0.01)) return false;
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

const placesOf = ({ objects }: Scene): Map<string, Transform> => new Map(objects.map(({ id, world }) => [id, world]));
/** Two numbers closer than this, in metres or as part of a turn, are the same place. */
const SAME = 1e-9;
const isNear = (one: Transform, other: Transform): boolean => [...one.p, ...one.q].every((value, at) => Math.abs(value - [...other.p, ...other.q][at]!) < SAME);
