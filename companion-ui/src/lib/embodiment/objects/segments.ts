import type { ColliderDesc, Collider, RigidBody } from '@dimforge/rapier3d-compat';
import { Quaternion, Vector3 } from 'three';
import type { Side } from '../hands.js';
import type { JointName } from '../reach/skeleton.js';
import type { BodyRegion } from '../touch.js';
import type { ObjectBody } from './body.js';
import type { ArmShapes } from './guard.js';
import { newPose, relative, UP, type Pose } from './pose.js';
import { groups, still, type ObjectRoom } from './room.js';

/** One rigid part of her. */
interface SegmentPlan {
  /** The joint it starts at and turns with: the first of these that she has. */
  readonly from: readonly JointName[];
  /** The joint at its other end, or how far it reaches from the first one, for a figure of common size. */
  readonly to: readonly JointName[] | readonly [x: number, y: number, z: number];
  /** In metres and kilograms, for a figure of common size. */
  readonly radius: number;
  readonly mass: number;
  readonly region: BodyRegion;
}
/** What is flat: half of a hand from the wrist to the fingertips, through the palm, and across it, and half of a foot across, up, and along it, in metres. */
const HAND = [0.075, 0.013, 0.036] as const;
const FOOT = [0.038, 0.03, 0.1] as const;

type Limb = 'UpperArm' | 'LowerArm' | 'Hand' | 'UpperLeg' | 'LowerLeg' | 'Foot';
export type SegmentName = 'hips' | 'chest' | 'head' | `${Side}${Limb}`;
const limbs = (side: Side): readonly (readonly [SegmentName, SegmentPlan])[] => [
  [`${side}UpperArm`, { from: [`${side}UpperArm`], to: [`${side}LowerArm`], radius: 0.042, mass: 1.6, region: 'arm' }],
  [`${side}LowerArm`, { from: [`${side}LowerArm`], to: [`${side}Hand`], radius: 0.034, mass: 0.9, region: 'arm' }],
  [`${side}Hand`, { from: [`${side}Hand`], to: [side === 'left' ? 0.15 : -0.15, 0, 0], radius: 0.034, mass: 0.4, region: 'hand' }],
  [`${side}UpperLeg`, { from: [`${side}UpperLeg`], to: [`${side}LowerLeg`], radius: 0.07, mass: 6.5, region: 'body' }],
  [`${side}LowerLeg`, { from: [`${side}LowerLeg`], to: [`${side}Foot`], radius: 0.05, mass: 2.6, region: 'body' }],
  [`${side}Foot`, { from: [`${side}Foot`], to: [0, -0.09, 0.11], radius: FOOT[1], mass: 0.8, region: 'foot' }],
];
const PLANS = new Map<SegmentName, SegmentPlan>([
  ['hips', { from: ['hips'], to: ['spine'], radius: 0.11, mass: 8, region: 'body' }],
  ['chest', { from: ['upperChest', 'chest', 'spine'], to: ['neck', 'head'], radius: 0.1, mass: 16, region: 'chest' }],
  ['head', { from: ['head'], to: [0, 0.12, 0.01], radius: 0.085, mass: 4.5, region: 'head' }],
  ...limbs('left'), ...limbs('right'),
]);

/** A part of her in the world of Rapier. Its body sits at its joint and is turned like its bone. */
export interface Segment {
  readonly joint: JointName;
  readonly region: BodyRegion;
  readonly body: RigidBody;
  readonly collider: Collider;
  /** From its joint to its other end, as it sees it. */
  readonly rod: Vector3;
  /** Where the pose of this step wants it. */
  readonly wanted: Pose;
}

/** All parts of her. They are led by her pose, and push what they meet. */
export class Segments {
  readonly parts: ReadonlyMap<SegmentName, Segment>;

  constructor(private readonly room: ObjectRoom, private readonly figure: ObjectBody) {
    const { world, rapier: { RigidBodyDesc } } = room;
    const parts = new Map<SegmentName, Segment>();
    for (const [name, plan] of PLANS) {
      const wanted = newPose();
      const joint = plan.from.find(one => figure.read(one, wanted));
      if (!joint) continue;
      const rod = this.rodOf(plan, wanted);
      const body = world.createRigidBody(RigidBodyDesc.kinematicPositionBased().setTranslation(...wanted.place.toArray()).setRotation(wanted.turn)
        .setCanSleep(false).setCcdEnabled(true));
      const kind = name.startsWith('left') && /Arm|Hand/u.test(name) ? 'left' : name.startsWith('right') && /Arm|Hand/u.test(name) ? 'right' : 'body';
      const collider = world.createCollider(this.descOf(name, rod).setMass(plan.mass * figure.size ** 3).setFriction(0.5).setCollisionGroups(groups(kind)), body);
      parts.set(name, { joint, region: plan.region, body, collider, rod, wanted });
    }
    this.parts = parts;
  }

  private rodOf({ to }: SegmentPlan, from: Pose): Vector3 {
    const [first] = to;
    if (typeof first === 'number') return new Vector3(...to as readonly [number, number, number]).multiplyScalar(this.figure.size);
    const end = newPose();
    (to as readonly JointName[]).find(one => this.figure.read(one, end));
    return relative(from, end, newPose()).place;
  }

  private descOf(name: SegmentName, rod: Vector3): ColliderDesc {
    const { ColliderDesc: Desc } = this.room.rapier;
    const { size } = this.figure;
    const middle = rod.clone().multiplyScalar(0.5);
    const flat = name.endsWith('Hand') ? HAND : name.endsWith('Foot') ? FOOT : null;
    const shape = flat ? Desc.cuboid(...flat.map(half => half * size) as [number, number, number])
      : Desc.capsule(rod.length() / 2, PLANS.get(name)!.radius * size).setRotation(new Quaternion().setFromUnitVectors(UP, rod.clone().normalize()));
    return shape.setTranslation(middle.x, middle.y, middle.z);
  }

  /** What of an arm the furniture stops. */
  shapesOf(side: Side): ArmShapes {
    const [lower, hand] = [this.parts.get(`${side}LowerArm`)!, this.parts.get(`${side}Hand`)!];
    return { hand: hand.collider.shape, forearm: lower.collider.shape, palm: hand.rod.clone().multiplyScalar(0.5) };
  }

  /** Takes over the pose of this step. */
  read(): void { for (const { joint, wanted } of this.parts.values()) this.figure.read(joint, wanted); }

  /** Puts every part there at once, without pushing anything on the way. */
  settle(): void { for (const { body, wanted } of this.parts.values()) still(body, wanted); }

  /** Leads every part that is not moved by forces there. */
  lead(): void {
    for (const { body, wanted } of this.parts.values()) {
      if (!body.isKinematic()) continue;
      body.setNextKinematicTranslation(wanted.place);
      body.setNextKinematicRotation(wanted.turn);
    }
  }
}
