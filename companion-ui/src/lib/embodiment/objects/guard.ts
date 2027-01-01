import type { Shape } from '@dimforge/rapier3d-compat';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { clamp } from '../ease.js';
import { newPose, UP, type Pose } from './pose.js';
import type { Hit, ObjectRoom } from './room.js';

/** An arm as the room sees it: each part starts at its joint. */
export interface ArmPose { readonly upper: Pose; readonly lower: Pose; readonly hand: Pose }
export const newArm = (): ArmPose => ({ upper: newPose(), lower: newPose(), hand: newPose() });

/** What of an arm meets the furniture. */
export interface ArmShapes {
  readonly hand: Shape;
  /** The middle of the hand as the wrist sees it. */
  readonly palm: Vector3;
  /** A rod along y from the elbow to the wrist. */
  readonly forearm: Shape;
}

/** An arm stays so far away from what it lies on, in metres. */
const SKIN = 0.002;
/** No part of an arm goes further than this before it looks again, in metres. Less than half of its thickness. */
const STRIDE = 0.02;
const MOST_STRIDES = 16;
/** So often it slides on along another surface, and looks for a place that is free. */
const SLIDES = 3;
const TRIES = 8;
/** An elbow gives way to the side by this much at most, in radians, before the wrist has to. */
const ASIDE = 1.1;
/** How soon an arm that is free again is back where it shall be, in seconds, and how fast at most, in metres per second. */
const RETURN = 0.09;
const FASTEST = 2.5;
/** What is left of a detour and is smaller than this is over, in metres and radians. */
const OVER = 2e-4;
/** A shoulder that went this far in one step was put somewhere else, in metres. */
const ELSEWHERE = 0.25;
const NONE = new Quaternion();

/** An arm by the place of its wrist, the side its elbow points to, and the turn of its hand. */
interface Way { readonly wrist: Vector3; readonly pole: Vector3; readonly hand: Quaternion }
type Lengths = readonly [upper: number, lower: number];

/**
 * Keeps an arm out of what stands in the room. It follows the arm of the solved pose from where it was: it stops before
 * a surface, slides along it, and bends its elbow away. While nothing is in the way it leaves the pose as it is.
 */
export class ArmGuard {
  /** Something held the arm back in its last step. */
  blocked = false;
  /** Where the arm really is; null before the first step. */
  private at: Way | null = null;
  private readonly shoulder = new Vector3();
  /** Nobody has compared it with the solved pose yet. */
  private fresh = false;
  /** What is between there and the solved pose: the way of the wrist, the turn of the elbow and that of the hand. */
  private readonly off = new Vector3();
  private aside = 0;
  private readonly turned = new Quaternion();
  /** The side to which the elbow of the solved arm points, kept for one that is straight. */
  private readonly bend = new Vector3(0, -1, 0);

  constructor(private readonly room: ObjectRoom, private readonly shapes: ArmShapes) {}

  /** Goes on from where something else has brought the arm. */
  begin(arm: ArmPose): Way {
    poleOf(arm, this.bend);
    this.shoulder.copy(arm.upper.place);
    this.fresh = true;
    return this.at = { wrist: arm.hand.place.clone(), pole: this.bend.clone(), hand: arm.hand.turn.clone() };
  }

