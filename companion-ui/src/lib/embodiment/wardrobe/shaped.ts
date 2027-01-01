import type { BufferAttribute, InterleavedBufferAttribute, Mesh } from 'three';

/**
 * A mesh that follows the sliders. Its shape is written into its points and not left to the graphics card, so that hands,
 * hair and simulated cloth, which all read the points, meet her as she looks.
 */
export class Shaped {
  private readonly rest: Float32Array;
  private readonly ways: ReadonlyMap<string, Float32Array>;

  /** `names` are pairs of a slider and its shape key. The mesh has to be as the file has it. */
  constructor(private readonly mesh: Mesh, names: readonly (readonly [slider: string, morph: string])[]) {
    const { geometry, morphTargetDictionary: keys = {} } = mesh;
    const ways = names.flatMap(([slider, morph]) => {
      const way = geometry.morphAttributes.position?.[keys[morph] ?? -1];
      return way ? [[slider, numbers(way)] as const] : [];
    });
    this.ways = new Map(ways);
    this.rest = ways.length > 0 ? numbers(geometry.getAttribute('position')) : new Float32Array();
    // The card needs no shape that nobody else uses.
    if (ways.length === Object.keys(keys).length) {
      geometry.morphAttributes = {};
      mesh.morphTargetInfluences = undefined;
      mesh.morphTargetDictionary = undefined;
    }
  }

  take(shape: Readonly<Record<string, number>>): void {
    const { rest, ways, mesh: { geometry } } = this;
    if (ways.size === 0) return;
    const points = Float32Array.from(rest);
    for (const [slider, way] of ways) {
      const share = shape[slider] ?? 0;
      if (share !== 0) for (let at = 0; at < points.length; at += 1) points[at]! += way[at]! * share;
    }
    // Simulated cloth has put a buffer of its own here, and uploads only the part of it that it moves.
    const position = geometry.getAttribute('position');
    for (let at = 0; at < position.count; at += 1) position.setXYZ(at, points[at * 3]!, points[at * 3 + 1]!, points[at * 3 + 2]!);
    if ('clearUpdateRanges' in position) position.clearUpdateRanges();
    position.needsUpdate = true;
  }
}

function numbers(attribute: BufferAttribute | InterleavedBufferAttribute): Float32Array {
  const values = new Float32Array(attribute.count * 3);
  for (let at = 0; at < values.length; at += 1) values[at] = attribute.getComponent(Math.floor(at / 3), at % 3);
  return values;
}
