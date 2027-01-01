/**
 * Takes points out of a fine mesh until few enough triangles are left. Every point that stays is one of the old ones, with
 * everything that belongs to it, so places, normals, colours, shares of bones and expressions remain true to the surface.
 */
import { cross, dot, normalize, sub } from './math.mjs';

/** What the fields of a point count for beside its place, in metres for a difference of 1. */
const WORTH = { normals: 0.005, colors: 0.008, uvs: 0.8, carried: 0.4 };
/** How much harder an open edge holds than a surface. */
const EDGE = 12;
/** What a point that an expression moves by a centimetre is worth, compared with one that stays. */
const MOVED = 30;
/** A triangle may turn by about as much as this cosine says when a point goes, and must not lie against the normals of its points. */
const TURN = 0.35;
/** Triangles thinner than this, as height over length, are not made. */
const THIN = 0.06;

/** The least of many, as a heap of [cost, from, to, stamp of from, stamp of to]. */
class Least {
  #all = [];
  static before(a, b) { return a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2]; }
  add(one) {
    const all = this.#all;
    let at = all.push(one) - 1;
    for (let above = (at - 1) >> 1; at > 0 && Least.before(one, all[above]); above = (at - 1) >> 1) { all[at] = all[above]; at = above; }
    all[at] = one;
  }
  take() {
    const all = this.#all;
    const [first, last] = [all[0], all.pop()];
    if (all.length === 0) return first;
    let at = 0;
    for (let below = 1; below < all.length; below = at * 2 + 1) {
      if (below + 1 < all.length && Least.before(all[below + 1], all[below])) below += 1;
      if (!Least.before(all[below], last)) break;
      all[at] = all[below];
      at = below;
    }
    all[at] = last;
    return first;
  }
}

/** Each point as one row of numbers: its place, and its other fields by what they are worth. `placeOf` says where a bone stands. */
function rowsOf({ positions, normals, colors, uvs, weights }, placeOf) {
  return positions.map((place, at) => [
    ...place, ...normals[at].map(value => value * WORTH.normals),
    ...(colors ? colors[at].map(value => value * WORTH.colors) : []), ...(uvs ? uvs[at].map(value => value * WORTH.uvs) : []),
    // Where its bones stand on average says well enough what moves it.
    ...[0, 1, 2].map(axis => (weights ? weights[at].reduce((sum, [bone, share]) => sum + share * placeOf(bone)[axis], 0) : 0) * WORTH.carried),
  ]);
}

/** Squared distances from planes, added up: a matrix, a vector and a number, one after the other. */
function addPlane(into, from, a, b, c, by) {
  const size = a.length;
  const along = b.map((value, axis) => value - a[axis]);
  const long = Math.sqrt(along.reduce((sum, value) => sum + value * value, 0)) || 1;
  const one = along.map(value => value / long);
  const beside = c.map((value, axis) => value - a[axis]);
  const share = beside.reduce((sum, value, axis) => sum + value * one[axis], 0);
  const rest = beside.map((value, axis) => value - share * one[axis]);
  const wide = Math.sqrt(rest.reduce((sum, value) => sum + value * value, 0)) || 1;
  const two = rest.map(value => value / wide);
  const [p, q] = [one, two].map(way => way.reduce((sum, value, axis) => sum + value * a[axis], 0));
  let at = from;
  for (let row = 0; row < size; row += 1) for (let column = row; column < size; column += 1, at += 1) {
    into[at] += by * ((row === column ? 1 : 0) - one[row] * one[column] - two[row] * two[column]);
  }
  for (let row = 0; row < size; row += 1, at += 1) into[at] += by * (p * one[row] + q * two[row] - a[row]);
  into[at] += by * (a.reduce((sum, value) => sum + value * value, 0) - p * p - q * q);
}
function costOf(sums, one, other, stride, row) {
  const size = row.length;
  let [at, cost] = [0, 0];
  const value = offset => sums[one * stride + offset] + sums[other * stride + offset];
  for (let i = 0; i < size; i += 1) for (let j = i; j < size; j += 1, at += 1) cost += (i === j ? 1 : 2) * value(at) * row[i] * row[j];
  for (let i = 0; i < size; i += 1, at += 1) cost += 2 * value(at) * row[i];
  // Sines differ in the last digit between versions of Node.js. That must not decide which of two equals goes first.
  return Math.max(0, Math.fround(cost + value(at)));
}

/**
 * The same piece with at most `most` triangles, or as few as its shape allows. `hold` keeps open edges as they are, for
 * pieces that meet others there.
 */
