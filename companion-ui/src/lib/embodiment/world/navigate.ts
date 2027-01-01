import { rotate } from './place.js';
import type { Room } from './room.js';
import type { Place, SceneObject } from './scene.js';

/** A spot on the floor, in metres. */
export type Spot = readonly [x: number, z: number];

/** Width of a cell of the floor. */
const CELL = 0.1;
/** What one step to the side and one across a corner cost. Whole numbers, so that two ways of the same length are equal. */
const COSTS = { side: 10, corner: 14, metre: 100 } as const;
/** She can leave a spot where she stands too close to something for a cell this far away. */
const ESCAPE = 0.6;
/** Less than this above the floor is a carpet. */
const FLAT = 0.02;

/** What stands in the way, as seen from above: a convex outline, or the middle of something round. */
export interface Obstacle { readonly outline: readonly Spot[]; readonly radius: number }

/** Null for something that she walks over or under. `height` is that of the top of her head. */
export function obstacleOf(room: Room, { id, shape, size: [width, tall, depth] }: SceneObject, height: number): Obstacle | null {
  const { p, q } = room.place(id)!;
  const corners = [-0.5, 0.5].flatMap(x => [-0.5, 0.5].flatMap(y => [-0.5, 0.5].map((z): Place => rotate(q, [x * width, y * tall, z * depth]))));
  const heights = corners.map(corner => p[1] + corner[1]);
  if (Math.max(...heights) < FLAT || Math.min(...heights) > height) return null;
  if (shape === 'cylinder' && Math.abs(rotate(q, [0, 1, 0])[1]) > 0.999) return { outline: [[p[0], p[2]]], radius: width / 2 };
  return { outline: hull(corners.map(([x, , z]): Spot => [p[0] + x, p[2] + z])), radius: 0 };
}

/** Everything in the room that is in her way, apart from `without`. */
export const obstaclesIn = (room: Room, height: number, without?: string): Obstacle[] =>
  room.objects.flatMap(object => (object.id === without ? [] : obstacleOf(room, object, height) ?? []));

