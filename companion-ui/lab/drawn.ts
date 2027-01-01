import { Mesh, SkinnedMesh, Vector3, type Material, type Object3D } from 'three';
import type { VRM } from '@pixiv/three-vrm';

/**
 * The triangles that are really drawn, to measure how deep one part of a figure lies in another. Shares nothing with
 * the code that keeps them apart: it asks the winding number of whole meshes, which no stage could afford.
 */
export type PartName = 'body' | 'head' | 'leftArm' | 'rightArm' | 'leftUpperArm' | 'rightUpperArm' | 'hair';
export interface Depth { readonly depth: number; readonly place: readonly [number, number, number]; readonly bone: string; readonly share: number }

interface Shape {
  readonly mesh: SkinnedMesh;
  readonly part: Uint8Array;
  readonly lead: Uint16Array;
  readonly triangles: Uint32Array;
  readonly drawn: Float32Array;
  readonly alike: Uint32Array;
}
const PARTS: readonly PartName[] = ['body', 'head', 'leftArm', 'rightArm', 'leftUpperArm', 'rightUpperArm', 'hair'];
/** A grid cell for the way to the nearest triangle, in metres. */
const CELL = 0.03;
/** Triangles this close together are asked as one from far away, in metres. */
const PATCH = 0.06;

export class Drawn {
  private readonly shapes: readonly Shape[];
  /** Hair that lies in her as she stands at rest belongs there: it grows from there. */
  private readonly rooted = new Map<Shape, Uint8Array>();

  constructor(private readonly vrm: VRM, roles: Readonly<Record<string, string>>) {
    const meshes: SkinnedMesh[] = [];
    vrm.scene.traverse((object) => { if (object instanceof SkinnedMesh) meshes.push(object); });
    const humanoid = new Map(Object.entries(vrm.humanoid.humanBones).map(([name, { node }]) => [node, name]));
    this.shapes = meshes.flatMap((mesh): Shape[] => {
      const role = roles[((mesh as Mesh).material as Material).name];
      if (role !== 'skin' && role !== 'cloth' && role !== 'hair') return [];
      const ofBone = mesh.skeleton.bones.map((bone): PartName => {
        if (role === 'hair') return 'hair';
        for (let at: Object3D | null = bone; at; at = at.parent) {
          const name = humanoid.get(at);
          if (name) return partOf(name);
        }
        return 'body';
      });
      const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
      const count = position!.count;
      const [part, lead] = [new Uint8Array(count), new Uint16Array(count)];
      // Vertices on a seam are drawn twice; one of them is enough to ask.
      const seen = new Map<string, number>();
      const alike: number[] = [];
      for (let vertex = 0; vertex < count; vertex += 1) {
        let heaviest = 0;
        for (let lane = 1; lane < 4; lane += 1) if (skinWeight!.getComponent(vertex, lane) > skinWeight!.getComponent(vertex, heaviest)) heaviest = lane;
        lead[vertex] = skinIndex!.getComponent(vertex, heaviest);
        part[vertex] = PARTS.indexOf(ofBone[lead[vertex]!]!);
        const key = [0, 1, 2].map(axis => position!.getComponent(vertex, axis).toFixed(5)).join(' ');
        if (!seen.has(key)) { seen.set(key, vertex); alike.push(vertex); }
      }
      return [{ mesh, part, lead, triangles: Uint32Array.from(mesh.geometry.index!.array), drawn: new Float32Array(count * 3), alike: Uint32Array.from(alike) }];
    });
    this.refresh();
    const body = this.surface(['body', 'head', 'leftUpperArm', 'rightUpperArm']);
    for (const shape of this.shapes) {
      if (!shape.part.includes(PARTS.indexOf('hair'))) continue;
      const rooted = new Uint8Array(shape.part.length);
      const point = new Vector3();
      for (const vertex of shape.alike) if (body.holds(point.fromArray(shape.drawn, vertex * 3))) rooted[vertex] = 1;
      this.rooted.set(shape, rooted);
    }
  }

  /** Skins every vertex as the graphics card will. */
  refresh(): void {
    this.vrm.scene.updateMatrixWorld(true);
    for (const { mesh, drawn } of this.shapes) {
      const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
      const matrices = mesh.skeleton.bones.map((bone, at) => bone.matrixWorld.clone().multiply(mesh.skeleton.boneInverses[at]!).multiply(mesh.bindMatrix).elements);
      for (let vertex = 0; vertex < position!.count; vertex += 1) {
        const [x, y, z] = [position!.getX(vertex), position!.getY(vertex), position!.getZ(vertex)];
        let [a, b, c] = [0, 0, 0];
        for (let lane = 0; lane < 4; lane += 1) {
          const share = skinWeight!.getComponent(vertex, lane);
          if (share === 0) continue;
          const m = matrices[skinIndex!.getComponent(vertex, lane)]!;
          a += share * (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!);
          b += share * (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!);
          c += share * (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!);
        }
        drawn[vertex * 3] = a; drawn[vertex * 3 + 1] = b; drawn[vertex * 3 + 2] = c;
      }
    }
  }

