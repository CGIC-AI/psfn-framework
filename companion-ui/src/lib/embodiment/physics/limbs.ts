import { Vector3, type Object3D, type SkinnedMesh } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';

/** The body as cloth feels it: a few rods with round ends, measured from her own skin. */
export interface Limb {
  readonly from: Object3D;
  readonly to: Object3D;
  readonly radii: readonly [number, number];
  /** How much longer than from one bone to the other it is: the last bone of a finger has no end of its own. */
  readonly beyond: number;
  /** An arm or a part of a hand. They follow each other. */
  readonly arm: boolean;
}

/** From, to, and whose skin tells its size if that is not the first one's. */
const RODS: readonly (readonly [VRMHumanBoneName, VRMHumanBoneName, VRMHumanBoneName?])[] = [
  ['leftUpperLeg', 'leftLowerLeg'], ['rightUpperLeg', 'rightLowerLeg'], ['leftLowerLeg', 'leftFoot'], ['rightLowerLeg', 'rightFoot'],
  ['leftUpperArm', 'leftLowerArm'], ['rightUpperArm', 'rightLowerArm'], ['leftLowerArm', 'leftHand'], ['rightLowerArm', 'rightHand'],
  ['leftHand', 'leftMiddleProximal'], ['rightHand', 'rightMiddleProximal'],
  ...(['left', 'right'] as const).flatMap(side => (['Index', 'Middle', 'Ring', 'Little'] as const).map(finger =>
    [`${side}${finger}Proximal`, `${side}${finger}Distal`, `${side}${finger}Intermediate`] as const)),
  ['hips', 'spine'], ['spine', 'chest'], ['leftUpperLeg', 'rightUpperLeg', 'hips'],
];
/** Skin bulges between the points that were measured; a rod through the typical one leaves room for cloth to rest. */
const TYPICAL = 0.6;
/** Fewer points say nothing about the size of a limb. */
const ENOUGH = 12;

/** Which humanoid bone carries each bone of the skeleton, itself included. */
export function carriers(vrm: VRM, bones: readonly Object3D[]): (Object3D | null)[] {
  const humanoid = new Set(Object.values(vrm.humanoid.humanBones).map(({ node }) => node));
  return bones.map((bone) => {
    for (let at: Object3D | null = bone; at; at = at.parent) if (humanoid.has(at)) return at;
    return null;
  });
}

/** Her figure has to stand at rest. `skin` are the meshes to measure; clothes would make her thicker than she is. */
export function measureLimbs(vrm: VRM, skin: readonly SkinnedMesh[], extra: Readonly<Record<string, number>>): Limb[] {
  const points = new Map<Object3D, Vector3[]>();
  for (const mesh of skin) {
    const carrier = carriers(vrm, mesh.skeleton.bones);
    const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
    if (!position || !skinIndex || !skinWeight) continue;
    for (let vertex = 0; vertex < position.count; vertex += 1) {
      let heaviest = 0;
      for (let lane = 1; lane < 4; lane += 1) if (skinWeight.getComponent(vertex, lane) > skinWeight.getComponent(vertex, heaviest)) heaviest = lane;
      const bone = carrier[skinIndex.getComponent(vertex, heaviest)];
      if (!bone) continue;
      const point = new Vector3().fromBufferAttribute(position, vertex);
      mesh.applyBoneTransform(vertex, point).applyMatrix4(mesh.matrixWorld);
      const known = points.get(bone);
      if (known) known.push(point); else points.set(bone, [point]);
    }
  }
  return RODS.flatMap(([start, end, owner = start]): Limb[] => {
    const [from, to] = [vrm.humanoid.getRawBoneNode(start), vrm.humanoid.getRawBoneNode(end)];
    if (!from || !to) return [];
    const [a, b] = [from.getWorldPosition(new Vector3()), to.getWorldPosition(new Vector3())];
    const rod = b.clone().sub(a);
    const halves: [number[], number[]] = [[], []];
    for (const point of points.get(vrm.humanoid.getRawBoneNode(owner) ?? from) ?? []) {
      const share = point.clone().sub(a).dot(rod) / rod.lengthSq();
      if (share < 0 || share > 1) continue;
      halves[share < 0.5 ? 0 : 1].push(point.distanceTo(a.clone().addScaledVector(rod, share)));
    }
    const size = (distances: number[]): number | null =>
      (distances.length < ENOUGH ? null : distances.sort((one, two) => one - two)[Math.floor(distances.length * TYPICAL)]!);
    const [first, second] = [size(halves[0]), size(halves[1])];
    const more = extra[owner] ?? 0;
    // Where clothes hide her the skin may be missing; the other half then speaks for both.
    const radii = [first ?? second, second ?? first].map(radius => (radius === null ? null : Math.max(0.005, radius + more)));
    return radii[0] && radii[1] ? [{ from, to, radii: [radii[0], radii[1]], beyond: end.endsWith('Distal') ? 0.45 : 0, arm: !/hips|spine|Leg/u.test(start) }] : [];
  });
}