/** The tightest convex outline around some spots, all the way round in one direction. */
function hull(spots: readonly Spot[]): Spot[] {
  const sorted = [...spots].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (points: readonly Spot[]): Spot[] => {
    const line: Spot[] = [];
    for (const point of points) {
      while (line.length > 1 && side(line.at(-2)!, line.at(-1)!, point) <= 1e-12) line.pop();
      line.push(point);
    }
    return line.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}
/** Positive when `c` lies to the left of the way from `a` to `b`. */
const side = (a: Spot, b: Spot, c: Spot): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

function fromLine(spot: Spot, a: Spot, b: Spot): number {
  const [x, z] = [b[0] - a[0], b[1] - a[1]];
  const long = x * x + z * z;
  const share = long > 0 ? Math.min(1, Math.max(0, ((spot[0] - a[0]) * x + (spot[1] - a[1]) * z) / long)) : 0;
  return Math.hypot(spot[0] - a[0] - share * x, spot[1] - a[1] - share * z);
}

/** How close the straight way from `a` to `b` comes to an obstacle; 0 when it touches it. */
export function gapTo({ outline, radius }: Obstacle, a: Spot, b: Spot = a): number {
  if (outline.length === 1) return Math.max(0, fromLine(outline[0]!, a, b) - radius);
  let least = Infinity;
  let inside = true;
  outline.forEach((from, at) => {
    const to = outline[(at + 1) % outline.length]!;
    inside &&= side(from, to, a) >= 0;
    const crosses = side(from, to, a) * side(from, to, b) < 0 && side(a, b, from) * side(a, b, to) < 0;
    least = Math.min(least, crosses ? 0 : Math.min(fromLine(a, from, to), fromLine(b, from, to), fromLine(from, a, b)));
  });
  return inside ? 0 : least;
}

/** The level floor of a room, for somebody who needs `room` on every side. */
export class Floor {
  constructor(private readonly size: readonly [width: number, depth: number], private readonly obstacles: readonly Obstacle[], private readonly room: number) {}

  /** Whether she can stand at `a`, or go straight on to `b`. */
  clear(a: Spot, b: Spot = a): boolean { return this.holds(a) && this.holds(b) && this.obstacles.every(one => gapTo(one, a, b) >= this.room); }

  /** Whether she stands free or can at least get to a free place close by, without coming closer to anything. */
  escapes(from: Spot): boolean {
    return this.clear(from) || this.middles.some(spot => Math.hypot(spot[0] - from[0], spot[1] - from[1]) <= ESCAPE && this.clear(spot) && this.leaves(from, spot));
  }

  /** The corners of the shortest way, both ends included, or null when there is none. The same room always gives the same way. */
  path(from: Spot, to: Spot): Spot[] | null {
    if (!this.clear(to)) return null;
    if (this.leaves(from, to)) return [from, to];
    const way = this.search(from, to);
    return way && this.straighten(way);
  }

  /** The free spot that is closest to this one, or null when the room is full. */
  nearest(to: Spot): Spot | null {
    const { middles } = this;
    const far = ([x, z]: Spot): number => Math.hypot(x - to[0], z - to[1]);
    return middles.filter(spot => this.clear(spot)).reduce<Spot | null>((best, spot) => (best && far(best) <= far(spot) ? best : spot), null);
  }

  /** How many cells the floor has on either side. */
  private get cells(): readonly [wide: number, deep: number] { return this.size.map(size => Math.max(1, Math.round(size / CELL))) as [number, number]; }

  /** The middle of every cell, one row after the other. */
  private get middles(): Spot[] {
    const { size: [width, depth], cells: [wide, deep] } = this;
    return Array.from({ length: wide * deep }, (_, cell) => [(cell % wide + 0.5) * width / wide - width / 2, (Math.floor(cell / wide) + 0.5) * depth / deep - depth / 2]);
  }

  /** Inside the walls. */
  private holds(spot: Spot): boolean { return this.size.every((size, at) => Math.abs(spot[at]!) <= size / 2 - this.room); }

  /** As `clear`, for somebody who may already stand too close to something: she only must not come closer. */
  private leaves(a: Spot, b: Spot): boolean {
    return this.holds(b) && this.obstacles.every((one) => {
      const now = gapTo(one, a);
      return now > 0 && gapTo(one, a, b) >= Math.min(this.room, now) - 1e-9;
    });
  }

  private search(from: Spot, to: Spot): Spot[] | null {
    const { cells: [wide, deep], middles } = this;
    const middle = (cell: number): Spot => middles[cell]!;
    const cells = [...middles.keys()];
    const free = middles.map(spot => this.clear(spot));
    const near = (spot: Spot, most: number): number[] => cells.filter((cell) => {
      const [x, z] = middle(cell);
      return free[cell] && Math.hypot(x - spot[0], z - spot[1]) <= most;
    });
    const length = (a: Spot, b: Spot): number => Math.round(Math.hypot(a[0] - b[0], a[1] - b[1]) * COSTS.metre);
    const ends = new Map(near(to, CELL * 1.5).filter(cell => this.clear(middle(cell), to)).map(cell => [cell, length(middle(cell), to)]));
    /** `to` itself is the cell after the last one. */
    const goal = cells.length;
    const cost = new Float64Array(goal + 1).fill(Infinity);
    const before = new Int32Array(goal + 1).fill(-1);
    const open = new Queue();
    const guess = (cell: number): number => {
      if (cell === goal) return 0;
      const [x, z] = middle(cell).map((at, axis) => Math.abs(at - to[axis]!) / CELL) as [number, number];
      // A little too short, because the last piece goes to a spot and not to a cell.
      return Math.max(0, Math.floor(COSTS.side * (Math.abs(x - z)) + COSTS.corner * Math.min(x, z)) - COSTS.corner);
    };
    const visit = (cell: number, spent: number, through: number): void => {
      if (spent >= cost[cell]!) return;
      cost[cell] = spent;
      before[cell] = through;
      open.push(spent + guess(cell), cell);
    };
    const starts = near(from, CELL * 1.5).filter(cell => this.leaves(from, middle(cell)));
    for (const cell of starts.length > 0 ? starts : near(from, ESCAPE).filter(one => this.leaves(from, middle(one)))) visit(cell, length(from, middle(cell)), -1);
    const done = new Uint8Array(goal + 1);
    for (let cell = open.pop(); cell !== undefined; cell = open.pop()) {
      if (cell === goal) break;
      if (done[cell]) continue;
      done[cell] = 1;
      const end = ends.get(cell);
      if (end !== undefined) visit(goal, cost[cell]! + end, cell);
      const [column, row] = [cell % wide, Math.floor(cell / wide)];
      const passable = (x: number, z: number): boolean => x >= 0 && z >= 0 && x < wide && z < deep && free[z * wide + x]!;
      for (const [x, z] of [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] as const) {
        // Nobody squeezes past a corner.
        if (!passable(column + x, row + z) || !passable(column + x, row) || !passable(column, row + z)) continue;
        visit(cell + z * wide + x, cost[cell]! + (x !== 0 && z !== 0 ? COSTS.corner : COSTS.side), cell);
      }
    }
    if (before[goal] === -1) return null;
    const way: Spot[] = [to];
    for (let cell = before[goal]!; cell !== -1; cell = before[cell]!) way.push(middle(cell));
    way.push(from);
    return way.reverse();
  }

  /** Leaves out every cell that she can pass by in a straight line. */
  private straighten(way: readonly Spot[]): Spot[] {
    const short: Spot[] = [way[0]!];
    for (let at = 0; at < way.length - 1;) {
      const passes = (to: number): boolean => at === 0 ? this.leaves(way[0]!, way[to]!) : this.clear(way[at]!, way[to]!);
      let next = at + 1;
      while (next + 1 < way.length && passes(next + 1)) next += 1;
      short.push(way[next]!);
      at = next;
    }
    return short;
  }
}

/** Cells by what they cost, the cheapest first, and of two that cost the same the one with the smaller number. */
class Queue {
  private readonly heap: (readonly [cost: number, cell: number])[] = [];

  push(cost: number, cell: number): void {
    const { heap } = this;
    heap.push([cost, cell]);
    for (let at = heap.length - 1; at > 0;) {
      const above = (at - 1) >> 1;
      if (!this.before(at, above)) return;
      this.swap(at, above);
      at = above;
    }
  }

  pop(): number | undefined {
    const { heap } = this;
    const first = heap[0];
    const last = heap.pop();
    if (heap.length > 0 && last) {
      heap[0] = last;
      for (let at = 0; ;) {
        const least = [at, at * 2 + 1, at * 2 + 2].filter(one => one < heap.length).reduce((a, b) => this.before(b, a) ? b : a);
        if (least === at) break;
        this.swap(at, least);
        at = least;
      }
    }
    return first?.[1];
  }

  private before(a: number, b: number): boolean {
    const [one, other] = [this.heap[a]!, this.heap[b]!];
    return one[0] < other[0] || (one[0] === other[0] && one[1] < other[1]);
  }
  private swap(a: number, b: number): void { [this.heap[a], this.heap[b]] = [this.heap[b]!, this.heap[a]!]; }
}
