// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { CueTrack, VOWELS, type Cue } from './cues.js';

/** Samples of this many milliseconds. */
const ms = (time: number): number => time * 24;
const cue = (at: number, vowel: Cue['vowel'], weight: number): Cue => ({ at: ms(at), vowel, weight });
const sum = (track: CueTrack, at: number): number => VOWELS.reduce((total, vowel) => total + track.at(ms(at))[vowel], 0);

describe('mouth cues', () => {
  it('goes evenly from one cue to the next', () => {
    const track = new CueTrack();
    expect(track.spoken).toBe(false);
    expect(track.add([cue(100, 'aa', 1), cue(200, 'aa', 0.5), cue(200, 'oh', 0.4)])).toBe(true);
    expect(track.at(ms(100)).aa).toBe(1);
    expect(track.at(ms(150)).aa).toBeCloseTo(0.75);
    expect(track.at(ms(200))).toMatchObject({ aa: 0.5, oh: 0.4 });
    expect(track.at(ms(100)).aa).toBe(1);
  });

  it('never weighs more than 1 in all, and keeps a quiet vowel quiet', () => {
    const track = new CueTrack();
    track.add([cue(0, 'aa', 1), cue(0, 'ee', 1), cue(0, 'oh', 0.5), cue(300, 'ou', 0.2)]);
    expect(track.at(0)).toMatchObject({ aa: 0.4, ee: 0.4, oh: 0.2 });
    expect(track.at(ms(300)).ou).toBeCloseTo(0.2);
    for (let at = 0; at < 600; at += 1) expect(sum(track, at)).toBeLessThanOrEqual(1 + 1e-9);
  });

  it('closes within 120 ms after the last cue and in a long gap, and moves without a jump', () => {
    const track = new CueTrack();
    track.add([cue(100, 'aa', 1), cue(600, 'aa', 1)]);
    expect(sum(track, 159)).toBeGreaterThan(0.4);
    for (const at of [0, 220, 400, 720, 5000]) expect(sum(track, at)).toBe(0);
    let before = 0;
    for (let at = 0; at < 800; at += 1) {
      const now = sum(track, at);
      expect(Math.abs(now - before)).toBeLessThan(0.03);
      before = now;
    }
  });

  it('closes within 120 ms while the sound is interrupted, and opens again with it', () => {
    const track = new CueTrack();
    track.add([cue(0, 'aa', 1), cue(50, 'aa', 1)]);
    track.quiet = 0.06;
    expect(sum(track, 20)).toBeCloseTo(0.5);
    track.quiet = 0.12;
    expect(sum(track, 20)).toBe(0);
    track.quiet = 0;
    expect(sum(track, 20)).toBe(1);
  });

  it('shuts at once and for good when the line is interrupted', () => {
    const track = new CueTrack();
    track.add([cue(0, 'aa', 1), cue(50, 'aa', 1)]);
    expect(sum(track, 20)).toBe(1);
    track.release();
    expect(sum(track, 21)).toBe(0);
    expect(track.add([cue(60, 'aa', 1)])).toBe(false);
  });

  it('takes cues while it plays, and all of a wrong delivery or nothing', () => {
    const track = new CueTrack();
    track.add([cue(10, 'aa', 1)]);
    for (const wrong of [[cue(20, 'ee', 1), cue(15, 'ee', 1)], [cue(20, 'ee', 1.1)], [cue(20, 'ee', Number.NaN)], [cue(5, 'ee', 1)], [cue(10, 'aa', 0)],
      [cue(20, 'ee', 1), cue(20, 'ee', 0)], [{ ...cue(20, 'ee', 1), vowel: 'x' as 'ee' }]]) expect(track.add(wrong)).toBe(false);
    expect(track.at(ms(20)).ee).toBe(0);
    expect(track.add([cue(10, 'ee', 1)])).toBe(true);
    expect(track.at(Number.NaN).ee).toBe(0);
  });
});