  /** Changes the solved arm into one that is possible. False when it was so already. */
  constrain(arm: ArmPose, dt: number): boolean {
    const { shoulder, off, turned } = this;
    const { upper: { place: root }, lower: { place: elbow }, hand: { place: wrist, turn: hand } } = arm;
    const at = this.at && shoulder.distanceTo(root) <= ELSEWHERE ? this.at : this.begin(arm);
    poleOf(arm, this.bend);
    if (this.fresh) this.measure(arm, at);
    this.fresh = false;
    // What is left of a detour fades, and the way back is looked at like any other.
    const fade = Math.exp(-dt / RETURN);
    const far = off.length();
    const goal: Way = {
      wrist: off.clone().multiplyScalar(far > 0 ? Math.max(fade, 1 - FASTEST * dt / far) : 0).add(wrist),
      pole: new Vector3(), hand: NONE.clone().slerp(turned, fade).multiply(hand),
    };
    this.poleFrom(arm, goal.wrist, this.aside * fade, goal.pole);

    const lengths: Lengths = [root.distanceTo(elbow), elbow.distanceTo(wrist)];
    const longest = at.wrist.distanceTo(goal.wrist) + shoulder.distanceTo(root) + lengths[0] * at.pole.angleTo(goal.pole) + 0.15 * at.hand.angleTo(goal.hand);
    this.blocked = false;
    for (let left = clamp(Math.ceil(longest / STRIDE), 1, MOST_STRIDES); left > 0; left -= 1) {
      if (!this.stride(at, root, goal, 1 / left, lengths)) { this.blocked = true; break; }
    }
    shoulder.copy(root);
    const bent = jointOf(root, at, lengths);
    this.measure(arm, at);
    // What is left is too little to touch anything that the solved pose would not.
    if (off.length() < OVER && Math.abs(this.aside) < OVER && turned.angleTo(NONE) < OVER) return false;
    const line = wrist.clone().sub(root);
    const axisWas = line.clone().cross(this.bend);
    const axis = at.wrist.clone().sub(root).cross(at.pole);
    arm.upper.turn.premultiply(between(elbow.clone().sub(root), axisWas, bent.clone().sub(root), axis));
    arm.lower.turn.premultiply(between(wrist.clone().sub(elbow), axisWas, at.wrist.clone().sub(bent), axis));
    elbow.copy(bent);
    wrist.copy(at.wrist);
    hand.copy(at.hand);
    return true;
  }

  /** One short piece of the way. False when no place on it is free; then the arm stays in the last one that was. */
  private stride(at: Way, toRoot: Vector3, goal: Way, share: number, lengths: Lengths): boolean {
    const { shoulder, room, shapes } = this;
    const root = shoulder.clone().lerp(toRoot, share);
    const now: Way = { wrist: at.wrist.clone(), pole: at.pole.clone().lerp(goal.pole, share).normalize(), hand: at.hand.clone().slerp(goal.hand, share) };
    const way = goal.wrist.clone().sub(at.wrist).multiplyScalar(share);
    for (let slide = 0; slide < SLIDES && way.lengthSq() > 1e-12; slide += 1) {
      const hit = room.sweep(shapes.hand, this.palmAt(now.wrist, at.hand), way, SKIN);
      if (!hit) { now.wrist.add(way); break; }
      this.blocked = true;
      now.wrist.addScaledVector(way, hit.share);
      way.multiplyScalar(1 - hit.share);
      way.addScaledVector(hit.normal, -Math.min(0, way.dot(hit.normal)));
    }
    // A forearm that would jump over something thin goes only as far as that, and is pushed back out of it below.
    const before = rodOf(jointOf(shoulder, at, lengths), at.wrist);
    const after = rodOf(jointOf(root, now, lengths), now.wrist);
    const thin = room.sweep(shapes.forearm, before, after.place.sub(before.place), 0);
    if (thin) {
      const part = Math.max(thin.share, 0.3);
      now.wrist.lerpVectors(at.wrist, now.wrist, part);
      now.pole.lerpVectors(at.pole, now.pole, part).normalize();
    }
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      const elbow = jointOf(root, now, lengths);
      const hand = room.deepest(shapes.hand, this.palmAt(now.wrist, now.hand));
      const forearm = room.deepest(shapes.forearm, rodOf(elbow, now.wrist));
      if (!hand && !forearm) {
        shoulder.copy(root);
        at.wrist.copy(now.wrist);
        at.pole.copy(now.pole);
        at.hand.copy(now.hand);
        return true;
      }
      this.blocked = true;
      if (hand && hand.distance < (forearm?.distance ?? 0)) now.wrist.addScaledVector(hand.normal, SKIN - hand.distance);
      else this.giveWay(now, root, elbow, forearm!);
    }
    return false;
  }

  /** Moves a forearm out of what it is in: by its elbow if that can go aside, and otherwise by its wrist. */
  private giveWay(now: Way, root: Vector3, elbow: Vector3, { distance, normal, point }: Hit): void {
    const deep = SKIN - distance;
    const rod = now.wrist.clone().sub(elbow);
    const share = clamp(point.clone().sub(elbow).dot(rod) / rod.lengthSq(), 0, 1);
    const axis = now.wrist.clone().sub(root).normalize();
    // How far the place that touches comes out for every radian that the elbow goes round.
    const lever = axis.clone().cross(elbow.clone().sub(root)).dot(normal) * (1 - share);
    const turn = Math.abs(lever) > 0.03 ? clamp(deep / lever, -0.4, 0.4) : 0;
    if (turn !== 0 && Math.abs(this.aside + turn) < ASIDE) now.pole.applyAxisAngle(axis, turn);
    else now.wrist.addScaledVector(normal, deep / Math.max(share, 0.4));
  }

  /** How far the arm is from the solved one. */
  private measure(arm: ArmPose, at: Way): void {
    this.off.copy(at.wrist).sub(arm.hand.place);
    this.turned.copy(arm.hand.turn).invert().premultiply(at.hand);
    if (this.turned.w < 0) this.turned.set(-this.turned.x, -this.turned.y, -this.turned.z, -this.turned.w);
    const plain = this.poleFrom(arm, at.wrist, 0, new Vector3());
    const axis = at.wrist.clone().sub(arm.upper.place).normalize();
    this.aside = Math.atan2(plain.clone().cross(at.pole).dot(axis), plain.dot(at.pole));
  }

  /** Where the elbow of the solved arm would point if its wrist were elsewhere, turned aside by an angle. */
  private poleFrom(arm: ArmPose, wrist: Vector3, aside: number, into: Vector3): Vector3 {
    const was = arm.hand.place.clone().sub(arm.upper.place).normalize();
    const is = wrist.clone().sub(arm.upper.place).normalize();
    return into.copy(this.bend).applyQuaternion(new Quaternion().setFromUnitVectors(was, is)).applyAxisAngle(is, aside);
  }

  private palmAt(wrist: Vector3, turn: Quaternion): Pose { return { place: this.shapes.palm.clone().applyQuaternion(turn).add(wrist), turn }; }
}

