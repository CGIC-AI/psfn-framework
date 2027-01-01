import { Vector3, type Ray } from 'three';
import { clamp } from '../ease.js';

/** How much closer and further away than at the start something can be pulled. */
const DEPTH = { nearest: 0.4, farthest: 2.5 } as const;

/**
 * Moves a place with a ray. It slides on a plane that faces the camera as it was at the beginning, so that nothing jumps
 * when the camera goes on, and it keeps the distance it had from the ray, so that nothing jumps when it is taken.
 */
export class Drag {
  private readonly normal: Vector3;
  private readonly offset = new Vector3();
  /** How far the plane is from where the person looks, in metres, and how far it was. */
  private distance: number;
  private readonly start: number;
  private readonly eye: Vector3;
  private readonly hit = new Vector3();

  /** `ahead` is where the camera looks. */
  constructor(ray: Ray, private readonly place: Vector3, ahead: Vector3) {
    this.normal = ahead.clone().normalize();
    this.eye = ray.origin.clone();
    this.start = this.distance = Math.max(1e-3, place.clone().sub(this.eye).dot(this.normal));
    if (this.meet(ray)) this.offset.copy(place).sub(this.hit);
  }

  /** Brings the plane closer (below 1) or moves it away (above 1). */
  deepen(factor: number): void { this.push(this.distance * (factor - 1)); }
  /** The same in metres, along the way the camera looked at the beginning: below 0 is closer. */
  push(by: number): void { this.distance = clamp(this.distance + by, this.start * DEPTH.nearest, this.start * DEPTH.farthest); }

  /** How far the place has moved since the beginning. */
  moved(ray: Ray, into: Vector3): Vector3 {
    this.meet(ray);
    return into.copy(this.hit).add(this.offset).sub(this.place);
  }

  /** False, and the last hit stays, when the ray never gets there. */
  private meet({ origin, direction }: Ray): boolean {
    const slope = direction.dot(this.normal);
    if (slope < 1e-3) return false;
    const way = (this.distance + this.eye.dot(this.normal) - origin.dot(this.normal)) / slope;
    if (!(way > 0)) return false;
    this.hit.copy(origin).addScaledVector(direction, way);
    return true;
  }
}
