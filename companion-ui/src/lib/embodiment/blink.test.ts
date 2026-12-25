import { describe, expect, it } from 'vitest';
import { Blink } from './blink.js';

describe('blink', () => {
  it('closes fully, opens again, and never on a fixed beat', () => {
    let state = 9;
    const blink = new Blink(() => { state = (state * 16807) % 2147483647; return state / 2147483647; });
    const closings: number[] = [];
    let last = 0;
    for (let time = 0; time < 120; time += 1 / 60) {
      blink.advance(1 / 60);
      expect(blink.value).toBeGreaterThanOrEqual(0);
      expect(blink.value).toBeLessThanOrEqual(1);
      if (last < 1 && blink.value === 1) closings.push(time);
      last = blink.value;
    }
    const gaps = closings.slice(1).map((time, index) => time - closings[index]!);
    expect(closings.length).toBeGreaterThan(18);
    expect(closings.length).toBeLessThan(60);
    expect(new Set(gaps.map(gap => gap.toFixed(1))).size).toBeGreaterThan(8);
  });

  it('blinks at once when the eyes leap, and not at all at rest', () => {
    const blink = new Blink(() => 0.99);
    blink.now();
    blink.advance(0.08);
    expect(blink.value).toBe(1);
    blink.rest();
    expect(blink.value).toBe(0);
  });

  it('holds a surprised gaze, blinks faster with nerves and opens slowly in relief', () => {
    const trace = (mood: 'relief' | 'nervousness' | 'surprise') => {
      const blink = new Blink(() => 0.5);
      const frames = Array.from({ length: 600 }, () => {
        blink.advance(1 / 60, new Map([[mood, 1]]));
        return blink.value;
      });
      const start = frames.findIndex(x => x > 0);
      return { start, length: frames.slice(start).findIndex(x => x === 0) };
    };
    expect(trace('nervousness').start).toBeLessThan(trace('relief').start);
    expect(trace('surprise').start).toBeGreaterThan(trace('relief').start);
    expect(trace('relief').length).toBeGreaterThan(trace('surprise').length);
  });
});
