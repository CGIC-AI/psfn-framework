/** Small vector and quaternion helpers. Vectors are [x, y, z], quaternions [x, y, z, w], lengths in metres, angles in radians. */
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a, by) => [a[0] * by, a[1] * by, a[2] * by];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = a => Math.sqrt(dot(a, a));
export const normalize = (a) => { const size = length(a); return size < 1e-12 ? [0, 1, 0] : scale(a, 1 / size); };
export const lerp = (a, b, share) => a + (b - a) * share;
export const mix = (a, b, share) => [lerp(a[0], b[0], share), lerp(a[1], b[1], share), lerp(a[2], b[2], share)];
export const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, value));
/** 0 below `low`, 1 above `high`, and soft at both ends. */
export const smoothstep = (low, high, value) => { const at = clamp((value - low) / (high - low)); return at * at * (3 - 2 * at); };
export const bell = (value, width) => Math.exp(-((value / width) ** 2));
/** The mirror image of a point, for the other side of her. */
export const across = ([x, y, z], side) => [x * side, y, z];

export const multiply = ([ax, ay, az, aw], [bx, by, bz, bw]) => [
  aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx,
  aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz,
];
export const inverse = ([x, y, z, w]) => [-x, -y, -z, w];
export const rotate = (q, v) => {
  const way = [q[0], q[1], q[2]];
  const twice = scale(cross(way, v), 2);
  return add(add(v, scale(twice, q[3])), cross(way, twice));
};
export const aroundAxis = (axis, angle) => [...scale(axis, Math.sin(angle / 2)), Math.cos(angle / 2)];
/** Turns around y first, then x, then z, each in degrees: to her left, down, towards her right shoulder. */
export const turned = (x, y = 0, z = 0) => {
  const [a, b, c] = [x, y, z].map(angle => angle * Math.PI / 180);
  return multiply(aroundAxis([0, 1, 0], b), multiply(aroundAxis([1, 0, 0], a), aroundAxis([0, 0, 1], c)));
};
/** The rotation whose x, y and z axes are these three, which stand at right angles. */
export function fromAxes(x, y, z) {
  const trace = x[0] + y[1] + z[2];
  if (trace > 0) { const s = Math.sqrt(trace + 1) * 2; return [(y[2] - z[1]) / s, (z[0] - x[2]) / s, (x[1] - y[0]) / s, s / 4]; }
  if (x[0] > y[1] && x[0] > z[2]) { const s = Math.sqrt(1 + x[0] - y[1] - z[2]) * 2; return [s / 4, (y[0] + x[1]) / s, (z[0] + x[2]) / s, (y[2] - z[1]) / s]; }
  if (y[1] > z[2]) { const s = Math.sqrt(1 + y[1] - x[0] - z[2]) * 2; return [(y[0] + x[1]) / s, s / 4, (z[1] + y[2]) / s, (z[0] - x[2]) / s]; }
  const s = Math.sqrt(1 + z[2] - x[0] - y[1]) * 2;
  return [(z[0] + x[2]) / s, (z[1] + y[2]) / s, s / 4, (x[1] - y[0]) / s];
}

/** A smooth way through points; `at` runs from 0 to 1. */
export function curve(points, at) {
  const place = clamp(at) * (points.length - 1);
  const from = Math.min(points.length - 2, Math.floor(place));
  const t = place - from;
  const [a, b, c, d] = [points[Math.max(0, from - 1)], points[from], points[from + 1], points[Math.min(points.length - 1, from + 2)]];
  return b.map((value, axis) => 0.5 * (2 * value + (c[axis] - a[axis]) * t
    + (2 * a[axis] - 5 * value + 4 * c[axis] - d[axis]) * t * t + (3 * value - a[axis] - 3 * c[axis] + d[axis]) * t * t * t));
}

/** A colour as artists write it, `#rrggbb`, as the linear light that glTF wants. */
export const colour = (hex) => [1, 3, 5].map((at) => {
  const value = parseInt(hex.slice(at, at + 2), 16) / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});
