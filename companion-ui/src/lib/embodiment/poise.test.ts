import { describe, expect, it } from 'vitest';
import type { EmbodimentExpression } from '../../../../src/shared/contracts/embodiment-action.js';
import { Poise } from './poise.js';

const STEP = 1 / 60;

interface Moment { readonly breath: number; readonly tilt: number; readonly smile: number }

function watch(seconds: number, moods: Partial<Record<EmbodimentExpression, number>> = {}, poise = new Poise()): Moment[] {
  const felt = new Map(Object.entries(moods) as [EmbodimentExpression, number][]);
  return Array.from({ length: Math.round(seconds / STEP) }, () => {
    poise.advance(STEP, 'idle', felt);
    const { breath, tilt, smile } = poise;
    return { breath, tilt, smile };
  });
}

const breaths = (moments: readonly Moment[]) =>
  moments.filter(({ breath }, index) => index > 0 && breath >= 0.5 && moments[index - 1]!.breath < 0.5).length;

describe('Poise', () => {
  it('breathes calmly, faster when she is excited and slower when she is relieved', () => {
    expect(breaths(watch(60))).toBeGreaterThanOrEqual(13);
    expect(breaths(watch(60))).toBeLessThanOrEqual(16);
    expect(breaths(watch(60, { excitement: 1 }))).toBeGreaterThan(20);
    expect(breaths(watch(60, { relief: 1 }))).toBeLessThan(12);
  });

  it('moves smoothly: no breath, tilt or smile ever jumps', () => {
    const moments = watch(120, { curiosity: 1 }).concat(watch(120));
    moments.forEach(({ breath, tilt, smile }, index) => {
      if (index % (120 / STEP) === 0) return;
      const before = moments[index - 1]!;
      expect(Math.abs(breath - before.breath)).toBeLessThan(0.03);
      expect(Math.abs(tilt - before.tilt)).toBeLessThan(0.7);
      expect(Math.abs(smile - before.smile)).toBeLessThan(0.06);
      expect(Math.abs(tilt)).toBeLessThan(12);
    });
  });

  it('smiles a little now and then, but not over something she feels', () => {
    const smiling = watch(200).filter(({ smile }) => smile > 0.5).length * STEP;
    expect(smiling).toBeGreaterThan(20);
    expect(smiling).toBeLessThan(120);
    expect(Math.max(...watch(200, { sadness: 0.8 }).map(({ smile }) => smile))).toBe(0);
  });
});
