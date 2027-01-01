// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SkinnedMesh, type BufferGeometry } from 'three';
import { loadModel } from '../load-model.js';
import { companionModel, humanoidModel, motionFile, solidModel, triangleModel } from '../model-fixture.js';
import { changed, opened, SAMPLE, sampleFiles, sealed } from '../sidecars/sample-fixture.js';
import { checkModel } from './model-limits.js';
import { rigIdOf } from './skeleton.js';

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const bytes = (data: ArrayBuffer, change: (document: Loose) => void = () => undefined): ArrayBuffer => new Uint8Array(changed(new Uint8Array(data), change)).buffer;
const node = (document: Loose, name: string): Loose => document.nodes.find((one: Loose) => one.name === name) as Loose;
const numberOf = (document: Loose, name: string): number => document.nodes.findIndex((one: Loose) => one.name === name) as number;
/** Changes one number in the data of a skin. */
function poked(data: ArrayBuffer, accessor: (document: Loose) => number, at: number, value: number): ArrayBuffer {
  let offset = 0;
  let kind = 0;
  const copy = bytes(data, (document) => { const { bufferView, componentType } = document.accessors[accessor(document)]; offset = document.bufferViews[bufferView].byteOffset as number; kind = componentType as number; });
  const view = new DataView(copy);
  const start = 28 + view.getUint32(12, true) + offset;
  if (kind === 5126) view.setFloat32(start + at * 4, value, true); else view.setUint16(start + at * 2, value, true);
  return copy;
}
const skinOf = (name: string) => (document: Loose): number => document.meshes[0].primitives[0].attributes[name] as number;
/** Lets a bone hang on another one than before. */
const moved = (name: string, to: string) => (document: Loose): void => {
  const at = numberOf(document, name);
  for (const one of document.nodes as Loose[]) if (one.children) one.children = (one.children as number[]).filter(child => child !== at);
  (node(document, to).children ??= []).push(at);
};

describe('the check of a skeleton', () => {
  it('takes either version of the format, a skeleton in centimetres, and bones in between', () => {
    for (const model of [humanoidModel('0'), humanoidModel('1'), companionModel({ skirt: true }), solidModel(), triangleModel(), motionFile()]) expect(() => { checkModel(model); }).not.toThrow();
    expect(() => { checkModel(bytes(solidModel(), (m) => { node(m, 'hips').scale = [0.01, 0.01, 0.01001]; })); }).not.toThrow();
    // A matrix says the same as a place.
    expect(() => { checkModel(bytes(solidModel(), (m) => { const one = node(m, 'chest'); delete one.translation; one.matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0.2, 0, 1]; })); }).not.toThrow();
    expect(() => { checkModel(bytes(solidModel(), (m) => { m.nodes.push({ name: 'twist', children: [numberOf(m, 'leftHand')] }); const arm = node(m, 'leftLowerArm'); arm.children = [m.nodes.length - 1]; })); }).not.toThrow();
    // No weight hangs on it, so it does not matter that there is no such joint.
    expect(() => { checkModel(poked(solidModel(), skinOf('JOINTS_0'), 1, 9999)); }).not.toThrow();
  });

  it.each<[string, RegExp, () => ArrayBuffer]>([
    ['a mirrored limb', /"leftUpperArm" is mirrored/u, () => bytes(solidModel(), (m) => { node(m, 'leftUpperArm').scale = [-1, 1, 1]; })],
    ['a mirrored whole, in the older version too', /"hips" is mirrored/u, () => bytes(humanoidModel('0'), (m) => { node(m, 'hips').scale = [1, 1, -1]; })],
    ['a stretched bone', /"chest" is stretched/u, () => bytes(solidModel(), (m) => { node(m, 'chest').scale = [1, 1.2, 1]; })],
    ['a bone that leans', /"chest" is stretched/u, () => bytes(solidModel(), (m) => { const one = node(m, 'chest'); delete one.translation; one.matrix = [1, 0, 0, 0, 0.3, 1, 0, 0, 0, 0, 1, 0, 0, 0.2, 0, 1]; })],
    ['a bone without a size', /"head" has no size/u, () => bytes(solidModel(), (m) => { node(m, 'head').scale = [0, 0, 0]; })],
    ['a place that is no number', /nowhere/u, () => bytes(solidModel(), (m) => { node(m, 'chest').translation = [0, null, 0]; })],
    ['a place without end', /nowhere/u, () => bytes(solidModel(), (m) => { node(m, 'hips').scale = [1e200, 1e200, 1e200]; node(m, 'spine').scale = [1e200, 1e200, 1e200]; })],
    ['a turn that is none', /nowhere/u, () => bytes(solidModel(), (m) => { node(m, 'chest').rotation = [0, 0, 0, 0]; })],
    ['a hand that hangs on her head', /"leftHand" does not hang on "leftLowerArm"/u, () => bytes(solidModel(), moved('leftHand', 'head'))],
    ['a missing bone', /no bone "leftFoot"/u, () => bytes(humanoidModel('0'), (m) => { const { humanoid } = m.extensions.VRM; humanoid.humanBones = (humanoid.humanBones as Loose[]).filter(({ bone }) => bone !== 'leftFoot'); })],
    ['a bone that is not there', /"jaw" is not in the model/u, () => bytes(solidModel(), (m) => { m.extensions.VRMC_vrm.humanoid.humanBones.jaw = { node: 9999 }; })],
    ['a part that hangs on itself', /on itself/u, () => bytes(triangleModel(), (m) => { m.nodes.push({ children: [2] }, { children: [1] }); })],
    ['a part that hangs on two others', /two others/u, () => bytes(solidModel(), (m) => { node(m, 'head').children.push(numberOf(m, 'leftHand')); })],
    ['a skin with a joint that is not there', /joint that does not exist/u, () => bytes(solidModel(), (m) => { m.skins[0].joints[3] = 9999; })],
    ['a skin that does not say where its joints stood', /each joint/u, () => bytes(solidModel(), (m) => { m.accessors[m.skins[0].inverseBindMatrices].count = 3; })],
    ['a joint that stood nowhere', /each joint/u, () => poked(solidModel(), m => m.skins[0].inverseBindMatrices as number, 5, Number.NaN)],
    ['a point on a joint that is not there', /point on a joint/u, () => poked(solidModel(), skinOf('JOINTS_0'), 0, 9999)],
    ['a weight that is no number', /weights/u, () => poked(solidModel(), skinOf('WEIGHTS_0'), 2, Number.NaN)],
    ['a weight below nothing', /weights/u, () => poked(solidModel(), skinOf('WEIGHTS_0'), 1, -0.5)],
  ])('refuses %s', (_, words, make) => { expect(() => { checkModel(make()); }).toThrow(words); });

  it('takes weights of a single file that do not add up to one, and the loader evens them out', async () => {
    const light = poked(solidModel(), skinOf('WEIGHTS_0'), 0, 0.7);
    expect(() => { checkModel(light); }).not.toThrow();
    const { vrm } = await loadModel(light, new AbortController().signal);
    let sum = 0;
    vrm!.scene.traverse((object) => {
      if (object instanceof SkinnedMesh) { const { skinWeight } = (object.geometry as BufferGeometry).attributes; sum = [0, 1, 2, 3].reduce((all, at) => all + skinWeight!.getComponent(0, at), 0); }
    });
    expect(sum).toBeCloseTo(1, 5);
  });

  it('is made for packages as for single files', async () => {
    const files = sampleFiles(name => readFileSync(join(import.meta.dirname, SAMPLE, name)));
    files.set('figure.vrm', changed(files.get('figure.vrm')!, (m) => { node(m, 'rightUpperArm').scale = [1, 1, -1]; }));
    await expect(sealed(files).then(all => opened(all))).rejects.toThrow('figure.vrm: The bone "rightUpperArm" is mirrored');
  });
});

