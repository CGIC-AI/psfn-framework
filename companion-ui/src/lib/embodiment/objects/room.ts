import type { Collider, Cuboid, Cylinder, RigidBody, Shape, World } from '@dimforge/rapier3d-compat';
import { Quaternion, Vector3, type Ray } from 'three';
import { SIDES, type Side } from '../hands.js';
import type { Scene, SceneObject, Transform } from '../world/scene.js';
import { compose, copyPose, newPose, relative, UP, type Pose } from './pose.js';

export type Rapier = typeof import('@dimforge/rapier3d-compat');

/** Everything here happens in steps of this length, in seconds. */
export const STEP = 1 / 60;
/** What meets what. An arm never feels the rest of her, because `contact/` keeps her out of herself, and no furniture, because its guard does that. */
export const KIND = { fixed: 1, prop: 2, left: 4, right: 8, body: 16, proxy: 32 } as const;
const MEETS: Readonly<Record<keyof typeof KIND, number>> = {
  fixed: KIND.prop,
  prop: KIND.fixed | KIND.prop | KIND.left | KIND.right | KIND.body,
  left: KIND.prop | KIND.proxy,
  right: KIND.prop | KIND.proxy,
  body: KIND.prop | KIND.proxy,
  proxy: KIND.left | KIND.right | KIND.body,
};
export const groups = (kind: keyof typeof KIND, but = 0): number => (KIND[kind] << 16) | (MEETS[kind] & ~but);
/** A question to the room about some kinds of things only. */
const asks = (kinds: number): number => (0xffff << 16) | kinds;

/** The floor is as thick as this, so that nothing falls through it, in metres. */
const FLOOR = 0.5;
/** Something rests once it has stood on something and been slower than this for so many steps, in metres per second. */
const CALM = { speed: 0.05, steps: 12 } as const;
/** What was let go and does not rest after so many steps goes back to where it last stood. */
const PATIENCE = 150;
/** So far from upright, in radians, or so far below where it stood, in metres, it has fallen. */
const FALLEN = { tilt: 0.5, drop: 0.3 } as const;
/** Nobody in a room is further away than this, in metres. */
const FAR = 100;
/** A thing that is this far from the hand that holds it has slipped out of it, in metres. */
const SLIPS = 0.03;
/** A hand that has let go is out of the way from here on, in metres. Closer than that it would sweep the thing away as it goes home. */
const APART = 0.08;
/** Two things closer than this count as touching, in metres. */
const TOUCHING = 0.004;

/** Something in the room that can be moved. It belongs to one hand at a time. */
export interface Prop {
  readonly object: SceneObject;
  readonly body: RigidBody;
  readonly collider: Collider;
  readonly pose: Pose;
  /** Where it last stood by itself. */
  readonly home: Pose;
  owner: Side | null;
  /** The hand that it does not feel: the one that owns it, and the one that has let go of it until they are apart. */
  spares: Collider | null;
  /** How it lies in the hand that it is tied to, as that hand sees it. */
  tie: { readonly free: () => void; readonly hand: RigidBody; readonly held: Pose } | null;
  /** Steps for which it has been at rest, and steps since it was let go; null when it was not, or has come to rest since. */
  calm: number;
  loose: number | null;
}

/** Where a shape is inside of something, as the room sees it. */
export interface Hit { /** Less than nothing, in metres. */ readonly distance: number; /** Away from what was met. */ readonly normal: Vector3; readonly point: Vector3 }

/** The objects of a scene as Rapier sees them: what stands still, what can be moved, and who holds it. */
export class ObjectRoom {
  readonly props = new Map<string, Prop>();
  /** Where every object is right now. The same poses for good; only what moves changes them. */
  readonly poses = new Map<string, Pose>();
  /** What never moves, by the id of its object, and the floor. */
  private readonly fixed = new Map<string, Collider>();

  private constructor(readonly rapier: Rapier, readonly world: World, readonly scene: Scene) {
    const { RigidBodyDesc, ColliderDesc } = rapier;
    const ground = world.createRigidBody(RigidBodyDesc.fixed());
    const [width, depth] = scene.size;
    world.createCollider(ColliderDesc.cuboid(width / 2, FLOOR / 2, depth / 2).setTranslation(0, -FLOOR / 2, 0).setCollisionGroups(groups('fixed')), ground);
    for (const object of scene.objects) {
      const pose = newPose(object.world);
      this.poses.set(object.id, pose);
      const desc = new ColliderDesc(this.shapeOf(object)).setFriction(0.7);
      const { x, y, z } = pose.place;
      if (object.mass === 0) {
        desc.setTranslation(x, y, z).setRotation(pose.turn).setCollisionGroups(groups('fixed'));
        this.fixed.set(object.id, world.createCollider(desc, ground));
        continue;
      }
      const body = world.createRigidBody(RigidBodyDesc.dynamic().setTranslation(x, y, z).setRotation(pose.turn).setCcdEnabled(true));
      const collider = world.createCollider(desc.setMass(object.mass).setCollisionGroups(groups('prop')), body);
      this.props.set(object.id, { object, body, collider, pose, home: copyPose(pose, newPose()), owner: null, spares: null, tie: null, calm: 0, loose: null });
    }
    // Only a step makes the room answer questions about what is in it.
    world.step();
  }

