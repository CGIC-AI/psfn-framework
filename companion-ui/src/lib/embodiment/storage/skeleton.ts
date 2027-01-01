import { asObject } from '../json.js';
import { AvatarModelError } from '../model-file.js';

type Json = Readonly<Record<string, unknown>>;
/** Rows of a list of numbers in the file, or null where they are packed in a way that is not unpacked here. */
export type ReadNumbers = (accessor: unknown) => Rows | null;
export interface Rows { readonly count: number; readonly width: number; readonly at: (row: number, column: number) => number }

/** A 4 x 4 matrix, column by column. */
type Matrix = readonly number[];
const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const REQUIRED = [
  'hips', 'spine', 'head', 'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
] as const;
/** Which bone has to hang somewhere below which. Others may lie in between. */
const BELOW: readonly (readonly [bone: string, above: string])[] = [
  ['spine', 'hips'], ['chest', 'spine'], ['upperChest', 'chest'], ['neck', 'spine'], ['head', 'spine'],
  ...(['left', 'right'] as const).flatMap(side => [
    [`${side}UpperArm`, 'spine'], [`${side}LowerArm`, `${side}UpperArm`], [`${side}Hand`, `${side}LowerArm`],
    [`${side}UpperLeg`, 'hips'], [`${side}LowerLeg`, `${side}UpperLeg`], [`${side}Foot`, `${side}LowerLeg`],
  ] as const),
];
/** Exporters round. So far the directions of a bone may differ in length, or lean towards each other, as a share. */
const UNEVEN = 0.02;
/** A weight of this much below 0 is noise. */
const NOISE = 1e-3;

const fail = (what: string): never => { throw new AvatarModelError(what); };
const all = (from: Json | null, key: string): readonly Json[] => (Array.isArray(from?.[key]) ? (from[key] as unknown[]).map(one => asObject(one) ?? {}) : []);
const indices = (value: unknown): readonly number[] => (Array.isArray(value) ? value.filter((one): one is number => Number.isInteger(one)) : []);

function multiply(a: Matrix, b: Matrix): Matrix {
  return Array.from({ length: 16 }, (_, at) => [0, 1, 2, 3].reduce((sum, step) => sum + a[step * 4 + at % 4]! * b[Math.floor(at / 4) * 4 + step]!, 0));
}

/** Where a node says it is, seen from the one above it. */
function placed({ matrix, translation = [0, 0, 0], rotation = [0, 0, 0, 1], scale = [1, 1, 1] }: Json): Matrix {
  const read = (value: unknown, length: number): number[] =>
    (Array.isArray(value) && value.length === length && value.every(Number.isFinite) ? value as number[] : fail('The model has a part that is nowhere: its place, its turn or its size is no number.'));
  if (matrix !== undefined) return read(matrix, 16);
  const [x, y, z] = read(translation, 3) as [number, number, number];
  const [sx, sy, sz] = read(scale, 3) as [number, number, number];
  const turn = read(rotation, 4);
  const length = Math.hypot(...turn);
  if (!(length > 1e-6)) fail('The model has a part that is nowhere: its place, its turn or its size is no number.');
  const [a, b, c, d] = turn.map(value => value / length) as [number, number, number, number];
  return [
    (1 - 2 * (b * b + c * c)) * sx, 2 * (a * b + c * d) * sx, 2 * (a * c - b * d) * sx, 0,
    2 * (a * b - c * d) * sy, (1 - 2 * (a * a + c * c)) * sy, 2 * (b * c + a * d) * sy, 0,
    2 * (a * c + b * d) * sz, 2 * (b * c - a * d) * sz, (1 - 2 * (a * a + b * b)) * sz, 0,
    x, y, z, 1,
  ];
}

