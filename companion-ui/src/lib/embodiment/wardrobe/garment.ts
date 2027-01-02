import { BufferAttribute, Group, LoadingManager, Matrix4, SkinnedMesh, type Material, type Object3D, type Skeleton } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { VRM } from '@pixiv/three-vrm';
import { AvatarModelError, embeddedResourceUrl, inspectModel } from '../model-file.js';
import { disposeScenes } from '../resources.js';
import type { GarmentEntry } from '../sidecars/formats.js';
import { misfit, type Rig } from '../sidecars/model.js';
import { Shaped } from './shaped.js';

/** One piece of clothing that hangs on her own bones. What it brought along belongs to it, and nothing else does. */
export interface Garment {
  readonly entry: GarmentEntry;
  readonly root: Group;
  readonly shaped: readonly Shaped[];
  /** Nothing below it can be seen through it. */
  readonly opaque: boolean;
  /** Frees its meshes, materials and pictures. Her skeleton stays. */
  readonly dispose: () => void;
}

/** Light does not pass it, whatever its author has promised. */
const solid = ({ transparent, opacity, alphaTest, alphaHash, visible }: Material): boolean => !transparent && opacity === 1 && alphaTest === 0 && !alphaHash && visible;

const rigOf = ({ bones, boneInverses }: Skeleton, used = bones): Rig => new Map(used.map((bone) => {
  const above: Object3D | null = bone.parent;
  return [bone.name, { above: above && 'isBone' in above ? above.name : null, inverse: boneInverses[bones.indexOf(bone)]!.elements }];
}));

/** Reads a garment and hangs it on her skeleton, without showing it yet. Throws when it does not fit, and leaves nothing behind. */
export async function loadGarment(entry: GarmentEntry, data: ArrayBuffer, vrm: VRM, signal: AbortSignal): Promise<Garment> {
  const scene = await parse(data);
  const root = new Group();
  root.name = entry.id;
  const meshes: SkinnedMesh[] = [];
  scene.traverse((object) => { if (object instanceof SkinnedMesh) meshes.push(object); });
  const own = meshes.map(({ skeleton }) => skeleton);
  const dispose = (): void => {
    meshes.forEach((mesh, at) => { mesh.skeleton = own[at]!; });
    disposeScenes([root, scene]);
  };
  try {
    signal.throwIfAborted();
    if (meshes.length === 0) throw new AvatarModelError(`The garment "${entry.id}" hangs on no skeleton.`);
    const names = Object.entries(entry.shapes).flatMap(([slider, { morph }]) => (morph === undefined ? [] : [[slider, morph] as const]));
    for (const mesh of meshes) { hang(mesh, vrm, entry.id); root.add(mesh); }
    return {
      entry, root, dispose, shaped: meshes.map(mesh => new Shaped(mesh, names)),
      opaque: meshes.every(({ material }) => ([material].flat() as Material[]).every(solid)),
    };
  } catch (error) { dispose(); throw error; }
}

/** Binds a mesh to the live skeleton. Its points name their bones by number, and hers are counted differently. */
function hang(mesh: SkinnedMesh, vrm: VRM, name: string): void {
  const { geometry, skeleton } = mesh;
  const { skinIndex, skinWeight } = geometry.attributes;
  if (!skinIndex || !skinWeight) throw new AvatarModelError(`The garment "${name}" has a mesh without weights.`);
  const used = new Set<number>();
  for (let at = 0; at < skinIndex.count * 4; at += 1) if (skinWeight.getComponent(at >> 2, at & 3) > 0) used.add(skinIndex.getComponent(at >> 2, at & 3));
  const wanted = rigOf(skeleton, skeleton.bones.filter((_, at) => used.has(at)));
  const live = new Set<Skeleton>();
  vrm.scene.traverse((object) => { if (object instanceof SkinnedMesh) live.add(object.skeleton); });
  let why: string | null = 'there is no skeleton';
  for (const one of live) {
    why = misfit(wanted, rigOf(one));
    if (why !== null) continue;
    const numbers = new Map(one.bones.map((bone, at) => [bone.name, at]));
    const mine = new Uint16Array(skinIndex.count * 4);
    // A joint that carries nothing may be one she does not have.
    for (let at = 0; at < mine.length; at += 1) mine[at] = skinWeight.getComponent(at >> 2, at & 3) > 0 ? numbers.get(skeleton.bones[skinIndex.getComponent(at >> 2, at & 3)]!.name)! : 0;
    geometry.setAttribute('skinIndex', new BufferAttribute(mine, 4));
    mesh.bind(one, new Matrix4());
    // Like everything about her, it moves out of the bounds it has at rest.
    mesh.frustumCulled = false;
    return;
  }
  throw new AvatarModelError(`The garment "${name}" does not fit the skeleton: ${why}.`);
}

/** Opens a GLB from which nothing can reach the network. `loadModel` is not for clothes: it would look for a person in them. */
export async function parse(data: ArrayBuffer): Promise<Group> {
  inspectModel(data);
  const blobs = new Set<string>();
  const manager = new LoadingManager();
  let failed = false;
  manager.onError = () => { failed = true; };
  manager.setURLModifier((url) => {
    const safe = embeddedResourceUrl(url);
    if (safe.startsWith('blob:')) blobs.add(safe);
    return safe;
  });
  try {
    const { scene } = await new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder).parseAsync(data, '');
    if (!failed) return scene;
    disposeScenes([scene]);
    throw new AvatarModelError('A picture of this garment could not be decoded.');
  } finally { for (const url of blobs) URL.revokeObjectURL(url); }
}
