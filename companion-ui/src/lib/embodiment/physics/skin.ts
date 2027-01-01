import { Vector3, type SkinnedMesh } from 'three';

/** How close skin may be looked for, in metres. What lies further away does not touch this cloth. */
const REACH = 0.05;
/** Cloth and skin this close would flicker through each other, in metres. */
const GAP = 0.004;

interface Spot { readonly place: Vector3; readonly out: Vector3 }

/** The surface of her body at rest, to ask how much room there is below her clothes. */
export class Skin {
  private readonly cells = new Map<string, Spot[]>();

  constructor(meshes: readonly SkinnedMesh[]) {
    for (const mesh of meshes) {
      const { position, normal } = mesh.geometry.attributes;
      if (!position || !normal) continue;
      for (let vertex = 0; vertex < position.count; vertex += 1) {
        const place = mesh.applyBoneTransform(vertex, new Vector3().fromBufferAttribute(position, vertex)).applyMatrix4(mesh.matrixWorld);
        const spot = { place, out: new Vector3().fromBufferAttribute(normal, vertex).transformDirection(mesh.matrixWorld) };
        const key = keyOf(...cellOf(place));
        const cell = this.cells.get(key);
        if (cell) cell.push(spot); else this.cells.set(key, [spot]);
      }
    }
  }

  /** The way out of her body, and the metres to the skin below; null where there is none. */
  below(point: Vector3): { readonly out: Vector3; readonly room: number } | null {
    const [x, y, z] = cellOf(point);
    let nearest = null as Spot | null;
    let closest = REACH;
    for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) for (const dz of [-1, 0, 1]) {
      for (const spot of this.cells.get(keyOf(x + dx, y + dy, z + dz)) ?? []) {
        const far = spot.place.distanceTo(point);
        if (far < closest) { closest = far; nearest = spot; }
      }
    }
    // Skin curves between its vertices, so the plane through the nearest one says more than the way to it.
    return nearest && { out: nearest.out, room: Math.max(0, point.clone().sub(nearest.place).dot(nearest.out) - GAP) };
  }
}

const cellOf = ({ x, y, z }: Vector3): [number, number, number] => [Math.floor(x / REACH), Math.floor(y / REACH), Math.floor(z / REACH)];
const keyOf = (x: number, y: number, z: number): string => `${x} ${y} ${z}`;
