import { Plane, Vector3, type PerspectiveCamera, type Ray } from 'three';
import { clamp } from '../ease.js';
import { headingOf, inverse, reachOf, within } from '../world/place.js';
import type { Scene, SceneAnchor, SceneObject, Transform } from '../world/scene.js';
import type { Point } from './room-host.js';

/** What a drag changes: the place on the floor, the height, or the turn around the vertical. */
export type Grip = 'floor' | 'height' | 'turn';
/** Steps that a place keeps to, in metres and radians; 0 is none. */
export interface Snap { readonly step: number; readonly angle: number; readonly floor: boolean }

/** An object, or one of its anchors. */
export interface Target { readonly id: string; readonly object: SceneObject; readonly anchor: SceneAnchor | null }

/** How far something turns for every pixel, in radians. */
const TURN = 0.01;
/** Nothing is dragged further away from the camera than this, in metres: close to the horizon a pixel is a long way. */
const FARTHEST = 60;

export function findTarget({ objects }: Scene, id: string): Target | null {
  for (const object of objects) {
    if (object.id === id) return { id, object, anchor: null };
    const anchor = object.anchors.find(one => one.id === id);
    if (anchor) return { id, object, anchor };
  }
  return null;
}

/** Turns something around the vertical through its middle. */
export const turned = ({ p, q }: Transform, by: number): Transform => ({ p, q: within({ p: [0, 0, 0], q: [0, Math.sin(by / 2), 0, Math.cos(by / 2)] }, { p: [0, 0, 0], q }).q });

const near = (value: number, step: number): number => (step > 0 ? Math.round(value / step) * step : value);

/** The closest place that keeps to the steps and is inside of the room. Only what this drag changes is touched. */
export function snapped({ object, anchor }: Target, { p: [x, y, z], q }: Transform, grip: Grip, { step, angle, floor }: Snap, [width, depth]: Scene['size']): Transform {
  if (grip === 'turn') {
    const heading = headingOf(q);
    return turned({ p: [x, y, z], q }, near(heading, angle) - heading);
  }
  const reach = anchor ? [0, 0, 0] as const : reachOf(object, q);
  if (grip === 'height') return { p: [x, Math.max(0, near(y - reach[1], step)) + reach[1], z], q };
  const inside = (value: number, size: number, half: number): number => {
    const most = Math.max(0, size / 2 - half);
    return clamp(near(value, step), -most, most);
  };
  // A seat or a place on a table does not belong on the ground, but where she stands does.
  const grounded = floor && (!anchor || anchor.kind === 'approach');
  return { p: [inside(x, width, reach[0]), grounded ? reach[1] : y, inside(z, depth, reach[2])], q };
}

/**
 * The same for what a hand in the room itself holds, which changes place, height and turn at once. It stays as upright as
 * it was. What has weight finds its own ground, so only furniture is kept on the floor.
 */
export function snappedInHand(target: Target, from: Transform, { p, q }: Transform, { step, angle, floor }: Snap, size: Scene['size']): Transform {
  const keeps = { step, angle, floor: floor && (target.anchor !== null || target.object.mass === 0) };
  const faced = snapped(target, turned({ p, q: from.q }, headingOf(q) - headingOf(from.q)), 'turn', keeps, size);
  return snapped(target, snapped(target, faced, 'height', keeps, size), 'floor', keeps, size);
}

/** The anchor as its object sees it, from where it is in the room. */
export const localTo = (object: Transform, world: Transform): Transform => {
  const { p, q } = within(inverse(object), world);
  const length = Math.hypot(...q);
  return { p, q: [q[0] / length, q[1] / length, q[2] / length, q[3] / length] };
};

/** What the drag needs of the stage. */
interface Sight { readonly camera: PerspectiveCamera; readonly cast: (point: Point) => Ray; readonly seen: (place: Vector3) => Point }

/**
 * Follows a finger. It goes by the spot of the floor, or of its own ground, right below what is dragged, so that
 * nothing jumps at the start and a thing that is looked at from the side still goes where the finger goes.
 */
export class RoomDrag {
  private readonly foot: Vector3;
  private readonly plane: Plane;
  /** Where the foot was seen when the finger came down. */
  private readonly start: Point;
  private readonly hit = new Vector3();
  private readonly met = new Vector3();

  constructor(target: Target, readonly from: Transform, readonly grip: Grip, private readonly down: Point, private readonly sight: Sight) {
    const { p: [x, y, z], q } = from;
    this.foot = new Vector3(x, y - (target.anchor ? 0 : reachOf(target.object, q)[1]), z);
    const facing = grip === 'height' ? sight.camera.getWorldDirection(new Vector3()).setY(0) : new Vector3(0, 1, 0);
    this.plane = new Plane().setFromNormalAndCoplanarPoint(facing.lengthSq() > 1e-6 ? facing.normalize() : new Vector3(0, 0, 1), this.foot);
    this.start = sight.seen(this.foot);
    this.met.copy(this.foot);
  }

  /** Where the finger has brought it, before any steps are kept to. */
  at({ clientX, clientY }: Point): Transform {
    const { from: { p: [x, y, z], q }, foot, start, down, met } = this;
    const [right, lower] = [clientX - down.clientX, clientY - down.clientY];
    if (this.grip === 'turn') return turned(this.from, right * TURN);
    const ray = this.sight.cast({ clientX: start.clientX + right, clientY: start.clientY + lower });
    // Above the horizon the finger points at no place, and the last one stays.
    if (ray.intersectPlane(this.plane, this.hit) && this.hit.distanceTo(ray.origin) < FARTHEST) met.copy(this.hit);
    return this.grip === 'height' ? { p: [x, y + met.y - foot.y, z], q } : { p: [x + met.x - foot.x, y, z + met.z - foot.z], q };
  }
}

/** The direction of the room that lies closest to where an arrow key points for somebody who looks through this camera. */
export function keyWay(camera: PerspectiveCamera, right: number, ahead: number): readonly [x: number, z: number] {
  const looks = camera.getWorldDirection(new Vector3());
  const [x, z] = [-looks.z * right + looks.x * ahead, looks.x * right + looks.z * ahead];
  return Math.abs(x) > Math.abs(z) ? [Math.sign(x), 0] : [0, Math.sign(z)];
}
