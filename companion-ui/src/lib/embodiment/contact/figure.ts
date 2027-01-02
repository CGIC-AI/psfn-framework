import { Matrix4, SkinnedMesh, Vector3, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { materialOf } from '../roles.js';
import type { Spots } from './volume.js';

/**
 * The parts of a body that can meet each other, and the loose cloth that hangs close around hips and legs. A hem is where that
 * cloth goes on, further away from her: nothing rests on it, but the cloth above does not end there.
 */
export const REGIONS = ['torso', 'head', 'leftLeg', 'rightLeg', 'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand', 'skirt', 'hem'] as const;
export type Region = typeof REGIONS[number];

/** The outside of a figure at rest: what a hand would feel, clothes and all. */
export interface Outside extends Spots {
  readonly carriers: readonly Object3D[];
  /** The humanoid bone that each of them hangs on. */
  readonly boneNames: readonly (VRMHumanBoneName | null)[];
  /** Number of the region each point belongs to. */
  readonly regions: Uint8Array<ArrayBuffer>;
  /** Which humanoid bone each point moves with. */
  readonly humanBones: readonly (VRMHumanBoneName | null)[];
  /** How much of each point hangs on springs of soft tissue, 0 to 1. */
  readonly soft: Float32Array<ArrayBuffer>;
}

/** What swings on springs: a breast is part of her body, a lock or a skirt lies on it. */
export interface Swinging { readonly soft: ReadonlySet<Object3D>; readonly loose: ReadonlySet<Object3D> }

const SOFT_NAMES = /breast|bust|boob|oppai|mune|butt|hip|thigh|belly|tummy|cheek|jiggle|胸|乳|尻/iu;
/** Soft tissue hangs on one joint or two, a strand on more. */
const SOFT_JOINTS = 2;
const SOFT_PLACES: readonly VRMHumanBoneName[] = ['hips', 'spine', 'chest', 'upperChest', 'leftUpperLeg', 'rightUpperLeg'];

/** One point in every cube of this width and another below clothes this thick, both in metres for a figure of common size. */
const APART = 0.014;
const COVER = 0.03;
/** A hand rests on loose cloth that hangs about this close to her. It pushes in whatever stands out further. */
const CLOSE = 0.025;

/** Sorts the springs of any avatar, whoever made it. */
export function swinging(vrm: VRM, roles: Readonly<Record<string, string>> = {}): Swinging {
  const joints = new Set<Object3D>([...vrm.springBoneManager?.joints ?? []].map(({ bone }) => bone));
  const places = new Set<Object3D | null>(SOFT_PLACES.map(name => vrm.humanoid.getRawBoneNode(name)));
  const human = new Set<Object3D>(Object.values(vrm.humanoid.humanBones).map(({ node }) => node));
  const [soft, loose] = [new Set<Object3D>(), new Set<Object3D>()];
  for (const first of joints) {
    if (first.parent && joints.has(first.parent)) continue;
    const chain: Object3D[] = [];
    first.traverse((bone) => { if (joints.has(bone)) chain.push(bone); });
    let carrier = first.parent;
    while (carrier && !human.has(carrier)) carrier = carrier.parent;
    const fleshy = places.has(carrier) && (SOFT_NAMES.test(first.name) || (chain.length <= SOFT_JOINTS && carriesSkin(vrm, chain, roles)));
    for (const bone of chain) (fleshy ? soft : loose).add(bone);
  }
  return { soft, loose };
}

/** A hem that swings on a single joint is no flesh. */
function carriesSkin(vrm: VRM, chain: readonly Object3D[], roles: Readonly<Record<string, string>>): boolean {
  let found = false;
  vrm.scene.traverse((object) => {
    if (found || !(object instanceof SkinnedMesh)) return;
    const name = materialOf(object);
    if (name in roles ? roles[name] !== 'skin' : !/skin|body/iu.test(name)) return;
    const { skinIndex, skinWeight } = object.geometry.attributes;
    const mine = new Set(chain.map(bone => object.skeleton.bones.findIndex(one => one === bone)));
    for (let at = 0; skinIndex && skinWeight && at < skinIndex.count * 4 && !found; at += 1) {
      found = skinWeight.getComponent(at >> 2, at & 3) > 0.2 && mine.has(skinIndex.getComponent(at >> 2, at & 3));
    }
  });
  return found;
}

const regionOf = (bone: VRMHumanBoneName): Region => {
  const side = bone.startsWith('left') ? 'left' : 'right';
  if (/UpperLeg|LowerLeg|Foot|Toes/u.test(bone)) return `${side}Leg`;
  if (/UpperArm/u.test(bone)) return `${side}UpperArm`;
  if (/LowerArm/u.test(bone)) return `${side}LowerArm`;
  if (/Hand|Thumb|Index|Middle|Ring|Little/u.test(bone)) return `${side}Hand`;
  return /head|eye|jaw/iu.test(bone) ? 'head' : 'torso';
};

/**
 * Finds the outside of a figure that stands at rest: no linings, no skin below cloth, nothing that swings. `roles` say
 * what each material is; without them every mesh counts, except for what hangs on springs. `size` is 1 for a grown woman.
 */
export function outsideOf(vrm: VRM, roles: Readonly<Record<string, string>>, springs: Swinging, size: number): Outside {
  const human = new Map(Object.entries(vrm.humanoid.humanBones).map(([name, { node }]) => [node as Object3D, name as VRMHumanBoneName]));
  const carriers: Object3D[] = [];
  const numbers = new Map<Object3D, number>();
  const names: (VRMHumanBoneName | null)[] = [];
  const numberOf = (bone: Object3D): number => {
    const known = numbers.get(bone);
    if (known !== undefined) return known;
    let name: VRMHumanBoneName | undefined;
    for (let at: Object3D | null = bone; at && !name; at = at.parent) name = human.get(at);
    numbers.set(bone, carriers.length);
    carriers.push(bone);
    names.push(name ?? null);
    return carriers.length - 1;
  };
  const rods = rodsOf(vrm);
  const apart = APART * size;
  const found: Point[] = [];
  const cells = new Map<number, Point[]>();
  const garments: SkinnedMesh[] = [];
  let layer = 0;
  vrm.scene.traverse((mesh) => {
    if (!(mesh instanceof SkinnedMesh) || !mesh.visible) return;
    const role = roles[materialOf(mesh)];
    if (role !== undefined && role !== 'skin' && role !== 'cloth') return;
    layer += 1;
    if (role === 'cloth') garments.push(mesh);
    pointsOn(mesh, numberOf, springs, false, apart, (place, carry) => {
      const key = cellOf(place, apart);
      const cell = cells.get(key);
      if (cell?.some(one => one.layer === layer && one.nx * place.nx + one.ny * place.ny + one.nz * place.nz >= 0.3)) return;
      const mine = { ...place, ...carry(), layer };
      if (cell) cell.push(mine); else cells.set(key, [mine]);
      if (!facesIn(mine, rods)) found.push(mine);
    });
  });
  const shown = uncovered(found, COVER * size);
  const bodyPoints = shown.length;
  const { close, further } = looseCloth(garments, numberOf, springs, found, apart, CLOSE * size);
  const onCloth = (points: readonly Point[]): Point[] => points.filter(point => !facesIn(point, rods));
  shown.push(...onCloth(close));
  const hem = shown.length;
  shown.push(...onCloth(further));
  const humanBones = shown.map(({ bones, shares }) => names[bones[heaviest(shares)]!]!);
  return {
    count: shown.length, carriers, boneNames: names, humanBones,
    positions: Float32Array.from(shown.flatMap(({ x, y, z }) => [x, y, z])), normals: Float32Array.from(shown.flatMap(({ nx, ny, nz }) => [nx, ny, nz])),
    bones: Uint16Array.from(shown.flatMap(({ bones }) => bones)), shares: Float32Array.from(shown.flatMap(({ shares }) => shares)),
    regions: Uint8Array.from(humanBones, (name, at) => REGIONS.indexOf(at >= hem ? 'hem' : at >= bodyPoints ? 'skirt' : name ? regionOf(name) : 'torso')),
    soft: Float32Array.from(shown, ({ bones, shares }) => bones.reduce((sum, bone, lane) => sum + (springs.soft.has(carriers[bone]!) ? shares[lane]! : 0), 0)),
  };
}

interface Place { x: number; y: number; z: number; nx: number; ny: number; nz: number }
interface Carried { bones: number[]; shares: number[] }
interface Point extends Place, Carried { layer: number }

const heaviest = (shares: readonly number[]): number => shares.reduce((best, share, lane) => (share > shares[best]! ? lane : best), 0);
const keyOf = (x: number, y: number, z: number): number => (x + 2048) * 16777216 + (y + 2048) * 4096 + z + 2048;
const cellOf = ({ x, y, z }: Pick<Point, 'x' | 'y' | 'z'>, wide: number): number => keyOf(Math.floor(x / wide), Math.floor(y / wide), Math.floor(z / wide));

/** Points on the triangles of a mesh, so close together that a coarse model is covered as densely as a fine one. */
function pointsOn(mesh: SkinnedMesh, numberOf: (bone: Object3D) => number, springs: Swinging, swings: boolean, apart: number, see: (place: Place, carry: () => Carried) => void): void {
  const { attributes: { position, normal, skinIndex, skinWeight }, index } = mesh.geometry;
  if (!position || !normal || !skinIndex || !skinWeight) return;
  const bones = mesh.skeleton.bones.map(numberOf);
  const matrices = mesh.skeleton.bones.map((bone, at) => new Matrix4().multiplyMatrices(bone.matrixWorld, mesh.skeleton.boneInverses[at]!).multiply(mesh.bindMatrix).elements);
  const places = new Float32Array(position.count * 3);
  const ways = new Float32Array(position.count * 3);
  for (let vertex = 0; vertex < position.count; vertex += 1) {
    const [x, y, z, a, b, c] = [position.getX(vertex), position.getY(vertex), position.getZ(vertex), normal.getX(vertex), normal.getY(vertex), normal.getZ(vertex)];
    for (let lane = 0; lane < 4; lane += 1) {
      const share = skinWeight.getComponent(vertex, lane);
      if (share === 0) continue;
      const m = matrices[skinIndex.getComponent(vertex, lane)]!;
      for (let axis = 0; axis < 3; axis += 1) {
        places[vertex * 3 + axis]! += share * (m[axis]! * x + m[4 + axis]! * y + m[8 + axis]! * z + m[12 + axis]!);
        ways[vertex * 3 + axis]! += share * (m[axis]! * a + m[4 + axis]! * b + m[8 + axis]! * c);
      }
    }
  }
  const looseShare = (vertex: number): number => [0, 1, 2, 3].reduce((sum, lane) =>
    sum + (springs.loose.has(mesh.skeleton.bones[skinIndex.getComponent(vertex, lane)]!) ? skinWeight.getComponent(vertex, lane) : 0), 0);
  const loose = Uint8Array.from({ length: position.count }, (_, vertex) => (looseShare(vertex) > 0.3 ? 1 : 0));
  const corners = index?.count ?? position.count;
  for (let at = 0; at + 2 < corners; at += 3) {
    const three = [at, at + 1, at + 2].map(corner => index?.getX(corner) ?? corner) as [number, number, number];
    if (three.some(corner => loose[corner] === 1) !== swings) continue;
    const edge = (a: number, b: number): number => {
      const x = places[a * 3]! - places[b * 3]!, y = places[a * 3 + 1]! - places[b * 3 + 1]!, z = places[a * 3 + 2]! - places[b * 3 + 2]!;
      return Math.sqrt(x * x + y * y + z * z);
    };
    const steps = Math.min(40, Math.ceil(Math.max(edge(three[0], three[1]), edge(three[1], three[2]), edge(three[2], three[0])) / apart));
    for (let i = 0; i <= steps; i += 1) for (let j = 0; j <= steps - i; j += 1) {
      // One corner of a small triangle is enough; its neighbours bring the others.
      if (steps <= 1 && i + j > 0) continue;
      const [v, w] = steps <= 1 ? [0, 0] : [i / steps, j / steps];
      const u = 1 - v - w;
      const mix = (from: Float32Array, axis: number): number => u * from[three[0] * 3 + axis]! + v * from[three[1] * 3 + axis]! + w * from[three[2] * 3 + axis]!;
      const nx = mix(ways, 0), ny = mix(ways, 1), nz = mix(ways, 2);
      const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (length < 1e-6) continue;
      see({ x: mix(places, 0), y: mix(places, 1), z: mix(places, 2), nx: nx / length, ny: ny / length, nz: nz / length }, () => {
        const shares = new Map<number, number>();
        three.forEach((vertex, corner) => {
          for (let lane = 0; lane < 4; lane += 1) {
            const share = [u, v, w][corner]! * skinWeight.getComponent(vertex, lane);
            if (share > 0) { const bone = bones[skinIndex.getComponent(vertex, lane)]!; shares.set(bone, (shares.get(bone) ?? 0) + share); }
          }
        });
        const four = [...shares].sort((one, other) => other[1] - one[1]).slice(0, 4);
        if (four.length === 0) four.push([bones[0]!, 1]);
        const sum = four.reduce((total, [, share]) => total + share, 0);
        while (four.length < 4) four.push([four[0]![0], 0]);
        return { bones: four.map(([bone]) => bone), shares: four.map(([, share]) => share / sum) };
      });
    }
  }
}

/** The loose parts of clothes, one point in every cube: those that hang close to the body, and the others. */
function looseCloth(garments: readonly SkinnedMesh[], numberOf: (bone: Object3D) => number, springs: Swinging, body: readonly Point[], apart: number, close: number): { readonly close: Point[]; readonly further: Point[] } {
  const near = new Set<number>();
  for (const { x, y, z } of body) {
    const [cx, cy, cz] = [x, y, z].map(value => Math.floor(value / close)) as [number, number, number];
    for (let dx = -1; dx <= 1; dx += 1) for (let dy = -1; dy <= 1; dy += 1) for (let dz = -1; dz <= 1; dz += 1) near.add(keyOf(cx + dx, cy + dy, cz + dz));
  }
  const [taken, further] = [new Map<number, Point>(), new Map<number, Point>()];
  for (const mesh of garments) {
    pointsOn(mesh, numberOf, springs, true, apart, (place, carry) => {
      const key = cellOf(place, apart);
      const into = near.has(cellOf(place, close)) ? taken : further;
      if (!into.has(key)) into.set(key, { ...place, ...carry(), layer: 0 });
    });
  }
  return { close: [...taken.values()], further: [...further.values()] };
}

type Rod = readonly [Vector3, Vector3];
const RODS: readonly (readonly [VRMHumanBoneName, VRMHumanBoneName])[] = [
  ['hips', 'spine'], ['spine', 'chest'], ['chest', 'neck'], ['neck', 'head'],
  ...(['left', 'right'] as const).flatMap(side => [
    [`${side}UpperLeg`, `${side}LowerLeg`], [`${side}LowerLeg`, `${side}Foot`], [`${side}Foot`, `${side}Toes`],
    [`${side}UpperArm`, `${side}LowerArm`], [`${side}LowerArm`, `${side}Hand`], [`${side}Hand`, `${side}MiddleProximal`],
  ] as const),
  ['leftUpperLeg', 'rightUpperLeg'],
];
function rodsOf({ humanoid }: VRM): Rod[] {
  return RODS.flatMap(([from, to]): Rod[] => {
    const [a, b] = [humanoid.getRawBoneNode(from), humanoid.getRawBoneNode(to)];
    return a && b ? [[a.getWorldPosition(new Vector3()), b.getWorldPosition(new Vector3())]] : [];
  });
}

/** The inner side of a garment looks at the limb it is worn on. */
function facesIn({ x, y, z, nx, ny, nz }: Point, rods: readonly Rod[]): boolean {
  let nearest = Infinity;
  let facing = 1;
  for (const [from, to] of rods) {
    const [rx, ry, rz] = [to.x - from.x, to.y - from.y, to.z - from.z];
    const share = Math.min(1, Math.max(0, ((x - from.x) * rx + (y - from.y) * ry + (z - from.z) * rz) / (rx * rx + ry * ry + rz * rz || 1)));
    const [ax, ay, az] = [x - from.x - rx * share, y - from.y - ry * share, z - from.z - rz * share];
    const far = Math.hypot(ax, ay, az);
    if (far < nearest) { nearest = far; facing = (ax * nx + ay * ny + az * nz) / (far || 1); }
  }
  return facing < -0.35;
}

/** Leaves out what lies close below another mesh. */
function uncovered(points: readonly Point[], cover: number): Point[] {
  const wide = cover * 0.67;
  const cells = new Map<number, Point[]>();
  for (const point of points) {
    const key = cellOf(point, wide);
    const cell = cells.get(key);
    if (cell) cell.push(point); else cells.set(key, [point]);
  }
  return points.filter((point) => {
    const [i, j, k] = [point.x, point.y, point.z].map(value => Math.floor(value / wide)) as [number, number, number];
    for (let a = -2; a <= 2; a += 1) for (let b = -2; b <= 2; b += 1) for (let c = -2; c <= 2; c += 1) {
      for (const other of cells.get(keyOf(i + a, j + b, k + c)) ?? []) {
        if (other.layer === point.layer || other.nx * point.nx + other.ny * point.ny + other.nz * point.nz < 0.3) continue;
        const [x, y, z] = [other.x - point.x, other.y - point.y, other.z - point.z];
        const above = x * point.nx + y * point.ny + z * point.nz;
        if (above > 0.001 && above < cover && x * x + y * y + z * z - above * above < wide * wide * 0.5) return false;
      }
    }
    return true;
  });
}
