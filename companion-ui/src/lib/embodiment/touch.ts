import { Object3D, Quaternion, Vector3, type Ray } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';

/** Parts of her that can be touched. */
export type BodyRegion = 'head' | 'cheek' | 'body';

const LIMBS: readonly (readonly [VRMHumanBoneName, VRMHumanBoneName, number])[] = [
  ['hips', 'neck', 0.115], ['leftUpperArm', 'rightUpperArm', 0.07],
  ['leftUpperArm', 'leftLowerArm', 0.055], ['leftLowerArm', 'leftHand', 0.05],
  ['rightUpperArm', 'rightLowerArm', 0.055], ['rightLowerArm', 'rightHand', 0.05],
  ['leftUpperLeg', 'leftLowerLeg', 0.085], ['leftLowerLeg', 'leftFoot', 0.06],
  ['rightUpperLeg', 'rightLowerLeg', 0.085], ['rightLowerLeg', 'rightFoot', 0.06],
];

const HEAD_RADIUS = 0.115;

/**
 * What a ray from the camera meets first. Simple volumes around the posed joints answer at once;
 * testing the skinned mesh itself would take longer than a frame. `crown` is how high everything on
 * her head, ears included, rises above the head bone.
 */
export function touchedRegion(ray: Ray, { humanoid, meta }: VRM, crown: number): BodyRegion | null {
  const at = (name: VRMHumanBoneName): Vector3 | null => {
    const bone: Object3D | null = humanoid.getRawBoneNode(name);
    return bone && bone.getWorldPosition(new Vector3());
  };
  const head = at('head');
  const hips = at('hips');
  const facing = humanoid.getNormalizedBoneNode('head')?.getWorldQuaternion(new Quaternion());
  if (!head || !hips || !facing) return null;
  // Sizes follow the figure, so a small or a tall model is touched where it is seen.
  const scale = head.distanceTo(hips) / 0.48;
  const front = meta.metaVersion === '0' ? -1 : 1;
  const local = (left: number, up: number, forward: number): Vector3 =>
    new Vector3(left * front, up, forward * front).multiplyScalar(scale).applyQuaternion(facing).add(head);
  const facesCamera = new Vector3(0, 0, front).applyQuaternion(facing).dot(ray.direction) < -0.3;
  const eyes = [at('leftEye'), at('rightEye')].filter(eye => eye !== null);
  const eyeHeight = eyes[0] ? eyes[0].clone().sub(head).applyQuaternion(facing.clone().invert()).y / scale : 0.08;
  const middle = eyeHeight + 0.025;
  // Ears stand apart, so the rounded top reaches a little over them.
  const top = Math.max(middle, crown / scale - HEAD_RADIUS / 2);
  if (ray.distanceSqToSegment(local(0, middle, 0.02), local(0, top, 0.02)) < (HEAD_RADIUS * scale) ** 2) {
    const cheek = [1, -1].some(side => ray.distanceToPoint(local(side * 0.042, eyeHeight - 0.045, 0.08)) < 0.028 * scale);
    return cheek && facesCamera ? 'cheek' : 'head';
  }
  const touched = LIMBS.some(([from, to, radius]) => {
    const start = at(from);
    const end = at(to);
    return start && end && ray.distanceSqToSegment(start, end) < (radius * scale) ** 2;
  });
  return touched ? 'body' : null;
}
