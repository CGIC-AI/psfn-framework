import { MathUtils, Quaternion, Vector3, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { clamp } from '../ease.js';
import type { Side } from '../hands.js';
import type { Region } from './figure.js';
import { Probe, type Shell } from './shell.js';

const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'] as const;
const THUMB = 0;
/** How fast an arm returns to its motion once nothing is in the way, in seconds. It gives way at once. */
const RETURN = 0.2;
/** How far a finger gets out of the way by stretching, at its middle joint, its last joint and its tip, in metres. */
const STRETCH = [0.005, 0.014, 0.026] as const;
/** Common radii where nothing can be measured, in metres. */
const USUAL = { finger: 0.008, palm: 0.013, arm: 0.036 } as const;
/** Further away than this, nothing can come close within one picture. */
const FAR = 0.06;
/** Radians a joint of a finger may stretch beyond straight, and bend more than the motion has it. */
const LIMITS = { beyond: [0.4, 0.15, 0.1], more: 0.5, thumb: 0.5 } as const;

/** A finger presses less than an arm. */
const FINGERTIP = 0.4;
/** How much each joint does to lift a finger. */
const LIFTS = [0.9, 0.25, 0] as const;

/** What an arm may meet. Its own upper arm always lies in its shoulder. */
const MEETS: Readonly<Record<Side, readonly Region[]>> = {
  left: ['torso', 'head', 'leftLeg', 'rightLeg', 'skirt', 'rightUpperArm'], right: ['torso', 'head', 'leftLeg', 'rightLeg', 'skirt', 'leftUpperArm'],
};

/** A piece of a hand or an arm: a rod with round ends. */
export interface Piece { readonly from: Vector3; readonly to: Vector3; readonly radius: number }

/** A point that is kept out of her. `along` says where it sits: 0 is the elbow, 1 the wrist, and all above belongs to the hand. */
interface Feeler {
  readonly along: number;
  readonly radius: number;
  /** How deep it may be, because a finger gets out of the way by itself. */
  readonly give: number;
  readonly start: Vector3;
  readonly read: (into: Vector3) => void;
  near: boolean;
}

interface Finger {
  readonly joints: readonly [Object3D, Object3D, Object3D];
  /** What each joint bends around, as its own bone sees it, and as the first one does. */
  readonly axes: readonly [Vector3, Vector3, Vector3];
  readonly start: readonly [Vector3, Vector3, Vector3, Vector3];
  readonly places: readonly [Vector3, Vector3, Vector3, Vector3];
  /** Radians each joint bends more than in the motion. */
  readonly bends: [number, number, number];
  readonly radius: number;
}

const at = (bone: Object3D, into: Vector3): Vector3 => into.setFromMatrixPosition(bone.matrixWorld);
const four = (): [Vector3, Vector3, Vector3, Vector3] => [new Vector3(), new Vector3(), new Vector3(), new Vector3()];

/** One arm from the shoulder to the fingertips, moved out of whatever it runs into. */
export class Arm {
  readonly pieces: readonly Piece[];
  /** Fingers that lie on something, from the thumb to the little one. */
  readonly resting = [false, false, false, false, false];
  /** How deep the arm may press the softest parts of her, in metres. */
  softness = 0.012;
  /** Her hand lies on her, so it is the other one that has to go. */
  blocked = false;
  /** Length of the hand, in metres. */
  readonly hand: number;
  /** Shoulder, elbow, wrist and knuckles: where the motion has them, and where they can be. */
  private readonly start = four();
  private readonly joints = four();
  /** How far elbow, wrist and knuckles are off, as her chest sees it. */
  private readonly off = [new Vector3(), new Vector3(), new Vector3()] as const;
  private readonly lengths: [number, number, number] = [0, 0, 0];
  private readonly feelers: readonly Feeler[];
  private readonly fingers: readonly (Finger | null)[];
  /** What the knuckles look away from, and how the hand has turned since the motion. */
  private readonly palm = new Vector3();
  private readonly turned = new Quaternion();
  private readonly probe = new Probe();

  /** Null when she has no such arm. She has to stand at rest. */
  static of(vrm: VRM, side: Side, shell: Shell, size: number): Arm | null {
    const bone = (name: VRMHumanBoneName): Object3D | null => vrm.humanoid.getRawBoneNode(name);
    const chest = bone('upperChest') ?? bone('chest') ?? bone('spine');
    const [upper, lower, hand, knuckle] = [bone(`${side}UpperArm`), bone(`${side}LowerArm`), bone(`${side}Hand`), bone(`${side}MiddleProximal`) ?? bone(`${side}IndexProximal`)];
    return chest && upper && lower && hand && knuckle ? new Arm(side, shell, chest, [upper, lower, hand, knuckle], bone, size) : null;
  }

  private constructor(
    private readonly side: Side, private readonly shell: Shell, private readonly chest: Object3D,
    private readonly bones: readonly [Object3D, Object3D, Object3D, Object3D], bone: (name: VRMHumanBoneName) => Object3D | null, size: number,
  ) {
    const thickness = (names: readonly VRMHumanBoneName[], from: Vector3, to: Vector3, usual: number, flat?: Vector3): number =>
      measure(shell, names, from, to, flat) ?? usual * size;
    const { start, joints } = this;
    bones.forEach((one, joint) => at(one, start[joint]!));
    const [, elbow, wrist, knuckle] = start;
    this.hand = wrist.distanceTo(knuckle);
    const out = side === 'left' ? 1 : -1;
    this.fingers = FINGERS.map((finger, number): Finger | null => {
      const names = (number === THUMB ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal']).map(joint => `${side}${finger}${joint}` as VRMHumanBoneName);
      const [first, second, third] = names.map(bone);
      if (!first || !second || !third) return null;
      const three = [first, second, third] as const;
      const places = four();
      three.forEach((joint, step) => at(joint, places[step]!));
      // She stands with her palms down, so a finger bends around an axis that points to her front.
      const axes = three.map(joint => new Vector3(0, 0, -out).applyQuaternion(joint.getWorldQuaternion(new Quaternion()).invert())) as [Vector3, Vector3, Vector3];
      return { joints: three, axes, start: places, places: four(), bends: [0, 0, 0], radius: thickness(names, places[0], places[2], USUAL.finger) };
    });
    this.feelPalm();
    const arm = thickness([`${side}LowerArm`], elbow, wrist, USUAL.arm);
    const narrow = thickness([`${side}LowerArm`], elbow.clone().lerp(wrist, 0.7), wrist, USUAL.arm * 0.7);
    const palm = thickness([`${side}Hand`], wrist, knuckle, USUAL.palm, this.palm);
    const feel = (along: number, radius: number, give: number, read: Feeler['read']): Feeler => ({ along, radius, give, read, start: new Vector3(), near: true });
    const between = (one: Vector3, other: Vector3, share: number) => (into: Vector3): void => { into.copy(one).lerp(other, share); };
    this.feelers = [
      ...[0, 0.18, 0.36, 0.54, 0.72, 0.9].map(share => feel(share, arm + (narrow - arm) * share, 0, between(elbow, wrist, share))),
      ...this.fingers.flatMap((finger, number) => (finger && number !== THUMB ? [0.45, 0.95].map(share => feel(1 + share, palm, 0, between(wrist, finger.start[0], share))) : [])),
      ...this.fingers.flatMap(finger => (finger ? STRETCH.map((give, step) => feel(2, finger.radius, give * size, between(finger.start[step + 1]!, finger.start[step + 1]!, 0))) : [])),
      feel(2, palm, 0, between(knuckle, knuckle, 0)),
    ];
    this.pieces = [
      { from: joints[1], to: joints[2], radius: narrow },
      ...this.fingers.flatMap((finger, number): Piece[] => finger ? [
        ...(number === THUMB ? [] : [{ from: joints[2], to: finger.places[0], radius: palm }]),
        { from: finger.places[0], to: finger.places[1], radius: finger.radius }, { from: finger.places[1], to: finger.places[3], radius: finger.radius },
      ] : []),
    ];
  }

  /** Where the wrist is for now. */
  get wrist(): Vector3 { return this.joints[2]; }

  /** Forgets what was in the way. */
  reset(): void { for (const gone of this.off) gone.set(0, 0, 0); }

  /** Takes the pose of the motion, moved by what was in the way a moment ago. */
  begin(dt: number): void {
    const { bones, start, joints, off, lengths, fingers } = this;
    bones.forEach((bone, joint) => { joints[joint]!.copy(at(bone, start[joint]!)); });
    for (let part = 0; part < 3; part += 1) lengths[part] = start[part]!.distanceTo(start[part + 1]!);
    for (const finger of fingers) {
      if (!finger) continue;
      finger.joints.forEach((joint, step) => at(joint, finger.start[step]!));
      // Most files do not say where a finger ends.
      finger.start[3].copy(finger.start[2]).multiplyScalar(1.85).addScaledVector(finger.start[1], -0.85);
    }
    for (const feeler of this.feelers) { feeler.read(feeler.start); feeler.near = true; }
    this.feelPalm();
    this.chest.getWorldQuaternion(chestTurn);
    this.turned.identity();
    if (off.every(gone => gone.lengthSq() < 1e-12)) return;
    const left = Math.exp(-dt / RETURN);
    off.forEach((gone, joint) => { joints[joint + 1]!.add(way.copy(gone).multiplyScalar(left).applyQuaternion(chestTurn)); });
    this.settle();
  }

  /** Once around: every feeler that is too deep pushes the arm, which then finds its shape again. */
  avoidBody(): void {
    const { shell, joints, probe, side, palm, turned } = this;
    this.blocked = false;
    for (const feeler of this.feelers) {
      if (!feeler.near) continue;
      const { along } = feeler;
      if (along < 1) place.copy(joints[1]).lerp(joints[2], along); else this.carry(feeler.start, place);
      if (!shell.ask(place, MEETS[side], probe) || probe.distance > FAR) { feeler.near = false; continue; }
      // A finger bends only towards the palm or away from it.
      const give = feeler.give && feeler.give * Math.abs(normal.copy(palm).applyQuaternion(turned).dot(probe.out));
      const deep = feeler.radius - give - this.softness * probe.soft - probe.distance;
      if (deep <= 0) continue;
      if (along >= 1) this.blocked = true;
      this.push(along, probe.out, deep);
    }
  }

  /** Moves the arm at one place, 0 the elbow and from 1 on the hand. */
  push(along: number, out: Vector3, amount: number): void {
    const { joints } = this;
    const share = along < 1 ? 1 / ((1 - along) ** 2 + along ** 2) : 1;
    if (along < 1) joints[1].addScaledVector(out, amount * (1 - along) * share);
    const hand = along < 1 ? amount * along * share : amount;
    joints[2].addScaledVector(out, hand);
    joints[3].addScaledVector(out, hand);
    this.settle();
  }

  /** Takes the fingers along, so that the other hand can feel them where they are now. */
  takeFingers(): void {
    for (const finger of this.fingers) finger?.start.forEach((start, step) => { this.carry(start, finger.places[step]!); });
  }

  /** Turns the bones so that the arm is where it can be. */
  finish(): void {
    const { bones, start, joints, off } = this;
    this.chest.getWorldQuaternion(chestTurn).invert();
    let moved = 0;
    off.forEach((gone, joint) => { moved = Math.max(moved, gone.copy(joints[joint + 1]!).sub(start[joint + 1]!).length()); gone.applyQuaternion(chestTurn); });
    if (moved < 1e-5) { for (const gone of off) gone.set(0, 0, 0); return; }
    const turns = [0, 1, 2].map(part => bones[part]!.getWorldQuaternion(new Quaternion()).premultiply(
      between.setFromUnitVectors(way.copy(start[part + 1]!).sub(start[part]!).normalize(), aside.copy(joints[part + 1]!).sub(joints[part]!).normalize())));
    turns.forEach((turn, part) => {
      const bone = bones[part]!;
      if (bone.parent) { bone.parent.updateWorldMatrix(part > 0, false); bone.quaternion.copy(bone.parent.getWorldQuaternion(between).invert()).multiply(turn); }
      bone.updateWorldMatrix(false, false);
    });
    bones[0].updateMatrixWorld(true);
  }

  /** Lets every finger lie on what it would sink into, her own body or the other hand. `lifts` are degrees it rises from there. */
  restFingers(other: readonly Piece[], lifts: readonly number[]): void {
    this.fingers.forEach((finger, number) => {
      if (!finger) return;
      const { joints, start, places, radius, bends } = finger;
      bends.fill(0);
      joints.forEach((joint, step) => at(joint, start[step]!));
      start[3].copy(start[2]).multiplyScalar(1.85).addScaledVector(start[1], -0.85);
      axis.copy(finger.axes[0]).transformDirection(joints[0].matrixWorld);
      let touches = false;
      for (let round = 0; round < 3; round += 1) {
        let free = true;
        for (let step = 1; step < 4; step += 1) {
          bend(finger, axis);
          const point = places[step]!;
          const known = this.shell.ask(point, MEETS[this.side], this.probe);
          let distance = known ? this.probe.distance + this.softness * this.probe.soft * FINGERTIP : Infinity;
          normal.copy(this.probe.out);
          for (const piece of other) {
            const far = toRod(point, piece, way) - piece.radius;
            if (far < distance) { distance = far; normal.copy(way); }
          }
          if (distance < radius + 0.004) touches = true;
          const deep = radius - distance;
          if (deep <= 0.0002) continue;
          free = false;
          if (number === THUMB) { this.turnThumb(finger, point, normal, deep); continue; }
          // Every joint before this point helps as much as it moves it.
          let sum = 0;
          const levers = [0, 1, 2].map((joint) => {
            const lever = joint < step ? aside.copy(point).sub(places[joint]!).cross(axis).negate().dot(normal) : 0;
            sum += lever * lever;
            return lever;
          });
          if (sum < radius * radius * 0.5) continue;
          levers.forEach((lever, joint) => {
            const bent = signedBend(finger, joint, axis);
            bends[joint] = clamp(bends[joint]! + deep * lever / sum, Math.min(0, -bent - LIMITS.beyond[joint]!), LIMITS.more);
          });
        }
        if (free) break;
      }
      this.resting[number] = touches;
      const lift = MathUtils.degToRad(touches ? lifts[number] ?? 0 : 0);
      LIFTS.forEach((share, step) => { bends[step]! -= lift * share; });
      if (number !== THUMB) joints.forEach((joint, step) => { if (bends[step]) joint.quaternion.multiply(between.setFromAxisAngle(finger.axes[step]!, bends[step]!)); });
      joints[0].updateMatrixWorld(true);
    });
  }

  /** A thumb turns any way at its root. */
  private turnThumb({ joints: [root], start, places }: Finger, point: Vector3, out: Vector3, deep: number): void {
    way.copy(point).sub(places[0]);
    const length = way.length();
    if (length < 1e-4 || !root.parent) return;
    aside.copy(way).addScaledVector(out, deep);
    between.setFromUnitVectors(way.divideScalar(length), aside.normalize());
    between.slerp(still, 1 - Math.min(1, LIMITS.thumb / Math.max(1e-6, between.angleTo(still))));
    for (let step = 1; step < 4; step += 1) start[step]!.sub(start[0]).applyQuaternion(between).add(start[0]);
    root.getWorldQuaternion(turn).premultiply(between);
    root.quaternion.copy(root.parent.getWorldQuaternion(between).invert()).multiply(turn);
    root.updateWorldMatrix(false, false);
  }

  /** The bones keep their lengths: the wrist is where it has to be, and the elbow as close as it can to where it was. */
  private settle(): void {
    const [shoulder, elbow, wrist, knuckle] = this.joints;
    const [upper, lower, hand] = this.lengths;
    way.copy(wrist).sub(shoulder);
    const wanted = way.length() || 1e-6;
    const far = clamp(wanted, Math.abs(upper - lower) + 1e-4, (upper + lower) * 0.9999);
    way.divideScalar(wanted);
    if (far !== wanted) { wrist.addScaledVector(way, far - wanted); knuckle.addScaledVector(way, far - wanted); }
    const along = (upper * upper - lower * lower + far * far) / (2 * far);
    aside.copy(elbow).sub(shoulder);
    aside.addScaledVector(way, -aside.dot(way));
    if (aside.lengthSq() < 1e-12) aside.set(0, 0, -1).addScaledVector(way, way.z);
    elbow.copy(shoulder).addScaledVector(way, along).addScaledVector(aside.normalize(), Math.sqrt(Math.max(0, upper * upper - along * along)));
    way.copy(knuckle).sub(wrist).normalize();
    knuckle.copy(wrist).addScaledVector(way, hand);
    this.turned.setFromUnitVectors(aside.copy(this.start[3]).sub(this.start[2]).normalize(), way);
  }

  private feelPalm(): void {
    const [index, little] = [this.fingers[1], this.fingers[4]];
    if (!index || !little) { this.palm.set(0, 1, 0); return; }
    this.palm.copy(index.start[0]).sub(this.start[2]).cross(way.copy(little.start[0]).sub(this.start[2])).normalize();
  }

  /** Where the hand takes a point that the motion has at `from`. */
  private carry(from: Vector3, into: Vector3): void {
    into.copy(from).sub(this.start[2]).applyQuaternion(this.turned).add(this.joints[2]);
  }
}

/** Places the joints of a finger as far as they are bent. */
function bend({ start, places, bends }: Finger, around: Vector3): void {
  places[0].copy(start[0]);
  let sum = 0;
  for (let step = 0; step < 3; step += 1) {
    sum += bends[step]!;
    places[step + 1]!.copy(start[step + 1]!).sub(start[step]!).applyAxisAngle(around, sum).add(places[step]!);
  }
}

/** Radians that a joint is bent in the motion; the first one is left to its limits. */
function signedBend({ start }: Finger, joint: number, around: Vector3): number {
  if (joint === 0) return 0;
  way.copy(start[joint]!).sub(start[joint - 1]!).normalize();
  aside.copy(start[joint + 1]!).sub(start[joint]!).normalize();
  return Math.atan2(way.cross(aside).dot(around), place.copy(start[joint]!).sub(start[joint - 1]!).normalize().dot(aside));
}

/** Metres from a point to a rod without its radius. `out` gets the way from the rod to the point. */
export function toRod(point: Vector3, { from, to }: Piece, out: Vector3): number {
  const x = to.x - from.x, y = to.y - from.y, z = to.z - from.z;
  const share = clamp(((point.x - from.x) * x + (point.y - from.y) * y + (point.z - from.z) * z) / (x * x + y * y + z * z || 1), 0, 1);
  out.set(point.x - from.x - x * share, point.y - from.y - y * share, point.z - from.z - z * share);
  const length = out.length();
  if (length > 1e-6) out.divideScalar(length); else out.set(0, 1, 0);
  return length;
}

/** The usual distance of her skin from a rod: all around it, or only towards the palm and the back of a hand. */
function measure({ outside }: Shell, names: readonly VRMHumanBoneName[], from: Vector3, to: Vector3, flat?: Vector3): number | null {
  const [point, rod] = [new Vector3(), to.clone().sub(from)];
  const sizes: number[] = [];
  for (let spot = 0; spot < outside.count; spot += 1) {
    const name = outside.humanBones[spot];
    if (!name || !names.includes(name)) continue;
    point.fromArray(outside.positions, spot * 3).sub(from);
    const share = point.dot(rod) / rod.lengthSq();
    if (share < 0 || share > 1) continue;
    sizes.push(flat ? Math.abs(point.dot(flat)) : point.addScaledVector(rod, -share).length());
  }
  return sizes.length < 6 ? null : sizes.sort((one, other) => one - other)[sizes.length >> 1]!;
}

const way = new Vector3();
const aside = new Vector3();
const place = new Vector3();
const normal = new Vector3();
const axis = new Vector3();
const turn = new Quaternion();
const between = new Quaternion();
const chestTurn = new Quaternion();
const still = new Quaternion();
