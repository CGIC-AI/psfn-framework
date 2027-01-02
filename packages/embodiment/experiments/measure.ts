/** What all experiments measure alike. Nothing here knows which solver a place comes from. */

export interface Spread { readonly p50: number; readonly p95: number; readonly most: number }

const ROUND = 1e5;
export const round = (value: number): number => Math.round(value * ROUND) / ROUND;

export function spread(values: readonly number[]): Spread {
  const sorted = [...values].sort((one, other) => one - other);
  const at = (share: number): number => round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0);
  return { p50: at(0.5), p95: at(0.95), most: round(sorted.at(-1) ?? 0) };
}

/** Numbers that only depend on the seed. */
export function chance(seed: number): () => number {
  let state = seed % 2147483647 || 1;
  return () => (state = (state * 16807) % 2147483647) / 2147483647;
}

/** How far a place lies inside of a rod that has a radius of its own at each end, in metres; less than nothing outside. Eight numbers are a rod. */
export function depthIn(rods: ArrayLike<number>, first: number, count: number, x: number, y: number, z: number): number {
  let deepest = -Infinity;
  for (let rod = first; rod < first + count; rod += 1) {
    const at = rod * 8;
    const [ax, ay, az, ar, bx, by, bz, br] = [rods[at]!, rods[at + 1]!, rods[at + 2]!, rods[at + 3]!, rods[at + 4]!, rods[at + 5]!, rods[at + 6]!, rods[at + 7]!];
    const [wx, wy, wz] = [bx - ax, by - ay, bz - az];
    const share = Math.min(1, Math.max(0, ((x - ax) * wx + (y - ay) * wy + (z - az) * wz) / (wx * wx + wy * wy + wz * wz || 1)));
    const far = Math.hypot(x - ax - wx * share, y - ay - wy * share, z - az - wz * share);
    deepest = Math.max(deepest, ar + (br - ar) * share - far);
  }
  return deepest;
}

/** How deep a place is in a box that is not turned, in metres. */
export function depthInSeat(seat: readonly number[] | null, x: number, y: number, z: number): number {
  if (!seat) return 0;
  return Math.max(0, Math.min(seat[7]! - Math.abs(x - seat[0]!), seat[8]! - Math.abs(y - seat[1]!), seat[9]! - Math.abs(z - seat[2]!)));
}

/** The largest distance that any of the places has between two moments, in metres. */
export function farthest(one: ArrayLike<number>, other: ArrayLike<number>, only?: readonly number[]): number {
  let most = 0;
  const count = only ? only.length : one.length / 3;
  for (let index = 0; index < count; index += 1) {
    const at = (only ? only[index]! : index) * 3;
    most = Math.max(most, Math.hypot(one[at]! - other[at]!, one[at + 1]! - other[at + 1]!, one[at + 2]! - other[at + 2]!));
  }
  return most;
}

/** Every side of every triangle once. */
export function edgesOf(index: ArrayLike<number>): readonly (readonly [number, number])[] {
  const edges = new Map<string, [number, number]>();
  for (let at = 0; at < index.length; at += 3) for (let side = 0; side < 3; side += 1) {
    const [one, other] = [index[at + side]!, index[at + (side + 1) % 3]!];
    const edge: [number, number] = one < other ? [one, other] : [other, one];
    edges.set(edge.join(' '), edge);
  }
  return [...edges.values()];
}

/** The directions in which a surface looks, one for every corner. */
export function normalsOf(places: Float32Array, index: ArrayLike<number>, into: Float32Array): void {
  into.fill(0);
  for (let at = 0; at < index.length; at += 3) {
    const [a, b, c] = [index[at]! * 3, index[at + 1]! * 3, index[at + 2]! * 3];
    const [ux, uy, uz] = [places[b]! - places[a]!, places[b + 1]! - places[a + 1]!, places[b + 2]! - places[a + 2]!];
    const [vx, vy, vz] = [places[c]! - places[a]!, places[c + 1]! - places[a + 1]!, places[c + 2]! - places[a + 2]!];
    const [nx, ny, nz] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    for (const corner of [a, b, c]) { into[corner]! += nx; into[corner + 1]! += ny; into[corner + 2]! += nz; }
  }
  for (let at = 0; at < into.length; at += 3) {
    const long = Math.hypot(into[at]!, into[at + 1]!, into[at + 2]!) || 1;
    into[at]! /= long; into[at + 1]! /= long; into[at + 2]! /= long;
  }
}

/** Times what runs in it, in milliseconds. */
export class Watch {
  readonly times: number[] = [];
  run<Value>(work: () => Value): Value {
    const start = performance.now();
    const value = work();
    this.times.push(performance.now() - start);
    return value;
  }
}

/** One thing that a result has to keep to, decided before anything was measured. */
export type Gates = Readonly<Record<string, number>>;
/** The gates that a result breaks. */
export const broken = (gates: Gates, result: Readonly<Record<string, number>>): string[] =>
  Object.entries(gates).flatMap(([name, most]) => (result[name]! <= most ? [] : [name]));
/** How far over its gates a result is in all: 0 for one that keeps them. */
export const excess = (gates: Gates, result: Readonly<Record<string, number>>): number =>
  Object.entries(gates).reduce((sum, [name, most]) => sum + Math.max(0, (Number.isFinite(result[name]) ? result[name]! : 1e6) / most - 1), 0);
