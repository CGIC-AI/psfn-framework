import { Quaternion, Vector3, type Ray } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import type { CompanionTouchRegion } from './protocol.js';

/** Parts of her that can be touched. */
export type BodyRegion = CompanionTouchRegion;
/** The finger or the mouse on the picture, as what touches her. */
export const POINTER = 'userPointer';

/** A rounded rod around a part of her. */
export interface TouchSpot {
  readonly region: BodyRegion;
  readonly from: Vector3;
  readonly to: Vector3;
  /** In metres, where somebody has said so. */
  readonly radius?: number;
}

const LIMBS: readonly (readonly [VRMHumanBoneName, VRMHumanBoneName, number])[] = [
  ['leftUpperLeg', 'leftLowerLeg', 0.085], ['leftLowerLeg', 'leftFoot', 0.06],
  ['rightUpperLeg', 'rightLowerLeg', 0.085], ['rightLowerLeg', 'rightFoot', 0.06],
];

export const HEAD_RADIUS = 0.115;
const TORSO_RADIUS = 0.115;
/** How far up from her hips to her neck her belly begins and ends, and where her back begins. */
const BELLY = [0.14, 0.4] as const;
const BACK_FROM = 0.14;
/** Her chest on the way from her hips to her neck, and her butt from her hips down: to the side, up, forward, and how wide around. */
const CHEST = { way: 0.74, side: 0.065, forward: 0.075, radius: 0.072 } as const;
const BUTT = { side: 0.065, up: -0.055, forward: -0.05, radius: 0.1 } as const;
/** Places in her face, from the middle between her eyes: to the side, up, and how wide around. The closest one counts. */
const FACE: readonly (readonly [BodyRegion, side: number, up: number, radius: number])[] = [
  ['forehead', 0, 0.045, 0.03], ['forehead', 0.03, 0.045, 0.026], ['forehead', -0.03, 0.045, 0.026],
  ['nose', 0, -0.033, 0.017], ['lips', 0, -0.056, 0.019], ['chin', 0, -0.082, 0.021],
  ['cheek', 0.042, -0.045, 0.028], ['cheek', -0.042, -0.045, 0.028],
];
/** How far in front of the head bone her face is. */
const FACE_DEPTH = 0.085;
const HAND_RADIUS = 0.05;
/** From the wrist, for a hand without fingers of its own. */
const HAND_LENGTH = 0.1;
const SPOT_RADIUS: Readonly<Partial<Record<BodyRegion, number>>> = { ear: 0.04, tail: 0.045 };
/** The round volumes of head, neck and hips reach over face, ears and hands that a person sees in front of them. */
const SHOWS_THROUGH = 0.08;
/** Just enough for her face to show through her head, but not through an arm before it. */
const FACE_SHOWS_THROUGH = 0.05;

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
  /** How much a part of her is turned to the person: 1 straight at them, -1 away. */
  const turned = (name: VRMHumanBoneName): number => {
    const turn = humanoid.getNormalizedBoneNode(name)?.getWorldQuaternion(new Quaternion());
    return turn ? -new Vector3(0, 0, front).applyQuaternion(turn).dot(ray.direction) : 0;
  };
  feel('head', local(0, middle, 0.02), local(0, top, 0.02), HEAD_RADIUS);
  if (turned('head') > 0.3) {
    const places = FACE.map(([part, side, up, radius]) => {
      const spot = local(side, eyeHeight + up, FACE_DEPTH);
      return { part, spot, radius, away: ray.distanceToPoint(spot) / radius };
    });
    const { part, spot, radius } = places.reduce((best, place) => place.away < best.away ? place : best);
    feel(part, spot, spot, radius, FACE_SHOWS_THROUGH);
  }
  const neck = at('neck');
  if (neck) {
    const spot = new Vector3();
    ray.distanceSqToSegment(hips, neck, undefined, spot);
    const height = spot.distanceTo(hips) / neck.distanceTo(hips);
    const facesUs = turned('hips');
    feel(facesUs < -0.3 && height > BACK_FROM ? 'back' : facesUs > 0.3 && height > BELLY[0] && height < BELLY[1] ? 'belly' : 'body', hips, neck, TORSO_RADIUS);
  }
  feel(turned('hips') < -0.3 ? 'back' : 'body', at('leftUpperArm'), at('rightUpperArm'), 0.07);
  for (const [from, to, radius] of LIMBS) feel('body', at(from), at(to), radius);
  const turnOf = (bone: VRMHumanBoneName): Quaternion | undefined => humanoid.getNormalizedBoneNode(bone)?.getWorldQuaternion(new Quaternion());
  const [pelvis, ribs] = [turnOf('hips'), turnOf('chest')];
  for (const way of [1, -1]) {
    const beside = (turn: Quaternion, from: Vector3, side: number, up: number, forward: number): Vector3 =>
      new Vector3(way * side * front, up, forward * front).multiplyScalar(scale).applyQuaternion(turn).add(from);
    if (ribs && neck && turned('chest') > -0.1) {
      const spot = beside(ribs, hips.clone().lerp(neck, CHEST.way), CHEST.side, 0, CHEST.forward);
      feel('chest', spot, spot, CHEST.radius, SHOWS_THROUGH / 2);
    }
    if (pelvis && turned('hips') < 0.25) {
      const spot = beside(pelvis, hips, BUTT.side, BUTT.up, BUTT.forward);
      feel('butt', spot, spot, BUTT.radius, SHOWS_THROUGH / 2);
    }
  }
  for (const side of ['left', 'right'] as const) {
    const joint = at(`${side}UpperArm`);
    const wrist = at(`${side}Hand`);
    const elbow = at(`${side}LowerArm`);
    feel('shoulder', joint, joint, 0.075);
    feel('arm', joint, elbow, 0.055);
    feel('arm', elbow, wrist, 0.05);
    const ankle = at(`${side}Foot`);
    feel('foot', ankle, at(`${side}Toes`) ?? ankle, 0.065);
    const fingers = at(`${side}MiddleIntermediate`)
      ?? (wrist && elbow && wrist.clone().add(wrist.clone().sub(elbow).setLength(HAND_LENGTH * scale)));
    feel('hand', wrist, fingers, HAND_RADIUS, SHOWS_THROUGH);
  }
  for (const { region: part, from, to, radius } of spots) feel(part, from, to, radius === undefined ? SPOT_RADIUS[part] ?? 0 : radius / scale, part === 'ear' ? SHOWS_THROUGH : 0);
  return region;
}
