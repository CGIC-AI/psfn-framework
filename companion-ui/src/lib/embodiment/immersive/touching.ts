import { Vector3, type Ray } from 'three';
import type { Touchable } from './host.js';

/** What a way over her counts as on a screen, in pixels for a metre. A hand that only trembles shall not stroke her. */
const PIXELS = 600;
/** Apart from every finger that a browser counts itself. */
let pointers = 1_000_000;

/**
 * A controller that lies on her, told to the page as a finger: whoever hears it, hears where it goes down, how far it
 * goes, and that it is lifted or lost.
 */
export class Touching {
  private readonly pointerId = pointers += 1;
  private readonly start: Vector3;
  /** How far away she is. */
  private readonly distance: number;
  private over = false;

  /** Null when the ray passes her, or she does not feel it. */
  static on(touchable: Touchable, ray: Ray, her: Vector3): Touching | null {
    const region = touchable.region(ray);
    if (!region) return null;
    const touching = new Touching(touchable, ray, Math.hypot(her.x - ray.origin.x, her.z - ray.origin.z));
    if (!touchable.begin(region, touching.event('pointerdown', 0, 0))) return null;
    touchable.feel(ray);
    return touching;
  }

  private constructor(private readonly touchable: Touchable, ray: Ray, distance: number) {
    this.distance = distance;
    this.start = ray.at(distance, new Vector3());
  }

  follow(ray: Ray): void {
    this.touchable.feel(ray);
    this.tell('pointermove', ray);
  }

  /** `meant`: lifted. Otherwise it was lost. */
  end(ray: Ray, meant: boolean): void {
    if (this.over) return;
    this.over = true;
    this.touchable.feel(null);
    this.tell(meant ? 'pointerup' : 'pointercancel', ray);
  }

  private tell(type: string, ray: Ray): void {
    const way = ray.at(this.distance, new Vector3()).sub(this.start);
    window.dispatchEvent(this.event(type, Math.hypot(way.x, way.z) * PIXELS, -way.y * PIXELS));
  }

  private event(type: string, x: number, y: number): PointerEvent {
    return new PointerEvent(type, {
      pointerId: this.pointerId, pointerType: 'touch', isPrimary: true, button: type === 'pointermove' ? -1 : 0,
      buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1, clientX: innerWidth / 2 + x, clientY: innerHeight / 2 + y,
    });
  }
}
