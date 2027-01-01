import { smoothstep } from './ease.js';

const CLOSE = 0.07;
const HOLD = 0.04;
const OPEN = 0.14;

/** Eyelids on their own clock: every two to six seconds, now and then twice in a row. */
export class Blink {
  /** How far the lids are closed, 0 to 1. */
  value = 0;
  private wait: number;
  private time = -1;

  constructor(private readonly random: () => number = Math.random) { this.wait = 1 + random() * 3; }

  now(): void { if (this.time < 0) this.time = 0; }

  /** `heavy` lids, 0 to 1, take longer on their way. */
  advance(dt: number, heavy = 0): void {
    if (this.time < 0) {
      this.wait -= dt;
      if (this.wait <= 0) this.time = 0;
      return;
    }
    this.time += dt * (1 - 0.6 * heavy);
    if (this.time < CLOSE) this.value = smoothstep(this.time / CLOSE);
    else if (this.time < CLOSE + HOLD) this.value = 1;
    else this.value = 1 - smoothstep((this.time - CLOSE - HOLD) / OPEN);
    if (this.time >= CLOSE + HOLD + OPEN) {
      this.time = -1;
      this.value = 0;
      this.wait = this.random() < 0.15 ? 0.12 : 2 + this.random() * 4;
    }
  }

  rest(): void { this.time = -1; this.value = 0; }
}