  /** Rapier is large, so it is loaded only for a room that has use for it. */
  static async open(scene: Scene): Promise<ObjectRoom> {
    const rapier = await import('@dimforge/rapier3d-compat');
    await rapier.init();
    const world = new rapier.World({ x: 0, y: -9.81, z: 0 });
    world.timestep = STEP;
    return new ObjectRoom(rapier, world, scene);
  }

  /** `less` makes it smaller on every side, in metres. */
  private shapeOf({ shape, size: [x, y, z] }: SceneObject, less = 0): Cuboid | Cylinder {
    const half = (extent: number): number => Math.max(extent / 2 - less, extent / 8);
    return shape === 'cylinder' ? new this.rapier.Cylinder(half(y), half(x)) : new this.rapier.Cuboid(half(x), half(y), half(z));
  }

  /** Somebody else has moved it. A hand that held it does so no longer. */
  put(id: string, to: Transform): void {
    const pose = this.poses.get(id)!;
    copyPose(newPose(to), pose);
    const prop = this.props.get(id);
    if (prop) {
      if (prop.tie) this.release(prop);
      prop.loose = null;
      copyPose(pose, prop.home);
      still(prop.body, pose);
      return;
    }
    const collider = this.fixed.get(id);
    collider?.setTranslationWrtParent(pose.place);
    collider?.setRotationWrtParent(pose.turn);
    // What stood on it may fall now.
    for (const { body } of this.props.values()) body.wakeUp();
  }

  /** How far away a ray meets her, in metres; null beside her. */
  meets({ origin, direction }: Ray): number | null {
    return this.world.castRay(new this.rapier.Ray(origin, direction), FAR, true, undefined, asks(KIND.left | KIND.right | KIND.body))?.timeOfImpact ?? null;
  }

  /** Takes something out that stood still. */
  remove(id: string): void {
    const collider = this.fixed.get(id);
    if (!collider) return;
    this.world.removeCollider(collider, true);
    this.fixed.delete(id);
    this.poses.delete(id);
  }

  /** Lets a hand near something without pushing it. */
  own(prop: Prop, side: Side, hand: Collider): void {
    prop.owner = side;
    prop.spares = hand;
    prop.collider.setCollisionGroups(groups('prop', KIND[side]));
  }

