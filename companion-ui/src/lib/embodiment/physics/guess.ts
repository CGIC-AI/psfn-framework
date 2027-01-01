import { SkinnedMesh, type Object3D } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { swinging } from '../contact/figure.js';
import { materialOf } from '../roles.js';
import { CLOTH, HAIR, TISSUE, type PhysicsPlan } from './plan.js';

/** A garment with fewer loose corners than this is a ribbon, and its springs do that well enough. */
const ENOUGH = 60;
/** One or two chains are a cord or a pair of ribbons; cloth hangs on more of them. */
const CHAINS = 3;
/** What a spring has to carry of a corner before it counts. */
const CARRIES = 0.05;

/**
 * Makes a plan for a model that brings none: whatever its author has hung on springs is what shall be soft or loose.
 * `size` is 1 for a figure of common size. Null when nothing swings that would look better for it.
 */
export function guessPlan(vrm: VRM, roles: Readonly<Record<string, string>>, size: number): PhysicsPlan | null {
  const { soft, loose } = swinging(vrm, roles);
  const hair = new Set<string>();
  const pieces: Piece[] = [];
  vrm.scene.traverse((mesh) => {
    if (!(mesh instanceof SkinnedMesh) || !mesh.visible) return;
    const material = materialOf(mesh);
    const { corners, bones } = hangingOn(mesh, loose);
    if (roles[material] !== 'hair') pieces.push({ material, bones, flows: roles[material] === 'cloth' && corners >= ENOUGH && endsIn(bones) >= CHAINS });
    else if (corners >= ENOUGH) hair.add(material);
  });
  const garments = new Map<string, Set<Object3D>>();
  /** Springs that stop, with those further up that would still carry them around. */
  const stopped = new Set<Object3D>();
  // A trim or a lining that hangs on the springs of a garment would stand still without them, so it is simulated as well.
  for (let next = pieces.filter(({ flows }) => flows); next.length > 0;) {
    for (const { material, bones } of next) {
      garments.set(material, new Set([...garments.get(material) ?? [], ...bones]));
      for (const bone of bones) for (let at: Object3D | null = bone; at && loose.has(at); at = at.parent) stopped.add(at);
      pieces.splice(pieces.findIndex(piece => piece.bones === bones), 1);
    }
    next = pieces.filter(({ bones }) => [...bones].some(bone => stopped.has(bone)));
  }
  if (soft.size === 0 && garments.size === 0 && hair.size === 0) return null;
  return {
    breeze: [0.2, 0, 0.3], limbs: {},
    garments: [...garments].map(([material, bones]) => ({
      material, sink: 0.015 * size, loose: [{ nodes: [...bones], most: 1 }],
      settings: { ...CLOTH, reach: CLOTH.reach * size, fold: 4e-6 },
    })),
    hair: [...hair].map(material => ({
      material, free: [{ bone: 'head', along: [0, -1, 0], from: 0.02 * size, to: 0.09 * size, most: 1, only: false }], thick: 0.015 * size, settings: HAIR,
    })),
    tissue: soft.size > 0 ? { nodes: [...soft], full: 0.8, settings: { ...TISSUE, cell: TISSUE.cell * size, reach: 0.014 * size } } : null,
    springs: [...soft, ...stopped],
  };
}

/** What a mesh hangs on, and whether it is loose cloth by itself. */
interface Piece { readonly material: string; readonly bones: ReadonlySet<Object3D>; readonly flows: boolean }

/** In how many places these chains end, wherever they begin. */
const endsIn = (bones: ReadonlySet<Object3D>): number => {
  const inner = new Set([...bones].map(({ parent }) => parent));
  return [...bones].filter(bone => !inner.has(bone)).length;
};

function hangingOn(mesh: SkinnedMesh, loose: ReadonlySet<Object3D>): { corners: number; bones: Set<Object3D> } {
  const { skinIndex, skinWeight } = mesh.geometry.attributes;
  const bones = new Set<Object3D>();
  let corners = 0;
  for (let vertex = 0; skinIndex && skinWeight && vertex < skinIndex.count; vertex += 1) {
    let hangs = false;
    for (let lane = 0; lane < 4; lane += 1) {
      const bone = mesh.skeleton.bones[skinIndex.getComponent(vertex, lane)];
      if (!bone || skinWeight.getComponent(vertex, lane) < CARRIES || !loose.has(bone)) continue;
      bones.add(bone);
      hangs = true;
    }
    if (hangs) corners += 1;
  }
  return { corners, bones };
}
