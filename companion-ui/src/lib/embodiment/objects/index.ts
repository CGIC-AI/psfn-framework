import type { Collider, RigidBody } from '@dimforge/rapier3d-compat';
import { Vector3 } from 'three';
import { clamp, smoothstep } from '../ease.js';
import { SIDES, type Side } from '../hands.js';
import type { BodyRegion } from '../touch.js';
import type { Scene, Transform } from '../world/scene.js';
import type { ObjectBody } from './body.js';
import { Carrier, type CarryRefusal, type CarryState } from './carrier.js';
import { armLinks, Chain, type ChainFailure } from './chain.js';
import { ArmGuard, newArm, type ArmPose } from './guard.js';
import { copyPose, newPose, relative, type Pose } from './pose.js';
import { groups, ObjectRoom, poseOf, STEP, still, type Sweep } from './room.js';
import { Segments, type Segment } from './segments.js';

export type { ObjectBody } from './body.js';
export type { CarryRefusal, CarryState } from './carrier.js';
export type { ChainFailure } from './chain.js';
export { FigureBody } from './figure.js';
export { LiveObjects } from './live.js';
export type { Pose } from './pose.js';

/** A hand or a pointer of the person, as a ball in the room. `source` is a role in the session, such as `userRight`, and no name. */
export interface OperatorHand { readonly source: string; readonly place: Readonly<Vector3>; readonly radius: number }

/** How strongly somebody touches a part of her in this step, 0 to 1. It ranks touches and measures nothing. */
export interface Overlap { readonly source: string; readonly region: BodyRegion; readonly intensity: number }

/** Full strength of a touch: this deep in metres, or this hard in newton seconds. */
const STRONG = { deep: 0.03, hard: 0.4 } as const;
/** From here on two parts touch, in metres. Forces keep them a little apart. */
const FEELS = 0.004;

/** An arm that forces move sinks a little under what it carries: by this share of the weight, because her muscles know most of it, and counted up to so many kilograms. */
const WEIGHT = { felt: 0.12, most: 1, gravity: 9.81 } as const;
/** Steps in which it comes to feel that: more than its muscles take to come to their strength. */
const GROWS = 60;

/** What `RoomObjects.seen` shows, in the room: the outlines of all solid bodies as pairs of points with a colour each, where
 *  the guards of her arms looked in the last step, and shoulder, elbow, wrist and fingertips as they shall be and as they are. */
export interface ObjectsSeen {
  readonly shapes: { readonly vertices: Float32Array; readonly colors: Float32Array };
  readonly sweeps: readonly Sweep[];
  readonly arms: readonly { readonly side: Side; readonly yields: boolean; readonly wanted: readonly Vector3[]; readonly actual: readonly Vector3[] }[];
}

interface Arm {
  readonly guard: ArmGuard;
  /** The same for where forces have moved the arm to. */
  readonly late: ArmGuard;
  readonly chain: Chain;
  readonly carrier: Carrier;
  readonly parts: readonly [upper: Segment, lower: Segment, hand: Segment];
  /** Where the arm is in this step. */
  readonly pose: ArmPose;
  /** Whether that is not what was solved. */
  changed: boolean;
  /** How much of a weight the arm feels by now, 0 to 1. */
  load: number;
  failure: ChainFailure | null;
}
type OperatorProxy = { readonly body: RigidBody; readonly collider: Collider };

/**
 * The things in the room and her arms among them. Call `step` once for every step of hers, after her own bones have
 * their pose and `contact/` its say, and before hair and cloth follow; and `show` once for every picture.
 */
export class RoomObjects {
  private readonly segments: Segments;
  private readonly arms: Readonly<Record<Side, Arm>>;
  private readonly before = new Map<string, Pose>();
  private readonly shown = new Map<string, Pose>();
  private readonly operators = new Map<string, OperatorProxy>();
  /** No step was taken yet, so her parts are where she was measured and not where she is. */
  private fresh = true;
  /** What the hands of the person touched in the last step. Two parts of one region are in there twice. */
  touches: readonly Overlap[] = [];

  constructor(readonly room: ObjectRoom, private readonly body: ObjectBody) {
    this.learn();
    const segments = this.segments = new Segments(room, body);
    const make = (side: Side): Arm => {
      const parts = [segments.parts.get(`${side}UpperArm`)!, segments.parts.get(`${side}LowerArm`)!, segments.parts.get(`${side}Hand`)!] as const;
      const guard = new ArmGuard(room, segments.shapesOf(side));
      return {
        guard, parts, pose: newArm(), changed: false, load: 0, failure: null,
        late: new ArmGuard(room, segments.shapesOf(side)),
        chain: new Chain(room, segments, armLinks(side), body.size ** 5),
        carrier: new Carrier(side, room, body, guard, parts[2]),
      };
    };
    this.arms = { left: make('left'), right: make('right') };
  }