  /** Ties something to the hand that owns it, exactly as the two are right now. */
  tie(prop: Prop, hand: RigidBody): void {
    const { JointData } = this.rapier;
    const held = relative(poseOf(hand, newPose()), prop.pose, newPose());
    const joint = this.world.createImpulseJoint(JointData.fixed(held.place, held.turn, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 }), hand, prop.body, true);
    prop.tie = { hand, held, free: () => { if (joint.isValid()) this.world.removeImpulseJoint(joint, true); } };
    prop.calm = 0;
    // Her arm knows what it carries: it does not sink under the weight, also when forces move it.
    prop.body.setGravityScale(0, true);
  }

  /** Nobody owns it any more. What was in a hand falls, and the room watches it until it rests. */
  release(prop: Prop): void {
    prop.owner = null;
    if (!prop.tie) return;
    prop.tie.free();
    prop.tie = null;
    prop.body.setGravityScale(1, true);
    prop.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    prop.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    prop.loose = 0;
  }

  step(): void {
    this.world.step();
    for (const prop of this.props.values()) this.follow(prop);
  }

  private follow(prop: Prop): void {
    const { body, pose, home, tie } = prop;
    poseOf(body, pose);
    if (prop.spares && prop.owner === null && !prop.collider.contactCollider(prop.spares, APART)) {
      prop.spares = null;
      prop.collider.setCollisionGroups(groups('prop'));
    }
    if (!sane(pose)) {
      if (tie) this.release(prop);
      prop.loose = null;
      copyPose(home, pose);
      this.mend([[body, home]]);
      return;
    }
    if (tie) {
      // Something in the way holds it back, or pulled it out.
      if (compose(poseOf(tie.hand, here), tie.held, wanted).place.distanceTo(pose.place) > SLIPS) this.release(prop);
      return;
    }
    const { x, y, z } = body.linvel();
    prop.calm = Math.hypot(x, y, z) < CALM.speed && this.supported(prop) ? prop.calm + 1 : 0;
    const upright = upOf(home, up).applyQuaternion(pose.turn).angleTo(UP) < FALLEN.tilt;
    const calm = prop.calm >= CALM.steps;
    if (calm && (prop.loose === null || upright)) {
      prop.loose = null;
      copyPose(pose, home);
      return;
    }
    if (prop.loose !== null) prop.loose += 1;
    // One that lies on its side counts as fallen, but only once it lies.
    const fell = prop.loose !== null && (prop.loose > PATIENCE || calm || pose.place.y < home.place.y - FALLEN.drop);
    if (fell || pose.place.y < -FLOOR) this.goHome(prop);
  }

  /** The last place where it stood by itself, unless something else is there by now. */
  private goHome(prop: Prop): void {
    if (prop.tie) this.release(prop);
    prop.loose = null;
    if (!this.free(prop, prop.home)) return;
    copyPose(prop.home, prop.pose);
    still(prop.body, prop.home);
  }

  /** Gives bodies that the simulation has lost a place again. Rapier forgets what it knew of them only while they are out for a step. */
  mend(lost: readonly (readonly [body: RigidBody, pose: Pose])[]): void {
    for (const [body, pose] of lost) { still(body, pose); body.setEnabled(false); }
    this.world.step();
    for (const [body] of lost) body.setEnabled(true);
  }

  /** At rest and nobody's, so that a hand may take it. */
  rests({ owner, loose }: Prop): boolean { return owner === null && loose === null; }

  /** Whether something carries it from below. */
  supported({ object, collider, pose }: Prop): boolean {
    const hit = this.world.castShape(pose.place, pose.turn, { x: 0, y: -1, z: 0 }, this.shapeOf(object), 0, TOUCHING, true, undefined, asks(KIND.fixed | KIND.prop), collider);
    return hit !== null;
  }

  /** From its middle down to its lowest point in this pose, in metres. */
  depth({ object: { shape, size: [x, y, z] } }: Prop, turn: Quaternion): number {
    up.copy(UP).applyQuaternion(back.copy(turn).invert());
    return Math.abs(up.y) * y / 2 + (shape === 'cylinder' ? Math.hypot(up.x, up.z) * x / 2 : (Math.abs(up.x) * x + Math.abs(up.z) * z) / 2);
  }

  /** Whether it could be in this pose without being inside of anything else. */
  free({ object, collider }: Prop, { place, turn }: Pose): boolean {
    return this.world.intersectionWithShape(place, turn, this.shapeOf(object, TOUCHING), undefined, asks(KIND.fixed | KIND.prop), collider) === null;
  }

  /** Whether all of it would stand on something that never moves. */
  carried(prop: Prop, { place, turn }: Pose): boolean {
    const { size } = prop.object;
    const low = place.y - this.depth(prop, turn) + 0.01;
    return ([[1, 1], [1, -1], [-1, 1], [-1, -1]] as const).every(([x, z]) => {
      // The round foot of a cylinder is narrower than its corners.
      up.set(x * size[0] * 0.35, 0, z * size[2] * 0.35).applyQuaternion(turn);
      const ray = new this.rapier.Ray({ x: place.x + up.x, y: low, z: place.z + up.z }, { x: 0, y: -1, z: 0 });
      return this.world.castRay(ray, 0.03, true, undefined, asks(KIND.fixed)) !== null;
    });
  }

  /** How far a shape gets along a way before it touches what never moves: 1 for all of it. Stops `gap` metres short. */
  sweep(shape: Shape, { place, turn }: Pose, way: Vector3, gap: number): { readonly share: number; readonly normal: Vector3 } | null {
    const hit = this.world.castShape(place, turn, way, shape, gap, 1, false, undefined, asks(KIND.fixed));
    return hit && { share: hit.time_of_impact, normal: new Vector3().copy(hit.normal1 as Vector3) };
  }

  /** Where a shape is deepest inside of what never moves. */
  deepest(shape: Shape, { place, turn }: Pose): Hit | null {
    const near: Collider[] = [];
    this.world.intersectionsWithShape(place, turn, shape, (other) => { near.push(other); return true; }, undefined, asks(KIND.fixed));
    let found: Hit | null = null;
    for (const other of near) {
      const hit = other.contactShape(shape, place, turn, 0);
      if (hit && hit.distance < (found?.distance ?? 0)) {
        found = { distance: hit.distance, normal: new Vector3().copy(hit.normal1 as Vector3), point: new Vector3().copy(hit.point2 as Vector3) };
      }
    }
    return found;
  }

  /** What holds something, by the id of its object. */
  heldBy(side: Side): Prop | null { return [...this.props.values()].find(({ owner, tie }) => owner === side && tie) ?? null; }

  dispose(): void {
    for (const side of SIDES) { const prop = this.heldBy(side); if (prop) this.release(prop); }
    this.world.free();
  }
}

/** Puts a body somewhere, at rest. */
export function still(body: RigidBody, { place, turn }: Pose): void {
  body.setTranslation(place, true);
  body.setRotation(turn, true);
  body.setLinvel({ x: 0, y: 0, z: 0 }, true);
  body.setAngvel({ x: 0, y: 0, z: 0 }, true);
}

/** Whether it is made of numbers. */
export const sane = ({ place, turn }: Pose): boolean => [...place, ...turn].every(Number.isFinite);

export function poseOf(body: RigidBody, into: Pose): Pose {
  into.place.copy(body.translation() as Vector3);
  into.turn.copy(body.rotation() as Quaternion);
  return into;
}

/** Which of its own directions looks up while it stands like this. */
export const upOf = ({ turn }: Pose, into: Vector3): Vector3 => into.copy(UP).applyQuaternion(back.copy(turn).invert());

const up = new Vector3();
const back = new Quaternion();
const [here, wanted] = [newPose(), newPose()];
