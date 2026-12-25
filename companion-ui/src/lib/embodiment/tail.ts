import type { EmbodimentExpression, EmbodimentTail } from '../../../../src/shared/contracts/embodiment-action.js';
import { approach, smoothstep } from './ease.js';

/** How a tail moves: how far its tip swings to each side, in radians, and how often in a second. */
interface Swing {
  readonly reach: number;
  readonly pace: number;
}

const SWINGS: Readonly<Record<EmbodimentTail, Swing>> = {
  sway: { reach: 0.42, pace: 0.2 },
  swish: { reach: 0.75, pace: 0.55 },
  wag: { reach: 0.6, pace: 1.35 },
  curl: { reach: 0.24, pace: 0.19 },
  up: { reach: 0.22, pace: 0.3 },
  low: { reach: 0.14, pace: 0.15 },
  still: { reach: 0, pace: 0.2 },
};

const lively: Swing = { reach: 0.52, pace: 0.42 };
const tender: Swing = { reach: 0.38, pace: 0.18 };
const cross: Swing = { reach: 0.7, pace: 0.5 };
const wary: Swing = { reach: 0.2, pace: 0.45 };
const low: Swing = SWINGS.low;
/** What a feeling does with it when she does not think about it. */
const MOODS: Readonly<Partial<Record<EmbodimentExpression, Swing>>> = {
  excitement: { reach: 0.58, pace: 0.95 }, joy: { reach: 0.55, pace: 0.6 }, amusement: lively, pride: lively, optimism: lively,
  gratitude: lively, admiration: lively, love: tender, caring: tender, desire: tender, relief: tender,
  anger: { reach: 0.8, pace: 0.7 }, annoyance: cross, disapproval: cross, disgust: cross,
  fear: { reach: 0.12, pace: 0.9 }, nervousness: wary, embarrassment: wary, confusion: wary,
  sadness: low, grief: low, remorse: low, disappointment: low,
};

/** The wave is that much of a full circle behind at the tip. */
const LAG = 0.42;
const FLICK = { rise: 0.09, fall: 0.34, reach: 0.5 } as const;

/** One link of the tail in this moment, in radians: across the picture and up and down. */
export interface TailTurn {
  readonly side: number;
  readonly lift: number;
}

/** A tail with moods of its own: a wave runs down it that is never twice the same, and now and then the tip flicks. */
export class Tail {
  private phase = 0;
  private swing: Swing = { reach: 0, pace: SWINGS.sway.pace };
  /** What makes one swing wider or slower than the last. */
  private whim = { reach: 1, pace: 1, reachGoal: 1, paceGoal: 1, left: 0 };
  private flick = { time: Infinity, strength: 0, wait: 4 };

  constructor(private readonly random: () => number = Math.random) {}

  advance(dt: number, asked: EmbodimentTail | null, moods: ReadonlyMap<EmbodimentExpression, number>): void {
    const { whim, flick } = this;
    const goal = asked ? SWINGS[asked] : felt(moods);
    this.swing = { reach: approach(this.swing.reach, goal.reach, dt, 0.5), pace: approach(this.swing.pace, goal.pace, dt, 0.5) };
    if ((whim.left -= dt) <= 0) Object.assign(whim, { reachGoal: this.between(0.55, 1.2), paceGoal: this.between(0.75, 1.25), left: this.between(2.5, 6) });
    whim.reach = approach(whim.reach, whim.reachGoal, dt, 1.2);
    whim.pace = approach(whim.pace, whim.paceGoal, dt, 1.2);
    this.phase += 2 * Math.PI * this.swing.pace * whim.pace * dt;
    flick.time += dt;
    if ((flick.wait -= dt) > 0) return;
    flick.wait = this.between(3, 11);
    if (asked === 'still') return;
    flick.time = 0;
    flick.strength = this.between(0.5, 1) * (this.random() < 0.5 ? -1 : 1);
  }

  /** `depth` counts the links from the body, starting at 0. */
  turn(depth: number, links: number): TailTurn {
    const along = links > 1 ? depth / (links - 1) : 1;
    // The turns of all links add up to the reach, and most of it happens towards the tip.
    const share = 2 * (depth + 1) / (links * (links + 1));
    const angle = this.phase - 2 * Math.PI * LAG * along;
    const reach = this.swing.reach * this.whim.reach;
    // A tail does not swing in a plane: while it goes across it also draws a flat eight.
    return {
      side: share * (reach * (Math.sin(angle) + 0.18 * Math.sin(2.7 * angle + 1)) + this.flicked(along)),
      lift: share * reach * 0.3 * Math.sin(2 * angle + 0.8),
    };
  }

  private flicked(along: number): number {
    const { time, strength } = this.flick;
    const late = time - 0.05 * along;
    if (late < 0 || late > FLICK.rise + FLICK.fall) return 0;
    const value = late < FLICK.rise ? smoothstep(late / FLICK.rise) : 1 - smoothstep((late - FLICK.rise) / FLICK.fall);
    return strength * FLICK.reach * value * smoothstep((along - 0.45) / 0.4) * 2;
  }

  private between(from: number, to: number): number { return from + (to - from) * this.random(); }
}

function felt(moods: ReadonlyMap<EmbodimentExpression, number>): Swing {
  let [reach, pace, whole] = [0, 0, 0];
  for (const [mood, weight] of moods) {
    const swing = MOODS[mood];
    if (!swing) continue;
    reach += swing.reach * weight;
    pace += swing.pace * weight;
    whole += weight;
  }
  const calm = Math.max(0, 1 - whole);
  const total = whole + calm;
  return { reach: (reach + SWINGS.sway.reach * calm) / total, pace: (pace + SWINGS.sway.pace * calm) / total };
}
