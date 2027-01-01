import { SkinnedMesh, Vector3, type Object3D } from 'three';

/** How far apart a point and the cloth over it may be to belong together, in metres. */
const NEAR = 0.024;
/** Half a millimetre. */
const HALF = 0.0005;

interface Points { readonly places: readonly Vector3[]; readonly ways: readonly Vector3[] }
/** A point of the lower layer, and those of the upper one that lay around it at rest. */
interface Pair { readonly rest: Vector3; readonly below: readonly [mesh: number, vertex: number]; readonly above: readonly (readonly [mesh: number, vertex: number])[] }

/** What a pose does to two layers of cloth. */
export interface Fit {
  /** Points that lie below the upper layer at rest. */
  readonly covered: number;
  /** How many of them have come out by more than a millimetre. */
  readonly out: number;
  /** How far the worst of them has, in metres. 0 when all are below. */
  readonly worst: number;
  /** Where that point lies at rest. */
  readonly at: readonly [number, number, number] | null;
}

const meshesOf = (roots: readonly Object3D[]): SkinnedMesh[] => {
  const found: SkinnedMesh[] = [];
  for (const root of roots) root.traverse((object) => { if (object instanceof SkinnedMesh && object.visible) found.push(object); });
  return found;
};

/** The corners of a mesh that is drawn right now, where her bones have put them. */
function pointsOf(mesh: SkinnedMesh): Points {
  const { position, normal } = mesh.geometry.attributes;
  const places: Vector3[] = [];
  const ways: Vector3[] = [];
  for (let at = 0; at < position!.count; at += 1) {
    const place = new Vector3().fromBufferAttribute(position!, at);
    const end = new Vector3().fromBufferAttribute(normal!, at).multiplyScalar(0.001).add(place);
    mesh.applyBoneTransform(at, place);
    mesh.applyBoneTransform(at, end);
    places.push(place.applyMatrix4(mesh.matrixWorld));
    ways.push(end.applyMatrix4(mesh.matrixWorld).sub(place).normalize());
  }
  return { places, ways };
}

/**
 * Watches whether one layer of clothes stays below another one. It is set up at rest, where everything lies as its author
 * wanted it, and then asked in any pose. For tests and for the fit matrix; the stage has no use for it.
 */
export class FitCheck {
  private readonly pairs: readonly Pair[];
  private readonly lower: readonly SkinnedMesh[];
  private readonly upper: readonly SkinnedMesh[];

  constructor(below: readonly Object3D[], above: readonly Object3D[]) {
    this.lower = meshesOf(below);
    this.upper = meshesOf(above);
    const cells = new Map<string, [number, number][]>();
    const key = (...cell: readonly number[]): string => cell.join(' ');
    const cellOf = (place: Vector3): number[] => place.toArray().map(value => Math.floor(value / NEAR));
    const over = this.upper.map(pointsOf);
    over.forEach(({ places }, mesh) => {
      places.forEach((place, vertex) => {
        const at = key(...cellOf(place));
        const cell = cells.get(at);
        if (cell) cell.push([mesh, vertex]); else cells.set(at, [[mesh, vertex]]);
      });
    });
    const pairs: Pair[] = [];
    this.lower.forEach((mesh, number) => {
      const { places, ways } = pointsOf(mesh);
      const corners = mesh.geometry.index!.array;
      const drawn = new Set<number>();
      for (let at = 0; at < corners.length; at += 3) if (corners[at] !== corners[at + 1]) for (const step of [0, 1, 2]) drawn.add(corners[at + step]!);
      for (const vertex of drawn) {
        const [place, way] = [places[vertex]!, ways[vertex]!];
        const [x, y, z] = cellOf(place) as [number, number, number];
        const near = [-1, 0, 1].flatMap(a => [-1, 0, 1].flatMap(b => [-1, 0, 1].flatMap(c => cells.get(key(x + a, y + b, z + c)) ?? [])))
          .filter(([one, at]) => over[one]!.places[at]!.distanceTo(place) < NEAR && over[one]!.ways[at]!.dot(way) > 0.7);
        const high = height(place, near, over);
        if (high === null || high.aside > 0.006 || high.out > -HALF) continue;
        // The edge of a garment may reach down into what it lies on, and is no cover there.
        const above = near.filter(([one, at]) => place.clone().sub(over[one]!.places[at]!).dot(over[one]!.ways[at]!) < -HALF);
        pairs.push({ rest: place, below: [number, vertex], above });
      }
    });
    this.pairs = pairs;
  }

  measure(): Fit {
    const [under, over] = [this.lower.map(pointsOf), this.upper.map(pointsOf)];
    const outs = this.pairs.map(({ below: [mesh, vertex], above }) => height(under[mesh]!.places[vertex]!, above, over)?.out ?? 0);
    const worst = outs.reduce((most, out) => Math.max(most, out), 0);
    return { covered: outs.length, out: outs.filter(out => out > 0.001).length, worst, at: this.pairs[outs.indexOf(worst)]?.rest.toArray() ?? null };
  }
}

/** How far a place is above the nearest of these points, and how far beside it. */
function height(place: Vector3, near: readonly (readonly [number, number])[], over: readonly Points[]): { readonly out: number; readonly aside: number } | null {
  let [closest, nearest] = [Infinity, null as readonly [number, number] | null];
  for (const one of near) {
    const far = over[one[0]]!.places[one[1]]!.distanceToSquared(place);
    if (far < closest) [closest, nearest] = [far, one];
  }
  if (!nearest) return null;
  const from = place.clone().sub(over[nearest[0]]!.places[nearest[1]]!);
  const out = from.dot(over[nearest[0]]!.ways[nearest[1]]!);
  return { out, aside: Math.sqrt(Math.max(0, closest - out * out)) };
}
