import { Vector3 } from 'three';
import type { Limb } from './limbs.js';
import type { MeshShape, PlainShape } from './solver.js';

/** One spot in every cube of this width, in metres. The solver listens more than twice as far. */
const APART = 0.02;
/** Clothes this close above another layer hide it, in metres. */
const COVER = 0.03;
/** Cloth that swings about is no place to rest on. */
const HELD = 0.3;

interface Spot { readonly mesh: MeshShape; readonly vertex: number; readonly place: Vector3; readonly out: Vector3 }

/** The outermost layer of what she is and wears, as she stands at rest: no linings, and no skin below cloth. */
export function spotsOn(meshes: readonly MeshShape[], limbs: readonly Limb[]): PlainShape {
  const rods = limbs.map(({ from, to }) => [from, to].map(node => node.getWorldPosition(new Vector3())) as [Vector3, Vector3]);
  const cells = new Map<string, Spot[]>();
  const cellOf = ({ x, y, z }: Vector3): [number, number, number] => [Math.floor(x / APART), Math.floor(y / APART), Math.floor(z / APART)];
  for (const mesh of meshes) {
    for (let vertex = 0; vertex < mesh.soft.length; vertex += 1) {
      if ((mesh.cloth?.loose[vertex] ?? 0) > HELD) continue;
      const place = new Vector3().fromArray(mesh.positions, vertex * 3);
      const out = new Vector3().fromArray(mesh.normals, vertex * 3);
      if (facesIn(place, out, rods)) continue;
      const key = cellOf(place).join(' ');
      const cell = cells.get(key);
      if (!cell) cells.set(key, [{ mesh, vertex, place, out }]);
      // One spot for each way a thin thing faces.
      else if (cell.every(one => one.out.dot(out) < 0.3 || (one.mesh !== mesh && Math.abs(one.place.clone().sub(place).dot(out)) > 0.003))) cell.push({ mesh, vertex, place, out });
    }
  }
  const covered = ({ place, out, mesh }: Spot): boolean => {
    const [x, y, z] = cellOf(place);
    for (let dx = -2; dx <= 2; dx += 1) for (let dy = -2; dy <= 2; dy += 1) for (let dz = -2; dz <= 2; dz += 1) {
      for (const other of cells.get(`${x + dx} ${y + dy} ${z + dz}`) ?? []) {
        if (other.mesh === mesh || other.out.dot(out) < 0.3) continue;
        const to = other.place.clone().sub(place);
        const above = to.dot(out);
        if (above > 0.001 && above < COVER && to.addScaledVector(out, -above).length() < APART) return true;
      }
    }
    return false;
  };
  const spots = [...cells.values()].flat().filter(spot => !covered(spot));
  const take = (name: 'positions' | 'normals' | 'shares', size: number): Float32Array<ArrayBuffer> =>
    Float32Array.from(spots.flatMap(({ mesh, vertex }) => [...mesh[name].subarray(vertex * size, (vertex + 1) * size)]));
  return {
    positions: take('positions', 3), normals: take('normals', 3), shares: take('shares', 4),
    bones: Uint16Array.from(spots.flatMap(({ mesh, vertex }) => [...mesh.bones.subarray(vertex * 4, vertex * 4 + 4)])),
    soft: Float32Array.from(spots, ({ mesh, vertex }) => mesh.soft[vertex]!),
  };
}

/** The inner side of a garment looks at the limb it is worn on. */
function facesIn(place: Vector3, out: Vector3, rods: readonly (readonly [Vector3, Vector3])[]): boolean {
  let nearest = Infinity;
  let facing = 1;
  for (const [from, to] of rods) {
    const rod = to.clone().sub(from);
    const share = Math.min(1, Math.max(0, place.clone().sub(from).dot(rod) / rod.lengthSq()));
    const away = place.clone().sub(from).addScaledVector(rod, -share);
    const far = away.length();
    if (far < nearest) { nearest = far; facing = away.normalize().dot(out); }
  }
  return nearest < 0.25 && facing < -0.35;
}
