/** Pieces of her surface: points with normals, colours, places on a texture, shares of bones, and triangles between them. */
import { cross, normalize, sub } from './math.mjs';

/** Gives every point what `of` says about its place and its normal. */
export const dress = (part, of) => ({ ...part, ...Object.fromEntries(Object.entries(of).map(([name, tell]) => [name, part.positions.map((place, at) => tell(place, part.normals[at]))])) });

const SWAPPED = { left: 'right', right: 'left' };
const otherSide = bone => bone.replace(/^(?:left|right)/u, side => SWAPPED[side]);
/** The same piece on her other side. */
export const mirrored = part => ({
  ...part,
  positions: part.positions.map(([x, y, z]) => [-x, y, z]), normals: part.normals.map(([x, y, z]) => [-x, y, z]),
  weights: part.weights.map(list => list.map(([bone, share]) => [otherSide(bone), share])),
  indices: part.indices.map((_, at) => part.indices[at - at % 3 + [0, 2, 1][at % 3]]),
});

/** Puts pieces with the same fields into one. */
export function joined(...parts) {
  const all = { indices: [] };
  let first = 0;
  for (const part of parts) {
    for (const [name, values] of Object.entries(part)) if (name !== 'indices') all[name] = [...all[name] ?? [], ...values];
    for (const index of part.indices) all.indices.push(index + first);
    first += part.positions.length;
  }
  return all;
}

/** Normals from the triangles; larger ones count for more. */
export function normalsOf(positions, indices) {
  const sums = new Float64Array(positions.length * 3);
  for (let at = 0; at < indices.length; at += 3) {
    const [a, b, c] = [indices[at], indices[at + 1], indices[at + 2]];
    const out = cross(sub(positions[b], positions[a]), sub(positions[c], positions[a]));
    for (const corner of [a, b, c]) for (let axis = 0; axis < 3; axis += 1) sums[corner * 3 + axis] += out[axis];
  }
  return positions.map((_, at) => normalize([sums[at * 3], sums[at * 3 + 1], sums[at * 3 + 2]]));
}

/**
 * A grid of `rows` times `around` points: `place(row, step)` with both from 0 to 1. `closed` joins the last column to the
 * first one. The front side is the one from which rows go up while steps go to the right.
 */
export function grid(rows, around, closed, place) {
  const steps = closed ? around : around - 1;
  const positions = [];
  const spots = [];
  for (let row = 0; row < rows; row += 1) for (let step = 0; step < around; step += 1) {
    spots.push([row / (rows - 1), step / steps]);
    positions.push(place(row / (rows - 1), step / steps));
  }
  const indices = [];
  for (let row = 0; row < rows - 1; row += 1) for (let step = 0; step < steps; step += 1) {
    const [a, b] = [row * around + step, row * around + (step + 1) % around];
    indices.push(a, b, b + around, a, b + around, a + around);
  }
  return { positions, normals: normalsOf(positions, indices), indices, spots };
}
