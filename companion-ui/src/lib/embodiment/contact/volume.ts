/** Points all over a surface, as it stands at rest. Every point knows the four bones that carry it. */
export interface Spots {
  readonly count: number;
  readonly positions: Float32Array<ArrayBuffer>;
  readonly normals: Float32Array<ArrayBuffer>;
  /** Numbers in the list of bones of whoever made the points. */
  readonly bones: Uint16Array<ArrayBuffer>;
  readonly shares: Float32Array<ArrayBuffer>;
}

/** What lies at one place of a volume. The same object is filled again and again, because a stage asks hundreds of times for each picture. */
export interface Reading {
  /** Metres to the surface, negative inside; infinite where the volume ends. */
  distance: number;
  /** The way out, not yet of unit length. */
  x: number; y: number; z: number;
  /** The point of the surface that is nearest. */
  spot: number;
}

const UNKNOWN = 0xffffffff;

/**
 * How far every place around one part of a resting body is from its surface, on a grid. Costs nothing to ask,
 * and unlike a list of points it also knows the way out from deep inside.
 */
export class Volume {
  private readonly size: readonly [number, number, number];
  private readonly low: readonly [number, number, number];
  private readonly far: Float32Array;
  private readonly nearest: Uint32Array;

  /** `members` are the points that make up this part and its surroundings, `cell` is the width of the grid in metres. */
  constructor(private readonly spots: Spots, members: readonly number[], own: (spot: number) => boolean, private readonly cell: number) {
    const low = [Infinity, Infinity, Infinity];
    const high = [-Infinity, -Infinity, -Infinity];
    for (const spot of members) {
      if (!own(spot)) continue;
      for (let axis = 0; axis < 3; axis += 1) {
        const value = spots.positions[spot * 3 + axis]!;
        low[axis] = Math.min(low[axis]!, value);
        high[axis] = Math.max(high[axis]!, value);
      }
    }
    const margin = cell * 4;
    this.low = low.map(value => value - margin) as [number, number, number];
    this.size = high.map((value, axis) => Math.max(2, Math.ceil((value + margin - this.low[axis]!) / cell) + 1)) as [number, number, number];
    const nodes = this.size[0] * this.size[1] * this.size[2];
    this.far = new Float32Array(nodes).fill(Infinity);
    this.nearest = new Uint32Array(nodes).fill(UNKNOWN);
    this.nearSurface(members);
    this.fill();
  }

  /** Close to the surface several points agree on it, so that it is round and not made of facets. */
  private nearSurface(members: readonly number[]): void {
    const { spots: { positions, normals }, cell, far, nearest } = this;
    const reach = cell * 3;
    const visit = (each: (node: number, spot: number, squared: number, above: number) => void): void => {
      for (const spot of members) {
        const [x, y, z] = [positions[spot * 3]!, positions[spot * 3 + 1]!, positions[spot * 3 + 2]!];
        const [nx, ny, nz] = [normals[spot * 3]!, normals[spot * 3 + 1]!, normals[spot * 3 + 2]!];
        this.around(x, y, z, reach, (node, dx, dy, dz) => {
          const squared = dx * dx + dy * dy + dz * dz;
          if (squared < reach * reach) each(node, spot, squared, dx * nx + dy * ny + dz * nz);
        });
      }
    };
    visit((node, spot, squared) => { if (squared < far[node]!) { far[node] = squared; nearest[node] = spot; } });
    const sums = new Float32Array(far.length);
    const weights = new Float32Array(far.length);
    visit((node, _, squared, above) => {
      const weight = Math.exp((far[node]! - squared) / (cell * cell));
      sums[node]! += weight * above;
      weights[node]! += weight;
    });
    for (let node = 0; node < far.length; node += 1) {
      if (nearest[node] === UNKNOWN) continue;
      const plane = sums[node]! / weights[node]!;
      const straight = Math.sqrt(far[node]!);
      // A plane is right next to the surface; from further away the point itself is.
      const share = Math.min(1, straight / (2 * cell)) ** 2;
      far[node] = plane * (1 - share) + Math.sign(plane) * straight * share;
    }
  }

