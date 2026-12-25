import type { EmbodimentEars, EmbodimentExpression } from '../../../../src/shared/contracts/embodiment-action.js';
import type { TurnState } from './director.js';
import { approach, clamp, smoothstep } from './ease.js';

export type EarSide = 'left' | 'right';

/** What one ear does by itself, on top of what her feelings do with it. */
export interface EarPose {
  /** Radians around itself; outwards is positive. */
  readonly turn: number;
  /** How far it is pricked up, 0 to 1. */
  readonly perk: number;
}

type Kind = 'flick' | 'swivel' | 'perk';

interface Move {
  readonly kind: Kind;
  readonly side: EarSide;
  readonly strength: number;
  /** Seconds the ear stays where the move has brought it. */
  readonly hold: number;
  /** Seconds since it began; below zero it is still to come. */
  time: number;
}

/** How fast an ear goes there and comes back, in seconds, and how far. */
const SHAPES: Readonly<Record<Kind, { readonly rise: number; readonly fall: number; readonly reach: number }>> = {
  flick: { rise: 0.07, fall: 0.17, reach: 0.62 },
  swivel: { rise: 0.32, fall: 0.5, reach: 0.4 },
  perk: { rise: 0.2, fall: 0.75, reach: 0.6 },
};

/** Seconds between two ideas of her ears, and how far both are pricked up all the time. */
const HABITS: Readonly<Record<TurnState, { readonly wait: readonly [number, number]; readonly attention: number }>> = {
  idle: { wait: [1.4, 6.5], attention: 0 },
  listening: { wait: [2.5, 7], attention: 0.4 },
  thinking: { wait: [1.5, 5], attention: 0.1 },
  talking: { wait: [2, 6], attention: 0.15 },
};

/** Ears that never quite rest: they flick, turn after a sound nobody else has heard, and prick up when somebody speaks. */
export class Ears {
  private moves: Move[] = [];
  private attention = 0;
  private wait = 2;
  private perkRoom = 1;
  private swivel = 0;
  private energy = 1;

  constructor(private readonly random: () => number = Math.random) {}

  /** The one thing she can ask of them that happens once; everything else is a pose. */
  twitch(): void { this.flick(this.side(), 2); }

  advance(
    dt: number, state: TurnState, asked: EmbodimentEars | null,
    moods?: ReadonlyMap<EmbodimentExpression, number>, gazeYaw = 0,
  ): void {
    const { wait, attention } = HABITS[state];
    // Ears she holds herself stay where she put them, apart from a flick now and then.
    const free = asked === null || asked === 'twitch';
    const weight = (mood: EmbodimentExpression): number => free ? moods?.get(mood) ?? 0 : 0;
    const pinned = weight('grief') + weight('sadness') + weight('fear') + weight('anger')
      + weight('disappointment') + weight('remorse') + weight('disgust') + weight('annoyance');
    const seeking = weight('curiosity') + weight('confusion') + weight('realization');
    const tense = weight('nervousness') + weight('excitement') + weight('surprise');
    // A listening perk must never pull flattened ears upright. On a glance,
    // the nearer ear turns to the same side before the head catches up.
    this.perkRoom = approach(this.perkRoom, free ? 1 - pinned : 0, dt, 0.11);
    this.attention = approach(this.attention, attention + seeking * 0.16, dt, 0.3);
    const towards = clamp(gazeYaw / 16, -1, 1) * (0.16 + 0.27 * seeking);
    this.swivel = approach(this.swivel, free ? towards * (1 - pinned) : 0, dt, 0.09);
    this.energy = approach(this.energy, 1 + 0.7 * tense + 0.4 * seeking - 0.65 * pinned, dt, 0.3);
    for (const move of this.moves) move.time += dt;
    this.moves = this.moves.filter(({ kind, hold, time }) => time < SHAPES[kind].rise + hold + SHAPES[kind].fall);
    this.wait -= dt * this.energy;
    if (this.wait > 0) return;
    this.wait = this.between(...wait);
    const idea = free ? this.random() : 0;
    if (idea < 0.4) this.flick(this.side(), 1);
    else if (idea < 0.55) this.flick(this.side(), 2);
    else if (idea < 0.65) { this.flick('left', 1); this.flick('right', 1, 0.07); }
    else if (idea < 0.83) this.add('swivel', this.side(), this.between(0.5, 2));
    else {
      const hold = this.between(0.4, 1.8);
      this.add('perk', 'left', hold);
      this.add('perk', 'right', hold, 0.04);
    }
  }

  pose(side: EarSide): EarPose {
    const sideward = side === 'left' ? this.swivel : -this.swivel;
    let turn = Math.max(0, sideward) + Math.min(0, sideward) * 0.25;
    let perk = this.attention;
    for (const { kind, side: moved, strength, hold, time } of this.moves) {
      if (moved !== side || time < 0) continue;
      const { rise, fall, reach } = SHAPES[kind];
      const value = reach * strength * (time < rise ? smoothstep(time / rise) : 1 - smoothstep((time - rise - hold) / fall));
      if (kind === 'perk') perk = Math.max(perk, value);
      else turn += value;
    }
    return { turn: clamp(turn, -0.8, 0.8), perk: clamp(perk * this.perkRoom, 0, 1) };
  }

  private flick(side: EarSide, times: number, delay = 0): void {
    for (let at = 0; at < times; at += 1) this.add('flick', side, 0, delay + at * 0.26);
  }

  private add(kind: Kind, side: EarSide, hold: number, delay = 0): void {
    this.moves.push({ kind, side, hold, strength: this.between(0.65, 1.05), time: -delay });
  }

  private side(): EarSide { return this.random() < 0.5 ? 'left' : 'right'; }

  private between(low: number, high: number): number { return low + (high - low) * this.random(); }
}
