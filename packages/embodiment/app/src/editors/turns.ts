import { inverse, within, type Transform } from '@cgic/psfn-embodiment/worlds';

/** The little geometry that number fields need. People write degrees and files have unit quaternions. */
type Three = Transform['p'];
type Four = Transform['q'];

const DEGREE = Math.PI / 180;

/** The turn `b` and then `a`. */
export function joined([a, b, c, d]: Four, [e, f, g, h]: Four): Four {
  return [d * e + a * h + b * g - c * f, d * f - a * g + b * h + c * e, d * g + a * f - b * e + c * h, d * h - a * e - b * f - c * g];
}
const back = ([x, y, z, w]: Four): Four => [-x, -y, -z, w];
export function turnedPlace(q: Four, [x, y, z]: Three): Three {
  const [a, b, c] = joined(joined(q, [x, y, z, 0]), back(q));
  return [a, b, c];
}

/** How `outer` sees something that is at `at` in the room. */
export const seenFrom = (outer: Transform, at: Transform): Transform => within(inverse(outer), at);

/** Leaning about x, turning about y and rolling about z, in degrees. She is turned first, then leaned, then rolled. */
export function degreesOf([x, y, z, w]: Four): Three {
  const lean = Math.asin(Math.max(-1, Math.min(1, 2 * (w * x - y * z))));
  // Looking straight up or down, turning and rolling are the same. All of it counts as turning.
  const upright = Math.abs(Math.sin(lean)) < 0.99999;
  const turn = upright ? Math.atan2(2 * (x * z + w * y), 1 - 2 * (x * x + y * y)) : Math.atan2(-2 * (x * z - w * y), 1 - 2 * (y * y + z * z));
  const roll = upright ? Math.atan2(2 * (x * y + w * z), 1 - 2 * (x * x + z * z)) : 0;
  return [lean / DEGREE, turn / DEGREE, roll / DEGREE];
}

export function turnOf([lean, turn, roll]: Three): Four {
  const half = (degrees: number): readonly [number, number] => [Math.sin(degrees * DEGREE / 2), Math.cos(degrees * DEGREE / 2)];
  const [[a, d], [b, e], [c, f]] = [half(lean), half(turn), half(roll)];
  return joined([0, b, 0, e], joined([a, 0, 0, d], [0, 0, c, f]));
}

/** A quaternion and its opposite are the same turn. */
export const sameTurn = (a: Four, b: Four): boolean => Math.abs(a.reduce((sum, one, axis) => sum + one * b[axis]!, 0)) > 1 - 1e-9;
