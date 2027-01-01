import { BufferAttribute, Mesh, SkinnedMesh, Vector3, type BufferGeometry, type Object3D } from 'three';
import { materialOf } from '../roles.js';
import type { CoverRegion } from '../sidecars/formats.js';

interface Layer {
  readonly mesh: Mesh;
  readonly index: BufferAttribute;
  /** The corners of all triangles, as the file has them. */
  readonly corners: Uint32Array;
  /** Which triangles lie in a region, one byte each. */
  readonly regions: ReadonlyMap<string, Uint8Array>;
}

/**
 * Hides what lies under other clothes. Triangles that are hidden collapse into a point of one that is not: the buffer
 * keeps its size, and everything that reads the mesh, such as shadows, hands and a picture that is exported, sees the same.
 */
export class Cover {
  private readonly layers: readonly Layer[];

  /** She has to stand at rest, with every matrix up to date. */
  constructor(root: Object3D, regions: readonly CoverRegion[]) {
    const layers: Layer[] = [];
    root.traverse((mesh) => {
      if (!(mesh instanceof Mesh)) return;
      const mine = regions.filter(({ material }) => material === materialOf(mesh));
      if (mine.length > 0) layers.push(layerOf(mesh, mine));
    });
    this.layers = layers;
  }

  /** Hides these regions and shows all others. */
  hide(hidden: ReadonlySet<string>): void {
    for (const { mesh, index, corners, regions } of this.layers) {
      const wanted = [...regions].flatMap(([id, inside]) => (hidden.has(id) ? [inside] : []));
      const gone = (triangle: number): boolean => wanted.some(inside => inside[triangle] === 1);
      let shown = -1;
      for (let triangle = 0; triangle * 3 < corners.length && shown < 0; triangle += 1) if (!gone(triangle)) shown = corners[triangle * 3]!;
      mesh.visible = shown >= 0;
      for (let at = 0; at < corners.length; at += 1) index.setX(at, shown >= 0 && gone(Math.floor(at / 3)) ? shown : corners[at]!);
      index.needsUpdate = true;
    }
  }
}

function layerOf(mesh: Mesh, regions: readonly CoverRegion[]): Layer {
  const geometry = mesh.geometry as BufferGeometry;
  const { count } = geometry.getAttribute('position');
  if (!geometry.index) geometry.setIndex(Array.from({ length: count }, (_, at) => at));
  const index = geometry.index!;
  const places = Array.from({ length: count }, (_, at) => {
    const place = new Vector3().fromBufferAttribute(geometry.getAttribute('position') as BufferAttribute, at);
    return (mesh instanceof SkinnedMesh ? mesh.applyBoneTransform(at, place) as Vector3 : place).applyMatrix4(mesh.matrixWorld).toArray();
  });
  const corners = Uint32Array.from(index.array);
  return {
    mesh, index, corners,
    regions: new Map(regions.map(({ id, within }) => {
      // A triangle on the border stays.
      const inside = (triangle: number): boolean => !within || within.some(({ from, to }) => [0, 1, 2].every(corner =>
        places[corners[triangle * 3 + corner]!]!.every((value, axis) => value >= from[axis]! && value <= to[axis]!)));
      return [id, Uint8Array.from({ length: corners.length / 3 }, (_, triangle) => (inside(triangle) ? 1 : 0))];
    })),
  };
}