/** A rod along y from one place to another. */
function rodOf(from: Vector3, to: Vector3): Pose {
  return { place: from.clone().add(to).multiplyScalar(0.5), turn: new Quaternion().setFromUnitVectors(UP, to.clone().sub(from).normalize()) };
}

/** The side to which an elbow points, at right angles to the way from shoulder to wrist. A straight arm has none and keeps the last one. */
function poleOf({ upper, lower, hand }: ArmPose, into: Vector3): void {
  const line = hand.place.clone().sub(upper.place).normalize();
  const aside = lower.place.clone().sub(upper.place);
  aside.addScaledVector(line, -aside.dot(line));
  if (aside.length() < 2e-3) aside.copy(into).addScaledVector(line, -into.dot(line));
  if (aside.lengthSq() < 1e-8) aside.set(line.y, line.z, line.x).cross(line);
  into.copy(aside).normalize();
}

/** Where the elbow is with bones of these lengths. Brings a wrist that is out of reach back into it. */
function jointOf(root: Vector3, { wrist, pole }: Way, [upper, lower]: Lengths): Vector3 {
  const line = wrist.clone().sub(root);
  const far = clamp(line.length(), Math.abs(upper - lower) + 1e-4, upper + lower - 1e-7);
  line.normalize();
  wrist.copy(root).addScaledVector(line, far);
  const forward = (upper ** 2 - lower ** 2 + far ** 2) / (2 * far);
  pole.addScaledVector(line, -pole.dot(line)).normalize();
  return root.clone().addScaledVector(line, forward).addScaledVector(pole, Math.sqrt(Math.max(0, upper ** 2 - forward ** 2)));
}

/** The turn that takes one rod to another and the axis of its hinge along with it. */
function between(rodWas: Vector3, axisWas: Vector3, rod: Vector3, axis: Vector3): Quaternion {
  return new Quaternion().setFromRotationMatrix(basis(rod, axis).multiply(basis(rodWas, axisWas).transpose()));
}
function basis(rod: Vector3, axis: Vector3): Matrix4 {
  const along = rod.clone().normalize();
  const across = axis.clone().addScaledVector(along, -axis.dot(along)).normalize();
  return new Matrix4().makeBasis(along, across.clone().cross(along), across);
}
