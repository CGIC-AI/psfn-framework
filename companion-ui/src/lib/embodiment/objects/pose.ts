import { Quaternion, Vector3 } from 'three';
import type { Transform } from '../world/scene.js';

/** Where something is in the room and how it is turned. Written in place, and read by whoever draws it. */
export interface Pose { readonly place: Vector3; readonly turn: Quaternion }

export const UP: Readonly<Vector3> = new Vector3(0, 1, 0);

export const newPose = (from?: Transform): Pose => ({ place: new Vector3(...from?.p ?? [0, 0, 0]), turn: new Quaternion(...from?.q ?? [0, 0, 0, 1]) });

export function copyPose({ place, turn }: Pose, into: Pose): Pose {
  into.place.copy(place);
  into.turn.copy(turn);
  return into;
}

/** What `outer` sees as `inner`, as the room sees it. `into` may be neither of them. */
export function compose(outer: Pose, inner: Pose, into: Pose): Pose {
  into.place.copy(inner.place).applyQuaternion(outer.turn).add(outer.place);
  into.turn.multiplyQuaternions(outer.turn, inner.turn);
  return into;
}

/** What the room sees as `inner`, as `outer` sees it. `into` may be neither of them. */
export function relative(outer: Pose, inner: Pose, into: Pose): Pose {
  into.turn.copy(outer.turn).invert();
  into.place.copy(inner.place).sub(outer.place).applyQuaternion(into.turn);
  into.turn.multiply(inner.turn);
  return into;
}

/** Turns something by the smallest angle that points its direction `up` upwards. */
export function level({ turn }: Pose, up: Vector3): void {
  turn.premultiply(tilt.setFromUnitVectors(lean.copy(up).applyQuaternion(turn).normalize(), UP)).normalize();
}
const tilt = new Quaternion();
const lean = new Vector3();
