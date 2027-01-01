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
  const garments = new Map<string, Set<Object3D>>();
  const hair = new Set<string>();
  vrm.scene.traverse((mesh) => {
    if (!(mesh instanceof SkinnedMesh) || !mesh.visible) return;
    const name = materialOf(mesh);
    const role = roles[name];
    if (role !== 'cloth' && role !== 'hair') return;
    const { corners, bones } = hangingOn(mesh, loose);
    if (corners < ENOUGH) return;
    if (role === 'hair') hair.add(name);
    else if ([...bones].filter(bone => !loose.has(bone.parent!)).length >= CHAINS) garments.set(name, new Set([...garments.get(name) ?? [], ...bones]));
  });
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
    springs: [...soft, ...[...garments.values()].flatMap(bones => [...bones])],
  };
}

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
