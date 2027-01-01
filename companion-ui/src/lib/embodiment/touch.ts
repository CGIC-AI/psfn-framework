import { Quaternion, Vector3, type Ray } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import type { CompanionTouchRegion } from '../../../../src/shared/contracts/companion-relay.js';

/** Parts of her that can be touched. */
export type BodyRegion = CompanionTouchRegion;

/** A rounded rod around a part of her. */
export interface TouchSpot {
  readonly region: BodyRegion;
  readonly from: Vector3;
  readonly to: Vector3;
}

const LIMBS: readonly (readonly [VRMHumanBoneName, VRMHumanBoneName, number])[] = [
  ['hips', 'neck', 0.115], ['leftUpperArm', 'rightUpperArm', 0.07],
  ['leftUpperArm', 'leftLowerArm', 0.055], ['leftLowerArm', 'leftHand', 0.05],
  ['rightUpperArm', 'rightLowerArm', 0.055], ['rightLowerArm', 'rightHand', 0.05],
  ['leftUpperLeg', 'leftLowerLeg', 0.085], ['leftLowerLeg', 'leftFoot', 0.06],
  ['rightUpperLeg', 'rightLowerLeg', 0.085], ['rightLowerLeg', 'rightFoot', 0.06],
];

export const HEAD_RADIUS = 0.115;
const HAND_RADIUS = 0.05;
/** From the wrist, for a hand without fingers of its own. */
const HAND_LENGTH = 0.1;
const SPOT_RADIUS: Readonly<Partial<Record<BodyRegion, number>>> = { ear: 0.04, tail: 0.045 };
/** The round volumes of head and hips reach over ears and hands that a person sees in front of them. */
const SHOWS_THROUGH = 0.08;

/** How far along the ray it meets the rod, or null when it passes by. */
function meets(ray: Ray, from: Vector3, to: Vector3, radius: number): number | null {
  const nearest = new Vector3();
  const inside = radius ** 2 - ray.distanceSqToSegment(from, to, nearest);
  return inside > 0 ? nearest.distanceTo(ray.origin) - Math.sqrt(inside) : null;
}

/**
 * What a ray from the camera meets first. Simple volumes around the posed joints answer at once;
 * testing the skinned mesh itself would take longer than a frame. `crown` is how high everything on
 * her head, ears included, rises above the head bone; `spots` are the ears and the tail she has.
 */
export function touchedRegion(ray: Ray, { humanoid, meta }: VRM, crown: number, spots: readonly TouchSpot[]): BodyRegion | null {
  const at = (name: VRMHumanBoneName): Vector3 | null => humanoid.getRawBoneNode(name)?.getWorldPosition(new Vector3()) ?? null;
  const head = at('head');
  const hips = at('hips');
  const facing = humanoid.getNormalizedBoneNode('head')?.getWorldQuaternion(new Quaternion());
  if (!head || !hips || !facing) return null;
  // Sizes follow the figure, so a small or a tall model is touched where it is seen.
  const scale = head.distanceTo(hips) / 0.48;
  const front = meta.metaVersion === '0' ? -1 : 1;
  const local = (left: number, up: number, forward: number): Vector3 =>
    new Vector3(left * front, up, forward * front).multiplyScalar(scale).applyQuaternion(facing).add(head);

  let nearest = Infinity;
  let region: BodyRegion | null = null;
  const feel = (part: BodyRegion, from: Vector3 | null, to: Vector3 | null, radius: number, through = 0): void => {
    const depth = from && to && meets(ray, from, to, radius * scale);
    if (depth === null || depth - through * scale >= nearest) return;
    nearest = depth - through * scale;
    region = part;
  };

  const eyes = [at('leftEye'), at('rightEye')].filter(eye => eye !== null);
  const eyeHeight = eyes[0] ? eyes[0].clone().sub(head).applyQuaternion(facing.clone().invert()).y / scale : 0.08;
  const middle = eyeHeight + 0.025;
  // Ears stand apart, so the rounded top reaches a little over them.
  const top = Math.max(middle, crown / scale - HEAD_RADIUS / 2);
  const facesCamera = new Vector3(0, 0, front).applyQuaternion(facing).dot(ray.direction) < -0.3;
  const cheek = facesCamera && [1, -1].some(side => ray.distanceToPoint(local(side * 0.042, eyeHeight - 0.045, 0.08)) < 0.028 * scale);
  feel(cheek ? 'cheek' : 'head', local(0, middle, 0.02), local(0, top, 0.02), HEAD_RADIUS);
  for (const [from, to, radius] of LIMBS) feel('body', at(from), at(to), radius);
  for (const side of ['left', 'right'] as const) {
    const wrist = at(`${side}Hand`);
    const elbow = at(`${side}LowerArm`);
    const fingers = at(`${side}MiddleIntermediate`)
      ?? (wrist && elbow && wrist.clone().add(wrist.clone().sub(elbow).setLength(HAND_LENGTH * scale)));
    feel('hand', wrist, fingers, HAND_RADIUS, SHOWS_THROUGH);
  }
  for (const { region: part, from, to } of spots) feel(part, from, to, SPOT_RADIUS[part] ?? 0, part === 'ear' ? SHOWS_THROUGH : 0);
  return region;
}
