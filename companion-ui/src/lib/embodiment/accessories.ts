import { Object3D, Quaternion, Vector3 } from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { VRMSpringBoneJoint, type VRM } from '@pixiv/three-vrm';
import type { EmbodimentEars, EmbodimentExpression, EmbodimentTail } from './protocol.js';
import type { TurnState } from './director.js';
import { Ears, type EarSide } from './ears.js';
import { approach } from './ease.js';
import { asObject } from './json.js';
import { Tail } from './tail.js';
import type { TouchSpot } from './touch.js';

const SETTLE_SECONDS = 0.12;
/** So close to its goal, in radians, nobody sees the rest of the way. */
const SETTLED = 0.002;
/** How quickly ears and a tail take the pose she asked for; a tail has a long way. */
const OBEY_SECONDS = { ears: 0.12, tail: 0.3 } as const;
/** A tail swings within the picture as somebody in front of her sees it, or sideways where it points straight back. */
const SWING_AROUND = new Vector3(0, 0.3, 1);
/** A file knows ears and tail only by the feelings they belong to. These are the ones that look like the word. */
const EAR_WORDS: Readonly<Partial<Record<EmbodimentEars, EmbodimentExpression>>> = {
  up: 'surprise', back: 'anger', flat: 'fear', droop: 'grief',
};
const TAIL_WORDS: Readonly<Partial<Record<EmbodimentTail, EmbodimentExpression>>> = { curl: 'love', up: 'joy', low: 'sadness' };
const PRICKED: EmbodimentExpression = 'surprise';
/** The length of a last bone that nothing hangs on, in metres. */
const LAST_BONE = 0.06;

interface Part {
  readonly bone: Object3D;
  /** Where the next part begins, seen from this one. */
  readonly tip: Vector3;
  /** Turns the bone, while the spring of the bone itself keeps swinging freely below it. */
  readonly pivot: Object3D;
  /** Pivot rotation for each feeling. */
  readonly poses: ReadonlyMap<string, Quaternion>;
  /** The rotation her feelings, or she herself, ask for right now. */
  readonly pose: Quaternion;
  /** An ear turns outwards around itself, a link of the tail across it. */
  readonly axis: Vector3;
  /** Across the other way: lifts a link of the tail. */
  readonly lift: Vector3;
  /** The ear it belongs to, or null for the tail. */
  readonly ear: EarSide | null;
  /** How many other parts lie between this one and the body. */
  readonly depth: number;
}

/** What she wants ears and tail to do; null leaves them to her feelings. */
export interface AccessoryWish {
  readonly ears: EmbodimentEars | null;
  readonly tail: EmbodimentTail | null;
  /** How often she has asked for a twitch so far. */
  readonly twitches: number;
}

/** A pose she asked for, and how far ears or tail have taken it. */
class Held {
  private pose: EmbodimentExpression | null = null;
  private weight = 0;

  constructor(private readonly seconds: number) {}

  advance(dt: number, wanted: EmbodimentExpression | null): void {
    // From one word to the next they pass through what her feelings do, which keeps the way between them simple.
    if (wanted && (this.pose === null || this.weight < 0.05)) this.pose = wanted;
    this.weight = approach(this.weight, wanted && wanted === this.pose ? 1 : 0, dt, this.seconds);
  }

  bend(goal: Quaternion, { poses }: Part): void {
    if (this.pose && this.weight > 0.001) goal.slerp(poses.get(this.pose) ?? IDENTITY, this.weight);
  }
}

/** Ears, tail and whatever else a file poses along with her moods (glTF extras `psfnCompanion`). */
export class Accessories {
  private readonly links: number;
  private ears!: Ears;
  private tail!: Tail;
  private heldEars!: Held;
  private heldTail!: Held;
  private twitches = 0;
  /** True while an ear or the tail is on its way to another pose. */
  moving = false;

