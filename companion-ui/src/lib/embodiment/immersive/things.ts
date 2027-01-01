import { Box3, Matrix4, Quaternion, Vector3, type Ray } from 'three';
import { HIT, meets, pickSolid } from '../editing/room-pick.js';
import type { RoomEditor } from '../editing/room.js';
import type { RoomSubject } from '../editing/room-host.js';
import type { LiveObjects } from '../objects/live.js';
import type { Room } from '../world/room.js';
import type { Transform } from '../world/scene.js';
import type { Pose, RoomThing, RoomThings } from './host.js';

/** How far beside a small thing a ray may pass, as a share of the way there. */
const AIM = 0.045;

const poseOf = ({ p, q }: Transform): Pose => ({ position: new Vector3(...p), rotation: new Quaternion(...q) });
const transformOf = (position: Vector3, rotation: Quaternion): Transform => ({ p: position.toArray(), q: rotation.toArray() });

/** What has weight, for a hand that carries it as a real one would: it stops at other things and falls when it is let go. */
export function createCarrying(room: () => Room | null, live: () => LiveObjects | null): RoomThings {
  /** From whom it was taken. She may have others when her room or she herself is changed. */
  const held = new Map<string, LiveObjects>();
  return {
    all() {
      const [now, body] = [room(), live()];
      return now && body ? now.objects.flatMap(object => (body.takes(object.id) ? [{ object, at: now.place(object.id)! }] : [])) : [];
    },
    take(id) {
      const body = live();
      const at = body?.take(id);
      if (!body || !at) return null;
      held.set(id, body);
      return poseOf(at);
    },
    lead: (id, position, rotation) => { const body = held.get(id); return body !== undefined && body === live() && body.lead(id, transformOf(position, rotation)); },
    letGo(id, meant) {
      const body = held.get(id);
      held.delete(id);
      // Whoever is gone has put everything back already.
      if (body && body === live()) body.leave(id, meant);
    },
  };
}

/** Everything in the room, for somebody who arranges it. What they have moved becomes one edit when they let go. */
export const createArranging = (subject: () => Pick<RoomSubject, 'room' | 'view'> | null, editor: RoomEditor): RoomThings => ({
  // While something is moved only the picture of the room knows where it is.
  all() { const now = subject(); return now?.room.objects.map(object => ({ object, at: now.view.place(object.id)! })) ?? []; },
  take(id) { const at = editor.take(id); return at && poseOf(at); },
  lead: (id, position, rotation) => editor.carry(id, transformOf(position, rotation)),
  letGo: (id, meant) => { editor.letGo(id, meant); },
});

/** How far a place is from the surface of something, in metres; 0 inside. A cylinder counts as the box around it. */
function gap({ object: { size }, at: { p, q } }: RoomThing, place: Vector3): number {
  const inner = place.clone().applyMatrix4(new Matrix4().compose(new Vector3(...p), new Quaternion(...q), new Vector3(1, 1, 1)).invert());
  const half = new Vector3(...size).divideScalar(2);
  return new Box3(half.clone().negate(), half).distanceToPoint(inner);
}

/** The thing that a hand is at, and how far its surface is from there. */
export function thingNear(things: readonly RoomThing[], place: Vector3, most: number): { readonly thing: RoomThing; readonly distance: number } | null {
  let found: ReturnType<typeof thingNear> = null;
  for (const thing of things) {
    const distance = gap(thing, place);
    if (distance <= (found?.distance ?? most)) found = { thing, distance };
  }
  return found;
}

/** The thing that a ray means, and how far away it is there. Something small is hit beside its shape as well. */
export function thingAlong(things: readonly RoomThing[], ray: Ray): ReturnType<typeof thingNear> {
  // As if it were a finger on a screen that is as far away as the thing.
  const pixel = (place: Vector3): number => place.distanceTo(ray.origin) * AIM / HIT;
  const id = pickSolid(things, { ray, pixel, away: place => (place.clone().sub(ray.origin).dot(ray.direction) > 0 ? ray.distanceToPoint(place) / pixel(place) : Infinity) });
  const thing = things.find(({ object }) => object.id === id);
  return thing ? { thing, distance: meets(thing, ray) ?? new Vector3(...thing.at.p).distanceTo(ray.origin) } : null;
}
