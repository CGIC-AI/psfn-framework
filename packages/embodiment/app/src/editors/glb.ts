import type { SceneObject } from '@cgic/psfn-embodiment/worlds';

/** Reads how large a GLB is, so that what one sees and what stands in her way are the same size. Rejects with a reason in words. */

type Json = Readonly<Record<string, unknown>>;
type Three = readonly [number, number, number];
/** Three columns of a turn and a stretch, and a shift. */
type Frame = readonly [Three, Three, Three, Three];

const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (from: Json, key: string): readonly Json[] => (Array.isArray(from[key]) ? (from[key] as unknown[]).filter(isJson) : []);
const indices = (value: unknown): readonly number[] => (Array.isArray(value) ? value.filter((one): one is number => Number.isInteger(one)) : []);
function numbers(value: unknown, otherwise: readonly number[]): readonly number[] {
  return Array.isArray(value) && value.length === otherwise.length && value.every(one => typeof one === 'number' && Number.isFinite(one)) ? value as number[] : otherwise;
}
const broken = (): never => { throw new Error('This file is no GLB that can be read.'); };

const moved = ([a, b, c, d]: Frame, [x, y, z]: readonly number[]): Three => [0, 1, 2].map(axis => a[axis]! * x! + b[axis]! * y! + c[axis]! * z! + d[axis]!) as unknown as Three;
const turned = ([a, b, c]: Frame, way: readonly number[]): Three => moved([a, b, c, [0, 0, 0]], way);

function frameOf(node: Json): Frame {
  if (node.matrix !== undefined) {
    const m = numbers(node.matrix, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    return [[m[0]!, m[1]!, m[2]!], [m[4]!, m[5]!, m[6]!], [m[8]!, m[9]!, m[10]!], [m[12]!, m[13]!, m[14]!]];
  }
  const [x, y, z, w] = numbers(node.rotation, [0, 0, 0, 1]) as readonly [number, number, number, number];
  const [a, b, c] = numbers(node.scale, [1, 1, 1]) as Three;
  return [
    [a * (1 - 2 * (y * y + z * z)), a * 2 * (x * y + w * z), a * 2 * (x * z - w * y)],
    [b * 2 * (x * y - w * z), b * (1 - 2 * (x * x + z * z)), b * 2 * (y * z + w * x)],
    [c * 2 * (x * z + w * y), c * 2 * (y * z - w * x), c * (1 - 2 * (x * x + y * y))],
    numbers(node.translation, [0, 0, 0]) as Three,
  ];
}

function contentsOf(data: ArrayBuffer): Json {
  const view = new DataView(data);
  if (data.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== data.byteLength) broken();
  const length = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + length > data.byteLength) broken();
  let contents: unknown;
  try { contents = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(data, 20, length))); } catch { broken(); }
  return isJson(contents) ? contents : broken();
}

/** Full extents in metres. */
export function sizeOfModel(data: ArrayBuffer): SceneObject['size'] {
  const contents = contentsOf(data);
  const outside = [...list(contents, 'buffers'), ...list(contents, 'images')].some(({ uri }) => typeof uri === 'string' && !uri.startsWith('data:'));
  if (outside) throw new Error('This GLB needs other files. Export it with everything inside.');
  const [nodes, meshes, accessors, scenes] = ['nodes', 'meshes', 'accessors', 'scenes'].map(key => list(contents, key)) as [readonly Json[], readonly Json[], readonly Json[], readonly Json[]];
  const [least, most] = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  const seen = new Set<number>();
  const visit = (index: number, outer: Frame): void => {
    const node = nodes[index];
    // A tree has no node twice, and a file that says otherwise could go on for ever.
    if (!node || seen.has(index)) broken();
    seen.add(index);
    const own = frameOf(node!);
    const frame: Frame = [turned(outer, own[0]), turned(outer, own[1]), turned(outer, own[2]), moved(outer, own[3])];
    const mesh = typeof node!.mesh === 'number' ? meshes[node!.mesh] : undefined;
    for (const { attributes } of mesh ? list(mesh, 'primitives') : []) {
      const points = isJson(attributes) && typeof attributes.POSITION === 'number' ? accessors[attributes.POSITION] : undefined;
      const [from, to] = [numbers(points?.min, [NaN, NaN, NaN]), numbers(points?.max, [NaN, NaN, NaN])];
      for (let corner = 0; corner < 8; corner += 1) {
        moved(frame, [0, 1, 2].map(axis => (corner >> axis & 1 ? to : from)[axis]!)).forEach((at, axis) => {
          least[axis] = Math.min(least[axis]!, at);
          most[axis] = Math.max(most[axis]!, at);
        });
      }
    }
    for (const child of indices(node!.children)) visit(child, frame);
  };
  const first = scenes[typeof contents.scene === 'number' ? contents.scene : 0];
  for (const root of indices(first?.nodes)) visit(root, [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, 0]]);
  const size = [0, 1, 2].map(axis => most[axis]! - least[axis]!) as unknown as Three;
  if (!size.every(Number.isFinite)) throw new Error('There is nothing to see in this GLB.');
  if (size.some(one => one > 50)) throw new Error(`This model is ${Math.round(Math.max(...size))} m large. A GLB counts in metres: make it smaller and export it again.`);
  // A sheet of paper still needs something that can be touched.
  return size.map(one => Math.max(0.005, one)) as unknown as Three;
}
