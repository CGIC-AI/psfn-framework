import { Vector3, type Matrix4 } from 'three';
import { VRMSpringBoneCollider, VRMSpringBoneColliderShape, type VRM } from '@pixiv/three-vrm';
import { clamp } from '../ease.js';
import { toRod, type Piece } from './arm.js';
import type { Region, Swinging } from './figure.js';
import { Probe, type Shell } from './shell.js';

/** Soft parts end about so far below her skin, in metres for a figure of common size. */
const SIZE = { least: 0.02, most: 0.06 } as const;
/** An arm moves a soft part aside by this share of its length at most. */
const ASIDE = 0.45;
const AROUND: readonly Region[] = ['torso', 'leftLeg', 'rightLeg'];

/** Her arms and hands, as soft parts of her body feel them. */
class ArmsShape extends VRMSpringBoneColliderShape {
  get type(): 'arms' { return 'arms'; }

  constructor(private readonly arms: readonly (readonly Piece[])[], private readonly radius: number, private readonly most: number) { super(); }

  calculateCollision(_place: Matrix4, end: Vector3, _radius: number, target: Vector3): number {
    let deep = 0;
    for (const pieces of this.arms) {
      for (const piece of pieces) {
        const inside = piece.radius + this.radius - toRod(end, piece, way);
        if (inside > deep) { deep = inside; target.copy(way); }
      }
    }
    return -Math.min(deep, this.most);
  }
}
const way = new Vector3();

/** Lets arms and hands push soft parts aside that hang on springs of their own. She has to stand at rest. */
export function softenFlesh(vrm: VRM, shell: Shell, springs: Swinging, arms: readonly (readonly Piece[])[], size: number): void {
  const probe = new Probe();
  for (const joint of vrm.springBoneManager?.joints ?? []) {
    if (!joint.child || !springs.soft.has(joint.bone)) continue;
    const end = joint.child.getWorldPosition(new Vector3());
    const known = shell.ask(end, AROUND, probe);
    const radius = clamp(known ? -probe.distance : 0, SIZE.least * size, SIZE.most * size);
    const shape = new ArmsShape(arms, radius, end.distanceTo(joint.bone.getWorldPosition(new Vector3())) * ASIDE);
    joint.colliderGroups = [...joint.colliderGroups, { name: 'her arms', colliders: [new VRMSpringBoneCollider(shape)] }];
  }
}
