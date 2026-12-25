import type { EmbodimentExpression } from '../../../../src/shared/contracts/embodiment-action.js';
import { smoothstep } from './ease.js';

// A startle reads in the eyes almost immediately. Grief and relief take a breath to arrive.
const ONSET: Partial<Record<EmbodimentExpression, number>> = {
  surprise: 0.17, fear: 0.21, realization: 0.24, excitement: 0.28, anger: 0.3,
  grief: 0.67, relief: 0.62, sadness: 0.55, caring: 0.54, love: 0.52,
};
export const RELEASE_SECONDS = 0.5;
/** A feeling that lasts for minutes shows more lightly than one that has just come. */
const RESTING_SHARE = 0.5;

interface Fade {
  from: number;
  to: number;
  elapsed: number;
  seconds: number;
}

const valueOf = ({ from, to, elapsed, seconds }: Fade): number => from + (to - from) * smoothstep(elapsed / seconds);

/** The feeling on her face over time. Every change starts from the weight that is showing, so nothing pops. */
export class MoodTimeline {
  private readonly fades = new Map<EmbodimentExpression, Fade>();
  /** Seconds until she returns to the resting face; 0 while she wears it. */
  private left = 0;
  private resting: { expression: EmbodimentExpression; intensity: number } = { expression: 'neutral', intensity: 0 };

  /** The face she returns to from now on. */
  settle(expression: EmbodimentExpression, intensity: number): void {
    this.resting = { expression, intensity: intensity * RESTING_SHARE };
  }

  show(expression: EmbodimentExpression, intensity: number, holdSeconds: number): void {
    const onset = ONSET[expression] ?? 0.4;
    this.turnTo(expression, intensity, onset);
    this.left = Math.max(holdSeconds, onset);
  }

  /** A full-body mood keeps its face until the body is on its way back. */
  holdAtLeast(seconds: number): void {
    if (this.left > 0) this.left = Math.max(this.left, seconds);
  }

  weight(expression: EmbodimentExpression): number {
    const fade = this.fades.get(expression);
    return fade ? valueOf(fade) : 0;
  }

  /** Every mood that is still visible. */
  weights(): ReadonlyMap<EmbodimentExpression, number> {
    return new Map([...this.fades].map(([expression, fade]) => [expression, valueOf(fade)]));
  }

  get moving(): boolean {
    return [...this.fades.values()].some(fade => fade.elapsed < fade.seconds);
  }

  advance(dt: number): void {
    for (const [expression, fade] of this.fades) {
      fade.elapsed = Math.min(fade.seconds, fade.elapsed + dt);
      if (fade.to === 0 && fade.elapsed === fade.seconds) this.fades.delete(expression);
    }
    if (this.left > 0 && (this.left -= dt) <= 0) {
      this.left = 0;
      this.turnTo(this.resting.expression, this.resting.intensity, RELEASE_SECONDS);
    }
  }

  /** The outgoing mood leaves at the pace the new one arrives. */
  private turnTo(expression: EmbodimentExpression, intensity: number, seconds: number): void {
    for (const other of this.fades.keys()) if (other !== expression) this.fade(other, 0, seconds);
    if (expression !== 'neutral') this.fade(expression, intensity, seconds);
  }

  private fade(expression: EmbodimentExpression, to: number, seconds: number): void {
    const from = this.weight(expression);
    // A mood that began in this very moment weighs nothing yet, but would go on rising.
    if (from === 0 && to === 0) { this.fades.delete(expression); return; }
    this.fades.set(expression, { from, to, elapsed: 0, seconds });
  }
}
