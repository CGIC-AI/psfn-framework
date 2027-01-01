import { beforeEach, describe, expect, it } from 'vitest';
import type { Mesh } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import type { EmbodimentExpression } from '../../../../src/shared/contracts/embodiment-action.js';
import { FaceRig, parseLidPlan } from './face-rig.js';
import { loadModel } from './load-model.js';
import { companionModel, FACE } from './model-fixture.js';
import { Mouth } from './mouth.js';

let vrm: VRM;
let mouth: Mouth;
let level: number;

async function open(moods = true): Promise<FaceRig> {
  const model = await loadModel(companionModel({ moods }), new AbortController().signal);
  vrm = model.vrm!;
  return new FaceRig(vrm);
}
beforeEach(() => {
  level = 0;
  mouth = new Mouth();
  mouth.hear(() => level);
});
function speak(loudness: number): void {
  level = loudness;
  for (let step = 0; step < 60; step += 1) mouth.advance(1 / 60);
}

/** Height every row of the face has moved, as the graphics card would add it up. */
function pose(rig: FaceRig, moods: Partial<Record<EmbodimentExpression, number>>, lids = 0): Record<keyof typeof FACE, number> {
  rig.apply(new Map(Object.entries(moods) as [EmbodimentExpression, number][]), mouth, lids);
  vrm.expressionManager!.update();
  const face = vrm.scene.getObjectByName('face') as Mesh;
  const shapes = face.geometry.morphAttributes.position!;
  expect(face.morphTargetInfluences).toHaveLength(shapes.length);
  const moved = ([vertex]: readonly [number, number]): number =>
    shapes.reduce((sum, shape, index) => sum + shape.getY(vertex) * face.morphTargetInfluences![index]!, 0);
  return { mouth: moved(FACE.mouth), lids: moved(FACE.lids), brows: moved(FACE.brows) };
}

describe('FaceRig', () => {
  it('shows a custom feeling exactly as it was modelled while she is silent', async () => {
    const rig = await open();
    const seen = pose(rig, { joy: 1 });
    expect(seen.mouth).toBeCloseTo(0.012, 5);
    expect(seen.brows).toBeCloseTo(0.01, 5);
  });

  it('lets speech take the lips and leaves the brows to the feeling', async () => {
    const rig = await open();
    speak(1);
    const speech = pose(rig, {});
    const both = pose(rig, { joy: 1 });
    expect(both.brows).toBeCloseTo(0.01, 5);
    // Only a trace of the smile is left on lips that form a vowel.
    expect(both.mouth - speech.mouth).toBeLessThan(0.012 * 0.25);
    expect(both.mouth - speech.mouth).toBeGreaterThan(0);
  });

  it('never closes eyes twice', async () => {
    const rig = await open();
    expect(pose(rig, {}, 1).lids).toBeCloseTo(-0.02, 5);
    expect(pose(rig, { grief: 1 }, 1).lids).toBeCloseTo(-0.02, 5);
    expect(pose(rig, { grief: 0.5 }, 1).lids).toBeCloseTo(-0.02, 5);
  });

  it('closes eyes all the way whose shape stops short, and steps back with them under the lids', async () => {
    await open();
    const eye = vrm.humanoid.getRawBoneNode('leftEye')!;
    const rest = eye.position.clone();
    const rig = new FaceRig(vrm, parseLidPlan({ psfnFace: { schema: 'psfn.face/1', closed: 1.35, sink: 0.0075 } }));
    expect(pose(rig, {}, 1).lids).toBeCloseTo(-0.02 * 1.35, 5);
    expect(eye.position.z).toBeCloseTo(rest.z - 0.0075, 5);
    expect(pose(rig, {}).lids).toBeCloseTo(0, 5);
    expect(eye.position.distanceTo(rest)).toBeLessThan(1e-6);
  });

  it('closes eyes over a smile whose file forbids it', async () => {
    await open();
    vrm.expressionManager!.getExpression('joy')!.overrideBlink = 'block';
    expect(pose(new FaceRig(vrm), { joy: 1 }, 1).lids).toBeCloseTo(-0.02, 5);
  });

  it.each([undefined, { psfnFace: { schema: 'another/1', closed: 2, sink: 0.01 } }, { psfnFace: { schema: 'psfn.face/1', closed: 'far', sink: -1 } }])(
    'takes the eyes as they are modelled for %j', (extras) => { expect(parseLidPlan(extras)).toEqual({ closed: 1, sink: 0 }); });

  it('falls back to the VRM presets for a model without her moods', async () => {
    const rig = await open(false);
    const joy = pose(rig, { joy: 1 });
    expect(joy.mouth).toBeCloseTo(0.009, 5);
    expect(joy.brows).toBeCloseTo(0.0054, 5);
    expect(pose(rig, { sadness: 1 }).mouth).toBeLessThan(0);
    // No preset for anger in this file: the face simply stays calm.
    expect(pose(rig, { anger: 1 })).toEqual({ mouth: 0, lids: 0, brows: 0 });
  });

  it('adds feelings that share a preset without going past the modelled shape', async () => {
    const rig = await open(false);
    expect(pose(rig, { joy: 1, love: 1, amusement: 1 }).brows).toBeCloseTo(0.006, 5);
  });
});