  surface(parts: readonly PartName[]): Surface {
    const wanted = new Set(parts.map(part => PARTS.indexOf(part)));
    const corners: number[] = [];
    for (const { part, triangles, drawn } of this.shapes) {
      for (let at = 0; at < triangles.length; at += 3) {
        const three = [triangles[at]!, triangles[at + 1]!, triangles[at + 2]!];
        if (!three.some(vertex => wanted.has(part[vertex]!))) continue;
        for (const vertex of three) corners.push(drawn[vertex * 3]!, drawn[vertex * 3 + 1]!, drawn[vertex * 3 + 2]!);
      }
    }
    return new Surface(Float64Array.from(corners));
  }

  /** The deepest point of a part in a surface, and how much of the part lies deeper than 4 mm. */
  deepest(name: PartName, surface: Surface, every = 1, bones?: RegExp): Depth {
    let best: Depth = { depth: 0, place: [0, 0, 0], bone: '', share: 0 };
    let [asked, deep] = [0, 0];
    const point = new Vector3();
    const wanted = PARTS.indexOf(name);
    for (const shape of this.shapes) {
      const rooted = this.rooted.get(shape);
      for (let at = 0; at < shape.alike.length; at += every) {
        const vertex = shape.alike[at]!;
        if (shape.part[vertex] !== wanted || rooted?.[vertex]) continue;
        const bone = shape.mesh.skeleton.bones[shape.lead[vertex]!]!.name;
        if (bones && !bones.test(bone)) continue;
        asked += 1;
        if (!surface.holds(point.fromArray(shape.drawn, vertex * 3))) continue;
        const depth = surface.distance(point);
        if (depth > 0.004) deep += 1;
        if (depth > best.depth) best = { depth, place: point.toArray(), bone, share: 0 };
      }
    }
    return { ...best, share: asked ? deep / asked : 0 };
  }
}

function partOf(bone: string): PartName {
  if (/^(?:left|right)(?:UpperArm|Shoulder)$/u.test(bone)) return bone.startsWith('left') ? 'leftUpperArm' : 'rightUpperArm';
  if (/^(?:left|right)(?:LowerArm|Hand|Thumb|Index|Middle|Ring|Little)/u.test(bone)) return bone.startsWith('left') ? 'leftArm' : 'rightArm';
  return bone === 'head' || /Eye|jaw/u.test(bone) ? 'head' : 'body';
}

export class Surface {
  private readonly cells = new Map<number, number[]>();
  /** The box around it spares many points the long question. */
  private readonly low = new Vector3(Infinity, Infinity, Infinity);
  private readonly high = new Vector3(-Infinity, -Infinity, -Infinity);

  private readonly patches: readonly { readonly middle: Vector3; readonly size: number; readonly area: Vector3; readonly triangles: readonly number[] }[];

  constructor(private readonly corners: Float64Array) {
    for (let at = 0; at < corners.length; at += 9) {
      const spans = [0, 1, 2].map((axis) => {
        const values = [corners[at + axis]!, corners[at + 3 + axis]!, corners[at + 6 + axis]!];
        return [Math.floor(Math.min(...values) / CELL), Math.floor(Math.max(...values) / CELL)] as const;
      });
      for (let x = spans[0]![0]; x <= spans[0]![1]; x += 1) for (let y = spans[1]![0]; y <= spans[1]![1]; y += 1) for (let z = spans[2]![0]; z <= spans[2]![1]; z += 1) {
        const key = keyOf(x, y, z);
        const cell = this.cells.get(key);
        if (cell) cell.push(at); else this.cells.set(key, [at]);
      }
    }
    for (let at = 0; at < corners.length; at += 3) {
      const point = new Vector3(corners[at], corners[at + 1], corners[at + 2]);
      this.low.min(point); this.high.max(point);
    }
    const patches = new Map<number, number[]>();
    const middleOf = (at: number): Vector3 => new Vector3(...[0, 1, 2].map(axis => (corners[at + axis]! + corners[at + 3 + axis]! + corners[at + 6 + axis]!) / 3) as [number, number, number]);
    for (let at = 0; at < corners.length; at += 9) {
      const key = keyOf(...middleOf(at).divideScalar(PATCH).floor().toArray());
      const patch = patches.get(key);
      if (patch) patch.push(at); else patches.set(key, [at]);
    }
    this.patches = [...patches.values()].map((triangles) => {
      const middle = new Vector3();
      for (const at of triangles) middle.add(middleOf(at));
      middle.divideScalar(triangles.length);
      const area = new Vector3();
      let size = 0;
      for (const at of triangles) {
        const [a, b, c] = [0, 3, 6].map(by => new Vector3().fromArray(corners, at + by)) as [Vector3, Vector3, Vector3];
        for (const corner of [a, b, c]) size = Math.max(size, corner.distanceTo(middle));
        area.addScaledVector(b.sub(a).cross(c.sub(a)), 0.5);
      }
      return { middle, size, area, triangles };
    });
  }

