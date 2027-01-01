import { BufferAttribute, type BufferGeometry } from 'three';

/** What a shader has to know about the form of a mesh and cannot see in one pixel. Measured once, when she is dressed. */

type Triples = ArrayLike<number>;

/** Corners that share a place, or all that hangs together: the smallest index stands for everybody. */
function find(parent: Uint32Array, index: number): number {
  let top = index;
  while (parent[top] !== top) top = parent[top]!;
  for (let at = index; at !== top;) { const next = parent[at]!; parent[at] = top; at = next; }
  return top;
}

/** Seams of a texture split a place into several corners; here they are one again. */
function welded(position: Triples, count: number): Uint32Array {
  const first = new Map<string, number>();
  return Uint32Array.from({ length: count }, (_, index) => {
    const place = [0, 1, 2].map(axis => Math.round(position[index * 3 + axis]! * 1e5)).join();
    const known = first.get(place);
    if (known === undefined) first.set(place, index);
    return known ?? index;
  });
}

/**
 * How strongly the surface bends outwards at every corner, as one divided by the radius in metres; hollows
 * are 0. Light wanders around a nose and not around a cheek. Smoothed once, so that no triangle shows.
 */
export function curvature(position: Triples, normal: Triples, index: ArrayLike<number>): Float32Array {
  const count = position.length / 3;
  const same = welded(position, count);
  const edges: [number, number][] = [];
  for (let at = 0; at + 2 < index.length; at += 3) {
    const corners = [same[index[at]!]!, same[index[at + 1]!]!, same[index[at + 2]!]!] as const;
    edges.push([corners[0], corners[1]], [corners[1], corners[2]], [corners[2], corners[0]]);
  }
  let bend = new Float32Array(count);
  /** Every corner becomes the mean of itself, `own` times, and of what its neighbours have to say. */
  const spread = (told: (from: number, to: number) => number, own: number): void => {
    const sum = bend.map(old => old * own);
    const weight = new Float32Array(count).fill(own);
    for (const [one, other] of edges) {
      sum[one]! += told(other, one);
      sum[other]! += told(one, other);
      weight[one]! += 1;
      weight[other]! += 1;
    }
    bend = sum.map((total, corner) => total / Math.max(1, weight[corner]!));
  };
  spread((from, to) => {
    let [length, turn] = [0, 0];
    for (let axis = 0; axis < 3; axis += 1) {
      const way = position[to * 3 + axis]! - position[from * 3 + axis]!;
      length += way * way;
      turn += way * (normal[to * 3 + axis]! - normal[from * 3 + axis]!);
    }
    return length > 1e-12 ? turn / length : 0;
  }, 0);
  for (let round = 0; round < 2; round += 1) spread(from => bend[from]!, 2);
  return Float32Array.from(same, corner => Math.max(0, bend[corner]!));
}

/** Where each eye looks at rest: the mean direction of its front. One direction per piece of the mesh. */
export function eyeAxes(position: Triples, normal: Triples, index: ArrayLike<number>): Float32Array {
  const count = position.length / 3;
  const parent = welded(position, count);
  for (let at = 0; at + 2 < index.length; at += 3) {
    for (const other of [index[at + 1]!, index[at + 2]!]) parent[find(parent, other)] = find(parent, index[at]!);
  }
  const sums = new Map<number, [number, number, number]>();
  for (let corner = 0; corner < count; corner += 1) {
    const piece = find(parent, corner);
    const sum = sums.get(piece) ?? [0, 0, 0];
    for (const axis of [0, 1, 2] as const) sum[axis] += normal[corner * 3 + axis]!;
    sums.set(piece, sum);
  }
  const axes = new Float32Array(count * 3);
  for (let corner = 0; corner < count; corner += 1) {
    const sum = sums.get(find(parent, corner))!;
    const length = Math.hypot(...sum) || 1;
    axes.set(sum.map(value => value / length), corner * 3);
  }
  return axes;
}

/** The numbers of an attribute as they are meant: files store them as small whole numbers, often between others. */
function read(geometry: BufferGeometry, name: string): Float32Array | null {
  const attribute = geometry.getAttribute(name);
  if (!attribute) return null;
  return Float32Array.from({ length: attribute.count * 3 }, (_, at) => attribute.getComponent(Math.floor(at / 3), at % 3));
}

/** Adds what skin and eyes need. A mesh without normals stays as it is, and its light falls as on anything else. */
export function measureShape(geometry: BufferGeometry, role: string | undefined): void {
  const name = role === 'skin' ? 'bend' : role === 'eye' ? 'gaze' : null;
  if (!name || geometry.hasAttribute(name)) return;
  const [position, normal] = [read(geometry, 'position'), read(geometry, 'normal')];
  if (!position || !normal) return;
  const index = geometry.index?.array ?? Uint32Array.from({ length: position.length / 3 }, (_, corner) => corner);
  geometry.setAttribute(name, name === 'bend'
    ? new BufferAttribute(curvature(position, normal, index), 1) : new BufferAttribute(eyeAxes(position, normal, index), 3));
}
