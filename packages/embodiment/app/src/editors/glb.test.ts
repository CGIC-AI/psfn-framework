import { expect, it } from 'vitest';
import { sizeOfModel } from './glb.js';

function glb(contents: unknown): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify(contents).padEnd(Math.ceil(JSON.stringify(contents).length / 4) * 4));
  const data = new ArrayBuffer(20 + json.length);
  const view = new DataView(data);
  [0x46546c67, 2, data.byteLength, json.length, 0x4e4f534a].forEach((word, at) => { view.setUint32(at * 4, word, true); });
  new Uint8Array(data, 20).set(json);
  return data;
}
const model = (nodes: readonly object[], more: object = {}): ArrayBuffer => glb({
  scene: 0, scenes: [{ nodes: [0] }], nodes, meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ min: [-1, 0, -0.5], max: [1, 1, 0.5] }], ...more,
});

it('measures a model with everything that moves, turns and stretches it', () => {
  const quarter = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
  const size = sizeOfModel(model([{ children: [1, 2], scale: [2, 1, 1] }, { mesh: 0, rotation: quarter }, { mesh: 0, translation: [0, 2, 0] }]));
  [4, 3, 2].forEach((side, axis) => { expect(size[axis]).toBeCloseTo(side, 6); });
});

it.each([
  ['is no GLB', new TextEncoder().encode('not a model at all, only some text').buffer, /no GLB/u],
  ['ends too early', model([{ mesh: 0 }]).slice(0, -4), /no GLB/u],
  ['goes round in circles', model([{ mesh: 0, children: [0] }]), /no GLB/u],
  ['shows nothing', model([{}]), /nothing to see/u],
  ['needs other files', model([{ mesh: 0 }], { buffers: [{ uri: 'https://a.example/x.bin' }] }), /other files/u],
  ['was made in centimetres', model([{ mesh: 0, scale: [100, 100, 100] }]), /200 m large/u],
])('refuses a file that %s', (_, data, why) => { expect(() => sizeOfModel(data as ArrayBuffer)).toThrow(why); });
