import type { ImpulseJoint, RevoluteImpulseJoint, RigidBody, SphericalImpulseJoint } from '@dimforge/rapier3d-compat';
import { Quaternion, Vector3 } from 'three';
import type { Side } from '../hands.js';
import { compose, copyPose, newPose, relative, type Pose } from './pose.js';
import { poseOf, sane, STEP, still, type ObjectRoom } from './room.js';
import type { Segment, SegmentName, Segments } from './segments.js';

/** One part that forces move, and what it hangs on. */
export interface Link {
  readonly part: SegmentName;
  readonly on: SegmentName;
  /** An elbow or a knee bends around one axis, everything else turns freely. `bend` is which way it does. */
  readonly hinge?: true;
  /** The strongest torque of its muscles, in newton metres for a figure of common size. */
  readonly torque: number;
  /** What it has to swing at most, itself and all that hangs on it, in kilograms times square metres. */
  readonly inertia: number;
}

export const armLinks = (side: Side): readonly Link[] => [
  { part: `${side}UpperArm`, on: 'chest', torque: 32, inertia: 0.2 },
  { part: `${side}LowerArm`, on: `${side}UpperArm`, hinge: true, torque: 20, inertia: 0.06 },
  { part: `${side}Hand`, on: `${side}LowerArm`, torque: 7, inertia: 0.006 },
];

/** How fast a joint goes after the pose, in radians per second, and how much of a swing it damps: 1 overshoots nowhere. */
const MUSCLE = { pace: 28, damping: 1.1 } as const;
/** Steps in which the muscles come to their full strength. */
const WARMUP = 24;
/** How far a hinge bends, in radians. */
const HINGE = [-0.03, 2.65] as const;
/** Signs that the simulation has lost her: how far a joint comes apart in metres, how fast a part spins in radians per
 *  second, how far one turns away from the pose in radians, and for how many steps in a row. */
const LOST = { apart: 0.03, spin: 50, away: 2.2, steps: 8 } as const;

/** Why forces do not move a part of her any more. */
export type ChainFailure = 'notFinite' | 'apart' | 'spinning' | 'away';

interface Bond { readonly link: Link; readonly part: Segment; readonly on: Segment; readonly joint: ImpulseJoint; /** As the part it hangs on sees it, now and a step ago. */ readonly now: Pose; readonly last: Pose; angle: number; readonly axis: Vector3 }

/**
 * Parts of her that forces move. Motors with limited strength pull them after the solved pose, so they give way to what
 * pushes them and come back by themselves. The caller watches `check` after every step of the world.
 */
export class Chain {
  private bonds: readonly Bond[] = [];
  private steps = 0;
  private bad = 0;

  constructor(private readonly room: ObjectRoom, private readonly segments: Segments, private readonly links: readonly Link[], private readonly strength: number) {}

  get active(): boolean { return this.bonds.length > 0; }

  /** Gives the parts to the forces, from where they are. */
  start(): void {
    if (this.active) return;
    const { rapier: { JointData, MotorModel, JointAxis, RigidBodyType, SphericalImpulseJoint: Ball }, world } = this.room;
    const zero = { x: 0, y: 0, z: 0 };
    [this.steps, this.bad] = [0, 0];
    this.bonds = this.links.map((link): Bond => {
      const [part, on] = [this.segments.parts.get(link.part)!, this.segments.parts.get(link.on)!];
      const { body } = part;
      body.setBodyType(RigidBodyType.Dynamic, true);
      body.setGravityScale(0, true);
      still(body, poseOf(body, newPose()));
      const made = world.createImpulseJoint(link.hinge ? JointData.revolute(zero, zero, { x: 1, y: 0, z: 0 }) : JointData.spherical(zero, zero), on.body, body, true);
      // Rapier 0.21 hands out a free joint as one without motors, though it has them.
      const joint = link.hinge ? made : new Ball(world.impulseJoints.raw, world.bodies, made.handle);
      if (link.hinge) {
        (joint as RevoluteImpulseJoint).setLimits(...HINGE);
        (joint as RevoluteImpulseJoint).configureMotorModel(MotorModel.ForceBased);
      } else for (const axis of [JointAxis.AngX, JointAxis.AngY, JointAxis.AngZ]) (joint as SphericalImpulseJoint).configureMotorModel(axis, MotorModel.ForceBased);
      joint.setContactsEnabled(false);
      const now = relative(on.wanted, part.wanted, newPose());
      return { link, part, on, joint, now, last: copyPose(now, newPose()), angle: 0, axis: new Vector3(0, 0, 1) };
    });
  }

