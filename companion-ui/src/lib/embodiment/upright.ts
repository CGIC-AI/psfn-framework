import type { VRM } from '@pixiv/three-vrm';
import { clamp } from './ease.js';
import { Hips } from './hips.js';

/** A relaxed leg is this much shorter than a straight one, as a share of its length, and keeps this share of what a motion bends it. */
const RELAXED = { bent: 0.001, keeps: 0.1 } as const;
/** A leg that a motion shortens by less than this was meant to be straight; from the other bound on she crouches on purpose. */
const MEANT = { straight: 0.03, crouch: 0.07 } as const;

/** What is left of a bend. It never becomes more, and nothing jumps between standing and crouching. */
export function relaxed(bent: number): number {
  const stands = (share: number): number => RELAXED.bent + RELAXED.keeps * share;
  if (bent <= MEANT.straight) return Math.min(bent, stands(bent));
  const [from, share] = [stands(MEANT.straight), clamp((bent - MEANT.straight) / (MEANT.crouch - MEANT.straight), 0, 1)];
  return share === 1 ? bent : from + (MEANT.crouch - from) * share;
}

/**
 * Lets her stand on straight, relaxed legs. Motions are made on other legs and with a little room to move, which would
 * leave her knees bent all the time.
 */
export class Upright {
  private readonly hips: Hips;
  constructor(vrm: VRM) { this.hips = new Hips(vrm); }

  restore(): void { this.hips.restore(); }

  /** After the motion has moved her, and before anything else does. */
  pose(): void {
    const { bent } = this.hips;
    if (bent !== null && bent - relaxed(bent) > 1e-5) this.hips.put(relaxed(bent));
  }
}
