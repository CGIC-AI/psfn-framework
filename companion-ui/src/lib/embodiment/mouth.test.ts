import { describe, expect, it } from 'vitest';
import { Mouth, type MouthShape } from './mouth.js';

const RATE = 48_000;
const FRAME = 1 / 60;
const SIZE = 2048;
const COSINE = Array.from({ length: SIZE }, (_, index) => Math.cos(2 * Math.PI * index / SIZE));
type Wave = (time: number) => number;

/** Behaves like a browser analyser: newest sample last, magnitudes in decibels. */
function analyser(wave: Wave): { node: AnalyserNode; seek: (time: number) => void } {
  let now = 0;
  const sample = (index: number): number => wave(now - (SIZE - 1 - index) / RATE);
  const node = {
    fftSize: SIZE,
    frequencyBinCount: SIZE / 2,
    context: { sampleRate: RATE, get currentTime() { return now; } },
    getFloatTimeDomainData(out: Float32Array) { for (let index = 0; index < SIZE; index += 1) out[index] = sample(index); },
    getFloatFrequencyData(out: Float32Array) {
      const samples = Array.from({ length: SIZE }, (_, index) => sample(index) * (0.5 - 0.5 * COSINE[index]!));
      // Nothing above 10 kHz is ever looked at.
      for (let bin = 0; bin < 430; bin += 1) {
        let re = 0;
        let im = 0;
        for (let index = 0; index < SIZE; index += 1) {
          re += samples[index]! * COSINE[bin * index % SIZE]!;
          im += samples[index]! * COSINE[(bin * index + SIZE / 4) % SIZE]!;
        }
        out[bin] = 20 * Math.log10(Math.hypot(re, im) / SIZE);
      }
    },
  };
  return { node: node as unknown as AnalyserNode, seek: (time) => { now = time; } };
}

/** A sung vowel: the falling harmonics of a voice, shaped by the resonances of the mouth. */
function vowel(resonances: readonly number[], volume = 0.2): Wave {
  const harmonics = Array.from({ length: 18 }, (_, index) => 210 * (index + 1)).map((frequency) => ({
    frequency,
    strength: Math.sqrt(210 / frequency) * resonances.reduce((sum, centre) => sum + 1 / (1 + ((frequency - centre) / 110) ** 2), 0),
  }));
  const total = Math.sqrt(harmonics.reduce((sum, { strength }) => sum + strength ** 2 / 2, 0));
  return time => volume / total * harmonics.reduce((sum, { frequency, strength }) => sum + strength * Math.sin(2 * Math.PI * frequency * time), 0);
}
const AH = [850, 1250];
// Round, narrow lips leave hardly anything of the second resonance.
const VOWELS: readonly (readonly [keyof MouthShape, readonly number[]])[] = [
  ['aa', AH], ['ih', [300, 2500]], ['ou', [300]], ['ee', [560, 2050]], ['oh', [470, 800]],
];

/** White noise with a fixed value for every sample, so overlapping windows agree. */
const noise = (volume: number): Wave => (time) => {
  const value = Math.sin(Math.round(time * RATE) * 12.9898) * 43758.5453;
  return (value - Math.floor(value) - 0.5) * 2 * volume * Math.sqrt(3);
};

function play(mouth: Mouth, wave: Wave, seconds: number, each: (time: number) => void = () => {}): void {
  const { node, seek } = analyser(wave);
  mouth.hear(node);
  for (let time = 0; time < seconds; time += FRAME) {
    seek(time);
    mouth.advance(FRAME);
    each(time);
  }
}
const total = (shape: MouthShape): number => Object.values(shape).reduce((sum: number, value: number) => sum + value, 0);