/** Stretched, mirrored, or without any size. Limbs could neither be led nor dressed then. */
function why(world: Matrix): string | null {
  const [x, y, z] = [world.slice(0, 3), world.slice(4, 7), world.slice(8, 11)] as [number[], number[], number[]];
  const dot = (a: number[], b: number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const sizes = [x, y, z].map(one => Math.sqrt(dot(one, one)));
  const [least, most] = [Math.min(...sizes), Math.max(...sizes)];
  if (!(least > 1e-9) || !Number.isFinite(most)) return 'has no size';
  const turned = dot(x, [y[1]! * z[2]! - y[2]! * z[1]!, y[2]! * z[0]! - y[0]! * z[2]!, y[0]! * z[1]! - y[1]! * z[0]!]);
  if (turned < 0) return 'is mirrored';
  const leaning = Math.max(Math.abs(dot(x, y)), Math.abs(dot(y, z)), Math.abs(dot(x, z))) / (least * least);
  return most / least > 1 + UNEVEN || leaning > UNEVEN ? 'is stretched' : null;
}

interface Tree { readonly nodes: readonly Json[]; readonly parents: ReadonlyMap<number, number>; readonly world: (node: number) => Matrix }

/** The nodes of a model as a tree, in which each has one place. */
function treeOf(document: Json): Tree {
  const nodes = all(document, 'nodes');
  const locals = nodes.map(placed);
  const parents = new Map<number, number>();
  nodes.forEach(({ children }, above) => {
    for (const child of indices(children)) {
      if (child < 0 || child >= nodes.length) fail('The model hangs a part on nothing.');
      if (parents.has(child)) fail('The model hangs one part on two others.');
      parents.set(child, above);
    }
  });
  const worlds = new Map<number, Matrix>();
  /** From the top down, so that a deep tree needs no deep stack. */
  const world = (node: number): Matrix => {
    const line: number[] = [];
    for (let at: number | undefined = node; at !== undefined && !worlds.has(at); at = parents.get(at)) {
      if (line.length > nodes.length) fail('The model hangs a part on itself.');
      line.unshift(at);
    }
    for (const at of line) worlds.set(at, multiply(worlds.get(parents.get(at) ?? -1) ?? IDENTITY, locals[at]!));
    return worlds.get(node)!;
  };
  return { nodes, parents, world };
}

/** The human bones that a VRM file of either version names. Empty for other models. */
function humanOf(document: Json): ReadonlyMap<string, number> {
  const extensions = asObject(document.extensions);
  const now = asObject(asObject(asObject(extensions?.VRMC_vrm)?.humanoid)?.humanBones);
  const old = asObject(asObject(extensions?.VRM)?.humanoid);
  const named: readonly (readonly [string, unknown])[] = now ? Object.entries(now).map(([name, bone]) => [name, asObject(bone)?.node]) : all(old, 'humanBones').map(({ bone, node }) => [String(bone), node]);
  return new Map(named.filter((one): one is readonly [string, number] => Number.isInteger(one[1]) && (one[1] as number) >= 0));
}

/**
 * Checks what carries a model: that its parts form a tree and are somewhere, that a human skeleton hangs together as one
 * and is neither mirrored nor stretched, and that every point of a skin hangs on joints that there are, with weights that
 * mean something. Compressed numbers are not unpacked for this and count as fine.
 */
export function checkSkeleton(document: Json, numbers: ReadNumbers): void {
  const { nodes, parents, world } = treeOf(document);
  nodes.forEach((_, node) => { if (!world(node).every(Number.isFinite)) fail('The model has a part that is nowhere: its place, its turn or its size is no number.'); });

  const human = humanOf(document);
  if (human.size > 0) {
    for (const name of REQUIRED) if (!human.has(name)) fail(`The skeleton has no bone "${name}".`);
    for (const [name, node] of human) {
      if (node >= nodes.length) fail(`The bone "${name}" is not in the model.`);
      const wrong = why(world(node));
      if (wrong) fail(`The bone "${name}" ${wrong}. Apply the scale of the skeleton before you export it.`);
    }
    for (const [name, above] of BELOW) {
      const [bone, wanted] = [human.get(name), human.get(above)];
      if (bone === undefined || wanted === undefined) continue;
      let at = parents.get(bone);
      while (at !== undefined && at !== wanted) at = parents.get(at);
      if (at === undefined) fail(`The bone "${name}" does not hang on "${above}".`);
    }
  }

  const skins = all(document, 'skins').map(({ joints, inverseBindMatrices }) => {
    const carriers = indices(joints);
    if (carriers.some(joint => joint < 0 || joint >= nodes.length)) fail('The model has a skin with a joint that does not exist.');
    const inverses = inverseBindMatrices === undefined ? null : numbers(inverseBindMatrices);
    if (inverses && (inverses.width !== 16 || inverses.count < carriers.length)) fail('The model does not say where each joint of a skin stood.');
    for (let row = 0; inverses && row < carriers.length; row += 1) for (let column = 0; column < 16; column += 1) if (!Number.isFinite(inverses.at(row, column))) fail('The model does not say where each joint of a skin stood.');
    return carriers.length;
  });
  const checked = new Set<string>();
  for (const { skin, mesh } of nodes) {
    const joints = skins[skin as number];
    if (joints === undefined) continue;
    for (const { attributes } of all(all(document, 'meshes')[mesh as number] ?? null, 'primitives')) {
      const points = asObject(attributes) ?? {};
      for (const set of [0, 1]) {
        const names = [points[`JOINTS_${set}`], points[`WEIGHTS_${set}`]] as const;
        const key = [...names, joints].join(' ');
        if (checked.has(key) || names[0] === undefined || names[1] === undefined) continue;
        checked.add(key);
        checkWeights(numbers(names[0]), numbers(names[1]), joints);
      }
    }
  }
}

function checkWeights(carriers: Rows | null, shares: Rows | null, joints: number): void {
  for (let point = 0; shares && point < shares.count; point += 1) for (let at = 0; at < shares.width; at += 1) {
    const share = shares.at(point, at);
    if (!(share >= -NOISE) || share === Infinity) fail('The model has a point whose weights make no sense.');
    // Without weight it does not matter which joint stands there.
    if (share > 0 && carriers && !(point < carriers.count && carriers.at(point, at) < joints)) fail('The model hangs a point on a joint that does not exist.');
  }
}

/** Reads the numbers of a model that has been checked, from the one block of data that a GLB has. */
function numbersIn(document: Json, data: ArrayBuffer, from: number): ReadNumbers {
  return (index) => {
    const accessor = all(document, 'accessors')[index as number];
    const view = all(document, 'bufferViews')[accessor?.bufferView as number];
    if (!accessor || !view || accessor.componentType !== 5126 || accessor.type !== 'MAT4' || accessor.sparse !== undefined || view.extensions !== undefined
      || view.buffer !== 0 || all(document, 'buffers')[0]?.uri !== undefined) return null;
    const start = from + Number(view.byteOffset ?? 0) + Number(accessor.byteOffset ?? 0);
    const stride = Number(view.byteStride ?? 64);
    const count = Number(accessor.count);
    if (!(start >= from && start + stride * (count - 1) + 64 <= data.byteLength)) return null;
    const file = new DataView(data);
    return { count, width: 16, at: (row, column) => file.getFloat32(start + row * stride + column * 4, true) };
  };
}

/**
 * A name for the skeleton of a model that came without one: the same for every file whose joints have the same names, hang
 * on each other in the same way and stood in the same places when its skin was bound, to a millimetre. What is drawn on
 * the skeleton, the order of the joints and the way the file was written do not matter.
 */
export async function rigIdOf(data: ArrayBuffer): Promise<string> {
  const length = new DataView(data).getUint32(12, true);
  const document = asObject(JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, length)))) ?? {};
  const { nodes, parents, world } = treeOf(document);
  const human = new Map([...humanOf(document)].map(([name, node]) => [node, name]));
  const numbers = numbersIn(document, data, 28 + length);
  const stood = new Map<number, Matrix>();
  for (const { joints, inverseBindMatrices } of all(document, 'skins')) {
    const inverses = numbers(inverseBindMatrices);
    indices(joints).forEach((joint, row) => {
      if (nodes[joint]) stood.set(joint, inverses && row < inverses.count ? Array.from({ length: 16 }, (_, column) => inverses.at(row, column)) : world(joint));
    });
  }
  // A figure of stiff parts has no skin, but it has bones.
  if (stood.size === 0) for (const node of human.keys()) if (nodes[node]) stood.set(node, world(node));
  const nameOf = (node: number): string => String(nodes[node]!.name ?? human.get(node) ?? '');
  const lines = [...stood].map(([joint, matrix]) => {
    const line = [nameOf(joint)];
    for (let at = parents.get(joint); at !== undefined; at = parents.get(at)) if (stood.has(at)) line.unshift(nameOf(at));
    // Without the sign of a zero.
    return `${line.join('/')} ${matrix.map(value => Math.round(value * 1000) + 0).join(' ')}`;
  }).sort();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lines.join('\n'))));
  return `rig-${[...digest.subarray(0, 12)].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
