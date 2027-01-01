import { readFileSync } from 'node:fs';
import { Quaternion, Vector3 } from 'three';
import type { VRMHumanBoneName } from '@pixiv/three-vrm';
import { openFigure } from './figure.js';
import { chance } from './measure.js';
import { compare, JOINTS, PARTS, STEP, type Recorded, type Result } from './limbs-sets.js';
import type { Work } from './report.js';

const part = (time: number, from: number, to: number): number => { const share = Math.min(1, Math.max(0, (time - from) / (to - from))); return share * share * (3 - 2 * share); };

/** The pose of every step: her arms come up slowly while she leans ahead, and stay there, and she breathes. */
export async function recordPoses(file: Uint8Array, seed: number): Promise<Recorded> {
  const { vrm } = await openFigure(file);
  const random = chance(seed);
  const phase = random() * Math.PI * 2;
  const turn = (name: VRMHumanBoneName, x: number, y: number, z: number): void => {
    vrm.humanoid.getNormalizedBoneNode(name)?.quaternion.setFromAxisAngle(new Vector3(x, y, z).normalize(), Math.hypot(x, y, z));
  };
  const [place, turned] = [new Vector3(), new Quaternion()];
  const poses: number[][] = [];
  for (let step = 0; step < PARTS.end / STEP; step += 1) {
    const time = step * STEP;
    const up = part(time, PARTS.reach, PARTS.hold);
    const breath = 0.01 * Math.sin(time * 1.6 + phase);
    for (const [side, out] of [['left', 1], ['right', -1]] as const) {
      turn(`${side}UpperArm`, 0, -out * 0.9 * up, -out * (1.2 - 0.9 * up));
      turn(`${side}LowerArm`, 0, -out * (0.15 + 0.5 * up), 0);
      // Knees a little bent, as somebody stands who expects a push.
      turn(`${side}UpperLeg`, -0.1, 0, out * 0.04);
      turn(`${side}LowerLeg`, 0.2, 0, 0);
      turn(`${side}Foot`, -0.1, 0, -out * 0.04);
    }
    turn('spine', 0.12 * up + breath, 0, 0);
    vrm.humanoid.update();
    vrm.scene.updateMatrixWorld(true);
    // The soles of the sample are on the floor with straight knees.
    if (step === 0) {
      const foot = vrm.humanoid.getNormalizedBoneNode('leftFoot')!;
      const rest = vrm.humanoid.normalizedRestPose;
      const straight = (['leftUpperLeg', 'leftLowerLeg', 'leftFoot'] as const).reduce((sum, name) => sum + rest[name]!.position![1], rest.hips!.position![1]);
      vrm.humanoid.getNormalizedBoneNode('hips')!.position.y -= foot.getWorldPosition(place).y - straight;
      vrm.scene.updateMatrixWorld(true);
    }
    poses.push(JOINTS.flatMap((joint) => {
      const bone = vrm.humanoid.getNormalizedBoneNode(joint);
      if (!bone) return [NaN, NaN, NaN, 0, 0, 0, 1];
      return [...bone.getWorldPosition(place).toArray(), ...bone.getWorldQuaternion(turned).toArray()];
    }));
  }
  return { size: vrm.humanoid.normalizedRestPose.hips!.position![1] / 0.95, poses };
}

export async function limbs({ sample, seed, quick, only }: Work): Promise<Result & { readonly recorded?: Recorded }> {
  const recorded = await recordPoses(readFileSync(`${sample}/figure.vrm`), seed);
  return { ...await compare(recorded, { quick, only }), recorded };
}
