import { BufferAttribute, Quaternion, SkinnedMesh, Vector3, type BufferGeometry, type Mesh } from 'three';
import { VRMExpressionMorphTargetBind, type VRM } from '@pixiv/three-vrm';
import type { EmbodimentBlush, EmbodimentExpression, EmbodimentEyes } from '../../../../src/shared/contracts/embodiment-action.js';
import { approach, clamp, smoothstep } from './ease.js';

/** How much each feeling brings the blood to her cheeks. */
const FLUSH: Readonly<Partial<Record<EmbodimentExpression, number>>> = {
  embarrassment: 1, love: 0.6, desire: 0.6, admiration: 0.35, nervousness: 0.35, excitement: 0.35,
};
/** A feeling that only rests on her face leaves the cheeks nearly as they are. */
const UNSEEN = 0.15;
const BLUSHES: Readonly<Record<EmbodimentBlush, number>> = { light: 0.5, deep: 1 };
/** Blood comes faster than it goes, in seconds. */
const FLOW = { in: 0.45, out: 2.2 } as const;

/** How far each feeling lowers the lids by itself. */
const HEAVY: Readonly<Partial<Record<EmbodimentExpression, number>>> = { relief: 0.3, desire: 0.35, love: 0.15 };
const LIDS: Readonly<Record<EmbodimentEyes, number>> = { half: 0.5, closed: 1 };
const LID_SECONDS = 0.16;
/** So close to its goal nobody sees the rest of the way. */
const SETTLED = 0.004;

const sumOf = (moods: ReadonlyMap<EmbodimentExpression, number>, shares: Readonly<Partial<Record<EmbodimentExpression, number>>>): number =>
  [...moods].reduce((sum, [mood, weight]) => sum + weight * (shares[mood] ?? 0), 0);

/** What is slow in her face: blood in the cheeks, and lids that stay down for a while. */
export class Flush {
  /** 0 to 1. */
  blush = 0;
  /** How far the lids are closed at least, 0 to 1. */
  lids = 0;
  /** True while either is on its way. */
  moving = false;

  advance(dt: number, moods: ReadonlyMap<EmbodimentExpression, number>, wish: { readonly blush: EmbodimentBlush | null; readonly eyes: EmbodimentEyes | null }): void {
    const felt = smoothstep((sumOf(moods, FLUSH) - UNSEEN) / (1 - UNSEEN));
    const blush = Math.max(felt, wish.blush ? BLUSHES[wish.blush] : 0);
    const lids = wish.eyes ? LIDS[wish.eyes] : clamp(sumOf(moods, HEAVY), 0, 0.4);
    this.moving = Math.abs(blush - this.blush) > SETTLED || Math.abs(lids - this.lids) > SETTLED;
    this.blush = approach(this.blush, blush, dt, blush > this.blush ? FLOW.in : FLOW.out);
    this.lids = approach(this.lids, lids, dt, LID_SECONDS);
  }
}

/** Where it shows, from the middle between her eyes: to the side, up, how wide, how high, and how strongly. */
const PLACES: readonly (readonly [side: number, up: number, width: number, height: number, share: number])[] = [
  [0.04, -0.032, 0.022, 0.014, 1], [-0.04, -0.032, 0.022, 0.014, 1], [0, -0.026, 0.02, 0.009, 0.4],
];
export const BLUSHING = 'blushing';

/** Writes into every point of her face how much it blushes; the painted materials read it. She has to stand at rest. */
export function markCheeks(vrm: VRM): void {
  const at = (name: 'head' | 'hips' | 'leftEye' | 'rightEye'): Vector3 | null =>
    vrm.humanoid.getRawBoneNode(name)?.getWorldPosition(new Vector3()) ?? null;
  const [head, hips, left, right] = [at('head'), at('hips'), at('leftEye'), at('rightEye')];
  if (!head || !hips || !left || !right) return;
  const scale = head.distanceTo(hips) / 0.48;
  const middle = left.add(right).multiplyScalar(0.5);
  const front = vrm.meta.metaVersion === '0' ? -1 : 1;
  const upright = vrm.humanoid.getNormalizedBoneNode('head')?.getWorldQuaternion(new Quaternion()).invert() ?? new Quaternion();
  const ahead = middle.clone().sub(head).applyQuaternion(upright).z * front / 2;
  const point = new Vector3();
  const done = new Set<BufferGeometry>();
  for (const mesh of facesOf(vrm)) {
    const { geometry } = mesh;
    const { position } = geometry.attributes;
    if (!position || done.has(geometry)) continue;
    done.add(geometry);
    const shares = new Float32Array(position.count);
    for (let vertex = 0; vertex < shares.length; vertex += 1) {
      point.fromBufferAttribute(position, vertex);
      if (mesh instanceof SkinnedMesh) mesh.applyBoneTransform(vertex, point);
      point.applyMatrix4(mesh.matrixWorld);
      const local = point.sub(middle).applyQuaternion(upright).multiplyScalar(1 / scale);
      // Not inside her mouth and not on the back of her head.
      if (local.z * front < -ahead / scale) continue;
      let share = 0;
      for (const [side, up, width, height, strength] of PLACES) {
        share = Math.max(share, strength * Math.exp(-(((local.x - side) / width) ** 2) - ((local.y - up) / height) ** 2));
      }
      shares[vertex] = share;
    }
    geometry.setAttribute(BLUSHING, new BufferAttribute(shares, 1));
  }
}

/** The meshes whose lids can close. */
function facesOf({ expressionManager }: VRM): Mesh[] {
  return ['blink', 'blinkLeft'].flatMap(name => expressionManager?.getExpression(name)?.binds ?? [])
    .flatMap(bind => bind instanceof VRMExpressionMorphTargetBind ? bind.primitives : []);
}