  private constructor(private readonly parts: readonly Part[], private readonly random: () => number) {
    this.reset();
    this.links = parts.filter(({ ear }) => ear === null).length;
  }

  /** As she came. */
  reset(): void {
    this.ears = new Ears(this.random);
    this.tail = new Tail(this.random);
    this.heldEars = new Held(OBEY_SECONDS.ears);
    this.heldTail = new Held(OBEY_SECONDS.tail);
    this.twitches = 0;
    for (const { pose } of this.parts) pose.identity();
  }

  /** `joints` are ears and tails by the names of their nodes, for a file that says nothing about feelings. */
  static async read(gltf: GLTF, vrm: VRM, random: () => number = Math.random, joints: readonly { readonly id: string; readonly node: string }[] = []): Promise<Accessories> {
    const said = asObject(asObject(gltf.parser.json.extras)?.psfnCompanion);
    // Without this data, or with a later version of it, she is still herself with quiet ears.
    const data = said?.schema === 'psfn.companion-motion/1' ? said : {};
    const bones = new Map<string, Object3D>();
    for (const [name, value] of Object.entries(asObject(data.bones) ?? {})) {
      const node = asObject(value)?.node;
      const bone: unknown = Number.isInteger(node) ? await gltf.parser.getDependency('node', node as number) : null;
      if (bone instanceof Object3D) bones.set(name, bone);
    }
    const nodes = gltf.parser.json.nodes as readonly { readonly name?: string }[];
    for (const { id, node } of joints) {
      const bone: unknown = await gltf.parser.getDependency('node', nodes.findIndex(({ name }) => name === node));
      if (bone instanceof Object3D && !bones.has(id) && ![...bones.values()].includes(bone)) bones.set(id, bone);
    }
    if (bones.size === 0) return new Accessories([], random);
    const poses = Object.entries(asObject(data.poses) ?? {});
    const head = vrm.humanoid.getRawBoneNode('head');
    const posed = new Set(bones.values());
    const pivots = new Map<Object3D, Object3D>();
    const parts = [...bones].map(([name, bone]): Part => {
      const rest = bone.quaternion.clone().invert();
      const turns = new Map(poses.flatMap(([mood, pose]) => {
        const turn = asObject(pose)?.[name];
        return isQuaternion(turn) ? [[mood, new Quaternion(...turn).normalize().multiply(rest)] as const] : [];
      }));
      const above: Object3D[] = [];
      bone.traverseAncestors(ancestor => { above.push(ancestor); });
      const onHead = head !== null && above.includes(head);
      const tip = bone.children[0]?.position.clone() ?? new Vector3(0, LAST_BONE, 0);
      const along = tip.clone().applyQuaternion(bone.quaternion);
      const toRoom = bone.parent!.getWorldQuaternion(new Quaternion());
      const outwards = along.clone().applyQuaternion(toRoom).x < 0 ? -1 : 1;
      const left = bone.getWorldPosition(new Vector3()).x > 0;
      const lift = along.clone();
      const axis = onHead ? along.multiplyScalar(outwards) : SWING_AROUND.clone().applyQuaternion(toRoom.invert()).projectOnPlane(along);
      return {
        bone, tip, pivot: insertPivot(bone, pivots), poses: turns, pose: new Quaternion(), axis: axis.normalize(), lift: lift.cross(axis).normalize(),
        ear: onHead ? left ? 'left' : 'right' : null, depth: above.filter(ancestor => posed.has(ancestor)).length,
      };
    });
    refreshSprings(vrm, pivots);
    return new Accessories(parts, random);
  }

  /** Where her ears and her tail are right now, as far as she has any. */
  get spots(): TouchSpot[] {
    return this.parts.map(({ bone, tip, ear }) => ({
      region: ear ? 'ear' : 'tail', from: bone.getWorldPosition(new Vector3()), to: bone.localToWorld(tip.clone()),
    }));
  }

