import { Matrix4, Quaternion, SkinnedMesh, Vector3, type Bone, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { COMMON } from '../contact/contact.js';
import { approach, clamp, smoothstep } from '../ease.js';
import type { Figure } from '../framing.js';
import { SIDES, type Side } from '../hands.js';
import type { Sole } from './footwork.js';
import type { Standing } from './place.js';
import type { Build, Carriage, Source } from './travel.js';

/** How far a motion may turn and move her hips while her legs carry her somewhere, in radians and in shares of the length of a leg. */
const LOOSE = { turn: 0.3, seated: 0.12, far: 0.12 } as const;
/** A leg stays this far from straight, as a share of its length, unless the motion stretches it further. */
const STRAIGHT = 0.985;
/** On a walk, for every metre between her feet: how far hips, chest and arms turn, in radians. */
const SWAY = { hips: 0.2, chest: 0.34, arms: 0.75 } as const;
/** How far her hips go over the foot that carries her, as a share of its distance to the side, and how far she leans into a walk, in radians. */
const CARRY = 0.35;
const INTO = 0.05;
/** Where a hand lies on her thigh, from the hip to the knee, and how far its fingers turn inwards, in radians. */
const LAP = { along: 0.6, inward: 0.35, inside: 0.02, above: 0.02 } as const;
/** An arm that points down by this much of its length has nothing to do. */
const HANGS = { from: 0.55, to: 0.8 } as const;
/** More room on every side than this nobody takes, in metres: wider shoulders turn, and the desk of the studio leaves no more. */
const WIDEST = 0.245;
/** The room that somebody takes up, in metres. */
export interface Bulk { readonly radius: number; readonly height: number }
export const bulkOf = ({ halfWidth, crown, floor }: Figure): Bulk => ({ radius: Math.min(halfWidth, WIDEST), height: crown - floor });
/** Without skin to measure, what is below the joint of a leg, as a share of the length of a thigh. */
const FLESH = 0.17;

interface Part { readonly upper: Object3D; readonly lower: Object3D; readonly end: Object3D; readonly side: Side; readonly pole: Vector3 }
interface Joint { readonly place: Vector3; readonly turn: Quaternion }

const [first, second, third, along, hinge, other] = [new Vector3(), new Vector3(), new Vector3(), new Vector3(), new Vector3(), new Vector3()];
const [before, after] = [new Matrix4(), new Matrix4()];
const spin = new Quaternion();
const [ACROSS, UP] = [new Vector3(1, 0, 0), new Vector3(0, 1, 0)];

/**
 * Her legs when they carry her: each foot is put exactly where it has to be, and her hips go wherever both legs reach.
 * On a seat her hands find her lap. Everything here is seen from where she stands: x to her left, y up from the floor and
 * z to the front, whichever way the file looks.
 */
export class Legs {
  readonly build: Build;
  private readonly legs: readonly Part[];
  private readonly arms: readonly Part[];
  private readonly hips: Object3D;
  private readonly root: Object3D;
  private readonly front: 1 | -1;
  /** From where she stands to the root of her bones. */
  private readonly origin: Vector3;
  private readonly kept = new Map<Object3D, Quaternion>();
  private readonly hipsKept = new Vector3();
  private drop = 0;
  private walks = 0;
  private aside = 0;

  /** Null for a figure that lacks a limb. It has to be at rest, with every matrix up to date. */
  static of(vrm: VRM, figure: Figure): Legs | null {
    const bone = (name: VRMHumanBoneName): Object3D | null => vrm.humanoid.getNormalizedBoneNode(name);
    const part = (side: Side, [upper, lower, end]: readonly [VRMHumanBoneName, VRMHumanBoneName, VRMHumanBoneName], ahead: 1 | -1): Part[] => {
      const nodes = [bone(upper), bone(lower), bone(end)] as const;
      return nodes[0] && nodes[1]?.position.length() && nodes[2]?.position.length()
        ? [{ upper: nodes[0], lower: nodes[1], end: nodes[2], side, pole: new Vector3(0, 0, ahead) }] : [];
    };
    const legs = SIDES.flatMap(side => part(side, [`${side}UpperLeg`, `${side}LowerLeg`, `${side}Foot`], 1));
    // An elbow points back where a knee points forward.
    const arms = SIDES.flatMap(side => part(side, [`${side}UpperArm`, `${side}LowerArm`, `${side}Hand`], -1));
    return bone('hips') && legs.length === 2 && arms.length === 2 ? new Legs(vrm, figure, legs, arms) : null;
  }

  private constructor(private readonly vrm: VRM, figure: Figure, legs: readonly Part[], arms: readonly Part[]) {
    const { humanoid, meta } = vrm;
    this.front = meta.metaVersion === '0' ? -1 : 1;
    [this.legs, this.arms] = [legs, arms];
    this.hips = humanoid.getNormalizedBoneNode('hips')!;
    this.root = humanoid.normalizedHumanBonesRoot;
    this.origin = this.root.getWorldPosition(new Vector3()).sub(new Vector3(figure.x, figure.floor, figure.z));
    const ankles = legs.map(({ end }) => this.joint(end).place);
    const [left, right] = ankles.map(({ x, z }) => ({ x, z, yaw: 0 })) as [Standing, Standing];
    const [hips, thigh] = [this.joint(this.hips).place, this.joint(legs[0]!.upper).place];
    const long = legs[0]!.lower.position.length();
    const size = (figure.eyes - figure.hips) / COMMON;
    this.build = {
      ...bulkOf(figure), size,
      stance: { left, right }, hips: hips.y, ankle: ankles[0]!.y, above: hips.y - thigh.y, thigh: long, shin: legs[0]!.end.position.length(),
      under: fleshBelow(vrm, long) ?? long * FLESH,
    };
  }

  /** Before the motion moves her: gives back every bone. The mixer writes only what has changed since its last time. */
  restore(): void {
    if (this.kept.size === 0) return;
    this.hips.position.copy(this.hipsKept);
    for (const [bone, turn] of this.kept) bone.quaternion.copy(turn);
    this.kept.clear();
  }

  /** What the motion makes of her feet and hips. */
  read(): Source {
    const sole = ({ end }: Part): Sole => {
      const { place: { x, y, z }, turn } = this.joint(end);
      const ahead = first.set(0, 0, 1).applyQuaternion(turn);
      return { x, z, yaw: Math.atan2(ahead.x, ahead.z), lift: Math.max(0, y - this.build.ankle), pitch: 0 };
    };
    return { soles: { left: sole(this.legs[0]!), right: sole(this.legs[1]!) }, hips: this.joint(this.hips).place.y };
  }

  /** Puts hips, legs and idle arms where they belong. */
  carry(dt: number, { soles, weight, seated, seat, lean, pace }: Carriage): void {
    if (weight === 0) { this.drop = this.walks = this.aside = 0; return; }
    const { hips, build: { size, hips: height, stance, thigh, shin } } = this;
    this.hipsKept.copy(hips.position);
    const spine = this.bone('spine');
    const neck = this.bone('neck') ?? this.bone('head');
    this.walks = approach(this.walks, clamp(pace / (0.5 * size), 0, 1), dt, 0.12);
    const apart = (soles.left.z - soles.right.z) * this.walks;

    const { place, turn } = this.joint(hips);
    // How far the motion itself stretches each leg.
    const longest = this.legs.map(leg => Math.max((thigh + shin) * STRAIGHT, Math.min(this.joint(leg.upper).place.distanceTo(this.joint(leg.end).place), (thigh + shin) * 0.9995)));
    const calm = turn.clone();
    const most = LOOSE.turn + (LOOSE.seated - LOOSE.turn) * seated;
    const angle = calm.angleTo(new Quaternion());
    if (angle > most) calm.slerp(new Quaternion(), 1 - most / angle);
    calm.premultiply(spin.setFromAxisAngle(UP, -SWAY.hips * apart / size)).premultiply(spin.setFromAxisAngle(ACROSS, lean * 0.6 + INTO * this.walks));
    turn.slerp(calm, weight);

    const far = (thigh + shin) * LOOSE.far;
    const carrying = soles.left.lift > 0 ? soles.right : soles.right.lift > 0 ? soles.left : null;
    this.aside = approach(this.aside, carrying ? (carrying.x - (soles.left.x + soles.right.x) / 2) * CARRY * this.walks : 0, dt, 0.09);
    const middle = { x: (stance.left.x + stance.right.x) / 2, z: 0 };
    const stands = new Vector3(clamp(place.x, middle.x - far, middle.x + far) + this.aside, Math.min(place.y, height), clamp(place.z, -far, far));
    if (seat) stands.lerp(second.set(seat.x, seat.y, seat.z), seated);
    // No higher than both legs reach.
    const reach = Math.min(...this.legs.map(({ upper, side }, at) => {
      const joint = this.flip(third.copy(upper.position)).applyQuaternion(turn);
      const [x, z] = [stands.x + joint.x - soles[side].x, stands.z + joint.z - soles[side].z];
      return this.build.ankle + soles[side].lift + Math.sqrt(Math.max(0, longest[at]! ** 2 - x * x - z * z)) - joint.y;
    }));
    const drop = Math.max(0, stands.y - reach);
    this.drop = Math.max(drop, approach(this.drop, drop, dt, 0.08));
    stands.y -= this.drop;
    this.keep(hips);
    hips.position.copy(this.toRoot(place.lerp(stands, weight)));
    hips.quaternion.copy(this.flipTurn(turn));

    if (spine) this.turn(spine, UP, (SWAY.hips + SWAY.chest) * apart / size, ACROSS, lean * 0.4);
    if (neck) this.turn(neck, UP, -SWAY.chest * apart / size, ACROSS, -lean * 0.6);
    for (const leg of this.legs) this.stand(leg, soles[leg.side], weight);
    for (const arm of this.arms) {
      const hangs = this.hangs(arm);
      if (hangs === 0) continue;
      if (this.walks > 0.01) this.turn(arm.upper, ACROSS, (arm.side === 'left' ? 1 : -1) * SWAY.arms * apart / size * hangs, UP, 0);
      if (seated > 0) this.rest(arm, hangs * smoothstep(seated * 1.4));
    }
  }

  /** Puts her feet back in their places after something else has moved her hips. `free` are feet that somebody holds. */
  plant({ soles, weight }: Carriage, free: readonly Side[]): void {
    for (const leg of this.legs) if (!free.includes(leg.side)) this.stand(leg, soles[leg.side], weight);
  }

  private stand(leg: Part, { x, z, yaw, lift, pitch }: Sole, weight: number): void {
    const goal = new Vector3(x, this.build.ankle + lift, z);
    // Her knee goes where her toes point, and up when she sits.
    const pole = new Vector3(Math.sin(yaw), 0.25, Math.cos(yaw));
    this.bend(leg, goal, pole, new Quaternion().setFromAxisAngle(UP, yaw).multiply(spin.setFromAxisAngle(ACROSS, pitch)), weight);
  }

  /** A hand in her lap. */
  private rest(arm: Part, weight: number): void {
    const { build: { thigh, under } } = this;
    const leg = this.legs.find(({ side }) => side === arm.side)!;
    const [joint, knee] = [this.joint(leg.upper).place, this.joint(leg.lower).place];
    const out = arm.side === 'left' ? 1 : -1;
    const way = first.copy(knee).sub(joint).normalize();
    const pitch = -Math.asin(clamp(way.y, -1, 1));
    const goal = joint.lerp(knee, LAP.along).add(new Vector3(-out * LAP.inside, under + LAP.above * thigh / 0.36, 0));
    const yaw = -out * (Math.PI / 2 + LAP.inward);
    const turn = new Quaternion().setFromAxisAngle(ACROSS, pitch).multiply(spin.setFromAxisAngle(UP, yaw));
    this.bend(arm, goal, new Vector3(out * 0.55, -0.35, -1), turn, weight);
  }

  private hangs({ upper, end }: Part): number {
    const way = this.joint(end).place.sub(this.joint(upper).place).normalize();
    return smoothstep((-way.y - HANGS.from) / (HANGS.to - HANGS.from));
  }

  /** Two bones with a hinge between them, so that the end is at `goal` and the hinge points towards `pole`. */
  private bend({ upper, lower, end, pole: rest }: Part, goal: Vector3, pole: Vector3, turn: Quaternion, weight: number): void {
    const { place: root } = this.joint(upper);
    const above = upper.parent === this.root ? new Quaternion() : this.joint(upper.parent!).turn;
    const [a, b] = [lower.position.length(), end.position.length()];
    const way = along.copy(goal).sub(root);
    const far = clamp(way.length(), Math.abs(a - b) + 1e-3, (a + b) * 0.9999);
    way.normalize();
    const forward = (a * a - b * b + far * far) / (2 * far);
    const aside = Math.sqrt(Math.max(0, a * a - forward * forward));
    hinge.crossVectors(way, pole).normalize();
    const out = second.crossVectors(hinge, way);
    const elbow = third.copy(way).multiplyScalar(forward).addScaledVector(out, aside);
    const tip = way.multiplyScalar(far).sub(elbow).normalize();
    elbow.normalize();
    const turned = (bone: Object3D, rod: Vector3): Quaternion => {
      const was = this.flip(first.copy(bone.position)).normalize();
      basis(was, other.crossVectors(was, rest), before);
      basis(rod, hinge, after);
      return new Quaternion().setFromRotationMatrix(after.multiply(before.transpose()));
    };
    const [one, two] = [turned(lower, elbow), turned(end, tip)];
    const set = (bone: Object3D, parent: Quaternion, own: Quaternion): void => {
      this.keep(bone);
      bone.quaternion.slerp(this.flipTurn(parent.clone().invert().multiply(own)), weight).normalize();
    };
    set(upper, above, one);
    set(lower, one, two);
    set(end, two, turn);
  }

  /** Turns a bone around two axes of its parent. */
  private turn(bone: Object3D, axis: Vector3, angle: number, then: Vector3, more: number): void {
    this.keep(bone);
    bone.quaternion.premultiply(this.flipTurn(new Quaternion().setFromAxisAngle(axis, angle))).premultiply(this.flipTurn(new Quaternion().setFromAxisAngle(then, more)));
  }

  private bone(name: VRMHumanBoneName): Object3D | null { return this.vrm.humanoid.getNormalizedBoneNode(name); }

  private keep(bone: Object3D): void { if (!this.kept.has(bone)) this.kept.set(bone, bone.quaternion.clone()); }

  /** Where a bone is and how it is turned, seen from where she stands. */
  private joint(bone: Object3D): Joint {
    const place = new Vector3();
    const turn = new Quaternion();
    for (let at: Object3D | null = bone; at && at !== this.root; at = at.parent) {
      place.applyQuaternion(at.quaternion).add(at.position);
      turn.premultiply(at.quaternion);
    }
    return { place: this.flip(place).add(this.origin), turn: this.flipTurn(turn) };
  }

  private toRoot(place: Vector3): Vector3 { return this.flip(place.sub(this.origin)); }
  /** A file that looks along -z is turned by half a turn, and back by the same. */
  private flip(way: Vector3): Vector3 { return way.set(way.x * this.front, way.y, way.z * this.front); }
  private flipTurn(turn: Quaternion): Quaternion { return turn.set(turn.x * this.front, turn.y, turn.z * this.front, turn.w); }
}

/** A frame around a rod, with `axis` as close to one side of it as it can be. */
function basis(rod: Vector3, axis: Vector3, into: Matrix4): void {
  axis.addScaledVector(rod, -axis.dot(rod)).normalize();
  into.makeBasis(rod, new Vector3().crossVectors(axis, rod), axis);
}

/** How thick the back of her thighs is, close to her hips: on that she sits. Null without a skin. */
function fleshBelow(vrm: VRM, thigh: number): number | null {
  const point = new Vector3();
  let most = 0;
  for (const side of SIDES) {
    const bone = vrm.humanoid.getRawBoneNode(`${side}UpperLeg`);
    const joint = bone?.getWorldPosition(new Vector3());
    if (!bone || !joint) continue;
    vrm.scene.traverse((mesh) => {
      if (!(mesh instanceof SkinnedMesh)) return;
      const { geometry: { attributes: { position, skinIndex, skinWeight } }, skeleton: { bones } } = mesh;
      const mine = bones.indexOf(bone as Bone);
      if (mine < 0 || !position || !skinIndex || !skinWeight) return;
      for (let at = 0; at < position.count; at += 1) {
        const lane = [0, 1, 2, 3].findIndex(one => skinIndex.getComponent(at, one) === mine);
        if (lane < 0 || skinWeight.getComponent(at, lane) < 0.5) continue;
        mesh.applyBoneTransform(at, point.fromBufferAttribute(position, at)).applyMatrix4(mesh.matrixWorld).sub(joint);
        // At rest she looks along +z, whichever way the file does.
        if (point.y < 0 && point.y > -thigh * 0.3) most = Math.max(most, -point.z);
      }
    });
  }
  return most > 0 ? Math.min(most, thigh * 0.4) : null;
}