  /** True inside. Counts how often the surface goes around the point, so small holes do no harm. */
  holds({ x, y, z }: Vector3): boolean {
    const { corners, low, high } = this;
    if (x < low.x || y < low.y || z < low.z || x > high.x || y > high.y || z > high.z) return false;
    let sum = 0;
    for (const { middle, size, area, triangles } of this.patches) {
      const px = middle.x - x, py = middle.y - y, pz = middle.z - z;
      const far = px * px + py * py + pz * pz;
      // From far away a patch counts like one small flat piece.
      if (far > size * size * 6) { sum += (px * area.x + py * area.y + pz * area.z) / (far * Math.sqrt(far)); continue; }
      for (const at of triangles) {
        const ax = corners[at]! - x, ay = corners[at + 1]! - y, az = corners[at + 2]! - z;
        const bx = corners[at + 3]! - x, by = corners[at + 4]! - y, bz = corners[at + 5]! - z;
        const cx = corners[at + 6]! - x, cy = corners[at + 7]! - y, cz = corners[at + 8]! - z;
        const a = Math.sqrt(ax * ax + ay * ay + az * az), b = Math.sqrt(bx * bx + by * by + bz * bz), c = Math.sqrt(cx * cx + cy * cy + cz * cz);
        const box = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
        sum += 2 * Math.atan2(box, a * b * c + (ax * bx + ay * by + az * bz) * c + (bx * cx + by * cy + bz * cz) * a + (cx * ax + cy * ay + cz * az) * b);
      }
    }
    return sum / (4 * Math.PI) > 0.5;
  }

  /** Metres to the nearest triangle. */
  distance(point: Vector3): number {
    const [x, y, z] = [point.x, point.y, point.z].map(value => Math.floor(value / CELL)) as [number, number, number];
    let best = Infinity;
    for (let ring = 0; ring < 12 && best > (ring - 1) * CELL; ring += 1) {
      for (let dx = -ring; dx <= ring; dx += 1) for (let dy = -ring; dy <= ring; dy += 1) for (let dz = -ring; dz <= ring; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) !== ring) continue;
        for (const at of this.cells.get(keyOf(x + dx, y + dy, z + dz)) ?? []) best = Math.min(best, this.toTriangle(point, at));
      }
    }
    return best;
  }

  private toTriangle(point: Vector3, at: number): number {
    const [a, b, c] = [0, 3, 6].map(by => new Vector3().fromArray(this.corners, at + by)) as [Vector3, Vector3, Vector3];
    const [ab, ac, ap] = [b.clone().sub(a), c.clone().sub(a), point.clone().sub(a)];
    const normal = ab.clone().cross(ac);
    const size = normal.lengthSq();
    if (size > 1e-18) {
      const v = ap.clone().cross(ac).dot(normal) / size;
      const w = ab.clone().cross(ap).dot(normal) / size;
      if (v >= 0 && w >= 0 && v + w <= 1) return Math.abs(ap.dot(normal)) / Math.sqrt(size);
    }
    return Math.min(toEdge(point, a, b), toEdge(point, b, c), toEdge(point, c, a));
  }
}

function toEdge(point: Vector3, from: Vector3, to: Vector3): number {
  const way = to.clone().sub(from);
  const share = way.lengthSq() > 0 ? Math.min(1, Math.max(0, point.clone().sub(from).dot(way) / way.lengthSq())) : 0;
  return point.distanceTo(from.clone().addScaledVector(way, share));
}
const keyOf = (x: number, y: number, z: number): number => (x + 512) * 1048576 + (y + 512) * 1024 + z + 512;
