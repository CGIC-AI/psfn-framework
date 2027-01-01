import { Quaternion, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { loadModel } from '../load-model.js';
import { humanoidModel } from '../model-fixture.js';
import type { Posing } from '../reach/posing.js';
import { FigureBody } from './figure.js';
import { newPose } from './pose.js';

const UP = new Vector3(0, 1, 0);

it.each(['0', '1'] as const)('sees and turns the bones of a VRM %s figure as the room does', async (version) => {
  const vrm = (await loadModel(humanoidModel(version), new AbortController().signal)).vrm!;
  const body = new FigureBody(vrm, null as unknown as Posing, 1);
  for (const [side, out] of [['left', 1], ['right', -1]] as const) {
    const { fingers, palm } = body.hands[side];
    expect(palm).toBeCloseTo(0.08, 5);
    expect(fingers).toHaveLength(5);
    // The thumb in front, and every finger away from the wrist.
    expect(fingers[0]!.root.distanceTo(new Vector3(0.08 * out, 0, 0.04))).toBeLessThan(1e-6);
    for (const { bones } of fingers) for (const bone of bones) expect(bone.x * out).toBeGreaterThan(0.005);

    const [upper, lower] = [newPose(), newPose()];
    body.read(`${side}UpperArm`, upper);
    body.read(`${side}LowerArm`, lower);
    expect(upper.turn.angleTo(new Quaternion())).toBeLessThan(1e-6);
    expect(lower.place.clone().sub(upper.place).distanceTo(new Vector3(0.3 * out, 0, 0))).toBeLessThan(1e-6);

    // Wherever she looks, a turn of the room is a turn of her bone.
    vrm.scene.rotateOnWorldAxis(UP, 0.7);
    vrm.scene.updateMatrixWorld(true);
    body.read(`${side}UpperArm`, upper);
    expect(upper.turn.angleTo(new Quaternion().setFromAxisAngle(UP, 0.7))).toBeLessThan(1e-6);
    const turn = new Quaternion().setFromAxisAngle(new Vector3(0.6, 0, 0.8), 1.1);
    body.turn(`${side}UpperArm`, turn);
    body.read(`${side}UpperArm`, upper);
    body.read(`${side}LowerArm`, lower);
    expect(upper.turn.angleTo(turn)).toBeLessThan(1e-6);
    expect(lower.place.clone().sub(upper.place).distanceTo(new Vector3(0.3 * out, 0, 0).applyQuaternion(turn))).toBeLessThan(1e-6);
    vrm.scene.rotateOnWorldAxis(UP, -0.7);
    vrm.scene.updateMatrixWorld(true);
  }
});
