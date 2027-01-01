import { AnimationClip, LoadingManager } from 'three';
import { GLTFLoader, type GLTF, type GLTFLoaderPlugin, type GLTFParser } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { VRM, VRMCore, VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { createVRMAnimationClip, VRMAnimationLoaderPlugin, type VRMAnimation } from '@pixiv/three-vrm-animation';
import { AvatarModelError, embeddedResourceUrl, inspectModel, validateModelFile } from './model-file.js';
import { disposeScenes } from './resources.js';
import { humanFrom } from './rig/index.js';

/** Parses one self-contained GLB. Nothing inside it can reach the network. */
async function parseGlb(
  data: ArrayBuffer,
  signal: AbortSignal,
  plugin: (parser: GLTFParser) => GLTFLoaderPlugin,
): Promise<{ gltf: GLTF; hasVrm: boolean }> {
  const { hasVrm } = inspectModel(data);
  const blobs = new Set<string>();
  const manager = new LoadingManager();
  let failedResource = false;
  manager.onError = () => { failedResource = true; };
  manager.setURLModifier((url) => {
    const safeUrl = embeddedResourceUrl(url);
    if (safeUrl.startsWith('blob:')) blobs.add(safeUrl);
    return safeUrl;
  });
  const loader = new GLTFLoader(manager);
  loader.setMeshoptDecoder(MeshoptDecoder);
  let gltf: GLTF | undefined;
  // Capture decoded resources before the VRM plugin validates metadata or the rig.
  loader.register(() => ({
    name: 'CapturedResources',
    afterRoot(result) { gltf = result; return null; },
  }));
  loader.register(plugin);
  try {
    gltf = await loader.parseAsync(data, '');
    signal.throwIfAborted();
    if (failedResource) throw new AvatarModelError('A model texture or buffer could not be decoded. Try re-exporting the model.');
    return { gltf, hasVrm };
  } catch (error) {
    if (gltf) disposeScenes(gltf.scenes);
    throw error;
  } finally {
    for (const url of blobs) URL.revokeObjectURL(url);
  }
}

export interface LoadedModel {
  readonly gltf: GLTF;
  /** Null for a plain GLB without a human skeleton, which can be looked at but not acted with. */
  readonly vrm: VRM | null;
}

export async function loadModel(source: File | ArrayBuffer, signal: AbortSignal): Promise<LoadedModel> {
  if (source instanceof File) validateModelFile(source);
  const data = source instanceof File ? await source.arrayBuffer() : source;
  signal.throwIfAborted();
  const { gltf, hasVrm } = await parseGlb(data, signal, parser => new VRMLoaderPlugin(parser));
  const vrm = gltf.userData.vrm instanceof VRM ? gltf.userData.vrm : hasVrm ? null : humanFrom(gltf.scene);
  if (hasVrm && !vrm) {
    disposeScenes(gltf.scenes);
    throw new AvatarModelError('The VRM is missing a supported humanoid or model description.');
  }
  if (vrm) {
    VRMUtils.rotateVRM0(vrm);
    VRMUtils.removeUnnecessaryVertices(vrm.scene);
    VRMUtils.combineSkeletons(vrm.scene);
    // Springs and mood shapes move well outside the bounds measured in the rest pose.
    vrm.scene.traverse((object) => { object.frustumCulled = false; });
  }
  return { gltf, vrm };
}

/** Reads a VRM animation as a body-only clip: the stage owns the face and the eyes. */
export async function loadMotion(data: ArrayBuffer, vrm: VRM, signal: AbortSignal): Promise<AnimationClip> {
  const { gltf } = await parseGlb(data, signal, parser => new VRMAnimationLoaderPlugin(parser));
  const [animation] = (gltf.userData.vrmAnimations ?? []) as VRMAnimation[];
  if (!animation) throw new AvatarModelError('The motion file does not contain a VRM animation.');
  const body = new VRMCore({ scene: vrm.scene, humanoid: vrm.humanoid, meta: vrm.meta });
  return createVRMAnimationClip(animation, body);
}
