import type { Place, SceneObject, Transform, Turn } from './scene.js';

/** Where she stands and how she is turned: 0 looks along +z, and a quarter turn along +x. Metres and radians. */
export interface Standing { readonly x: number; readonly z: number; readonly yaw: number }
/** The smaller turn from one way of looking to another. */
export const turnTo = (from: number, to: number): number => Math.atan2(Math.sin(to - from), Math.cos(to - from));

/** Turns a direction. */
export function rotate([x, y, z, w]: Turn, [a, b, c]: Place): Place {
  const [u, v, t] = [2 * (y * c - z * b), 2 * (z * a - x * c), 2 * (x * b - y * a)];
  return [a + w * u + y * t - z * v, b + w * v + z * u - x * t, c + w * t + x * v - y * u];
}
/** Where something is in the room that `inner` places within `outer`. */
export function within({ p, q }: Transform, inner: Transform): Transform {
  const [x, y, z] = rotate(q, inner.p);
  const [a, b, c, d] = q;
  const [e, f, g, h] = inner.q;
  return {
    p: [p[0] + x, p[1] + y, p[2] + z],
    q: [d * e + a * h + b * g - c * f, d * f - a * g + b * h + c * e, d * g + a * f - b * e + c * h, d * h - a * e - b * f - c * g],
  };
}
/** What leads back from there. */
export function inverse({ p, q: [x, y, z, w] }: Transform): Transform {
  const q: Turn = [-x, -y, -z, w];
  const [a, b, c] = rotate(q, p);
  return { p: [-a, -b, -c], q };
}
/** The way something looks on the floor, in radians: 0 is +z, and a quarter turn +x. */
export function headingOf(q: Turn): number {
  const [x, , z] = rotate(q, [0, 0, 1]);
  return Math.atan2(x, z);
}
/** How far something reaches from its middle along x, y and z of the room while it is turned like this. */
export function reachOf({ shape, size: [x, y, z] }: Pick<SceneObject, 'shape' | 'size'>, q: Turn): Place {
  const axes = [rotate(q, [1, 0, 0]), rotate(q, [0, 1, 0]), rotate(q, [0, 0, 1])] as const;
  const along = (axis: 0 | 1 | 2): number => {
    const [a, b, c] = axes.map(one => Math.abs(one[axis])) as [number, number, number];
    return b * y / 2 + (shape === 'cylinder' ? Math.hypot(a, c) * x / 2 : a * x / 2 + c * z / 2);
  };
  return [along(0), along(1), along(2)];
}
