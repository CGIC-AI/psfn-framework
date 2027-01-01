import { Box3, Matrix4, Quaternion, Ray, Vector3 } from 'three';
import { reachOf } from '../world/place.js';
import type { SceneObject, Transform } from '../world/scene.js';

/** A finger hits whatever is this close to it, in CSS pixels: half of the 44 that everything can be hit on. */
export const HIT = 22;

/** Something that can be picked, and where it is. */
export interface Solid { readonly object: SceneObject; readonly at: Transform }
interface Aim {
  readonly ray: Ray;
  /** How many metres a CSS pixel is at this place. */
  readonly pixel: (place: Vector3) => number;
  /** How far a place is from the finger on the screen, in CSS pixels. */
  readonly away: (place: Vector3) => number;
}

/** How far a ray goes until it meets a solid shape that is `more` thicker on every side; null when it misses or begins inside. */
export function meets({ object: { shape, size: [x, y, z] }, at: { p, q } }: Solid, ray: Ray, least = 0): number | null {
  const back = new Matrix4().compose(new Vector3(...p), new Quaternion(...q), new Vector3(1, 1, 1)).invert();
  const { origin, direction } = new Ray().copy(ray).applyMatrix4(back);
  const half = new Vector3(Math.max(x / 2, least), Math.max(y / 2, least), Math.max(z / 2, least));
  const box = new Box3(half.clone().negate(), half);
  if (box.containsPoint(origin)) return null;
  const hit = new Ray(origin, direction).intersectBox(box, new Vector3());
  if (!hit) return null;
  if (shape === 'box') return hit.distanceTo(origin);
  // The side of a cylinder, or one of its ends where the box around it was met inside of the circle.
  const inside = (at: Vector3): boolean => Math.hypot(at.x, at.z) <= half.x;
  if (Math.abs(Math.abs(hit.y) - half.y) < 1e-9 && inside(hit)) return hit.distanceTo(origin);
  const a = direction.x ** 2 + direction.z ** 2;
  const b = origin.x * direction.x + origin.z * direction.z;
  const root = b ** 2 - a * (origin.x ** 2 + origin.z ** 2 - half.x ** 2);
  const far = root < 0 || a === 0 ? -1 : (-b - Math.sqrt(root)) / a;
  return far > 0 && Math.abs(origin.y + direction.y * far) <= half.y ? far : null;
}

/**
 * What the finger means. What looks small can be hit beside its shape as well, and comes before the large thing behind it
 * or below it, unless that hides it.
 */
export function pickSolid(solids: readonly Solid[], { ray, pixel, away }: Aim): string | null {
  const first = (from: Ray, but?: Solid): { readonly solid: Solid; readonly far: number } | null => solids.reduce<ReturnType<typeof first>>((best, solid) => {
    const far = solid === but ? null : meets(solid, from);
    return far !== null && far < (best?.far ?? Infinity) ? { solid, far } : best;
  }, null);
  let small: { readonly id: string; readonly off: number } | null = null;
  let wide: { readonly id: string; readonly far: number } | null = null;
  for (const solid of solids) {
    const middle = new Vector3(...solid.at.p);
    const least = HIT * pixel(middle);
    if (Math.min(...solid.object.size) / 2 >= least) continue;
    const grown = meets(solid, ray, least);
    if (grown !== null && grown < (wide?.far ?? Infinity)) wide = { id: solid.object.id, far: grown };
    const off = away(middle);
    if (off > HIT || off >= (small?.off ?? Infinity)) continue;
    const towards = middle.clone().sub(ray.origin);
    const hides = first(new Ray(ray.origin, towards.clone().normalize()), solid);
    if (!hides || hides.far > towards.length() - Math.max(...reachOf(solid.object, solid.at.q))) small = { id: solid.object.id, off };
  }
  return small?.id ?? first(ray)?.solid.object.id ?? wide?.id ?? null;
}
