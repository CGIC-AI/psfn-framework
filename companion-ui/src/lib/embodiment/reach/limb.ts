import { Matrix4, Quaternion, Vector3 } from 'three';
import { clamp, smoothstep } from '../ease.js';

/** What an arm or a leg is made of, and how it likes to bend. Directions are seen from the chest or the hips it hangs on. */
export interface LimbPlan {
  /** Lengths of its two parts, in metres. */
  readonly upper: number;
  readonly lower: number;
  /** The middle of everything it can point at, and where the elbow or knee goes meanwhile. At right angles to each other. */
  readonly aim: Vector3;
  readonly bend: Vector3;
  /** How far it turns away from that middle, in radians. */
  readonly cone: number;
  /** How far its upper part turns around itself, seen from how it lies with the elbow or knee along `bend`, in radians. */
  readonly twist: number;
  /** How far the hinge in the middle closes, in radians. */
  readonly hinge: number;
}

/** From here on a limb nears its full length ever more slowly, as a share of it. */
const SOFT = 0.985;
/** A goal this close to the full length, or to the joint itself, gives no direction any more. As a share of the length. */
const EDGE = 2e-4;
/** How fast a limb may swing round at most, and its elbow or knee around it, in radians per second. Faster than anybody drags. */
const FASTEST = 10;
/** An elbow this far off the straight line says where it wants to go, one half as far does not. As a share of the length. */
const TELLS = 0.06;

const [aimNow, aimNew, side, pole, polar, along] = [new Vector3(), new Vector3(), new Vector3(), new Vector3(), new Vector3(), new Vector3()];
const [flat, first, second, across, upright] = [new Vector3(), new Vector3(), new Vector3(), new Vector3(), new Vector3()];
const [inverse, spin] = [new Quaternion(), new Quaternion()];
const [before, after] = [new Matrix4(), new Matrix4()];

/** What the limb has to solve: how the motion holds it, where its root is now, and where its end shall go. */
export interface LimbTask {
  /** The chest or the hips, in the motion and now. */
  readonly was: Quaternion;
  readonly now: Quaternion;
  readonly motion: readonly [root: Vector3, middle: Vector3, end: Vector3];
  readonly root: Vector3;
  readonly goal: Vector3;
  /** 0 leaves everything as the motion has it, 1 is all hers to solve. */
  readonly weight: number;
}

/**
 * An arm or a leg as two rods with a hinge. Where the hinge goes follows from where the limb points, by one rule without
 * jumps for everything it can reach; what the motion does differently is carried along.
 */
export class Limb {
  /** The turns to put over the two parts of the limb, as the world sees them. */
  readonly upperTurn = new Quaternion();
  readonly lowerTurn = new Quaternion();
  private readonly pointed = new Vector3();
  private strayed = 0;
  private begun = false;
  readonly length: number;
  private readonly shortest: number;

  constructor(readonly plan: LimbPlan) {
    const { upper, lower, hinge } = plan;
    this.length = upper + lower;
    this.shortest = Math.max(Math.sqrt(upper ** 2 + lower ** 2 + 2 * upper * lower * Math.cos(hinge)), Math.abs(upper - lower) + this.length * EDGE);
  }

  /** Forgets where it pointed last. */
  rest(): void { this.begun = false; }

  /** The furthest and the closest its end can be without strain; the motion itself may ask for more. */
  easy(motion: number): number { return Math.max(this.length * SOFT, motion); }
  close(motion: number): number { return Math.min(this.shortest, motion); }

  /** How far its end stays from a goal when it hangs on something that is turned like `now`: too far away, too close, or where it cannot point. */
  off(now: Quaternion, root: Vector3, goal: Vector3, motion: number): number {
    const far = along.copy(goal).sub(root).length();
    const reach = far - clamp(far, this.close(motion), this.easy(motion));
    if (far < this.length * EDGE) return Math.abs(reach);
    const beyond = this.plan.aim.angleTo(along.applyQuaternion(inverse.copy(now).invert())) - this.plan.cone;
    return Math.hypot(reach, beyond > 0 ? 2 * far * Math.sin(beyond / 2) : 0);
  }

