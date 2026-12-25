import { describe, expect, it } from 'vitest';
import { MoodTimeline } from './moods.js';

function run(moods: MoodTimeline, seconds: number, step = 1 / 60): number[] {
  const total: number[] = [];
  for (let time = 0; time < seconds; time += step) {
    moods.advance(step);
    total.push([...moods.weights().values()].reduce((sum, weight) => sum + weight, 0));
  }
  return total;
}

describe('mood timeline', () => {
  it('rises in 0.4 s, holds, and lets go in 0.5 s', () => {
    const moods = new MoodTimeline();
    moods.show('joy', 0.8, 2);
    run(moods, 0.2);
    expect(moods.weight('joy')).toBeCloseTo(0.4, 1);
    run(moods, 0.25);
    expect(moods.weight('joy')).toBe(0.8);
    run(moods, 1.5);
    expect(moods.weight('joy')).toBe(0.8);
    run(moods, 0.3);
    expect(moods.weight('joy')).toBeGreaterThan(0.2);
    expect(moods.weight('joy')).toBeLessThan(0.7);
    run(moods, 0.4);
    expect(moods.weight('joy')).toBe(0);
    expect(moods.weights().size).toBe(0);
  });

  it('blends two moods in a row from what is showing, without a jump', () => {
    const moods = new MoodTimeline();
    moods.show('joy', 1, 5);
    run(moods, 0.25);
    const rising = moods.weight('joy');
    expect(rising).toBeGreaterThan(0.5);
    moods.show('sadness', 1, 5);
    expect(moods.weight('joy')).toBeCloseTo(rising, 6);
    expect(moods.weight('sadness')).toBe(0);
    let before = new Map(moods.weights());
    for (let frame = 0; frame < 40; frame += 1) {
      moods.advance(1 / 60);
      for (const [expression, weight] of moods.weights()) {
        expect(Math.abs(weight - (before.get(expression) ?? 0))).toBeLessThan(0.08);
      }
      before = new Map(moods.weights());
    }
    expect(moods.weights()).toEqual(new Map([['sadness', 1]]));
  });

  // As on a page that has just opened: it hears how she feels and what she holds at once, before it draws her.
  it('leaves nothing of a mood that another one follows before anybody could see it', () => {
    const moods = new MoodTimeline();
    moods.show('joy', 1, 60);
    moods.show('sadness', 0.8, 60);
    run(moods, 1);
    expect(moods.weights()).toEqual(new Map([['sadness', 0.8]]));
    moods.show('anger', 1, 60);
    moods.show('neutral', 0, 60);
    run(moods, 1);
    expect(moods.weights().size).toBe(0);
  });

  it('changes the strength of the same mood from where it is', () => {
    const moods = new MoodTimeline();
    moods.show('joy', 1, 5);
    run(moods, 1);
    moods.show('joy', 0.3, 5);
    expect(moods.weight('joy')).toBe(1);
    run(moods, 0.5);
    expect(moods.weight('joy')).toBeCloseTo(0.3, 6);
  });

  it('returns to a neutral face on request and reports when nothing moves any more', () => {
    const moods = new MoodTimeline();
    moods.show('anger', 1, 30);
    run(moods, 1);
    expect(moods.moving).toBe(false);
    moods.show('neutral', 1, 5);
    expect(moods.moving).toBe(true);
    run(moods, 0.5);
    expect(moods.weights().size).toBe(0);
    expect(moods.moving).toBe(false);
  });

  it('returns to the resting face, from a neutral one too', () => {
    const moods = new MoodTimeline();
    moods.settle('sadness', 1);
    moods.show('neutral', 1, 1);
    run(moods, 0.9);
    expect(moods.weights().size).toBe(0);
    run(moods, 0.7);
    expect(moods.weights()).toEqual(new Map([['sadness', 0.5]]));
  });

  it('keeps the face while a longer body still acts it out', () => {
    const moods = new MoodTimeline();
    moods.show('grief', 1, 0.5);
    moods.holdAtLeast(3);
    run(moods, 2.8);
    expect(moods.weight('grief')).toBe(1);
  });

  it('registers a startle immediately and takes longer to soften into grief without overshooting', () => {
    const moods = new MoodTimeline();
    moods.show('surprise', 1, 2);
    moods.advance(0.18);
    expect(moods.weight('surprise')).toBe(1);
    moods.show('grief', 0.9, 2);
    moods.advance(0.18);
    expect(moods.weight('grief')).toBeLessThan(0.25);
    expect(Math.max(...run(moods, 1))).toBeLessThanOrEqual(1);
    expect(moods.weights()).toEqual(new Map([['grief', 0.9]]));
  });
});
