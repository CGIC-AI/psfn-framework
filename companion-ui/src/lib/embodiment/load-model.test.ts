import { describe, expect, it, vi } from 'vitest';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createVRMAnimationClip, VRMAnimationLoaderPlugin, type VRMAnimation } from '@pixiv/three-vrm-animation';
import { loadModel, loadMotion } from './load-model.js';
import { companionModel, humanoidModel, motionFile, modelBuffer, triangleModel } from './model-fixture.js';
import { disposeScenes } from './resources.js';

function localFile(data: ArrayBuffer): File {
  const file = new File([data], 'avatar.glb');
  // jsdom's File does not implement Blob.arrayBuffer yet.
  Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(data) });
  return file;
}

describe('Pixiv local model loader', () => {
  it('parses embedded GLB geometry with the actual registered loader', async () => {
    const model = await loadModel(localFile(triangleModel()), new AbortController().signal);
    expect(model.vrm).toBeNull();
    expect(model.gltf.scene.children).toHaveLength(1);
    disposeScenes(model.gltf.scenes);
  });

  it.each(['0', '1'] as const)('loads a VRM %s rig and applies its forward convention', async (version) => {
    const model = await loadModel(localFile(humanoidModel(version)), new AbortController().signal);
    expect(model.vrm?.meta.metaVersion).toBe(version);
    expect(model.vrm?.humanoid.getNormalizedBoneNode('head')).toBeTruthy();
    expect(model.gltf.scene.rotation.y).toBe(version === '0' ? Math.PI : 0);
    disposeScenes(model.gltf.scenes);
  });

  it('rejects external model data without making any fetch', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      const data = modelBuffer({ asset: { version: '2.0' }, buffers: [{ uri: 'https://example.com/private', byteLength: 4 }] });
      await expect(loadModel(localFile(data), new AbortController().signal)).rejects.toThrow(/external files/);
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it('honors cancellation after a pending file read', async () => {
    const controller = new AbortController();
    const request = loadModel(localFile(triangleModel()), controller.signal);
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('takes only the body from a motion that also moves the face and the eyes', async () => {
    const { signal } = new AbortController();
    const { vrm } = await loadModel(companionModel(), signal);
    const tracks = (names: readonly { readonly name: string }[]): string[] => names.map(({ name }) => name).sort();
    const loader = new GLTFLoader().register(parser => new VRMAnimationLoaderPlugin(parser));
    const [whole] = (await loader.parseAsync(motionFile({ face: true }), '')).userData.vrmAnimations as VRMAnimation[];
    const body = tracks((await loadMotion(motionFile(), vrm!, signal)).tracks);
    // The file itself does have them: whoever takes all of it gets a smile and a look too.
    expect(createVRMAnimationClip(whole!, vrm!).tracks).toHaveLength(body.length + 2);
    expect(tracks((await loadMotion(motionFile({ face: true }), vrm!, signal)).tracks)).toEqual(body);
    expect(body.every(name => /^Normalized_/u.test(name))).toBe(true);
  });
});
