import { describe, expect, it } from 'vitest';
import { EMBODIMENT_TAILS, type EmbodimentExpression, type EmbodimentTail } from '../../../../src/shared/contracts/embodiment-action.js';
import { Tail } from './tail.js';

const STEP = 1 / 60;
const LINKS = 12;

function dice(seed: number): () => number {
  let state = seed;
  return () => (state = state * 16_807 % 2_147_483_647) / 2_147_483_647;
}

/** Where the tip points in every frame: across the picture, in radians, after a second to get going. */
function swing(asked: EmbodimentTail | null, moods: Partial<Record<EmbodimentExpression, number>> = {}, seconds = 60): number[] {
  const tail = new Tail(dice(3));
  const felt = new Map(Object.entries(moods) as [EmbodimentExpression, number][]);
  const frames = Array.from({ length: Math.round(seconds / STEP) }, () => {
    tail.advance(STEP, asked, felt);
    return Array.from({ length: LINKS }, (_, depth) => tail.turn(depth, LINKS).side).reduce((sum, side) => sum + side, 0);
  });
  return frames.slice(60);
}

const reach = (tips: readonly number[]) => Math.max(...tips.map(Math.abs));
const turns = (tips: readonly number[]) => tips.filter((tip, index) => index > 0 && (tip >= 0) !== (tips[index - 1]! >= 0)).length;

describe('Tail', () => {
  it('moves in its own way for every word she has for it', () => {
    const tips = Object.fromEntries(EMBODIMENT_TAILS.map(word => [word, swing(word)])) as Record<EmbodimentTail, number[]>;
    expect(reach(tips.still)).toBeLessThan(0.05);
    expect(reach(tips.low)).toBeLessThan(reach(tips.sway));
    expect(reach(tips.swish)).toBeGreaterThan(reach(tips.sway));
    expect(turns(tips.wag)).toBeGreaterThan(turns(tips.swish) * 1.5);
    expect(turns(tips.swish)).toBeGreaterThan(turns(tips.sway) * 1.5);
  });

  it('follows her feelings while she asks for nothing', () => {
    expect(turns(swing(null, { excitement: 1 }))).toBeGreaterThan(turns(swing(null)) * 2);
    expect(reach(swing(null, { grief: 1 }))).toBeLessThan(reach(swing(null)));
    expect(reach(swing('still', { excitement: 1 }))).toBeLessThan(0.05);
  });

  it('never swings twice the same way, and never jumps', () => {
    const tips = swing('sway', {}, 120);
    const peaks = tips.filter((tip, index) => tip > 0.1 && tip > (tips[index - 1] ?? Infinity) && tip >= (tips[index + 1] ?? Infinity));
    expect(new Set(peaks.map(peak => peak.toFixed(2))).size).toBeGreaterThan(8);
    tips.forEach((tip, index) => { expect(Math.abs(tip - (tips[index - 1] ?? tip))).toBeLessThan(0.2); });
  });

  it('bends most towards its tip', () => {
    const tail = new Tail(() => 0.5);
    let [first, last] = [0, 0];
    for (let time = 0; time < 20; time += STEP) {
      tail.advance(STEP, 'swish', new Map());
      first = Math.max(first, Math.abs(tail.turn(0, LINKS).side));
      last = Math.max(last, Math.abs(tail.turn(LINKS - 1, LINKS).side));
    }
    expect(last).toBeGreaterThan(first * 4);
  });
});