  /** Opens a room around a figure. Rapier is loaded only now. */
  static async open(scene: Scene, body: ObjectBody): Promise<RoomObjects> { return new RoomObjects(await ObjectRoom.open(scene), body); }

  /** Where every object is in the picture, by its id. Each stays the same pose, which only `show` changes. */
  get poses(): ReadonlyMap<string, Pose> { return this.shown; }

  /** Moves the picture this far from the step before the last one to the last one, 0 to 1, as the figure herself is shown. */
  show(share: number): void {
    for (const [id, pose] of this.shown) {
      const [from, to] = [this.before.get(id)!, this.room.poses.get(id)];
      if (!to) { this.shown.delete(id); this.before.delete(id); continue; }
      pose.place.lerpVectors(from.place, to.place, share);
      pose.turn.slerpQuaternions(from.turn, to.turn, share);
    }
  }

  /** The hands that can take something, which needs fingers. */
  get able(): readonly Side[] { return SIDES.filter(side => this.body.hands[side].fingers.length > 0); }

  /** Takes a thing by one of its grips. Null when she has begun; `state` tells how it goes on. */
  pickUp(side: Side, grip: string): CarryRefusal | null { return this.arms[side].carrier.pickUp(grip); }
  /** Puts down what this hand holds on a free surface. */
  place(side: Side, surface: string): CarryRefusal | null { return this.arms[side].carrier.place(surface); }
  state(side: Side): CarryState { return this.arms[side].carrier.state; }
  /** The id of what a hand holds. */
  holds(side: Side): string | null { return this.arms[side].carrier.holds; }
  /** Whether a hand has something in it or to do. */
  busy(side: Side): boolean { return this.holds(side) !== null || this.state(side) === 'running'; }
  /** Somebody has edited the room, as `ObjectRoom.change` wants to know it. Her hands go on with what they hold. */
  change(scene: Scene, place: (id: string) => Transform): void {
    this.room.change(scene, place);
    this.learn();
  }
  private learn(): void {
    for (const [id, pose] of this.room.poses) for (const known of [this.before, this.shown]) if (!known.has(id)) known.set(id, copyPose(pose, newPose()));
  }
  /** Somebody else has moved a thing, in one jump. */
  put(id: string, to: Transform): void {
    this.room.put(id, to);
    copyPose(this.room.poses.get(id)!, this.before.get(id)!);
  }
  /** Ends what this hand is doing. What it carries stays in it. */
  interrupt(side: Side): void { this.arms[side].carrier.interrupt(); }
  /** Lets go at once. The thing settles below, or goes back to where it last stood. */
  drop(side: Side): void { this.arms[side].carrier.drop(); }

  /** Whether furniture held this arm back in the last step. */
  blocked(side: Side): boolean {
    const { guard, late, chain } = this.arms[side];
    return guard.blocked || (chain.active && late.blocked);
  }

  /** Lets forces move an arm, so that it yields to a push. Off at first, and off again by itself when the simulation fails. */
  yields(side: Side, on: boolean): void {
    const arm = this.arms[side];
    if (on === arm.chain.active) return;
    if (on) {
      arm.failure = null;
      arm.chain.start();
      arm.late.begin(arm.pose);
    } else {
      // Back to the solved pose from where the forces left the arm.
      arm.chain.stop();
      arm.guard.begin(arm.pose);
    }
  }
  yielding(side: Side): boolean { return this.arms[side].chain.active; }
  /** Why forces do not move this arm any more; null unless they failed. */
  failure(side: Side): ChainFailure | null { return this.arms[side].failure; }

  /** Where the hands of the person are in this step. One that is missing has been lost. */
  operate(hands: readonly OperatorHand[]): void {
    const { world, rapier: { RigidBodyDesc, ColliderDesc } } = this.room;
    for (const { source, place, radius } of hands) {
      const known = this.operators.get(source);
      if (known) { known.body.setNextKinematicTranslation(place); known.collider.setRadius(radius); continue; }
      const body = world.createRigidBody(RigidBodyDesc.kinematicPositionBased().setTranslation(place.x, place.y, place.z));
      this.operators.set(source, { body, collider: world.createCollider(ColliderDesc.ball(radius).setCollisionGroups(groups('proxy')), body) });
    }
    for (const [source, { body }] of this.operators) {
      if (hands.some(hand => hand.source === source)) continue;
      world.removeRigidBody(body);
      this.operators.delete(source);
    }
  }

