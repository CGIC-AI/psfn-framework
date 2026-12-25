import type { EmbodimentExpression } from '../../../../src/shared/contracts/embodiment-action.js';
import { smoothstep } from './ease.js';

const CLOSE = 0.07;
const HOLD = 0.04;
const OPEN = 0.14;

// Speed of the ordinary blink clock, duration of the return stroke. A startled
// gaze holds open, a nervous one blinks often, and a soft one opens slowly.
const RHYTHM: Partial<Record<EmbodimentExpression, readonly [number, number]>> = {
  surprise: [0.32, 0.8], curiosity: [0.7, 0.9], realization: [0.52, 0.85], fear: [0.6, 0.75],
  nervousness: [1.7, 0.85], embarrassment: [1.4, 1.1], excitement: [1.22, 0.86],
  caring: [0.9, 1.55], love: [0.85, 1.6], grief: [0.8, 1.8], sadness: [0.9, 1.5], relief: [1, 1.85],
};

/** Eyelids on their own clock: every two to six seconds, now and then twice in a row. */
export class Blink {
  /** How far the lids are closed, 0 to 1. */
  value = 0;
  private wait: number;
  private time = -1;
  private opening = OPEN;

  constructor(private readonly random: () => number = Math.random) { this.wait = 1 + random() * 3; }

  now(): void { if (this.time < 0) this.time = 0; }

  advance(dt: number, moods?: ReadonlyMap<EmbodimentExpression, number>): void {
    if (this.time <= 0) {
      let pace = 1;
      let duration = 1;
      if (moods) for (const [name, weight] of moods) {
        const rhythm = RHYTHM[name];
        if (!rhythm) continue;
        pace += (rhythm[0] - 1) * weight;
        duration += (rhythm[1] - 1) * weight;
      }
      if (this.time < 0 && (this.wait -= dt * pace) > 0) return;
      // Keep the stroke continuous even if the expression changes mid-blink.
      this.opening = OPEN * duration;
      this.time = 0;
    }
    this.time += dt;
    if (this.time < CLOSE) this.value = smoothstep(this.time / CLOSE);
    else if (this.time < CLOSE + HOLD) this.value = 1;
    else this.value = 1 - smoothstep((this.time - CLOSE - HOLD) / this.opening);
    if (this.time >= CLOSE + HOLD + this.opening) {
      this.time = -1;
      this.value = 0;
      this.wait = this.random() < 0.15 ? 0.12 : 2 + this.random() * 4;
    }
  }

  rest(): void { this.time = -1; this.value = 0; }
}
