/** How much of the picture a device can draw in time. */

import type { DeviceClass } from './quality.js';

export interface PictureStep {
  /** Share of the full pixel ratio. More pixels than the screen has calm the weave of her clothes. */
  readonly pixels: number;
  /** Size of the shadow map. */
  readonly shadow: number;
  /** Whether bright spots glow. */
  readonly glow: boolean;
  /** How much of the costly parts of `hifi.ts` is left: 2 is all of it, 0 only what costs next to nothing. */
  readonly rich: 0 | 1 | 2;
  /** Cloth and hair are simulated for every second picture only. */
  readonly spare: boolean;
}

/** Where a picture begins, the longest typical frame that still looks fluid, in seconds, and how far up it may go: to the top, or to `best`. */
export interface Range<Step> { readonly steps: readonly Step[]; readonly first: number; readonly slow: number; readonly best?: number }

/**
 * Every step is cheaper than the one before. What a picture has beyond its first step is an extra and goes first. Below that
 * shadows and the light in them go first, then the simulation, and the sharpness of the picture last.
 */
const RANGE: Readonly<Record<DeviceClass, Range<PictureStep>>> = {
  desktop: {
    first: 1, slow: 1 / 50,
    steps: [
      { pixels: 1.5, shadow: 2048, glow: true, rich: 2, spare: false },
      { pixels: 1, shadow: 2048, glow: true, rich: 2, spare: false },
      { pixels: 1, shadow: 1024, glow: true, rich: 1, spare: false },
      { pixels: 1, shadow: 512, glow: false, rich: 0, spare: false },
      { pixels: 1, shadow: 512, glow: false, rich: 0, spare: true },
      { pixels: 0.85, shadow: 512, glow: false, rich: 0, spare: true },
      { pixels: 0.7, shadow: 512, glow: false, rich: 0, spare: true },
      { pixels: 0.55, shadow: 512, glow: false, rich: 0, spare: true },
    ],
  },
  phone: {
    first: 1, slow: 1 / 38,
    steps: [
      { pixels: 1, shadow: 2048, glow: true, rich: 2, spare: false },
      { pixels: 0.85, shadow: 1024, glow: true, rich: 1, spare: false },
      { pixels: 0.85, shadow: 512, glow: false, rich: 0, spare: false },
      { pixels: 0.85, shadow: 512, glow: false, rich: 0, spare: true },
      { pixels: 0.7, shadow: 512, glow: false, rich: 0, spare: true },
      { pixels: 0.55, shadow: 512, glow: false, rich: 0, spare: true },
    ],
  },
};
/** How long frames are watched before they are judged: quickly while the right step is still being looked for, and calmly later. */
const SAMPLE_SECONDS = { quick: 1, calm: 5 } as const;
/** So many calm samples in a row have to be too slow. */
const SLOW_SAMPLES = 2;
/** The start is over after this at the latest. */
const STARTING_SECONDS = 15;
/** How long a picture has to run well before more is tried: soon after the start, later only now and then. */
const FIRST_PATIENCE_SECONDS = 4;
const PATIENCE_SECONDS = 30;

/**
 * Trades detail for fluid motion. At the start it finds its step within seconds, so that nobody watches a stutter. From then
 * on one slow moment changes nothing. Going up is always an experiment: whatever did not pay off is taken back at once and
 * waits three times as long. So a screen that never runs faster than 30 frames a second keeps its detail.
 */
export class Governor<Step> {
  /** The place of `step` among all steps; 0 is the best picture. */
  level: number;
  /** The last step is too slow as well. */
  exhausted = false;
  private frames: number[] = [];
  private sampled = 0;
  private starting = true;
  /** Seconds since it began, since the last change, and for how long frames have been fluid since then. */
  private age = 0;
  private quiet = 0;
  private fluid = 0;
  private slowSamples = 0;
  /** How many fluid seconds the next experiment needs. */
  private patience = FIRST_PATIENCE_SECONDS;
  private climbed = false;
  private descent: { from: number; before: number } | null = null;
  private helpless = false;

  /** `known`: the screen says how many pictures it shows and the first step is meant, so neither is looked for. */
  constructor(private readonly range: Range<Step>, private readonly known = false) {
    this.level = range.first;
    if (known) this.settle();
  }

  get step(): Step { return this.range.steps[this.level]!; }

  /** Takes the time since the last frame; true when `step` has changed. */
  frame(seconds: number): boolean {
    // The page was away, or something else blocked it; that says nothing about drawing.
    if (seconds <= 0 || seconds > 0.3) return false;
    this.frames.push(seconds);
    this.sampled += seconds;
    const quick = this.starting || this.climbed || this.helpless;
    if (this.sampled < SAMPLE_SECONDS[quick ? 'quick' : 'calm']) return false;
    const typical = this.frames.sort((a, b) => a - b)[this.frames.length >> 1]!;
    this.age += this.sampled;
    this.quiet += this.sampled;
    this.fluid = typical <= this.range.slow ? this.fluid + this.sampled : 0;
    this.frames = [];
    this.sampled = 0;
    const level = this.judge(typical, quick ? 1 : SLOW_SAMPLES);
    if (this.age >= STARTING_SECONDS) this.settle();
    if (level === this.level) return false;
    this.level = level;
    this.quiet = this.fluid = this.slowSamples = 0;
    return true;
  }

  /** From now on a change needs a longer look. */
  private settle(): void {
    this.starting = false;
    this.patience = Math.max(this.patience, PATIENCE_SECONDS);
  }

  private judge(typical: number, needed: number): number {
    const { climbed, descent, level } = this;
    this.climbed = false;
    if (typical <= this.range.slow) {
      this.slowSamples = 0;
      this.exhausted = this.helpless = false;
      // The step that was looked for.
      const best = this.range.best ?? 0;
      if (descent || level === best) this.settle();
      this.descent = null;
      if (level === best || this.fluid < this.patience) return level;
      this.climbed = true;
      return level - 1;
    }
    if (climbed) {
      this.settle();
      this.patience *= 3;
      return level + 1;
    }
    this.slowSamples += 1;
    if (this.slowSamples < needed) return level;
    if (level === this.range.steps.length - 1) {
      this.settle();
      this.exhausted = true;
      this.descent = null;
      // A frame can only end when the screen refreshes, so only the whole way down proves anything.
      if (this.known || !descent || typical < descent.before * 0.92) return level;
      this.helpless = true;
      this.patience *= 3;
      return descent.from;
    }
    // Once it has begun to try again it goes all the way without waiting.
    if (this.helpless && !descent && this.quiet < this.patience) return level;
    this.descent ??= { from: level, before: typical };
    return level + 1;
  }
}

/** So much longer than its own pace a frame may take, as a share, before a picture counts as slow. Screens do not refresh just when it asks. */
const LATE = 1.2;

/** The one for a stage on a page, which draws `rate` pictures a second at most. */
export class PictureGovernor extends Governor<PictureStep> {
  constructor(deviceClass: DeviceClass, rate = Infinity) {
    const range = RANGE[deviceClass];
    const unhurried = LATE / rate > range.slow;
    // Whoever draws less often on purpose wants to spare the device, so there are no extras either.
    super(unhurried ? { ...range, slow: LATE / rate, best: range.first } : range);
  }
}