  step(): void {
    const { segments, room, body } = this;
    if (room.sweeps) room.sweeps.length = 0;
    for (const [id, pose] of room.poses) copyPose(pose, this.before.get(id)!);
    segments.read();
    if (this.fresh) segments.settle();
    for (const side of SIDES) {
      const arm = this.arms[side];
      const { guard, parts, pose, chain, late } = arm;
      const seen = armOf(pose);
      parts.forEach(({ wanted }, at) => { copyPose(wanted, seen[at]!); });
      arm.changed = guard.constrain(pose, STEP);
      parts.forEach(({ wanted }, at) => { copyPose(seen[at]!, wanted); });
      if (this.fresh && chain.active) {
        chain.stop();
        parts.forEach(({ body: moved, wanted }) => { still(moved, wanted); });
        chain.start();
        late.begin(pose);
      }
      if (chain.active) chain.aim();
      this.weigh(side);
    }
    this.fresh = false;
    segments.lead();
    room.step();
    for (const side of SIDES) {
      const arm = this.arms[side];
      const { parts, pose, chain, late } = arm;
      const seen = armOf(pose);
      if (chain.active) {
        arm.failure = chain.check();
        // The guard still knows the last pose that was clear and goes on from there.
        if (arm.failure) chain.stop();
        else {
          parts.forEach(({ body: moved }, at) => { poseOf(moved, seen[at]!); });
          late.constrain(pose, STEP);
        }
        arm.changed = true;
      }
      if (arm.changed) parts.forEach(({ joint }, at) => { body.turn(joint, seen[at]!.turn); });
    }
    for (const side of SIDES) this.arms[side].carrier.step();
    this.touches = this.touched();
  }

  /** Lets an arm that yields feel what it carries. */
  private weigh(side: Side): void {
    const arm = this.arms[side];
    const prop = arm.chain.active ? this.room.heldBy(side) : null;
    arm.load = prop ? Math.min(1, arm.load + 1 / GROWS) : 0;
    if (!prop) return;
    // As much as her muscles have against it, so that an arm of any size sinks as far.
    const force = this.body.size ** 3 * WEIGHT.felt * WEIGHT.gravity * Math.min(prop.object.mass, WEIGHT.most) * smoothstep(arm.load);
    prop.body.applyImpulse({ x: 0, y: -force * STEP, z: 0 }, true);
  }

  /** What the hands of the person touch. */
  private touched(): Overlap[] {
    const found: Overlap[] = [];
    for (const [source, { collider }] of this.operators) {
      for (const part of this.segments.parts.values()) {
        const hit = part.collider.contactCollider(collider, FEELS);
        if (!hit || hit.distance > FEELS) continue;
        let push = 0;
        this.room.world.contactPair(part.collider, collider, (manifold) => {
          for (let at = 0; at < manifold.numContacts(); at += 1) push += manifold.contactImpulse(at);
        });
        const behind = part.region === 'chest' && relative(part.wanted, poseOf(collider.parent()!, here), newPose()).place.z < 0;
        found.push({ source, region: behind ? 'back' : part.region, intensity: clamp(Math.max(-hit.distance / STRONG.deep, push / STRONG.hard), 0, 1) });
      }
    }
    return found;
  }

  /** Everything that decides where her arms are, for somebody who wants to see it. Asking for it turns the sweeps on, `sleep` off again. */
  seen(): ObjectsSeen {
    this.room.sweeps ??= [];
    const { vertices, colors } = this.room.world.debugRender();
    return {
      shapes: { vertices, colors }, sweeps: this.room.sweeps,
      arms: SIDES.map((side) => {
        const { parts, pose, chain: { active } } = this.arms[side];
        const ends = (poses: readonly Pose[]): Vector3[] => [...poses.map(({ place }) => place.clone()), parts[2].rod.clone().applyQuaternion(poses[2]!.turn).add(poses[2]!.place)];
        // What forces move is asked itself. Anything else is where its guard has left it.
        return { side, yields: active, wanted: ends(parts.map(({ wanted }) => wanted)), actual: ends(active ? parts.map(({ body: moved }) => poseOf(moved, newPose())) : armOf(pose)) };
      }),
    };
  }
  sleep(): void { this.room.sweeps = null; }

  /** Puts down what she holds and frees the memory of the room. */
  dispose(): void {
    for (const side of SIDES) { this.arms[side].carrier.drop(); this.arms[side].chain.stop(); }
    this.room.dispose();
  }
}
const here = newPose();
const armOf = ({ upper, lower, hand }: ArmPose): readonly [Pose, Pose, Pose] => [upper, lower, hand];