describe('Mouth', () => {
  it('follows timed cues as they are, and closes after them', () => {
    const mouth = new Mouth();
    const shape = { aa: 0.6, ih: 0, ou: 0, ee: 0.2, oh: 0 };
    mouth.cue(shape);
    mouth.advance(FRAME);
    expect(mouth.shape).toEqual(shape);
    expect(mouth.open).toBeCloseTo(0.8, 9);
    expect(mouth.talking).toBeGreaterThan(0);
    mouth.cue(null);
    for (let time = 0; time < 0.1; time += FRAME) mouth.advance(FRAME);
    expect(mouth.open).toBe(0);
  });

  it('knows from the cues that a line is over, and waits a while after sound alone', () => {
    const [cued, heard] = [new Mouth(), new Mouth()];
    cued.cue({ aa: 1, ih: 0, ou: 0, ee: 0, oh: 0 });
    heard.hear(() => 1);
    for (let time = 0; time < 1; time += FRAME) { cued.advance(FRAME); heard.advance(FRAME); }
    cued.cue(null);
    heard.hear(null);
    for (let time = 0; time < 0.25; time += FRAME) { cued.advance(FRAME); heard.advance(FRAME); }
    expect(cued.talking).toBeLessThan(0.01);
    expect(heard.talking).toBeGreaterThan(0.3);
  });

  it.each(VOWELS)('forms %s from the resonances of that vowel', (name, resonances) => {
    const mouth = new Mouth();
    play(mouth, vowel(resonances), 0.4);
    const [strongest] = Object.entries(mouth.shape).sort(([, a], [, b]) => b - a);
    expect(strongest?.[0]).toBe(name);
    expect(total(mouth.shape)).toBeCloseTo(mouth.open, 5);
    expect(mouth.open).toBeGreaterThan(0.6);
    expect(mouth.open).toBeLessThanOrEqual(1);
  });

  it('closes within a tenth of a second of silence', () => {
    const mouth = new Mouth();
    const ah = vowel(AH);
    let openWhileSpeaking = 0;
    let closedAfter = Infinity;
    play(mouth, time => (time < 0.5 ? ah(time) : 0), 0.8, (time) => {
      if (time < 0.5) openWhileSpeaking = mouth.open;
      else if (mouth.open === 0) closedAfter = Math.min(closedAfter, time - 0.5);
    });
    expect(openWhileSpeaking).toBeGreaterThan(0.6);
    expect(closedAfter).toBeLessThanOrEqual(0.1);
    expect(total(mouth.shape)).toBe(0);
  });

  it('stays shut on the hiss of a quiet line', () => {
    const mouth = new Mouth();
    let widest = 0;
    play(mouth, noise(0.005), 0.6, () => { widest = Math.max(widest, mouth.open); });
    expect(widest).toBe(0);
  });

  it('does not flutter on a sound that hovers at the edge of hearing', () => {
    const mouth = new Mouth();
    const ah = vowel(AH, 1);
    let changes = 0;
    let open = false;
    play(mouth, time => ah(time) * (0.0072 + 0.0005 * Math.sin(time * 40)), 1, () => {
      if (open !== mouth.open > 0) { open = !open; changes += 1; }
    });
    expect(changes).toBeLessThanOrEqual(1);
  });

  it('keeps the teeth together for a loud s', () => {
    const mouth = new Mouth();
    const hiss = noise(0.2);
    // Differences between neighbouring samples leave only the high part of the noise.
    play(mouth, time => (hiss(time) - hiss(time - 1 / RATE)) / 2, 0.3);
    expect(mouth.open).toBeGreaterThan(0);
    expect(mouth.open).toBeLessThan(0.3);
    expect(mouth.shape.aa).toBeLessThan(0.02);
  });

  it('opens as far for a quiet voice as for a loud one', () => {
    const quiet = new Mouth();
    const loud = new Mouth();
    play(quiet, vowel(AH, 0.035), 0.5);
    play(loud, vowel(AH, 0.3), 0.5);
    expect(quiet.open).toBeGreaterThan(loud.open * 0.8);
  });

  it('follows a plain loudness when there is no sound to analyse', () => {
    const mouth = new Mouth();
    let level = 0.8;
    mouth.hear(() => level);
    for (let step = 0; step < 20; step += 1) mouth.advance(FRAME);
    expect(mouth.open).toBeCloseTo(0.8, 1);
    expect(mouth.shape.aa).toBeGreaterThan(mouth.shape.ou);
    level = 0.01;
    for (let step = 0; step < 6; step += 1) mouth.advance(FRAME);
    expect(mouth.open).toBe(0);
  });

  it('closes when the sound is taken away', () => {
    const mouth = new Mouth();
    play(mouth, vowel(AH), 0.3);
    mouth.hear(null);
    for (let step = 0; step < 6; step += 1) mouth.advance(FRAME);
    expect(total(mouth.shape)).toBe(0);
  });
});