  solve({ was, now, motion: [from, middle, end], root, goal, weight }: LimbTask, dt: number): void {
    const { plan, length } = this;
    const held = along.copy(end).sub(from).length();
    inverse.copy(was).invert();
    aimNow.copy(along).divideScalar(Math.max(held, 1e-9)).applyQuaternion(inverse);
    if (held < length * EDGE) aimNow.copy(plan.aim);
    // How the motion holds the elbow, as an angle around the limb.
    flat.copy(middle).sub(from).applyQuaternion(inverse);
    flat.addScaledVector(aimNow, -flat.dot(aimNow));
    this.poleFor(aimNow, pole);
    const off = flat.length();
    const stray = off < length * 1e-5 ? 0 : Math.atan2(side.crossVectors(pole, flat).dot(aimNow), pole.dot(flat));

    // Where it points now.
    inverse.copy(now).invert();
    const wanted = aimNew.copy(goal).sub(root).length();
    if (wanted > length * EDGE) aimNew.divideScalar(wanted).applyQuaternion(inverse);
    else aimNew.copy(this.begun ? this.pointed : aimNow);
    this.keepInside(Math.max(plan.cone, aimNow.angleTo(plan.aim)));
    const fastest = FASTEST * dt / Math.max(weight, 1e-6);
    if (this.begun) turnTowards(this.pointed, aimNew, fastest); else this.pointed.copy(aimNew);
    aimNew.copy(this.pointed);

    // The further the limb is from where the motion has it, the less the habit of the motion counts.
    const moved = aimNow.angleTo(aimNew);
    const unsure = 1 - smoothstep(2 * off / (length * TELLS) - 1);
    const led = weight * smoothstep(moved / 0.5);
    // A motion may turn it further; the more she is led away from that motion, the less of that is left.
    const most = Math.max(plan.twist, Math.abs(stray) * (1 - led));
    const habit = clamp(stray * (1 - unsure * led) * (1 - 0.7 * smoothstep(moved / 1.6)), -most, most);
    const turn = Math.atan2(Math.sin(habit - this.strayed), Math.cos(habit - this.strayed));
    this.strayed = this.begun ? this.strayed + clamp(turn, -fastest, fastest) : habit;
    this.begun = true;

    const { upper, lower } = plan;
    const far = this.reachable(wanted, held);
    const forward = (upper ** 2 - lower ** 2 + far ** 2) / (2 * far);
    const aside = Math.sqrt(Math.max(0, upper ** 2 - forward ** 2));

    pole.applyAxisAngle(aimNow, this.strayed);
    side.crossVectors(aimNow, pole).applyQuaternion(was);
    const upperWas = first.copy(middle).sub(from).normalize();
    const lowerWas = second.copy(end).sub(middle).normalize();
    this.poleFor(aimNew, polar).applyAxisAngle(aimNew, this.strayed);
    flat.crossVectors(aimNew, polar).applyQuaternion(now);
    aimNew.applyQuaternion(now);
    polar.applyQuaternion(now);
    const middleNew = along.copy(aimNew).multiplyScalar(forward).addScaledVector(polar, aside);
    const endNew = aimNew.multiplyScalar(far).sub(middleNew).normalize();
    between(upperWas, side, middleNew.normalize(), flat, this.upperTurn);
    between(lowerWas, side, endNew, flat, this.lowerTurn);
  }

  /** How far its end can really be. */
  private reachable(wanted: number, held: number): number {
    const soft = this.easy(held);
    const room = this.length * (1 - EDGE) - soft;
    const far = wanted <= soft ? wanted : room <= 0 ? soft : soft + room * (1 - Math.exp((soft - wanted) / room));
    return Math.max(far, this.close(held), this.length * EDGE);
  }

  /** Where the elbow or knee goes while the limb points along `aim`. Steady everywhere but straight opposite of the middle, where no limb gets. */
  private poleFor(aim: Vector3, into: Vector3): Vector3 {
    return into.copy(this.plan.bend).applyQuaternion(spin.setFromUnitVectors(this.plan.aim, aim));
  }

  private keepInside(cone: number): void {
    const { aim } = this.plan;
    const angle = aim.angleTo(aimNew);
    if (angle <= cone) return;
    side.crossVectors(aim, aimNew);
    // Straight behind her every way round is as good, so it keeps the one it has.
    if (side.lengthSq() < 1e-8) side.crossVectors(aim, this.begun ? this.pointed : aimNow);
    if (side.lengthSq() < 1e-8) side.crossVectors(aim, this.plan.bend);
    aimNew.copy(aim).applyAxisAngle(side.normalize(), cone);
  }
}

/** Turns a direction towards another one, by so many radians at most. */
function turnTowards(from: Vector3, to: Vector3, most: number): void {
  const angle = from.angleTo(to);
  if (angle <= most) { from.copy(to); return; }
  side.crossVectors(from, to);
  if (side.lengthSq() < 1e-10) side.set(from.y, from.z, from.x).cross(from);
  from.applyAxisAngle(side.normalize(), most).normalize();
}

/** The turn that takes one rod to another and the axis of its hinge along with it. */
function between(rodWas: Vector3, axisWas: Vector3, rod: Vector3, axis: Vector3, into: Quaternion): void {
  basis(rodWas, axisWas, before);
  basis(rod, axis, after);
  into.setFromRotationMatrix(after.multiply(before.transpose()));
}
function basis(rod: Vector3, axis: Vector3, into: Matrix4): void {
  across.copy(axis).addScaledVector(rod, -axis.dot(rod)).normalize();
  into.makeBasis(rod, upright.crossVectors(across, rod), across);
}
