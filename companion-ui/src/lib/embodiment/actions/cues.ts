import type { MouthShape } from '../mouth.js';
import { clamp } from '../ease.js';

export type Vowel = keyof MouthShape;
export const VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'] as const satisfies readonly Vowel[];

/** From this sample of the line on, this vowel has this weight, 0 to 1. Zero closes it. */
export interface Cue { readonly at: number; readonly vowel: Vowel; readonly weight: number }

/** Samples a second of speech, unless the host says otherwise. */
const RATE = 24_000;
/** Seconds in which a vowel fades when nothing renews it. */
const FADE = 0.12;
/** Seconds before a cue in which lips that were at rest begin to move. */
const RISE = 0.05;
const MOST_CUES = 8192;

interface Key { readonly at: number; readonly weight: number }
/** `next` is the first key after the sample that was asked for last. */
interface Lane { readonly keys: Key[]; next: number }

/** The mouth of one spoken line. Cues may arrive while it plays. */
export class CueTrack {
  private readonly shape: MouthShape = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  private readonly lanes: Readonly<Record<Vowel, Lane>> = {
    aa: { keys: [], next: 0 }, ih: { keys: [], next: 0 }, ou: { keys: [], next: 0 }, ee: { keys: [], next: 0 }, oh: { keys: [], next: 0 },
  };
  /** Seconds since the sound broke off in the middle of the line, 0 while it goes on. The lips close meanwhile. */
  quiet = 0;
  private last = 0;
  private count = 0;
  private released = false;

  constructor(private readonly rate = RATE) {}

  /** False as long as the line brings no cues; then the sound itself has to move the mouth. */
  get spoken(): boolean { return this.count > 0; }

  /** Takes all of them or, when one is wrong or out of order, none. */
  add(cues: readonly Cue[]): boolean {
    let { last } = this;
    const fits = cues.every(({ at, vowel, weight }, index) => {
      const right = Number.isSafeInteger(at) && at >= last && VOWELS.includes(vowel) && weight >= 0 && weight <= 1
        && this.lanes[vowel].keys.at(-1)?.at !== at
        && !cues.slice(0, index).some(other => other.at === at && other.vowel === vowel);
      last = at;
      return right;
    });
    if (!fits || this.released || this.count + cues.length > MOST_CUES) return false;
    for (const { at, vowel, weight } of cues) this.lanes[vowel].keys.push({ at, weight });
    this.last = last;
    this.count += cues.length;
    return true;
  }

  /** The five weights at this sample; together never more than 1. The same object every time. */
  at(sample: number): Readonly<MouthShape> {
    const { shape } = this;
    const closing = clamp(1 - this.quiet / FADE, 0, 1);
    let sum = 0;
    for (const vowel of VOWELS) sum += shape[vowel] = this.released || !Number.isFinite(sample) ? 0 : closing * this.weigh(this.lanes[vowel], sample);
    if (sum > 1) for (const vowel of VOWELS) shape[vowel] /= sum;
    return shape;
  }

  /** The line was interrupted: shut at once, and for good. */
  release(): void { this.released = true; }

  private weigh(lane: Lane, sample: number): number {
    const { keys } = lane;
    // Playback that was paused or set right may go back a little.
    while (lane.next > 0 && keys[lane.next - 1]!.at > sample) lane.next -= 1;
    while (lane.next < keys.length && keys[lane.next]!.at <= sample) lane.next += 1;
    const before = keys[lane.next - 1];
    const after = keys[lane.next];
    const fade = FADE * this.rate;
    if (before && after && after.at - before.at <= fade) {
      return before.weight + (after.weight - before.weight) * (sample - before.at) / (after.at - before.at);
    }
    const falling = before ? before.weight * clamp(1 - (sample - before.at) / fade, 0, 1) : 0;
    const rising = after ? after.weight * clamp(1 - (after.at - sample) / (RISE * this.rate), 0, 1) : 0;
    return Math.max(falling, rising);
  }
}
