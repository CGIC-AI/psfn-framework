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

  it('gives a watchful tail a smaller, quicker sweep without changing an explicit command', () => {
    for (const feeling of ['curiosity', 'surprise', 'realization'] as const) {
      expect(turns(swing(null, { [feeling]: 1 }))).toBeGreaterThan(turns(swing(null)) * 1.3);
      expect(swing('curl', { [feeling]: 1 }, 10)).toEqual(swing('curl', {}, 10));
    }
    expect(reach(swing(null, { surprise: 1 }, 3))).toBeLessThan(reach(swing(null, {}, 3)));
  });

  it('hooks just the tip on a startle and lets it relax while the expression holds', () => {
    const tail = new Tail(() => 0.5);
    const surprised = new Map([['surprise', 1]] as const);
    for (let i = 0; i < 12; i++) tail.advance(STEP, null, surprised);
    expect(tail.turn(LINKS - 1, LINKS).lift).toBeGreaterThan(0.05);
    expect(Math.abs(tail.turn(0, LINKS).lift)).toBeLessThan(0.002);
    for (let i = 0; i < 180; i++) tail.advance(STEP, null, surprised);
    expect(Math.abs(tail.turn(LINKS - 1, LINKS).lift)).toBeLessThan(0.012);
  });

  it('flicks the tip sooner with curiosity and leaves a grieving tail quiet', () => {
    const firstFlick = (mood: EmbodimentExpression) => {
      const tail = new Tail(() => 0.5);
      const moods = new Map([[mood, 1]]);
      // A swing alone has bounded lift and side speed. The flick breaks that rhythm.
      let previous = 0;
      for (let i = 0; i < 60 * 6; i++) {
        tail.advance(STEP, null, moods);
        const tip = tail.turn(11, 12).side;
        if (Math.abs(tip - previous) > 0.01) return i * STEP;
        previous = tip;
      }
      return Infinity;
    };
    expect(firstFlick('curiosity')).toBeLessThan(3);
    expect(firstFlick('neutral')).toBeGreaterThan(4);
    expect(firstFlick('neutral')).toBeLessThan(5);
    expect(firstFlick('grief')).toBe(Infinity);
  });
});