describe('the name of a skeleton', () => {
  it('follows from the joints and where they stood, and from nothing else', async () => {
    const mine = await rigIdOf(solidModel());
    expect(mine).toMatch(/^rig-[0-9a-f]{24}$/u);
    // Another look, other notes and a hair of a difference.
    expect(await rigIdOf(bytes(solidModel(), (m) => { m.materials[0].name = 'Other'; m.extensions.VRMC_vrm.meta.name = 'Somebody'; m.extras = { more: 1 }; }))).toBe(mine);
    expect(await rigIdOf(poked(solidModel(), m => m.skins[0].inverseBindMatrices as number, 13, -1.0002))).toBe(mine);
    // The joints counted in another order, with their matrices.
    const turned = bytes(solidModel());
    let [start, count] = [0, 0];
    const other = bytes(solidModel(), (m) => {
      const { bufferView, count: many } = m.accessors[m.skins[0].inverseBindMatrices];
      [start, count] = [m.bufferViews[bufferView].byteOffset as number, many as number];
      (m.skins[0].joints as number[]).reverse();
    });
    const [from, to] = [turned, other].map(data => new Float32Array(data.slice(28 + new DataView(data).getUint32(12, true) + start, 28 + new DataView(data).getUint32(12, true) + start + count * 64)));
    for (let joint = 0; joint < count; joint += 1) to!.set(from!.subarray((count - 1 - joint) * 16, (count - joint) * 16), joint * 16);
    new Uint8Array(other).set(new Uint8Array(to!.buffer), 28 + new DataView(other).getUint32(12, true) + start);
    expect(await rigIdOf(other)).toBe(mine);

    for (const change of [
      poked(solidModel(), m => m.skins[0].inverseBindMatrices as number, 13, -1.05),
      bytes(solidModel(), (m) => { node(m, 'lock').name = 'braid'; }),
      bytes(solidModel(), moved('lock', 'neck')),
    ]) expect(await rigIdOf(change)).not.toBe(mine);
  });

  it('is there for a figure of stiff parts and for a thing without joints too', async () => {
    const [stiff, thing] = [await rigIdOf(humanoidModel('1')), await rigIdOf(triangleModel())];
    expect(stiff).toMatch(/^rig-/u);
    expect(stiff).not.toBe(await rigIdOf(humanoidModel('0')));
    expect(stiff).not.toBe(thing);
  });
});
