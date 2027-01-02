import { asObject } from '../json.js';
import { inspectModel } from '../model-file.js';
import { wrong } from './read.js';

/** A joint of a skeleton: what it hangs on, and where it stood when its mesh was bound, as an inverse matrix. */
export interface RigJoint { readonly above: string | null; readonly inverse: readonly number[] }
export type Rig = ReadonlyMap<string, RigJoint>;

/** What a model file has names for. Read from its description alone; no picture is decoded and no mesh is built. */
export interface ModelNames {
  /** VRM bones. Empty for a plain GLB. */
  readonly bones: ReadonlySet<string>;
  readonly nodes: ReadonlySet<string>;
  readonly materials: ReadonlySet<string>;
  /** Materials that light does not pass, by name. */
  readonly opaque: ReadonlySet<string>;
  /** Expressions that move something. */
  readonly expressions: ReadonlySet<string>;
  readonly morphs: ReadonlySet<string>;
  /** Joints that swing. */
  readonly springs: ReadonlySet<string>;
  readonly rig: Rig;
}

type Json = Readonly<Record<string, unknown>>;
const WIDTHS: Readonly<Record<string, number>> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const MOST = { nodes: 4096, joints: 256 } as const;

/** Reads the names in a file that came from outside. `at` is its place in the package. */
export function readNames(data: ArrayBuffer, at: string): ModelNames {
  inspectModel(data);
  const view = new DataView(data);
  const length = view.getUint32(12, true);
  const document = asObject(JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, length)))) ?? {};
  const all = (from: Json | null, key: string): readonly Json[] => (Array.isArray(from?.[key]) ? (from[key] as unknown[]).map(one => asObject(one) ?? {}) : []);
  const nodes = all(document, 'nodes');
  if (nodes.length > MOST.nodes) wrong(at, `has more than ${MOST.nodes} nodes`);
  const nameOf = (index: unknown): string | null => { const name = nodes[index as number]?.name; return typeof name === 'string' ? name : null; };
  const texts = (items: readonly unknown[]): ReadonlySet<string> => new Set(items.filter(one => typeof one === 'string'));

  /** The numbers of an accessor that holds 32-bit floats, bytes or shorts. */
  const numbers = (index: unknown): readonly number[] => {
    const accessor = all(document, 'accessors')[index as number];
    const piece = all(document, 'bufferViews')[accessor?.bufferView as number];
    const kind = ({ 5121: [1, 'getUint8', 255], 5123: [2, 'getUint16', 65535], 5126: [4, 'getFloat32', 1] } as const)[accessor?.componentType as 5126];
    const width = WIDTHS[String(accessor?.type)];
    if (!accessor || !piece || !kind || !width || piece.extensions !== undefined || accessor.sparse !== undefined) return wrong(at, 'packs its skeleton in a way that cannot be checked. Export it without compression');
    const [size, get, whole] = kind;
    const stride = Number(piece.byteStride ?? size * width);
    const start = 28 + length + Number(piece.byteOffset ?? 0) + Number(accessor.byteOffset ?? 0);
    const count = Number(accessor.count);
    if (!Number.isSafeInteger(count) || count < 0 || !(start >= 0) || !(stride > 0) || start + stride * count > data.byteLength + stride - size * width) return wrong(at, 'ends before its numbers do');
    return Array.from({ length: count * width }, (_, number) =>
      view[get](start + Math.floor(number / width) * stride + number % width * size, true) / (accessor.normalized === true ? whole : 1));
  };

  const parents = new Map<number, number>();
  nodes.forEach(({ children }, above) => { if (Array.isArray(children)) for (const child of children as number[]) parents.set(child, above); });
  const rig = new Map<string, RigJoint>();
  const skins = all(document, 'skins');
  for (const { joints, inverseBindMatrices } of skins) {
    const indices = Array.isArray(joints) ? joints as number[] : [];
    if (indices.length > MOST.joints) wrong(at, `has more than ${MOST.joints} joints in one skeleton`);
    const inverses = numbers(inverseBindMatrices);
    const members = new Set(indices);
    indices.forEach((joint, number) => {
      const above = parents.get(joint);
      const inverse = inverses.slice(number * 16, number * 16 + 16);
      const name = nameOf(joint) ?? wrong(at, 'has a joint without a name');
      if (inverse.length < 16 || !inverse.every(Number.isFinite)) wrong(at, `does not say where "${name}" stood when it was bound`);
      rig.set(name, { above: above !== undefined && members.has(above) ? nameOf(above) : null, inverse });
    });
  }
  // Bad weights tear a mesh apart, so they are found here and not on screen.
  for (const node of nodes) {
    const joints = all(document, 'skins')[node.skin as number]?.joints;
    for (const { attributes } of Array.isArray(joints) ? all(all(document, 'meshes')[node.mesh as number] ?? null, 'primitives') : []) {
      const { JOINTS_0, WEIGHTS_0, JOINTS_1 } = asObject(attributes) ?? {};
      if (JOINTS_1 !== undefined) wrong(at, 'hangs some points on more than four joints');
      const [carriers, shares] = [numbers(JOINTS_0), numbers(WEIGHTS_0)];
      if (!carriers.every(one => one < (joints as unknown[]).length)) wrong(at, 'hangs a point on a joint that does not exist');
      for (let from = 0; from < shares.length; from += 4) {
        const sum = shares[from]! + shares[from + 1]! + shares[from + 2]! + shares[from + 3]!;
        if (!(Math.abs(sum - 1) < 0.01)) wrong(at, `has a point whose weights add up to ${sum.toFixed(2)}`);
      }
    }
  }

  const extensions = asObject(document.extensions);
  const [now, old, springs, oldSprings] = [asObject(extensions?.VRMC_vrm), asObject(extensions?.VRM), asObject(extensions?.VRMC_springBone), asObject(asObject(extensions?.VRM)?.secondaryAnimation)];
  const human = asObject(asObject(now?.humanoid)?.humanBones);
  const faces = [...Object.values(asObject(now?.expressions) ?? {}).flatMap(group => Object.entries(asObject(group) ?? {})),
    ...all(asObject(old?.blendShapeMaster), 'blendShapeGroups').map(one => [String(one.presetName === 'unknown' ? one.name : one.presetName), one] as const)];
  const moves = (face: unknown): boolean => ['morphTargetBinds', 'materialColorBinds', 'textureTransformBinds', 'binds', 'materialValues'].some(key => all(asObject(face), key).length > 0);
  const materials = all(document, 'materials');
  const below = (root: number): readonly number[] => [root, ...(Array.isArray(nodes[root]?.children) ? (nodes[root].children as number[]).flatMap(below) : [])];
  return {
    bones: new Set(human ? Object.keys(human) : all(asObject(old?.humanoid), 'humanBones').map(({ bone }) => String(bone))),
    nodes: texts(nodes.map(({ name }) => name)), materials: texts(materials.map(({ name }) => name)),
    opaque: texts(materials.filter(({ alphaMode }) => alphaMode === undefined || alphaMode === 'OPAQUE').map(({ name }) => name)),
    expressions: new Set(faces.filter(([, face]) => moves(face)).map(([name]) => name)),
    morphs: texts(all(document, 'meshes').flatMap((mesh) => { const names = asObject(mesh.extras)?.targetNames; return Array.isArray(names) ? names as unknown[] : []; })),
    springs: texts([...all(springs, 'springs').flatMap(spring => all(spring, 'joints').map(({ node }) => nameOf(node))),
      ...all(oldSprings, 'boneGroups').flatMap(({ bones }) => (Array.isArray(bones) ? (bones as number[]).flatMap(below).map(nameOf) : []))]),
    rig,
  };
}

/** Metres, or the sine of an angle, that two skeletons may differ by. */
const SAME = 0.001;
/** Why something that was made for `wanted` cannot be worn on `given`; null when it can. Names, tree and rest pose have to agree. */
export function misfit(wanted: Rig, given: Rig): string | null {
  for (const [name, { above, inverse }] of wanted) {
    const mine = given.get(name);
    if (!mine) return `there is no joint "${name}"`;
    if (above !== null && mine.above !== above) return `"${name}" hangs on "${mine.above ?? 'nothing'}" and not on "${above}"`;
    if (inverse.some((value, at) => !(Math.abs(value - mine.inverse[at]!) <= SAME))) return `"${name}" stands somewhere else`;
  }
  return null;
}