  /** Before a step of the world: tells every motor where the pose wants its part. */
  aim(): void {
    this.steps += 1;
    const { JointAxis } = this.room.rapier;
    const warm = Math.min(1, 0.15 + this.steps / WARMUP);
    for (const bond of this.bonds) {
      const { link, part, on, joint, now, last, axis } = bond;
      copyPose(now, last);
      relative(on.wanted, part.wanted, now);
      const inertia = link.inertia * this.strength;
      const [stiffness, damping] = [inertia * (MUSCLE.pace * warm) ** 2, 2 * inertia * MUSCLE.damping * MUSCLE.pace * warm];
      const force = link.torque * this.strength * warm;
      if (link.hinge) {
        const hinge = joint as RevoluteImpulseJoint;
        // The axis of an elbow that is straight is the one it had when it was bent.
        const [from, to] = [on.rod.clone().normalize(), part.rod.clone().normalize().applyQuaternion(now.turn)];
        const across = from.clone().cross(to);
        if (across.length() > 0.05) axis.copy(across).normalize(); else axis.addScaledVector(from, -axis.dot(from)).normalize();
        const angle = Math.atan2(across.dot(axis), from.dot(to));
        const frame = new Quaternion().setFromUnitVectors(AHEAD, axis);
        const bent = new Quaternion().setFromAxisAngle(AHEAD, angle);
        hinge.setLocalFrame1(now.place, frame);
        hinge.setLocalFrame2(ZERO, now.turn.clone().invert().multiply(frame).multiply(bent));
        hinge.configureMotor(angle, this.steps > 1 ? (angle - bond.angle) / STEP : 0, stiffness, damping);
        hinge.setMotorMaxForce(force);
        bond.angle = angle;
      } else {
        const ball = joint as SphericalImpulseJoint;
        // The frame itself is where the motors pull to, because the angles of three axes at once mean nothing when they are large.
        ball.setLocalFrame1(now.place, now.turn);
        const spin = last.turn.clone().invert().multiply(now.turn);
        const share = 2 * Math.sign(spin.w || 1) / STEP;
        ([[JointAxis.AngX, spin.x], [JointAxis.AngY, spin.y], [JointAxis.AngZ, spin.z]] as const).forEach(([one, turn]) => {
          ball.configureMotor(one, 0, turn * share, stiffness, damping);
          ball.setMotorMaxForce(one, force);
        });
      }
    }
  }

  /** After a step of the world: why this cannot go on, or null. */
  check(): ChainFailure | null {
    let strange: ChainFailure | null = null;
    for (const { part, on, now } of this.bonds) {
      const [is, holds] = [poseOf(part.body, newPose()), poseOf(on.body, newPose())];
      const spin = new Vector3().copy(part.body.angvel() as Vector3).length();
      if (!sane(is) || !Number.isFinite(spin)) return 'notFinite';
      if (compose(holds, now, newPose()).place.distanceTo(is.place) > LOST.apart) strange = 'apart';
      else if (spin > LOST.spin) strange = 'spinning';
      else if (relative(holds, is, newPose()).turn.angleTo(now.turn) > LOST.away) strange = 'away';
    }
    this.bad = strange ? this.bad + 1 : 0;
    return this.bad >= LOST.steps ? strange : null;
  }

  /** Takes the parts back. They follow the pose again, and no joint stays behind. */
  stop(): void {
    const { world, rapier: { RigidBodyType } } = this.room;
    const lost: [RigidBody, Pose][] = [];
    for (const { joint, part: { body, wanted } } of this.bonds) {
      if (joint.isValid()) world.removeImpulseJoint(joint, true);
      const pose = poseOf(body, newPose());
      if (sane(pose)) still(body, pose); else lost.push([body, wanted]);
      body.setBodyType(RigidBodyType.KinematicPositionBased, true);
    }
    if (lost.length > 0) this.room.mend(lost);
    this.bonds = [];
  }
}
const AHEAD: Readonly<Vector3> = new Vector3(1, 0, 0);
const ZERO = { x: 0, y: 0, z: 0 } as const;
