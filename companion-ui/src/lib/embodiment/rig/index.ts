import { Group, Quaternion, Vector3, type Object3D } from 'three';
import { VRM, VRMHumanoid, VRMLookAt, VRMLookAtBoneApplier, VRMLookAtRangeMap, type VRMHumanBones } from '@pixiv/three-vrm';
import { findFace } from './faces.js';
import { findHuman, placeOf, type Bones } from './bones.js';
import { findSprings } from './springs.js';

/** So far a limb may be from the pose every motion starts from before it is brought there, in radians. */
const ASKEW = 0.06;
/** Between hips and head, in metres: below and above that a file counts in centimetres or something else. */
const TRUNK = { least: 0.15, most: 2, common: 0.55 } as const;

/**
 * Makes a companion of a plain model with a human skeleton, as Unity, Unreal, Mixamo and avatar makers export it. Null for
 * everything else. It changes the scene only when it succeeds.
 */
export function humanFrom(scene: Group): VRM | null {
  scene.updateMatrixWorld(true);
  const bones = findHuman(scene);
  if (!bones) return null;
  const at = (name: Parameters<Bones['get']>[0]): Vector3 => placeOf(bones.get(name)!);
  const trunk = at('head').sub(at('hips'));
  // Lying on its back, or upside down.
  if (trunk.y < trunk.length() * 0.7) return null;
  // Nothing that turns a limb would turn a mirrored or a stretched one the right way.
  if ([...bones.values()].some(bone => !isEven(bone))) return null;

  const stand = new Group();
  stand.name = 'stand';
  stand.add(...scene.children);
  scene.add(stand);
  if (trunk.length() < TRUNK.least || trunk.length() > TRUNK.most) {
    const size = trunk.length() / TRUNK.common;
    stand.scale.setScalar(10 ** -Math.round(Math.log10(size)));
  }
  // She has to look along z, which puts her left hand on the side of x.
  const across = at('leftUpperArm').sub(at('rightUpperArm'));
  stand.rotation.y = Math.atan2(across.z, across.x);
  scene.updateMatrixWorld(true);
  straighten(bones);

  const human = Object.fromEntries([...bones].map(([name, node]) => [name, { node }])) as unknown as VRMHumanBones;
  const humanoid = new VRMHumanoid(human);
  scene.add(humanoid.normalizedHumanBonesRoot);
  const face = findFace(stand);
  const springs = findSprings(stand, new Set(bones.values()));
  const reach = new VRMLookAtRangeMap(90, 10);
  return new VRM({
    scene, humanoid,
    meta: { metaVersion: '1', name: scene.name, authors: [], licenseUrl: '' },
    lookAt: new VRMLookAt(humanoid, new VRMLookAtBoneApplier(humanoid, reach, reach, reach, reach)),
    ...(face && { expressionManager: face }),
    ...(springs && { springBoneManager: springs }),
  });
}

/** As in the check of a file: the same size in every direction, up to what exporters round. */
function isEven(bone: Object3D): boolean {
  const { x, y, z } = bone.getWorldScale(new Vector3());
  const [least, most] = [Math.min(x, y, z), Math.max(x, y, z)];
  return least > 0 && most / least <= 1.02;
}

/** Motions start from arms held out to the sides and legs straight down; many models rest with their arms lowered. */
function straighten(bones: Bones): void {
  for (const [side, out] of [['left', 1], ['right', -1]] as const) {
    const arm = new Vector3(out, 0, 0);
    const leg = new Vector3(0, -1, 0);
    for (const [bone, end, way] of [
      [`${side}UpperArm`, `${side}LowerArm`, arm], [`${side}LowerArm`, `${side}Hand`, arm], [`${side}Hand`, `${side}MiddleProximal`, arm],
      [`${side}UpperLeg`, `${side}LowerLeg`, leg], [`${side}LowerLeg`, `${side}Foot`, leg],
    ] as const) {
      const [from, to] = [bones.get(bone), bones.get(end)];
      if (from && to) turnTowards(from, to, way);
    }
  }
}

function turnTowards(bone: Object3D, end: Object3D, way: Vector3): void {
  const now = placeOf(end).sub(placeOf(bone)).normalize();
  if (now.angleTo(way) < ASKEW) return;
  const turn = new Quaternion().setFromUnitVectors(now, way);
  const parent = bone.parent!.getWorldQuaternion(new Quaternion());
  bone.quaternion.premultiply(parent).premultiply(turn).premultiply(parent.invert());
  bone.updateMatrixWorld(true);
}
