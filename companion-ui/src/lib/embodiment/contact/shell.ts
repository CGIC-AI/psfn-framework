import { Matrix4, Vector3, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { pause } from '../ease.js';
import { outsideOf, REGIONS, type Outside, type Region, type Swinging } from './figure.js';
import { Volume, type Reading } from './volume.js';

/** What a point in the room is told about her surface. */
export class Probe implements Reading {
  distance = Infinity;
  x = 0; y = 0; z = 0;
  spot = -1;
  /** The way out, of unit length. */
  readonly out = new Vector3();
  /** How soft she is there, 0 to 1. */
  soft = 0;
}

/** The regions that lie around each one. They close its open ends, but what is nearest to them is not for it to say. */
const AROUND: Readonly<Partial<Record<Region, readonly Region[]>>> = {
  torso: ['head', 'leftLeg', 'rightLeg', 'leftUpperArm', 'rightUpperArm'], head: ['torso'],
  leftLeg: ['torso'], rightLeg: ['torso'],
  leftUpperArm: ['torso', 'leftLowerArm'], rightUpperArm: ['torso', 'rightLowerArm'],
  leftLowerArm: ['leftUpperArm', 'leftHand'], rightLowerArm: ['rightUpperArm', 'rightHand'],
  skirt: ['torso', 'leftLeg', 'rightLeg', 'hem'],
};
const BONES: Readonly<Partial<Record<Region, readonly VRMHumanBoneName[]>>> = {
  torso: ['hips', 'spine', 'chest', 'upperChest', 'neck'], head: ['head'],
  leftLeg: ['leftUpperLeg', 'leftLowerLeg', 'leftFoot'], rightLeg: ['rightUpperLeg', 'rightLowerLeg', 'rightFoot'],
  leftUpperArm: ['leftUpperArm'], rightUpperArm: ['rightUpperArm'], leftLowerArm: ['leftLowerArm'], rightLowerArm: ['rightLowerArm'],
  skirt: ['hips', 'leftUpperLeg', 'rightUpperLeg'],
};
/** Width of the grid, in metres for a figure of common size. */
const CELL = 0.012;
/** Numbers kept for each point of the surface in this pose: the way back to rest, then the way from there. */
const KEPT = 21;

interface Part {
  readonly volume: Volume;
  readonly region: number;
  /** Where the bones that lead to it begin, and who carries them. */
  readonly bones: readonly number[];
  /** The middle of what each of them carries, at rest and now. */
  readonly middles: readonly Vector3[]; readonly now: readonly Vector3[];
  /** A ball that holds all of it in any pose its first bone can take. */
  readonly middle: Vector3; readonly radius: number; readonly carrier: number;
}

/**
 * Her surface in the pose she has right now. Nothing is moved for it: a question from the room is carried back to where
 * she stands at rest, along the skin that is nearest, and is answered there.
 */
export class Shell {
  private readonly parts = new Map<Region, Part>();
  private readonly rest: readonly Matrix4[];
  /** From rest to now, for every bone, and back. */
  private readonly moved: readonly Matrix4[];
  private readonly back: readonly Matrix4[];
  private readonly kept: Float32Array;
  private readonly fresh: Uint32Array;
  private moment = 0;

  private constructor(readonly outside: Outside, private readonly vrm: VRM, private readonly size: number) {
    this.rest = outside.carriers.map(({ matrixWorld }) => matrixWorld.clone().invert());
    this.moved = this.rest.map(() => new Matrix4());
    this.back = this.rest.map(() => new Matrix4());
    this.kept = new Float32Array(outside.count * KEPT);
    this.fresh = new Uint32Array(outside.count);
  }

  /** She has to stand at rest, with every matrix up to date. */
  static async of(vrm: VRM, roles: Readonly<Record<string, string>>, springs: Swinging, size: number): Promise<Shell> {
    const shell = new Shell(outsideOf(vrm, roles, springs, size), vrm, size);
    for (const region of REGIONS) {
      // The page stays alive meanwhile; she is still at rest, because nobody shows her yet.
      await pause();
      shell.add(region);
    }
    shell.pose();
    return shell;
  }

  private add(region: Region): void {
    const { outside, vrm, size, parts } = this;
    const around = AROUND[region];
    if (!around) return;
    const mine = REGIONS.indexOf(region);
    const near = new Set([mine, ...around.map(one => REGIONS.indexOf(one))]);
    const [members, own]: [number[], number[]] = [[], []];
    for (let spot = 0; spot < outside.count; spot += 1) {
      if (near.has(outside.regions[spot]!)) members.push(spot);
      if (outside.regions[spot] === mine) own.push(spot);
    }
    if (own.length < 24) return;
    const nodes = (BONES[region] ?? []).flatMap((name) => { const node = vrm.humanoid.getRawBoneNode(name); return node ? [node as Object3D] : []; });
    const bones = nodes.map(node => outside.carriers.indexOf(node)).filter(bone => bone >= 0);
    if (bones.length === 0) bones.push(outside.bones[own[0]! * 4]!);
    const place = new Vector3();
    const middle = own.reduce((sum, spot) => sum.add(place.fromArray(outside.positions, spot * 3)), new Vector3()).divideScalar(own.length);
    const radius = Math.max(...own.map(spot => place.fromArray(outside.positions, spot * 3).distanceTo(middle)));
    const middles = bones.map((bone) => {
      const carried = own.filter(spot => outside.humanBones[spot] === outside.boneNames[bone]);
      return carried.reduce((sum, spot) => sum.add(place.fromArray(outside.positions, spot * 3)), new Vector3()).divideScalar(carried.length || 1);
    });
    parts.set(region, {
      middles, now: middles.map(one => one.clone()),
      volume: new Volume(outside, members, spot => outside.regions[spot] === mine, CELL * size), region: mine, bones, carrier: bones[0]!,
      // A leg that bends leaves the ball it has at rest.
      middle, radius: radius * (region.endsWith('Leg') ? 1.9 : 1.15) + CELL * size * 4,
    });
  }

  has(region: Region): boolean { return this.parts.has(region); }

  /** To be called when her bones have moved and their matrices are up to date. */
  pose(): void {
    this.moment += 1;
    this.outside.carriers.forEach((bone, at) => { this.moved[at]!.multiplyMatrices(bone.matrixWorld, this.rest[at]!); });
    for (const { bones, middles, now } of this.parts.values()) {
      bones.forEach((bone, at) => { this.back[bone]!.copy(this.moved[bone]!).invert(); now[at]!.copy(middles[at]!).applyMatrix4(this.moved[bone]!); });
    }
  }

  /** How far a point is from the nearest of these regions. False when it is near none of them. */
  ask({ x, y, z }: Vector3, regions: readonly Region[], into: Probe): boolean {
    into.distance = Infinity;
    for (const name of regions) {
      const part = this.parts.get(name);
      if (!part) continue;
      const ball = this.moved[part.carrier]!.elements;
      const { middle } = part;
      const dx = ball[0]! * middle.x + ball[4]! * middle.y + ball[8]! * middle.z + ball[12]! - x;
      const dy = ball[1]! * middle.x + ball[5]! * middle.y + ball[9]! * middle.z + ball[13]! - y;
      const dz = ball[2]! * middle.x + ball[6]! * middle.y + ball[10]! * middle.z + ball[14]! - z;
      if (dx * dx + dy * dy + dz * dz > part.radius * part.radius) continue;
      this.askPart(part, x, y, z);
      if (found.distance >= into.distance) continue;
      const from = found.spot * KEPT + 12;
      const { kept } = this;
      into.distance = found.distance;
      into.spot = found.spot;
      into.out.set(
        kept[from]! * found.x + kept[from + 3]! * found.y + kept[from + 6]! * found.z,
        kept[from + 1]! * found.x + kept[from + 4]! * found.y + kept[from + 7]! * found.z,
        kept[from + 2]! * found.x + kept[from + 5]! * found.y + kept[from + 8]! * found.z,
      ).normalize();
      into.soft = this.outside.soft[found.spot]!;
    }
    return into.spot >= 0 && into.distance < Infinity;
  }

  /** Tries the two bones that most likely brought the skin there, and follows the skin itself from then on. */
  private askPart({ volume, bones, now, region }: Part, x: number, y: number, z: number): void {
    const { outside: { regions }, kept } = this;
    found.distance = Infinity;
    found.spot = -1;
    let [first, second, near, next] = [0, -1, Infinity, Infinity];
    for (let at = 0; at < bones.length; at += 1) {
      const middle = now[at]!;
      const far = (middle.x - x) ** 2 + (middle.y - y) ** 2 + (middle.z - z) ** 2;
      if (far < near) { second = first; next = near; first = at; near = far; } else if (far < next) { second = at; next = far; }
    }
    for (let turn = 0; turn < 2; turn += 1) {
      const at = turn === 0 ? first : second;
      if (at < 0 || (turn === 1 && next === Infinity)) break;
      const b = this.back[bones[at]!]!.elements;
      volume.read(b[0]! * x + b[4]! * y + b[8]! * z + b[12]!, b[1]! * x + b[5]! * y + b[9]! * z + b[13]!, b[2]! * x + b[6]! * y + b[10]! * z + b[14]!, trial);
      for (let step = 0; step < 2 && trial.spot >= 0; step += 1) {
        const from = this.follow(trial.spot) * KEPT;
        volume.read(
          kept[from]! * x + kept[from + 3]! * y + kept[from + 6]! * z + kept[from + 9]!,
          kept[from + 1]! * x + kept[from + 4]! * y + kept[from + 7]! * z + kept[from + 10]!,
          kept[from + 2]! * x + kept[from + 5]! * y + kept[from + 8]! * z + kept[from + 11]!, trial);
      }
      if (trial.spot < 0 || regions[trial.spot] !== region || Math.abs(trial.distance) >= Math.abs(found.distance)) continue;
      this.follow(trial.spot);
      found.distance = trial.distance; found.spot = trial.spot;
      found.x = trial.x; found.y = trial.y; found.z = trial.z;
    }
  }

  /** How the skin at one point has moved, worked out when somebody first asks in this pose. */
  private follow(spot: number): number {
    if (this.fresh[spot] === this.moment) return spot;
    this.fresh[spot] = this.moment;
    const { outside: { bones, shares }, moved, kept } = this;
    sum.fill(0);
    for (let lane = 0; lane < 4; lane += 1) {
      const share = shares[spot * 4 + lane]!;
      if (share === 0) continue;
      const m = moved[bones[spot * 4 + lane]!]!.elements;
      for (let column = 0; column < 4; column += 1) for (let row = 0; row < 3; row += 1) sum[column * 3 + row]! += share * m[column * 4 + row]!;
    }
    const [a, b, c, d, e, f, g, h, i, tx, ty, tz] = sum as unknown as [number, number, number, number, number, number, number, number, number, number, number, number];
    const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
    const whole = 1 / (a * A + b * B + c * C);
    const to = spot * KEPT;
    kept[to] = A * whole; kept[to + 3] = B * whole; kept[to + 6] = C * whole;
    kept[to + 1] = (c * h - b * i) * whole; kept[to + 4] = (a * i - c * g) * whole; kept[to + 7] = (b * g - a * h) * whole;
    kept[to + 2] = (b * f - c * e) * whole; kept[to + 5] = (c * d - a * f) * whole; kept[to + 8] = (a * e - b * d) * whole;
    for (let row = 0; row < 3; row += 1) kept[to + 9 + row] = -(kept[to + row]! * tx + kept[to + 3 + row]! * ty + kept[to + 6 + row]! * tz);
    for (let at = 0; at < 9; at += 1) kept[to + 12 + at] = sum[at]!;
    return spot;
  }
}

const sum = new Float64Array(12);
const found: Reading = { distance: Infinity, x: 0, y: 0, z: 0, spot: -1 };
const trial: Reading = { distance: Infinity, x: 0, y: 0, z: 0, spot: -1 };
