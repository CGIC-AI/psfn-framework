import { DataUtils, DirectionalLight, Matrix3, MeshStandardMaterial, OrthographicCamera, Vector3, type WebGLProgramParametersWithUniforms, type WebGLRenderer } from 'three';
import { describe, expect, it } from 'vitest';
import { createShared, extend, swap } from './program.js';
import { gainFor, meanLight } from './room-light.js';
import { lampAxes, rimShare, SoftShadows } from './shadows.js';

describe('the light of a room', () => {
  const half = (...values: number[]): number[] => values.map(value => DataUtils.toHalfFloat(value));

  it('is measured as bright as an eye sees it, without the alpha', () => {
    expect(meanLight(half(1, 1, 1, 9, 0, 0, 0, 9))).toBeCloseTo(0.5, 2);
    expect(meanLight(half(0, 1, 0, 1))).toBeGreaterThan(meanLight(half(1, 0, 0, 1)));
  });

  it('is brought to the level of the hand-made light, but a black room does not become noise', () => {
    expect(gainFor(0.2, 0.8)).toBeCloseTo(0.25);
    expect(gainFor(0.2, 0)).toBeLessThanOrEqual(8);
    expect(gainFor(0.2, NaN)).toBe(1);
  });
});

describe('the lamps', () => {
  it('have no shadow from a rim while the two change places', () => {
    expect(rimShare(1, 1)).toBe(0);
    expect(rimShare(0, 0)).toBe(0);
    expect(rimShare(1.4, 0.7)).toBe(1);
    expect(rimShare(1, 0.95)).toBeCloseTo(rimShare(0.95, 1));
  });

  it('lose the shadow of the rim at once on a slow card, but never the map the shader asks for', () => {
    const shared = createShared();
    const rims = [new DirectionalLight(0xffffff, 2), new DirectionalLight(0xffffff, 1)];
    const shadows = new SoftShadows(shared, new DirectionalLight(), rims, 4096);
    shadows.resize(1024, 2);
    shadows.light(0);
    expect(rims[0]!.shadow.intensity).toBe(1);
    shadows.resize(1024, 0);
    expect(rims[0]!.shadow.intensity).toBe(0);
    for (const map of [shared.keyShadow, shared.rimShadow]) expect(map.value?.version).toBeGreaterThan(0);
    shadows.dispose();
  });

  it('see a direction as the camera of their shadow does', () => {
    const from = new Vector3(-2.2, 1.5, 2.4);
    const camera = new OrthographicCamera();
    camera.position.copy(from);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    const axes = new Matrix3();
    lampAxes(from, axes);
    const way = new Vector3(0.3, 0.9, -0.2).normalize();
    expect(way.clone().applyMatrix3(axes).distanceTo(way.clone().transformDirection(camera.matrixWorldInverse))).toBeLessThan(1e-6);
  });
});

describe('changes of a shader', () => {
  it('come after those a material already has, and make another program of it', () => {
    const material = new MeshStandardMaterial();
    material.onBeforeCompile = (shader) => { shader.fragmentShader += ' painted'; };
    material.customProgramCacheKey = () => 'painted';
    extend(material, 'soft', (shader) => { shader.fragmentShader = swap(shader.fragmentShader, 'painted', 'painted and soft'); });
    const shader = { fragmentShader: 'plain' } as WebGLProgramParametersWithUniforms;
    material.onBeforeCompile(shader, {} as WebGLRenderer);
    expect(shader.fragmentShader).toBe('plain painted and soft');
    expect(material.customProgramCacheKey()).toBe('painted | soft');
  });

  it('do not fail in silence', () => { expect(() => swap('void main() {}', '#include <gone>', '')).toThrow('gone'); });
});
