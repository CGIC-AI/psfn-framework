import { Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import { VRMSpringBoneCollider, VRMSpringBoneColliderShape, type VRM, type VRMSpringBoneColliderGroup } from '@pixiv/three-vrm';
import { approach, clamp } from '../ease.js';
import { SIDES } from '../hands.js';
import type { Room } from './room.js';

/** Cloth runs straight from one line of springs to the next, so those stay further away: from a leg, as a share of its flesh, and from a seat, in metres. */
const THICK = 1.65;
const ABOVE = 0.02;
/** Of two ways out of a seat the one upwards is taken, unless the front is this much nearer. */
const UPWARDS = 0.25;
/** Cloth of many points lies closer: shares of the radius that lines of springs need. */
const SNUG = { hip: 0.6, knee: 0.85 } as const;
/** What points down this much, as a share of its length, belongs to a skirt and not to a tail. */
const DOWN = 0.8;
/** So many rolls make a seat. */
const ROLLS = 4;
/** How a line of skirt bones is laid: how close it keeps from hip to knee and below, as shares of what springs need, how high it keeps above a seat on top of that, in metres, the turns that are tried, in radians, and the seconds it takes. */
const LAY = { thigh: [0.7, 1.35], shin: [1.3, 1.3], seat: 0.025, bent: 0.4, from: -0.5, to: 1.9, by: 0.08, seconds: 0.09 } as const;

/** Between the middles of these bones. */
interface Rod { readonly from: readonly Object3D[]; readonly to: readonly Object3D[]; readonly start: Vector3; readonly end: Vector3; readonly radius: number; readonly snug: readonly [number, number] }
interface Block { readonly place: Vector3; readonly turn: Quaternion; readonly back: Quaternion; readonly half: Vector3 }

/** A bone of a skirt, the axis in its parent around which it rises away from her, and how far it does, counted from where it rests. */
interface Link { readonly bone: Object3D; readonly rest: Quaternion; readonly axis: Vector3; readonly next: Vector3; lift: number }

/** Her legs and the seat, as loose cloth feels them. */
class LapShape extends VRMSpringBoneColliderShape {
  get type(): 'lap' { return 'lap'; }
  seat: Block | null = null;
  /** For bones that are laid and not swung, which may lie closer to her, but have cloth hanging between them on a seat. */
  snug = false;

  constructor(readonly legs: readonly Rod[]) { super(); }

  calculateCollision(_place: Matrix4, end: Vector3, radius: number, target: Vector3): number {
    let deep = this.inSeat(end, this.snug ? radius + LAY.seat : radius, target);
    for (const { start, end: tip, radius: wide, snug: [hip, knee] } of this.legs) {
      along.copy(tip).sub(start);
      const share = clamp(way.copy(end).sub(start).dot(along) / along.lengthSq(), 0, 1);
      way.addScaledVector(along, -share);
      const thick = this.snug ? wide * (hip + (knee - hip) * share) : wide;
      const inside = thick + radius - way.length();
      if (inside > deep) { deep = inside; target.copy(way).normalize(); }
    }
    return -deep;
  }

  /** How deep a point is in the seat, and the way out. */
  private inSeat(end: Vector3, radius: number, target: Vector3): number {
    const { seat } = this;
    if (!seat) return 0;
    way.copy(end).sub(seat.place).applyQuaternion(seat.back);
    const up = seat.half.y + radius - way.y;
    const [x, z] = [seat.half.x + radius - Math.abs(way.x), seat.half.z + radius - Math.abs(way.z)];
    if (up <= 0 || x <= 0 || z <= 0 || way.y < -seat.half.y) return 0;
    const side = Math.min(x, z);
    if (up * UPWARDS <= side) { target.set(0, 1, 0); return up; }
    if (x < z) target.set(Math.sign(way.x), 0, 0); else target.set(0, 0, Math.sign(way.z));
    target.applyQuaternion(seat.turn);
    return side;
  }
}
const [way, along] = [new Vector3(), new Vector3()];

/**
 * Keeps a skirt on her lap and on the seat. The balls that a file has on its legs are made for standing, and no file knows
 * of furniture.
 */
export class Lap {
  /** For every joint that swings, while she sits down, sits or gets up. */
  readonly group: VRMSpringBoneColliderGroup;
  private readonly shape: LapShape;
  /** The lines of bones that her skirt hangs on, from the waist down. */
  private readonly lines: readonly (readonly Link[])[];
  /** 1 while it lies on her lap, 0 when it hangs as it likes. */
  laid = 0;

  /** She has to stand at rest. `flesh` is how thick her thighs are, from the bone to the back. */
  constructor(vrm: VRM, flesh: number) {
    const { humanoid } = vrm;
    const bone = (name: Parameters<typeof humanoid.getRawBoneNode>[0]): Object3D => humanoid.getRawBoneNode(name)!;
    const rod = (from: readonly Object3D[], to: readonly Object3D[], radius: number, snug: Rod['snug']): Rod => ({ from, to, start: new Vector3(), end: new Vector3(), radius, snug });
    const [hips, knees, ankles] = (['UpperLeg', 'LowerLeg', 'Foot'] as const).map(part => SIDES.map(side => bone(`${side}${part}`))) as [Object3D[], Object3D[], Object3D[]];
    this.shape = new LapShape([
      ...SIDES.flatMap((_, at) => [rod([hips[at]!], [knees[at]!], flesh * THICK, LAY.thigh), rod([knees[at]!], [ankles[at]!], flesh * THICK * 0.9, LAY.shin)]),
      // Cloth is stretched from one thigh to the other; a single line of springs would drop in between.
      rod(hips, knees, flesh * THICK, LAY.thigh),
    ]);
    this.group = { name: 'her lap', colliders: [new VRMSpringBoneCollider(this.shape)] };
    this.lines = linesOf(bone('hips'), hips, new Set(Object.values(humanoid.humanBones).map(({ node }) => node)));
  }

  /**
   * Lays the bones of her skirt over her legs and onto the seat, one after the other down each line. Springs alone would
   * hold it out stiffly, and simulated cloth gets caught between her and the seat. Call it after `follow`, or with `sits`
   * false to let go of it. Bones whose springs the simulation has `replaced` go back to where they rest.
   */
  lay(dt: number, sits: boolean, replaced: boolean): void {
    if (!sits && this.laid === 0) return;
    this.shape.snug = true;
    this.laid = !sits && this.laid < 0.01 ? 0 : approach(this.laid, sits ? 1 : 0, dt, LAY.seconds);
    for (const line of this.lines) {
      const place = line[0]!.bone.getWorldPosition(new Vector3());
      let above = 0;
      for (const link of line) {
        const { bone, rest, axis, next } = link;
        bone.parent!.getWorldQuaternion(hung);
        const lift = (by: number): Vector3 => to.copy(next).applyQuaternion(rest).applyAxisAngle(axis, by - above).applyQuaternion(hung);
        const wanted = sits ? this.free(place, lift, above > LAY.bent ? LAY.from : 0) : 0;
        link.lift = approach(link.lift, wanted, dt, LAY.seconds);
        turn.setFromAxisAngle(axis, link.lift - above).multiply(rest);
        if (this.laid === 0) link.lift = 0;
        if (replaced) bone.quaternion.copy(rest);
        bone.quaternion.slerp(turn, this.laid);
        place.add(lift(link.lift));
        above = link.lift;
        bone.updateMatrix();
        bone.updateWorldMatrix(false, true);
      }
    }
    this.shape.snug = false;
  }

  /** The smallest turn that keeps a bone out of her and the seat. Where none does, the one that comes closest to it. */
  private free(place: Vector3, lift: (by: number) => Vector3, from: number): number {
    let best = { by: 0, deep: Infinity };
    for (let by = from; by <= LAY.to; by += LAY.by) {
      const end = lift(by);
      const deep = Math.max(...[0.5, 1].map(share => -this.shape.calculateCollision(nowhere, spot.copy(place).addScaledVector(end, share), 0, out)));
      if (deep <= 0) return by;
      if (deep < best.deep) best = { by, deep };
    }
    return best.by;
  }

  /** The same as round volumes, two ends with a radius each, for cloth that knows nothing else: her legs, and the seat as rolls side by side. */
  get volumes(): readonly (readonly number[])[] {
    const { legs, seat } = this.shape;
    const rolls = seat ? Array.from({ length: ROLLS }, (_, at) => {
      const { place, turn, half } = seat;
      const long = half.x >= half.z;
      const [far, wide] = long ? [half.x, half.z] : [half.z, half.x];
      const radius = Math.min(half.y, wide / 2);
      const aside = (at / (ROLLS - 1) * 2 - 1) * (wide - radius);
      const end = (way: 1 | -1): number[] => {
        const along = way * (far - radius);
        return [...new Vector3(long ? along : aside, half.y - radius, long ? aside : along).applyQuaternion(turn).add(place).toArray(), radius];
      };
      return [...end(-1), ...end(1)];
    }) : [];
    return [...legs.map(({ start, end, radius }) => [...start.toArray(), radius * SNUG.hip, ...end.toArray(), radius * SNUG.knee]), ...rolls];
  }

  /** Her legs and the seat as they are now. Every matrix has to be up to date. */
  follow(room: Room, seat: string): void {
    for (const { from, to, start, end } of this.shape.legs) {
      middle(from, start);
      middle(to, end);
    }
    const object = room.objects.find(({ id }) => id === room.anchor(seat)?.object);
    const world = object && room.place(object.id);
    if (!object || !world) { this.shape.seat = null; return; }
    const turn = new Quaternion(...world.q);
    this.shape.seat = { place: new Vector3(...world.p), turn, back: turn.clone().invert(), half: new Vector3(...object.size).multiplyScalar(0.5).addScalar(ABOVE) };
  }
}

const [to, spot, out, hung, turn, nowhere] = [new Vector3(), new Vector3(), new Vector3(), new Quaternion(), new Quaternion(), new Matrix4()];

/** Lines of bones that hang down all around her hips and are no part of her body. */
function linesOf(hips: Object3D, legs: readonly Object3D[], body: ReadonlySet<Object3D>): Link[][] {
  const middle = legs[0]!.getWorldPosition(new Vector3()).lerp(legs[1]!.getWorldPosition(new Vector3()), 0.5);
  return hips.children.filter(child => !body.has(child)).flatMap((root) => {
    const away = root.getWorldPosition(new Vector3()).sub(middle).setY(0);
    const around = new Vector3(0, -1, 0).cross(away).normalize();
    const line: Link[] = [];
    for (let bone = root; bone.children[0]; bone = bone.children[0]) {
      const back = bone.parent!.getWorldQuaternion(new Quaternion()).invert();
      line.push({ bone, rest: bone.quaternion.clone(), axis: around.clone().applyQuaternion(back), next: bone.children[0].position.clone(), lift: 0 });
    }
    const end = line.at(-1)?.bone.children[0]!.getWorldPosition(new Vector3()).sub(root.getWorldPosition(new Vector3()));
    return end && away.lengthSq() > 1e-8 && -end.y > end.length() * DOWN ? [line] : [];
  });
}

function middle(bones: readonly Object3D[], into: Vector3): void {
  into.set(0, 0, 0);
  for (const { matrixWorld } of bones) into.addScaledVector(way.setFromMatrixPosition(matrixWorld), 1 / bones.length);
}
