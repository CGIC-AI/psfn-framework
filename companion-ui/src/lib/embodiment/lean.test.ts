import { describe, expect, it } from 'vitest';
import { Lean } from './lean.js';

const STEP = 1 / 60;
const run = (lean: Lean, seconds: number, spot: { x: number; y: number; z: number } | null): void => {
  for (let time = 0; time < seconds; time += STEP) lean.advance(STEP, spot);
};

describe('leaning into a hand', () => {
  it('comes gently, goes along with the stroke and returns to rest', () => {
    const lean = new Lean();
    lean.advance(STEP, { x: 1, y: 0, z: 0 });
    expect(lean.tilt).toBeGreaterThan(0);
    expect(lean.tilt).toBeLessThan(0.3);
    run(lean, 1.5, { x: 1, y: 0, z: 0 });
    expect(lean.tilt).toBeCloseTo(10, 1);
    run(lean, 1.5, { x: -1, y: 0, z: 0 });
    expect(lean.tilt).toBeCloseTo(-10, 1);
    lean.advance(STEP, null);
    expect(lean.tilt).toBeLessThan(-9.5);
    run(lean, 4, null);
    for (const part of [lean.tilt, lean.yaw, lean.pitch, lean.share]) expect(Math.abs(part)).toBeLessThan(0.01);
  });

  it('never goes further than her neck likes, wherever the hand is', () => {
    const lean = new Lean();
    run(lean, 3, { x: 40, y: -40, z: 9 });
    expect(Math.abs(lean.tilt)).toBeLessThanOrEqual(10);
    expect(Math.abs(lean.yaw)).toBeLessThanOrEqual(5);
    expect(Math.abs(lean.pitch)).toBeLessThanOrEqual(6);
  });

  it('is gone at once in a still picture', () => {
    const lean = new Lean();
    run(lean, 1, { x: 1, y: 1, z: 0 });
    lean.rest();
    expect([lean.tilt, lean.yaw, lean.pitch, lean.share]).toEqual([0, 0, 0, 0]);
  });
});
