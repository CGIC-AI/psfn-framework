import { SkinnedMesh, type Mesh } from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type { VRM } from '@pixiv/three-vrm';
import { loadModel } from '../../../companion-ui/src/lib/embodiment/load-model.js';
import { modelBuffer } from '../../../companion-ui/src/lib/embodiment/model-fixture.js';
import { materialOf } from '../../../companion-ui/src/lib/embodiment/roles.js';

/** The sample figure without its pictures, which nothing here could decode. Her materials keep their names. */
export async function openFigure(file: Uint8Array): Promise<{ readonly gltf: GLTF; readonly vrm: VRM }> {
  const size = new DataView(file.buffer, file.byteOffset).getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(file.subarray(20, 20 + size))) as { materials: readonly { readonly name: string }[]; images?: unknown; textures?: unknown };
  delete json.images;
  delete json.textures;
  json.materials = json.materials.map(({ name }) => ({ name }));
  const { gltf, vrm } = await loadModel(modelBuffer(json, file.slice(28 + size)), new AbortController().signal);
  if (!vrm) throw new Error('The sample is no person.');
  vrm.scene.updateMatrixWorld(true);
  return { gltf, vrm };
}

/** The one mesh of a figure that is drawn with this material. */
export function meshOf(vrm: VRM, material: string): SkinnedMesh {
  let found: SkinnedMesh | null = null;
  vrm.scene.traverse((object) => { if (object instanceof SkinnedMesh && materialOf(object as Mesh) === material) found = object; });
  if (!found) throw new Error(`The sample has no ${material}.`);
  return found;
}
