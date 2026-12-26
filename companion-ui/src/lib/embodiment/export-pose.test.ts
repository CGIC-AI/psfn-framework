// @vitest-environment node
import { BufferGeometry, DoubleSide, Float32BufferAttribute, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial } from 'three';
import { strFromU8, unzipSync } from 'three/addons/libs/fflate.module.js';
import { describe, expect, it } from 'vitest';
import { exportPose } from './export-pose.js';

describe('Quick Look pose', () => {
  it('measures the posed surfaces in metres, excluding hidden triangles and unused vertices', async () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute([
      -1, 1, 0, 1, 1, 0, 0, 2, 0, 0, -10, 0, 0, -15, 0,
    ], 3));
    geometry.morphTargetsRelative = true;
    geometry.morphAttributes.position = [new Float32BufferAttribute([
      0, -0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ], 3)];
    geometry.setIndex([0, 1, 2, 0, 1, 3]);
    geometry.addGroup(0, 3, 0);
    geometry.addGroup(3, 3, 1);
    const cloth = new MeshBasicMaterial({ side: DoubleSide });
    const mesh = new Mesh(geometry, [cloth, new MeshStandardMaterial({ visible: false })]);
    mesh.position.set(8, -3, 1);
    mesh.morphTargetInfluences![0] = 1;
    const blob = await exportPose(mesh);
    expect(blob.type).toBe('model/vnd.usdz+zip');
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    const scene = strFromU8(files['model.usda']!);
    expect(scene).toContain('metersPerUnit = 1');
    expect(scene).toContain('upAxis = "Y"');
    expect(scene).toContain('preliminary:planeAnchoring:alignment = "horizontal"');
    const surfaces = Object.keys(files).filter(name => name.startsWith('geometries/'));
    expect(surfaces).toHaveLength(1);
    const surface = strFromU8(files[surfaces[0]!]!);
    const coordinates = surface.match(/point3f\[\] points = \[([^\]]+)\]/)?.[1];
    expect(coordinates?.replace(/[()]/gu, '').split(',').map(Number)).toEqual([-1, 0, 0, 1, 0.5, 0, 0, 1.5, 0]);
    expect(surface).toContain('faceVertexIndices = [0, 1, 2, 2, 1, 0]');
    expect(cloth.side).toBe(DoubleSide);
    expect(mesh.position.toArray()).toEqual([8, -3, 1]);
    expect(geometry.getAttribute('position').getY(0)).toBe(1);
  });

  it('declines a model without any visible surfaces', async () => {
    await expect(exportPose(new Group())).rejects.toThrow('no visible geometry');
  });
});
