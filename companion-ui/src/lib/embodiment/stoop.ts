import { Quaternion, Vector3 } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { approach, clamp } from './ease.js';
import { SIDES, type Side } from './hands.js';
import { Hips } from './hips.js';

/** How far she bends at her hips, in radians, and comes forward with that, in metres for a figure of common size. */
const MOST = { pitch: 0.45, ahead: 0.05 } as const;
/** An arm is at ease up to this share of its length. One that hangs is longer and at ease too, so it counts only from this far from there on, in metres. */
const EASY = { stretch: 0.9, from: 0.15 } as const;
/** In so many parts of the way the smallest bend is looked for. */
const PARTS = 24;
/** Seconds in which she bends. */
const SECONDS = 0.16;
/** What is not worth a bend any more, as a share of the way or in metres. */
const LEAST = 1e-3;
const ACROSS = new Vector3(1, 0, 0);

interface Arm { readonly shoulder: Vector3; readonly goal: Vector3; readonly easy: number }

/**
 * Lets her bend at her hips over what her hands have to do with things, as people do at a desk. Without it she would
 * get down to it on her knees, which are right in front of the desk.
 */
export class Stoop {
  private readonly hips: Hips;
  private readonly front: 1 | -1;
  private share = 0;

  constructor(private readonly vrm: VRM, private readonly size: number) {
    this.hips = new Hips(vrm);
    // Models of VRM 0 look along -z.
    this.front = vrm.meta.metaVersion === '0' ? -1 : 1;
  }

  restore(): void { this.hips.restore(); }

  /** Before her hands are led. `goals` is where her wrists shall be in the room; null while she has to hold herself differently. */
  pose(dt: number, goals: Readonly<Record<Side, Readonly<Vector3> | null>> | null): void {
    const arms = goals ? SIDES.flatMap(side => this.arm(side, goals[side])) : [];
    this.share = approach(this.share, this.needed(arms), dt, SECONDS);
    const { bent } = this.hips;
    if (this.share < LEAST || bent === null) return;
    const { turn, shift } = this.bend(this.share);
    this.hips.put(bent, turn, shift);
  }

  private bend(share: number): { readonly turn: Quaternion; readonly shift: Vector3 } {
    return { turn: new Quaternion().setFromAxisAngle(ACROSS, share * MOST.pitch * this.front), shift: new Vector3(0, 0, share * MOST.ahead * this.size * this.front) };
  }

  /** The smallest bend that brings every arm to what it has to do. If none does, the one that misses least, which is no bend for something beside or behind her. */
  private needed(arms: readonly Arm[]): number {
    if (arms.length === 0) return 0;
    const { position } = this.vrm.humanoid.getNormalizedBoneNode('hips')!;
    let [best, least] = [0, Infinity];
    for (let part = 0; part <= PARTS && least > 0; part += 1) {
      const { turn, shift } = this.bend(part / PARTS);
      const misses = Math.max(0, ...arms.map(({ shoulder, goal, easy }) => shoulder.clone().sub(position).applyQuaternion(turn).add(position).add(shift).distanceTo(goal) - easy));
      if (misses < least - LEAST) [best, least] = [part / PARTS, misses];
    }
    return best;
  }

  /** As the space that she stands in sees it. */
  private arm(side: Side, goal: Readonly<Vector3> | null): Arm[] {
    const bone = (name: 'UpperArm' | 'LowerArm' | 'Hand') => this.vrm.humanoid.getNormalizedBoneNode(`${side}${name}`);
    const [upper, lower, hand] = [bone('UpperArm'), bone('LowerArm'), bone('Hand')];
    const root = this.vrm.humanoid.normalizedHumanBonesRoot;
    if (!goal || !upper || !lower || !hand) return [];
    const away = clamp(hand.getWorldPosition(new Vector3()).distanceTo(goal) / (EASY.from * this.size), 0, 1);
    const easy = (lower.position.length() + hand.position.length()) * (1 - (1 - EASY.stretch) * away);
    return [{ shoulder: root.worldToLocal(upper.getWorldPosition(new Vector3())), goal: root.worldToLocal(goal.clone()), easy }];
  }
}
