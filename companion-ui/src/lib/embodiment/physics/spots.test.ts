import { describe, expect, it } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { spotsOn } from './spots.js';
import type { MeshShape } from './solver.js';

/** A tube around an upright rod. */
function tube(radius: number, inwards = false): MeshShape {
  const points = Array.from({ length: 24 * 20 }, (_, at) => {
    const turn = (at % 24) / 24 * Math.PI * 2;
    return { side: [Math.cos(turn), 0, Math.sin(turn)], y: Math.floor(at / 24) * 0.015 };
  });
  return {
    positions: Float32Array.from(points.flatMap(({ side, y }) => [side[0]! * radius, y, side[2]! * radius])),
    normals: Float32Array.from(points.flatMap(({ side }) => side.map(value => (inwards ? -value : value)))),
    bones: new Uint16Array(points.length * 4), shares: new Float32Array(points.length * 4).fill(0.25), soft: new Float32Array(points.length), cloth: null, drape: null,
  };
}
const end = (y: number): Object3D => { const node = new Object3D(); node.position.copy(new Vector3(0, y, 0)); node.updateMatrixWorld(); return node; };
const limb = { from: end(0), to: end(0.3), radii: [0.05, 0.05] as const, beyond: 0 as const, arm: false };
const radii = (meshes: MeshShape[]): number[] => {
  const { positions } = spotsOn(meshes, [limb]);
  return Array.from({ length: positions.length / 3 }, (_, at) => Math.hypot(positions[at * 3]!, positions[at * 3 + 2]!));
};

describe('spotsOn', () => {
  it('thins out skin', () => {
    const found = radii([tube(0.05)]);
    expect(found.length).toBeGreaterThan(60);
    expect(found.length).toBeLessThan(480);
  });

  it('takes the sleeve, neither its lining nor the arm inside', () => {
    const found = radii([tube(0.05), tube(0.056, true), tube(0.06)]);
    expect(found.length).toBeGreaterThan(60);
    expect(Math.min(...found)).toBeCloseTo(0.06, 4);
  });
});
