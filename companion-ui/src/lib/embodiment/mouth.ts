import { approach, clamp } from './ease.js';

/**
 * What she is heard saying: a Web Audio analyser that receives the sound, or a function that returns
 * how loud it is right now, from 0 to 1.
 */
export type SpeechSource = AnalyserNode | (() => number);

/** Weights of the five VRM mouth shapes. Together they are never more than 1. */
export interface MouthShape { aa: number; ih: number; ou: number; ee: number; oh: number }

/** One moment of sound, each from 0 to 1. */
interface Sound {
  readonly loudness: number;
  /** 0 for a narrow vowel such as "ee" or "oo", 1 for a wide one such as "ah". */
  readonly width: number;
  /** 0 for round lips, 1 for spread lips. */
  readonly spread: number;
}

/** Room hiss and codec noise stay below this; decibels below full scale. */
const QUIET = -44;
/** A peak below this counts as a whisper, not as a full voice. */
const QUIETEST_VOICE = -30;
/** Distance between her loudest recent syllable and the point where the lips meet. */
const RANGE = 26;
/** Speaking starts above the first and ends below the second, so a sound on the edge cannot flutter. */
const GATE = { opens: 0.12, closes: 0.02 };
/** Seconds from wide open to closed once the voice stops. */
const CLOSE_SECONDS = 0.07;

const decibels = (power: number): number => 10 * Math.log10(power + 1e-12);
const between = (value: number, low: number, high: number): number => clamp((value - low) / (high - low), 0, 1);

function analyse(analyser: AnalyserNode): () => Sound {
  const wave = new Float32Array(analyser.fftSize);
  const spectrum = new Float32Array(analyser.frequencyBinCount);
  const { sampleRate } = analyser.context;
  const recent = Math.min(wave.length, Math.round(sampleRate * 0.02));
  const band = (from: number, to: number): number => {
    let sum = 0;
    const last = Math.min(spectrum.length, Math.ceil(to * wave.length / sampleRate));
    for (let bin = Math.floor(from * wave.length / sampleRate); bin < last; bin += 1) sum += 10 ** (spectrum[bin]! / 10);
    return sum;
  };
  let loudest = QUIETEST_VOICE;
  let before = analyser.context.currentTime;
  return () => {
    // Loudness comes from the newest samples; the analyser smooths its spectrum over several frames.
    analyser.getFloatTimeDomainData(wave);
    let energy = 0;
    for (let index = wave.length - recent; index < wave.length; index += 1) energy += wave[index]! ** 2;
    const level = decibels(energy / recent);
    // Measured against her own voice, so a quiet one opens the mouth as far as a loud one.
    const now = analyser.context.currentTime;
    loudest = Math.max(QUIETEST_VOICE, level, loudest - (now - before) * 3);
    before = now;
    const floor = Math.max(QUIET, loudest - RANGE);
    const loudness = between(level, floor, loudest) ** 1.5;
    if (loudness === 0) return { loudness, width: 0.5, spread: 0.3 };

    analyser.getFloatFrequencyData(spectrum);
    // The first two resonances of a vowel: the first rises as the jaw drops, the second as the lips spread.
    const low = band(200, 480);
    const middle = band(480, 1100);
    const voice = decibels(low + middle);
    // An "s" or "f" is made with the teeth almost together, however loud it is.
    const hiss = between(decibels(band(4000, 10_000)) - voice, -4, 8);
    return {
      loudness: loudness * (1 - 0.8 * hiss),
      width: between(decibels(middle) - decibels(low), -16, 10) * (1 - hiss),
      spread: Math.max(hiss, between(decibels(band(1600, 3400)) - voice, -20, -7)),
    };
  };
}

/** Turns speech into mouth shapes. */
export class Mouth {
  readonly shape: MouthShape = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  /** How far the mouth is open, 0 to 1. */
  open = 0;
  /** 1 throughout a sentence and 0 between two, without the ups and downs of every syllable. */
  talking = 0;
  private listen: (() => Sound) | null = null;
  private cued: Readonly<MouthShape> | null = null;
  /** The last line came with its own timing, so its end is certain and no pause between two words. */
  private timed = false;
  private speaking = false;
  private width = 0.5;
  private spread = 0.3;

  hear(source: SpeechSource | null): void {
    if (typeof source === 'function') this.listen = () => ({ loudness: clamp(source() || 0, 0, 1), width: 0.75, spread: 0.3 });
    else this.listen = source && analyse(source);
  }

  /** Takes the shape from timed cues instead of the sound. Null goes back to the sound. */
  cue(shape: Readonly<MouthShape> | null): void {
    this.timed ||= shape !== null;
    this.cued = shape && { ...shape };
  }

  advance(dt: number): void {
    if (this.cued) {
      const { aa, ih, ou, ee, oh } = Object.assign(this.shape, this.cued);
      this.open = aa + ih + ou + ee + oh;
      this.talking = approach(this.talking, 1, dt, 0.1);
      return;
    }
    const sound = this.listen?.();
    const loudness = sound?.loudness ?? 0;
    this.speaking = loudness > (this.speaking ? GATE.closes : GATE.opens);
    if (this.speaking) this.timed = false;
    if (sound && this.speaking) {
      this.open = approach(this.open, loudness, dt, loudness > this.open ? 0.03 : 0.055);
      this.width = approach(this.width, sound.width, dt, 0.05);
      this.spread = approach(this.spread, sound.spread, dt, 0.05);
    } else this.open = Math.max(0, this.open - dt / CLOSE_SECONDS);
    this.talking = approach(this.talking, this.speaking ? 1 : 0, dt, this.speaking ? 0.1 : this.timed ? 0.04 : 0.35);

    // Two axes, five shapes: ah is wide; eh and oh are half open; ee and oo are narrow.
    const { shape, open, width, spread } = this;
    const half = open * (1 - Math.abs(2 * width - 1));
    const narrow = open * Math.max(0, 1 - 2 * width);
    shape.aa = open * Math.max(0, 2 * width - 1);
    shape.ee = half * spread;
    shape.oh = half * (1 - spread);
    shape.ih = narrow * spread;
    shape.ou = narrow * (1 - spread);
  }
}