  /** `still` leaves only what her feelings and her own wishes do. */
  apply(moods: ReadonlyMap<EmbodimentExpression, number>, dt: number, still: boolean, state: TurnState, wish: AccessoryWish): void {
    if (wish.twitches > this.twitches) this.ears.twitch();
    this.twitches = wish.twitches;
    this.heldEars.advance(dt, (wish.ears && EAR_WORDS[wish.ears]) ?? null);
    this.heldTail.advance(dt, (wish.tail && TAIL_WORDS[wish.tail]) ?? null);
    if (!still) {
      this.ears.advance(dt, state, wish.ears);
      this.tail.advance(dt, wish.tail, moods);
    }
    const total = [...moods.values()].reduce((sum, weight) => sum + weight, 0);
    const scale = 1 / Math.max(1, total);
    this.moving = false;
    for (const part of this.parts) {
      const goal = new Quaternion(0, 0, 0, Math.max(0, 1 - total));
      for (const [mood, weight] of moods) {
        const pose = part.poses.get(mood);
        // Opposite signs are the same rotation, but would cancel each other out in a sum.
        const share = weight * scale * (pose && pose.w < 0 ? -1 : 1);
        const { x, y, z, w } = pose ?? IDENTITY;
        goal.set(goal.x + x * share, goal.y + y * share, goal.z + z * share, goal.w + w * share);
      }
      goal.normalize();
      (part.ear ? this.heldEars : this.heldTail).bend(goal, part);
      if (still) this.settle(part, goal, dt);
      else this.live(part, goal, dt);
    }
  }

  private settle(part: Part, goal: Quaternion, dt: number): void {
    this.moving ||= part.pose.angleTo(goal) > SETTLED;
    part.pose.slerp(goal, 1 - Math.exp(-dt / SETTLE_SECONDS));
    part.pivot.quaternion.copy(part.pose);
  }

  private live(part: Part, goal: Quaternion, dt: number): void {
    const { pivot, axis, lift, ear, depth, poses } = part;
    if (ear) {
      const { turn, perk } = this.ears.pose(ear);
      goal.slerp(poses.get(PRICKED) ?? IDENTITY, perk);
      this.settle(part, goal, dt);
      // Only the root of an ear turns; its tip follows on its spring.
      if (depth === 0) pivot.quaternion.multiply(new Quaternion().setFromAxisAngle(axis, turn));
      return;
    }
    this.settle(part, goal, dt);
    const { side, lift: up } = this.tail.turn(depth, this.links);
    pivot.quaternion.multiply(new Quaternion().setFromAxisAngle(axis, side)).multiply(new Quaternion().setFromAxisAngle(lift, up));
  }
}

const IDENTITY = new Quaternion();
const isQuaternion = (value: unknown): value is [number, number, number, number] =>
  Array.isArray(value) && value.length === 4 && value.every(Number.isFinite);

/** Puts a joint of our own between a bone and its parent. */
function insertPivot(bone: Object3D, pivots: Map<Object3D, Object3D>): Object3D {
  const pivot = new Object3D();
  pivot.position.copy(bone.position);
  bone.parent?.add(pivot);
  pivot.add(bone);
  bone.position.set(0, 0, 0);
  pivots.set(bone, pivot);
  return pivot;
}

/** The springs measured their chains before the pivots existed. */
function refreshSprings({ scene, springBoneManager }: VRM, pivots: ReadonlyMap<Object3D, Object3D>): void {
  if (!springBoneManager || pivots.size === 0) return;
  for (const joint of [...springBoneManager.joints]) {
    const child = joint.child && (pivots.get(joint.child) ?? joint.child);
    const renewed = new VRMSpringBoneJoint(joint.bone, child, joint.settings, joint.colliderGroups);
    renewed.center = joint.center;
    // Whoever tunes the springs holds on to these.
    renewed.settings = joint.settings;
    springBoneManager.deleteJoint(joint);
    springBoneManager.addJoint(renewed);
  }
  scene.updateMatrixWorld(true);
  springBoneManager.setInitState();
}
