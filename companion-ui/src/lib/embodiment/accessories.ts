import { Object3D, Quaternion } from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { VRMSpringBoneJoint, type VRM } from '@pixiv/three-vrm';
import { asObject } from './json.js';

const SETTLE_SECONDS = 0.12;

interface Part {
  /** Turns the bone, while the spring of the bone itself keeps swinging freely below it. */
  readonly pivot: Object3D;
  /** Pivot rotation for each feeling. */
  readonly poses: ReadonlyMap<string, Quaternion>;
}

/** Ears, tail and whatever else a file poses along with her moods (glTF extras `psfnCompanion`). */
export class Accessories {
  private constructor(private readonly parts: readonly Part[]) {}

  static async read(gltf: GLTF, vrm: VRM): Promise<Accessories> {
    const data = asObject(asObject(gltf.parser.json.extras)?.psfnCompanion);
    // Without this data, or with a later version of it, she is still herself with quiet ears.
    if (data?.schema !== 'psfn.companion-motion/1') return new Accessories([]);
    const poses = Object.entries(asObject(data.poses) ?? {});
    const pivots = new Map<Object3D, Object3D>();
    const parts: Part[] = [];
    for (const [name, value] of Object.entries(asObject(data.bones) ?? {})) {
      const node = asObject(value)?.node;
      const bone: unknown = Number.isInteger(node) ? await gltf.parser.getDependency('node', node as number) : null;
      if (!(bone instanceof Object3D)) continue;
      const rest = bone.quaternion.clone().invert();
      const turns = new Map(poses.flatMap(([mood, pose]) => {
        const turn = asObject(pose)?.[name];
        return isQuaternion(turn) ? [[mood, new Quaternion(...turn).normalize().multiply(rest)] as const] : [];
      }));
      const pivot = new Object3D();
      pivot.position.copy(bone.position);
      bone.parent?.add(pivot);
      pivot.add(bone);
      bone.position.set(0, 0, 0);
      pivots.set(bone, pivot);
      parts.push({ pivot, poses: turns });
    }
    refreshSprings(vrm, pivots);
    return new Accessories(parts);
  }

  apply(moods: ReadonlyMap<string, number>, dt: number): void {
    const total = [...moods.values()].reduce((sum, weight) => sum + weight, 0);
    const scale = 1 / Math.max(1, total);
    for (const { pivot, poses } of this.parts) {
      const goal = new Quaternion(0, 0, 0, Math.max(0, 1 - total));
      for (const [mood, weight] of moods) {
        const pose = poses.get(mood);
        // Opposite signs are the same rotation, but would cancel each other out in a sum.
        const share = weight * scale * (pose && pose.w < 0 ? -1 : 1);
        const { x, y, z, w } = pose ?? IDENTITY;
        goal.set(goal.x + x * share, goal.y + y * share, goal.z + z * share, goal.w + w * share);
      }
      pivot.quaternion.slerp(goal.normalize(), 1 - Math.exp(-dt / SETTLE_SECONDS));
    }
  }
}

const IDENTITY = new Quaternion();
const isQuaternion = (value: unknown): value is [number, number, number, number] =>
  Array.isArray(value) && value.length === 4 && value.every(Number.isFinite);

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