  /** The rest asks its neighbours for their nearest point, a few times to and fro. */
  private fill(): void {
    const { far, nearest, size: [wide, high, deep], low, cell, spots: { positions } } = this;
    const near = Uint8Array.from(nearest, spot => (spot === UNKNOWN ? 0 : 1));
    const back = wide * high;
    const learn = (node: number, x: number, y: number, z: number, neighbour: number): void => {
      const spot = nearest[neighbour]!;
      if (spot === UNKNOWN || spot === nearest[node]) return;
      const dx = x - positions[spot * 3]!, dy = y - positions[spot * 3 + 1]!, dz = z - positions[spot * 3 + 2]!;
      const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (length < Math.abs(far[node]!)) { far[node] = far[neighbour]! < 0 ? -length : length; nearest[node] = spot; }
    };
    for (let turn = 0; turn < 4; turn += 1) {
      const way = turn % 2 === 0 ? 1 : -1;
      const start = (count: number): number => (way === 1 ? 0 : count - 1);
      for (let k = start(deep); k >= 0 && k < deep; k += way) for (let j = start(high); j >= 0 && j < high; j += way) for (let i = start(wide); i >= 0 && i < wide; i += way) {
        const node = i + wide * j + back * k;
        if (near[node]) continue;
        const x = low[0] + i * cell, y = low[1] + j * cell, z = low[2] + k * cell;
        if (i > 0) learn(node, x, y, z, node - 1);
        if (i < wide - 1) learn(node, x, y, z, node + 1);
        if (j > 0) learn(node, x, y, z, node - wide);
        if (j < high - 1) learn(node, x, y, z, node + wide);
        if (k > 0) learn(node, x, y, z, node - back);
        if (k < deep - 1) learn(node, x, y, z, node + back);
      }
    }
  }

  private around(x: number, y: number, z: number, reach: number, each: (node: number, dx: number, dy: number, dz: number) => void): void {
    const { low, size: [wide, high, deep], cell } = this;
    const from = (value: number, axis: number): number => Math.max(0, Math.ceil((value - reach - low[axis]!) / cell));
    const to = (value: number, axis: number, most: number): number => Math.min(most - 1, Math.floor((value + reach - low[axis]!) / cell));
    for (let k = from(z, 2); k <= to(z, 2, deep); k += 1) for (let j = from(y, 1); j <= to(y, 1, high); j += 1) for (let i = from(x, 0); i <= to(x, 0, wide); i += 1) {
      each(i + wide * (j + high * k), low[0] + i * cell - x, low[1] + j * cell - y, low[2] + k * cell - z);
    }
  }

  /** Fills `into` with what is at a place of the resting body. */
  read(x: number, y: number, z: number, into: Reading): void {
    const { low, size: [wide, high, deep], cell, far } = this;
    const u = (x - low[0]) / cell, v = (y - low[1]) / cell, w = (z - low[2]) / cell;
    const i = Math.floor(u), j = Math.floor(v), k = Math.floor(w);
    if (!(i >= 0 && j >= 0 && k >= 0 && i < wide - 1 && j < high - 1 && k < deep - 1)) { into.distance = Infinity; into.spot = -1; return; }
    const a = u - i, b = v - j, c = w - k;
    const at = i + wide * (j + high * k);
    const up = wide, back = wide * high;
    const f000 = far[at]!, f100 = far[at + 1]!, f010 = far[at + up]!, f110 = far[at + up + 1]!;
    const f001 = far[at + back]!, f101 = far[at + back + 1]!, f011 = far[at + back + up]!, f111 = far[at + back + up + 1]!;
    const g00 = f000 + (f100 - f000) * a, g10 = f010 + (f110 - f010) * a, g01 = f001 + (f101 - f001) * a, g11 = f011 + (f111 - f011) * a;
    const h0 = g00 + (g10 - g00) * b, h1 = g01 + (g11 - g01) * b;
    into.distance = h0 + (h1 - h0) * c;
    into.x = ((f100 - f000) * (1 - b) + (f110 - f010) * b) * (1 - c) + ((f101 - f001) * (1 - b) + (f111 - f011) * b) * c;
    into.y = (g10 - g00) * (1 - c) + (g11 - g01) * c;
    into.z = h1 - h0;
    into.spot = this.nearest[at + (a > 0.5 ? 1 : 0) + (b > 0.5 ? up : 0) + (c > 0.5 ? back : 0)]!;
    if (into.spot === UNKNOWN) { into.spot = -1; into.distance = Infinity; }
  }
}