export function reduced(part, most, { hold = false, placeOf }) {
  const { positions, normals } = part;
  const rows = rowsOf(part, placeOf);
  const size = rows[0].length;
  const stride = size * (size + 1) / 2 + size + 1;
  const sums = new Float64Array(positions.length * stride);
  const corners = Int32Array.from(part.indices);
  const around = positions.map(() => new Set());
  const gone = new Uint8Array(corners.length / 3);
  const moves = Object.keys(part).filter(name => name.startsWith('move '));
  const worth = positions.map((_, at) => 1 + MOVED * moves.reduce((far, name) => Math.max(far, Math.hypot(...part[name][at])), 0) / 0.01);
  const edges = new Map();
  for (let triangle = 0; triangle < gone.length; triangle += 1) {
    const three = corners.subarray(triangle * 3, triangle * 3 + 3);
    const [a, b, c] = [...three].map(corner => positions[corner]);
    const way = cross(sub(b, a), sub(c, a));
    const area = Math.sqrt(dot(way, way)) / 2;
    for (const corner of three) {
      around[corner].add(triangle);
      addPlane(sums, corner * stride, rows[three[0]], rows[three[1]], rows[three[2]], area * worth[corner]);
    }
    for (const [from, to] of [[0, 1], [1, 2], [2, 0]]) {
      const key = Math.min(three[from], three[to]) * positions.length + Math.max(three[from], three[to]);
      edges.set(key, edges.has(key) ? null : { from: three[from], to: three[to], way });
    }
  }
  const open = new Uint8Array(positions.length);
  for (const edge of edges.values()) {
    if (!edge) continue;
    const { from, to, way } = edge;
    open[from] = open[to] = 1;
    // A wall that stands on the edge keeps it where it is.
    const along = sub(positions[to], positions[from]);
    const long = dot(along, along);
    const top = normalize(way).map((value, axis) => value * Math.sqrt(long) + positions[from][axis]);
    for (const corner of [from, to]) addPlane(sums, corner * stride, rows[from], rows[to], [...top, ...rows[from].slice(3)], long * EDGE);
  }

  const neighbours = at => new Set([...around[at]].flatMap(triangle => [...corners.subarray(triangle * 3, triangle * 3 + 3)]).filter(other => other !== at));
  const stamps = new Uint32Array(positions.length);
  const queue = new Least();
  const offer = (from, to) => { if (!(open[from] && (hold || !open[to]))) queue.add([costOf(sums, from, to, stride, rows[to]), from, to, stamps[from], stamps[to]]); };
  const fits = (from, to) => {
    const shared = [...around[from]].filter(triangle => around[to].has(triangle));
    if (open[from] && shared.length !== 1) return false;
    // Two surfaces that touch in more than this edge would grow together.
    const beside = neighbours(to);
    if ([...neighbours(from)].filter(other => beside.has(other)).length !== shared.length) return false;
    return [...around[from]].every((triangle) => {
      if (around[to].has(triangle)) return true;
      const three = [...corners.subarray(triangle * 3, triangle * 3 + 3)];
      const after = three.map(corner => (corner === from ? to : corner));
      const [was, is] = [three, after].map(([a, b, c]) => cross(sub(positions[b], positions[a]), sub(positions[c], positions[a])));
      const area = Math.sqrt(dot(is, is));
      const longest = Math.max(...[0, 1, 2].map((corner) => { const side = sub(positions[after[corner]], positions[after[(corner + 1) % 3]]); return dot(side, side); }));
      if (area < THIN * longest || dot(was, is) < TURN * Math.sqrt(dot(was, was)) * area) return false;
      return after.every(corner => dot(normals[corner], is) > 0.1 * area);
    });
  };
  for (let at = 0; at < positions.length; at += 1) for (const other of neighbours(at)) offer(at, other);

  let left = gone.length;
  for (let next = queue.take(); left > most && next; next = queue.take()) {
    const [, from, to, one, other] = next;
    if (stamps[from] !== one || stamps[to] !== other || around[from].size === 0 || !fits(from, to)) continue;
    for (const triangle of around[from]) {
      const three = corners.subarray(triangle * 3, triangle * 3 + 3);
      if (around[to].has(triangle)) {
        gone[triangle] = 1;
        left -= 1;
        for (const corner of three) if (corner !== from) around[corner].delete(triangle);
      } else { three[three.indexOf(from)] = to; around[to].add(triangle); }
    }
    around[from] = new Set();
    for (let offset = 0; offset < stride; offset += 1) sums[to * stride + offset] += sums[from * stride + offset];
    stamps[to] += 1;
    for (const beside of neighbours(to)) { offer(to, beside); offer(beside, to); }
  }
  return upright(kept(part, [...corners].filter((_, at) => !gone[Math.floor(at / 3)])));
}

/** In a narrow gap, as between two fingers, a normal can point into the surface. There the triangles around the point say where out is. */
function upright(part) {
  const ways = part.positions.map(() => []);
  for (let at = 0; at < part.indices.length; at += 3) {
    const three = part.indices.slice(at, at + 3);
    const [a, b, c] = three.map(corner => part.positions[corner]);
    for (const corner of three) ways[corner].push(normalize(cross(sub(b, a), sub(c, a))));
  }
  const normals = part.normals.map((normal, at) => (ways[at].every(way => dot(way, normal) > 0) ? normal : normalize(ways[at].reduce((sum, way) => sum.map((value, axis) => value + way[axis]), [0, 0, 0]))));
  return { ...part, normals };
}

/** Only the points that these triangles use. Each triangle begins with its first point, whichever of two alike ones has stayed. */
function kept(part, indices) {
  const numbers = new Map([...new Set(indices)].sort((a, b) => a - b).map((corner, at) => [corner, at]));
  const pick = values => [...numbers.keys()].map(corner => values[corner]);
  return { ...Object.fromEntries(Object.entries(part).map(([name, values]) => [name, name === 'indices' ? null : pick(values)])), indices: turned(indices.map(corner => numbers.get(corner))) };
}

function turned(indices) {
  return Array.from({ length: indices.length / 3 }, (_, triangle) => {
    const three = indices.slice(triangle * 3, triangle * 3 + 3);
    const first = three.indexOf(Math.min(...three));
    return [...three.slice(first), ...three.slice(0, first)];
  }).flat();
}
