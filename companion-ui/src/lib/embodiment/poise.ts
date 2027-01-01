import type { EmbodimentExpression } from '../../../../src/shared/contracts/embodiment-action.js';
import type { TurnState } from './director.js';
import { approach } from './ease.js';

/** Breaths in a second at rest, and how much faster or slower a feeling makes them. */
const BREATHS = 0.24;
const HASTE: Readonly<Partial<Record<EmbodimentExpression, number>>> = {
  excitement: 1.6, fear: 1.8, anger: 1.45, surprise: 1.35, nervousness: 1.4, embarrassment: 1.25, desire: 1.15, joy: 1.15,
  sadness: 0.8, grief: 0.85, relief: 0.7, love: 0.9, caring: 0.9,
};
/** Degrees a head tips to one side, for how many seconds, and how often it does. */
const TILTS: Readonly<Record<TurnState, { readonly most: number; readonly stay: readonly [number, number]; readonly often: number }>> = {
  idle: { most: 4.5, stay: [2.5, 7], often: 0.55 },
  listening: { most: 6.5, stay: [2.5, 6], often: 0.7 },
  thinking: { most: 7, stay: [1.5, 4], often: 0.8 },
  talking: { most: 4, stay: [1, 2.8], often: 0.7 },
};
/** Feelings that ask a question tip it further. */
const ASKING: readonly EmbodimentExpression[] = ['curiosity', 'confusion', 'amusement', 'love'];

/** What a living body does without thinking: it breathes, a head tips to one side, a smile comes and goes. */
export class Poise {
  /** Lungs from empty to full, 0 to 1. */
  breath = 0;
  /** Degrees; positive tips her head towards her left shoulder. */
  tilt = 0;
  /** A hint of a smile, 0 to 1, while nothing else is on her face. */
  smile = 0;
  /** How much faster than at rest her feelings make her breathe. */
  haste = 1;
  private phase = 0;
  private tiltGoal = 0;
  private tiltLeft = 1.5;
  private state: TurnState = 'idle';
  private smiling = 0;
  private smileWait = 5;

  constructor(private readonly random: () => number = Math.random) {}

  advance(dt: number, state: TurnState, moods: ReadonlyMap<EmbodimentExpression, number>): void {
    let haste = 1;
    let asking = 0;
    let feeling = 0;
    for (const [mood, weight] of moods) {
      haste += ((HASTE[mood] ?? 1) - 1) * weight;
      if (ASKING.includes(mood)) asking += weight;
      feeling += weight;
    }
    this.haste = haste;
    this.phase = (this.phase + dt * BREATHS * haste) % 1;
    // Breathing in takes less time than breathing out, and there is a little rest at the end.
    const filled = this.phase < 0.4 ? this.phase / 0.4 : Math.max(0, 1 - (this.phase - 0.4) / 0.52);
    this.breath = 0.5 - 0.5 * Math.cos(Math.PI * filled);

    this.tiltLeft -= dt;
    if (this.tiltLeft <= 0 || state !== this.state) {
      this.state = state;
      const { most, stay, often } = TILTS[state];
      this.tiltLeft = this.between(...stay);
      const side = this.random() < 0.5 ? -1 : 1;
      this.tiltGoal = this.random() < often ? side * this.between(0.35, 1) * (most + 4 * Math.min(1, asking)) : 0;
    }
    this.tilt = approach(this.tilt, this.tiltGoal, dt, 0.42);

    this.smileWait -= dt;
    if (this.smileWait <= 0) {
      this.smiling = this.between(1.8, 4);
      this.smileWait = this.smiling + this.between(5, 14);
    }
    this.smiling -= dt;
    this.smile = approach(this.smile, this.smiling > 0 && feeling < 0.1 ? 1 : 0, dt, 0.35);
  }

  private between(low: number, high: number): number { return low + (high - low) * this.random(); }
}
