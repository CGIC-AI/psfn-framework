import type { EmbodimentExpression } from './actions.js';
import { smoothstep } from './ease.js';

const ATTACK_SECONDS = 0.4;
export const RELEASE_SECONDS = 0.5;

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
  private showing: { expression: EmbodimentExpression; left: number } | null = null;

  show(expression: EmbodimentExpression, intensity: number, holdSeconds: number): void {
    // The outgoing mood leaves at the pace the new one arrives; only the last one gets the slow release.
    for (const other of this.fades.keys()) if (other !== expression) this.fade(other, 0, ATTACK_SECONDS);
    if (expression === 'neutral') { this.showing = null; return; }
    this.fade(expression, intensity, ATTACK_SECONDS);
    this.showing = { expression, left: Math.max(holdSeconds, ATTACK_SECONDS) };
  }

  /** A full-body mood keeps its face until the body is on its way back. */
  holdAtLeast(seconds: number): void {
    if (this.showing) this.showing.left = Math.max(this.showing.left, seconds);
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
    if (!this.showing) return;
    this.showing.left -= dt;
    if (this.showing.left <= 0) {
      this.fade(this.showing.expression, 0, RELEASE_SECONDS);
      this.showing = null;
    }
  }

  private fade(expression: EmbodimentExpression, to: number, seconds: number): void {
    const from = this.weight(expression);
    if (from === 0 && to === 0) return;
    this.fades.set(expression, { from, to, elapsed: 0, seconds });
  }
}
