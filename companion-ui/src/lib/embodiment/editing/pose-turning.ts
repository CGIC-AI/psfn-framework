import { Plane, Quaternion, Vector3, type Ray } from 'three';

/** Seen flatter than this, as the cosine between the axis and the way she is looked at, a ring is pulled along instead of followed round. */
const FLAT = 0.3;

/** Turns something around an axis with a ray that took a ring at one point of it. Nothing jumps when it is taken. */
export class Turning {
  private readonly plane: Plane;
  private readonly hit = new Vector3();
  private readonly spoke = new Vector3();
  /** Along the ring where it was taken, for a ring that is seen from its edge. */
  private readonly along: Vector3 | null;
  private readonly start = new Vector3();
  private angle = 0;

  /** `axis` has the length 1. `taken` is the point of the ring. */
  constructor(ray: Ray, private readonly centre: Vector3, private readonly axis: Vector3, taken: Vector3) {
    const flat = Math.abs(ray.direction.dot(axis)) < FLAT;
    const out = taken.clone().sub(centre);
    this.along = flat ? axis.clone().cross(out).divideScalar(Math.max(out.lengthSq(), 1e-12)) : null;
    this.plane = new Plane().setFromNormalAndCoplanarPoint(flat ? ray.direction : axis, flat ? taken : centre);
    if (ray.intersectPlane(this.plane, this.hit)) this.start.copy(this.hit); else this.start.copy(taken);
    this.spoke.copy(this.start).sub(centre);
  }

  /** How far it is turned by now. Several times round is as good as once. */
  turned(ray: Ray, into: Quaternion): Quaternion {
    if (ray.intersectPlane(this.plane, this.hit)) {
      if (this.along) this.angle = this.hit.sub(this.start).dot(this.along);
      else {
        this.hit.sub(this.centre);
        this.angle = Math.atan2(this.spoke.clone().cross(this.hit).dot(this.axis), this.spoke.dot(this.hit));
      }
    }
    return into.setFromAxisAngle(this.axis, this.angle);
  }
}
