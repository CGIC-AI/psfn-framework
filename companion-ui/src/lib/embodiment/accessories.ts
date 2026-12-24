import { Object3D, Quaternion, Vector3 } from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { VRMSpringBoneJoint, type VRM } from '@pixiv/three-vrm';
import { asObject } from './json.js';

const SETTLE_SECONDS = 0.12;
const TWITCH_SECONDS = 0.24;
const TWITCH_RADIANS = 0.6;
/** A tail swings within the picture as somebody in front of her sees it, or sideways where it points straight back. */
const SWING_AROUND = new Vector3(0, 0.3, 1);

interface Part {
  /** Turns the bone, while the spring of the bone itself keeps swinging freely below it. */
  readonly pivot: Object3D;
  /** Pivot rotation for each feeling. */
  readonly poses: ReadonlyMap<string, Quaternion>;
  /** The rotation her feelings ask for right now. */
  readonly pose: Quaternion;
  /** An ear turns outwards around itself, a link of the tail across it. */
  readonly axis: Vector3;
  readonly onHead: boolean;
  /** How many other parts lie between this one and the body. */
  readonly depth: number;
}

/** Ears, tail and whatever else a file poses along with her moods (glTF extras `psfnCompanion`). */
export class Accessories {
  private readonly links: number;
  private time = 0;
  private twitch: { ear: Part | undefined; time: number; wait: number } = { ear: undefined, time: 0, wait: 2 };

  private constructor(private readonly parts: readonly Part[]) {
    this.links = parts.filter(({ onHead }) => !onHead).length;
  }

  static async read(gltf: GLTF, vrm: VRM): Promise<Accessories> {
    const data = asObject(asObject(gltf.parser.json.extras)?.psfnCompanion);
    // Without this data, or with a later version of it, she is still herself with quiet ears.
    if (data?.schema !== 'psfn.companion-motion/1') return new Accessories([]);
    const bones = new Map<string, Object3D>();
    for (const [name, value] of Object.entries(asObject(data.bones) ?? {})) {
      const node = asObject(value)?.node;
      const bone: unknown = Number.isInteger(node) ? await gltf.parser.getDependency('node', node as number) : null;
      if (bone instanceof Object3D) bones.set(name, bone);
    }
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
      const along = (bone.children[0]?.position.clone() ?? new Vector3(0, 1, 0)).applyQuaternion(bone.quaternion);
      const toRoom = bone.parent!.getWorldQuaternion(new Quaternion());
      const outwards = along.clone().applyQuaternion(toRoom).x < 0 ? -1 : 1;
      const axis = onHead ? along.multiplyScalar(outwards) : SWING_AROUND.clone().applyQuaternion(toRoom.invert()).projectOnPlane(along);
      return {
        pivot: insertPivot(bone, pivots), poses: turns, pose: new Quaternion(), axis: axis.normalize(),
        onHead, depth: above.filter(ancestor => posed.has(ancestor)).length,
      };
    });
    refreshSprings(vrm, pivots);
    return new Accessories(parts);
  }

  /** `still` leaves only what her feelings do. */
  apply(moods: ReadonlyMap<string, number>, dt: number, still: boolean): void {
    if (!still) this.live(dt);
    const total = [...moods.values()].reduce((sum, weight) => sum + weight, 0);
    const scale = 1 / Math.max(1, total);
    for (const part of this.parts) {
      const goal = new Quaternion(0, 0, 0, Math.max(0, 1 - total));
      for (const [mood, weight] of moods) {
        const pose = part.poses.get(mood);
        // Opposite signs are the same rotation, but would cancel each other out in a sum.
        const share = weight * scale * (pose && pose.w < 0 ? -1 : 1);
        const { x, y, z, w } = pose ?? IDENTITY;
        goal.set(goal.x + x * share, goal.y + y * share, goal.z + z * share, goal.w + w * share);
      }
      part.pose.slerp(goal.normalize(), 1 - Math.exp(-dt / SETTLE_SECONDS));
      part.pivot.quaternion.copy(part.pose);
      if (!still) part.pivot.quaternion.multiply(new Quaternion().setFromAxisAngle(part.axis, this.ownTurn(part)));
    }
  }

  private live(dt: number): void {
    const { twitch } = this;
    this.time += dt;
    twitch.time += dt;
    if (twitch.time < twitch.wait) return;
    const ears = this.parts.filter(({ onHead, depth }) => onHead && depth === 0);
    this.twitch = { ear: ears[Math.floor(Math.random() * ears.length)], time: 0, wait: 3 + Math.random() * 8 };
  }

  /** A slow wave runs down the tail, stronger towards its tip, and now and then an ear twitches. */
  private ownTurn(part: Part): number {
    const { ear, time } = this.twitch;
    if (part.onHead) return part === ear && time < TWITCH_SECONDS ? TWITCH_RADIANS * Math.sin(Math.PI * time / TWITCH_SECONDS) : 0;
    const wave = (seconds: number): number => Math.sin(2 * Math.PI * (this.time / seconds - 0.4 * part.depth / this.links));
    // The shares of all links add up to one, however many there are.
    const share = 2 * (part.depth + 1) / (this.links * (this.links + 1));
    return share * Math.min(1, this.time / 2) * (0.26 * wave(5.3) + 0.12 * wave(3.1));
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
    springBoneManager.deleteJoint(joint);
    springBoneManager.addJoint(renewed);
  }
  scene.updateMatrixWorld(true);
  springBoneManager.setInitState();
}
