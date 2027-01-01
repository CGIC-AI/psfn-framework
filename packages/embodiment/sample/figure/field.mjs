/**
 * Soft shapes as distance fields: functions of a place that are negative inside. They melt into each other without a
 * seam, and `skinOf` then lays an even mesh over the result.
 */
import { add, normalize, scale } from './math.mjs';

export const ball = ([cx, cy, cz], [rx, ry = rx, rz = rx]) => (x, y, z) => {
  const [a, b, c] = [(x - cx) / rx, (y - cy) / ry, (z - cz) / rz];
  const far = Math.sqrt(a * a + b * b + c * c);
  const slope = Math.sqrt((a / rx) ** 2 + (b / ry) ** 2 + (c / rz) ** 2);
  return slope < 1e-9 ? -Math.min(rx, ry, rz) : far * (far - 1) / slope;
};
/** A limb from `a` to `b` that is `ra` thick at one end and `rb` at the other. `flat` makes it that many times wider than deep. */
export const limb = (a, b, ra, rb = ra, flat = 1) => {
  const way = [(b[0] - a[0]) / flat, b[1] - a[1], b[2] - a[2]];
  const size = way[0] ** 2 + way[1] ** 2 + way[2] ** 2;
  return (x, y, z) => {
    const [px, py, pz] = [(x - a[0]) / flat, y - a[1], z - a[2]];
    const at = Math.min(1, Math.max(0, (px * way[0] + py * way[1] + pz * way[2]) / size));
    return Math.sqrt((px - way[0] * at) ** 2 + (py - way[1] * at) ** 2 + (pz - way[2] * at) ** 2) - ra - (rb - ra) * at;
  };
};
/** A block with round edges. */
export const block = ([cx, cy, cz], [hx, hy, hz], round) => (x, y, z) => {
  const [a, b, c] = [Math.abs(x - cx) - hx + round, Math.abs(y - cy) - hy + round, Math.abs(z - cz) - hz + round];
  return Math.sqrt(Math.max(a, 0) ** 2 + Math.max(b, 0) ** 2 + Math.max(c, 0) ** 2) + Math.min(Math.max(a, b, c), 0) - round;
};
/** The smaller of two distances, with a fillet that is about `soft` metres wide. */
export const melt = (a, b, soft) => {
  const near = Math.max(soft - Math.abs(a - b), 0) / soft;
  return Math.min(a, b) - near * near * near * soft / 6;
};
export const union = (soft, ...shapes) => (x, y, z) => {
  let value = shapes[0](x, y, z);
  for (let at = 1; at < shapes.length; at += 1) value = melt(value, shapes[at](x, y, z), soft);
  return value;
};
export const without = (shape, hole, soft) => (x, y, z) => -melt(-shape(x, y, z), hole(x, y, z), soft);
/** The same shape on both sides of her. */
export const both = shape => (x, y, z) => shape(Math.abs(x), y, z);

const STEP = 0.0004;
export function slopeOf(field, [x, y, z]) {
  return normalize([
    field(x + STEP, y, z) - field(x - STEP, y, z), field(x, y + STEP, z) - field(x, y - STEP, z), field(x, y, z + STEP) - field(x, y, z - STEP),
  ]);
}

/** Lays a mesh of squares about `cell` metres wide over the zero surface inside `from` to `to` (surface nets). */
export function skinOf(field, from, to, cell) {
  const counts = [0, 1, 2].map(axis => Math.ceil((to[axis] - from[axis]) / cell) + 1);
  const [nx, ny, nz] = counts;
  const strides = [1, nx, nx * ny];
  const values = new Float64Array(nx * ny * nz);
  for (let k = 0, at = 0; k < nz; k += 1) for (let j = 0; j < ny; j += 1) for (let i = 0; i < nx; i += 1, at += 1) {
    values[at] = field(from[0] + i * cell, from[1] + j * cell, from[2] + k * cell);
  }
  const numbers = new Int32Array(values.length).fill(-1);
  const positions = [];
  for (let k = 0; k < nz - 1; k += 1) for (let j = 0; j < ny - 1; j += 1) for (let i = 0; i < nx - 1; i += 1) {
    const at = i + j * nx + k * nx * ny;
    const sum = [0, 0, 0];
    let crossed = 0;
    for (let axis = 0; axis < 3; axis += 1) for (let side = 0; side < 4; side += 1) {
      const [u, v] = [(axis + 1) % 3, (axis + 2) % 3];
      const corner = at + (side & 1) * strides[u] + (side >> 1) * strides[v];
      const [a, b] = [values[corner], values[corner + strides[axis]]];
      if (a < 0 === b < 0) continue;
      sum[axis] += a / (a - b);
      sum[u] += side & 1;
      sum[v] += side >> 1;
      crossed += 1;
    }
    if (crossed === 0) continue;
    numbers[at] = positions.length;
    let place = [0, 1, 2].map(axis => from[axis] + ([i, j, k][axis] + sum[axis] / crossed) * cell);
    // The middle of the crossings lies a little inside a round shape.
    for (let turn = 0; turn < 3; turn += 1) {
      const off = field(...place);
      place = add(place, scale(slopeOf(field, place), -Math.max(-cell / 2, Math.min(cell / 2, off))));
    }
    positions.push(place);
  }
  const indices = [];
  for (let k = 1; k < nz - 1; k += 1) for (let j = 1; j < ny - 1; j += 1) for (let i = 1; i < nx - 1; i += 1) {
    const at = i + j * nx + k * nx * ny;
    for (let axis = 0; axis < 3; axis += 1) {
      const inside = values[at] < 0;
      if (inside === values[at + strides[axis]] < 0) continue;
      const [u, v] = [strides[(axis + 1) % 3], strides[(axis + 2) % 3]];
      const ring = [numbers[at - u - v], numbers[at - v], numbers[at], numbers[at - u]];
      const [a, b, c, d] = inside ? ring : ring.reverse();
      indices.push(a, b, c, a, c, d);
    }
  }
  return { positions, normals: positions.map(place => slopeOf(field, place)), indices };
}
