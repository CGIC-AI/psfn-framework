import { Float32BufferAttribute, Group, Mesh, MeshStandardMaterial, ShaderLib, Texture, type ShaderMaterial, type WebGLRenderer } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { createStudioWall } from './backdrop.js';
import { Studio } from './studio.js';

vi.mock('three', async original => ({
  ...await original<typeof import('three')>(),
  // The light all around her is drawn on the graphics card.
  PMREMGenerator: class {
    fromScene() { return { texture: null, dispose: () => undefined }; }
    dispose() { /* There is none. */ }
  },
}));

describe('a change of light', () => {
  /** How bright the wall behind her is, frame by frame, while the person picks one light after another. */
  function brightness(...picked: ReadonlyArray<readonly ['day' | 'sunset' | 'night', frames: number]>): number[] {
    const wall = createStudioWall();
    const studio = new Studio({ shadowMap: {} } as WebGLRenderer, { look: 'anime', backdrop: 'studio', light: 'day' }, wall);
    studio.fit({ x: 0, z: 0, floor: 0, knees: 0.5, hips: 0.9, shoulders: 1.4, eyes: 1.6, crown: 1.7, halfWidth: 0.3 });
    const { uniforms } = (wall.scene.children[0] as Mesh<never, ShaderMaterial>).material;
    const seen = [uniforms.glow!.value.g as number];
    for (const [light, frames] of picked) {
      studio.set({ light });
      for (let frame = 0; frame < frames; frame += 1) {
        studio.advance(1 / 60);
        seen.push(uniforms.glow!.value.g as number);
      }
    }
    return seen;
  }
  const steps = (values: number[]) => values.slice(1).map((value, index) => Math.abs(value - values[index]!));

  it('goes on from what is seen when the person picks another one before it is over', () => {
    const calm = Math.max(...steps(brightness(['night', 60])));
    const back = brightness(['night', 30], ['day', 60]);
    expect(Math.max(...steps(back))).toBeLessThanOrEqual(calm);
    expect(back.at(-1)).toBeCloseTo(back[0]!);
    const [through] = brightness(['night', 30], ['sunset', 30], ['night', 60]).slice(-1);
    expect(through).toBeCloseTo(brightness(['night', 60]).at(-1)!);
  });

  it('reads local material extras, gives a manifest priority, and ignores unknown roles', () => {
    const studio = new Studio({ shadowMap: {}, capabilities: { getMaxAnisotropy: () => 1 } } as WebGLRenderer,
      { look: 'anime', backdrop: 'studio', light: 'day' }, createStudioWall());
    const material = new MeshStandardMaterial();
    material.name = 'Fringe';
    const model = new Mesh(undefined, material);
    const key = (role: unknown, roles = {}) => {
      material.userData.psfnMaterialRole = role;
      studio.dress(model, roles);
      return material.customProgramCacheKey();
    };
    expect(key('hair')).toBe('painted HAIR');
    expect(key('hair', { Fringe: 'eye' })).toBe('painted EYE');
    expect(key('constructor')).toBe('painted ');
    expect(key({})).toBe('painted ');
  });

  it('keeps directional shading only on surfaces that opt into portrait lighting', () => {
    const renderer = { shadowMap: {}, capabilities: { getMaxAnisotropy: () => 1 } } as WebGLRenderer;
    const studio = new Studio(renderer, { look: 'anime', backdrop: 'studio', light: 'day' }, createStudioWall());
    function compile(role: string, shading?: unknown) {
      const material = new MeshStandardMaterial();
      material.userData = { psfnMaterialRole: role, psfnShading: shading };
      studio.dress(new Mesh(undefined, material), {});
      const shader = { uniforms: {}, fragmentShader: '' } as Parameters<typeof material.onBeforeCompile>[0];
      material.onBeforeCompile(shader, renderer);
      return shader.uniforms;
    }
    const portrait = compile('skin', 'portrait');
    expect(portrait.stepWeight!.value).toBeGreaterThan(0);
    expect(portrait.stepWeight!.value).toBeLessThan(0.5);
    expect(compile('hair', 'portrait').stepWeight!.value).toBeLessThan(1);
    expect(compile('eye', 'portrait').stepWeight!.value).toBe(1);
    expect(compile('skin', {}).stepWeight!.value).toBe(1);
    expect(compile('skin').stepWeight!.value).toBe(1);
    studio.set({ look: 'natural' });
    studio.advance(1);
    expect(portrait.painted!.value).toBe(0);
  });

  it('projects pigment and gloss together on an opted-in eye in both looks', () => {
    const renderer = { shadowMap: {}, capabilities: { getMaxAnisotropy: () => 1 } } as WebGLRenderer;
    const studio = new Studio(renderer, { look: 'anime', backdrop: 'studio', light: 'day' }, createStudioWall());
    const material = new MeshStandardMaterial({ map: new Texture() });
    material.userData = { psfnMaterialRole: 'eye', psfnIrisRadius: 0.18 };
    const eye = new Mesh(undefined, material);
    eye.geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 1], 3));
    eye.geometry.setAttribute('_psfn_iris', new Float32BufferAttribute([0, 0, 1, 0.4], 4));
    studio.dress(eye, {});
    expect(material.customProgramCacheKey()).toBe('painted EYE iris');
    const shader = { ...ShaderLib.standard, uniforms: {} } as Parameters<typeof material.onBeforeCompile>[0];
    material.onBeforeCompile(shader, renderer);
    expect(shader.vertexShader).toContain('eyeFrame *= mat3( skinMatrix )');
    expect(shader.fragmentShader).toContain('#define PROJECTED_IRIS');
    expect(shader.fragmentShader).toContain('irisReflection( irisSample');
    expect(shader.fragmentShader).toContain('#define vMapUv irisSample');
    expect(shader.uniforms.stepWeight!.value).toBeLessThan(0.5);
    expect(shader.fragmentShader).toContain('#define vRoughnessMapUv irisSample');
    expect(shader.uniforms.irisRadius!.value).toBe(0.18);
    studio.set({ look: 'natural' });
    studio.advance(1);
    expect(shader.uniforms.painted!.value).toBe(0);
    expect(shader.uniforms.irisRadius!.value).toBe(0.18);
    const group = new Group();
    group.add(eye, new Mesh(undefined, material));
    studio.dress(group, {});
    expect(material.customProgramCacheKey()).toBe('painted EYE');
    for (const bad of [-0.1, 0, 0.41, Infinity, NaN, '0.12', undefined]) {
      material.userData.psfnIrisRadius = bad;
      studio.dress(eye, {});
      expect(material.customProgramCacheKey()).toBe('painted EYE');
    }
  });

  it('keeps the original UVs for incomplete primitive data, missing maps and non-eye roles', () => {
    const renderer = { shadowMap: {}, capabilities: { getMaxAnisotropy: () => 1 } } as WebGLRenderer;
    const studio = new Studio(renderer, { look: 'anime', backdrop: 'studio', light: 'day' }, createStudioWall());
    const mat = new MeshStandardMaterial({ map: new Texture() });
    mat.name = 'disc';
    mat.userData = { psfnMaterialRole: 'eye', psfnIrisRadius: 0.16 };
    const eye = new Mesh(undefined, mat);
    eye.geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 1], 3));
    for (const coords of [new Float32BufferAttribute([0, 0, 1], 3), new Float32BufferAttribute(new Float32Array(8), 4)]) {
      eye.geometry.setAttribute('_psfn_iris', coords);
      studio.dress(eye, {});
      expect(mat.customProgramCacheKey()).toBe('painted EYE');
    }
    eye.geometry.setAttribute('_psfn_iris', new Float32BufferAttribute([0, 0, 1, -0.3], 4));
    studio.dress(eye, { disc: 'skin' });
    expect(mat.customProgramCacheKey()).not.toContain('iris');
    mat.map = null;
    studio.dress(eye, {});
    const shader = { ...ShaderLib.standard, uniforms: {} } as Parameters<typeof mat.onBeforeCompile>[0];
    mat.onBeforeCompile(shader, renderer);
    expect(shader.vertexShader).not.toContain('_psfn_iris');
    expect(shader.fragmentShader).not.toContain('#define PROJECTED_IRIS');
    expect(shader.uniforms.irisRadius).toBeUndefined();
  });
});
