import { hasKeys } from '../actions/catalog.js';
import type { Cue, CueTrack } from '../actions/cues.js';
import type { SpeechChunk } from '../actions/messages.js';
import type { LineSound } from '../actions/on-stage.js';
import type { SoundState } from '../actions/performer.js';
import { clamp } from '../ease.js';
import { asObject } from '../json.js';
import type { SoundTimeline, SoundTrack } from './timeline.js';

/** Samples a second, and the most of them in one piece and in one line. */
export const SPEECH = { rate: 24_000, chunk: 2400, line: 1_440_000 } as const;

/** A whole line that the page has itself. */
export interface Recording { readonly samples: Int16Array; readonly cues: readonly Cue[] }

/** Seconds of sound that have to be there before it begins. */
const PREBUFFER = 0.2;
/** No more seconds than this may lie ahead, not counting what passes before a sound begins. */
const AHEAD = 1;
/** Seconds to wait for a line to begin. */
const PATIENCE = 2;
/** Seconds without sound in the middle of a line after which it is given up. */
const STALL = 0.25;
/** So far ahead a sound is planned that should be heard as soon as possible. */
const LEAD = 0.02;

/** The loudness of a line is known for so many samples at a time. Decibels: silence, and a full voice. */
const WINDOW = 240;
const QUIET = -44;
const FULL = -12;

const SILENT = { phase: 'failed', reason: 'audioUnavailable' } as const;
const BROKEN = { phase: 'failed', reason: 'streamError' } as const;

/** Sound without a break: this sample is heard at that moment, and all others follow from it. */
interface Stretch { readonly from: number; readonly at: number }

function decode(pcm: unknown): Int16Array | null {
  if (typeof pcm !== 'string' || pcm.length > SPEECH.chunk * 4) return null;
  let bytes: string;
  try { bytes = atob(pcm); } catch { return null; }
  // `atob` takes spaces, missing padding and stray bits as well.
  if (btoa(bytes) !== pcm || bytes.length % 2 !== 0) return null;
  const samples = Int16Array.from({ length: bytes.length / 2 }, (_, at) => bytes.charCodeAt(2 * at) | bytes.charCodeAt(2 * at + 1) << 8);
  return samples.length > 0 && samples.length <= SPEECH.chunk ? samples : null;
}

export const isCue = (value: unknown): value is Cue => {
  const cue = asObject(value);
  return cue !== null && hasKeys(cue, ['at', 'vowel', 'weight']) && typeof cue.at === 'number' && typeof cue.weight === 'number';
};

/** One line, from its first piece to the last sample that is heard. Nothing of it can reach another line. */
class Line {
  private readonly track: SoundTrack;
  private readonly stretches: Stretch[] = [];
  private early: Int16Array[] = [];
  private received = 0;
  private complete = false;
  private end: SoundState | null = null;
  /** When something came last, or the line was asked for. */
  private arrived: number;
  private readonly levels: number[] = [];

  constructor(private readonly timeline: SoundTimeline, readonly text: string, private readonly cues: CueTrack) {
    this.track = timeline.open();
    this.arrived = timeline.now;
  }

  get begun(): boolean { return this.received > 0; }
  get spoken(): boolean { return this.cues.spoken; }

  /** A wrong piece ends the line. */
  add({ offset, pcm, final, cues }: SpeechChunk): void {
    this.check();
    if (this.end) return;
    const samples = decode(pcm);
    if (this.complete || !samples || offset !== this.received || typeof final !== 'boolean' || !Array.isArray(cues) || !cues.every(isCue)
      || cues.some(({ at }) => at < this.received || at >= this.received + samples.length)
      || this.ahead + samples.length / SPEECH.rate > AHEAD + LEAD + 1e-3) this.end = BROKEN;
    else this.take(samples, cues, final);
  }

  take(samples: Int16Array, cues: readonly Cue[], final: boolean): void {
    const { timeline: { now } } = this;
    if (samples.length === 0 || this.received + samples.length > SPEECH.line || !this.cues.add(cues)) { this.end = BROKEN; return; }
    this.measure(samples);
    this.arrived = now;
    this.early.push(samples);
    const from = this.received;
    this.received += samples.length;
    this.complete = final;
    if (this.stretches.length === 0) {
      if (!final && this.received < PREBUFFER * SPEECH.rate) return;
      this.stretch(0);
    } else if (this.timeOf(from) <= now) this.stretch(from);
    let at = this.received - this.early.reduce((sum, { length }) => sum + length, 0);
    for (const piece of this.early) {
      const wave = new Float32Array(piece.length);
      for (let index = 0; index < piece.length; index += 1) wave[index] = piece[index]! / 32_768;
      this.track.play(wave, this.timeOf(at));
      at += piece.length;
    }
    this.early = [];
  }

  state(): SoundState {
    this.check();
    if (this.end) return this.end;
    const { heard } = this.timeline;
    if (!this.stretches.some(({ at }) => at <= heard)) return { phase: 'waiting' };
    if (this.complete && heard >= this.timeOf(this.received)) return this.end = { phase: 'ended' };
    const { sample, quiet } = this.cursor(heard);
    this.cues.quiet = quiet;
    return { phase: 'playing', sample };
  }

  loudness(): number {
    const { heard } = this.timeline;
    if (this.end || !this.stretches.some(({ at }) => at <= heard)) return 0;
    const { sample, quiet } = this.cursor(heard);
    return quiet > 0 ? 0 : this.levels[Math.floor(sample / WINDOW)] ?? 0;
  }

  stop(): void {
    this.end ??= BROKEN;
    this.track.stop();
  }

  /** Seconds of sound that were received and are not yet handed to the device. */
  private get ahead(): number {
    return this.stretches.length === 0 ? this.received / SPEECH.rate : Math.max(0, this.timeOf(this.received) - this.timeline.now);
  }

  /** Seconds of it that have arrived and are not heard yet. */
  get queued(): number {
    if (this.end) return 0;
    return this.stretches.length === 0 ? this.received / SPEECH.rate : Math.max(0, this.timeOf(this.received) - this.timeline.heard);
  }

  private check(): void {
    if (this.end) return;
    const { now, running } = this.timeline;
    if (!running) this.end = SILENT;
    else if (!this.complete && (this.stretches.length === 0 ? now - this.arrived > PATIENCE : now - this.timeOf(this.received) > STALL)) this.end = BROKEN;
  }

  /** From here on the sound goes on again, or begins. On a whole sample, so that pieces meet exactly. */
  private stretch(from: number): void {
    this.stretches.push({ from, at: Math.ceil((this.timeline.now + LEAD) * SPEECH.rate) / SPEECH.rate });
  }

  private timeOf(sample: number): number {
    const { from, at } = this.stretches.at(-1)!;
    return at + (sample - from) / SPEECH.rate;
  }

  /** The sample that is heard at this moment, and for how many seconds there has been none after it. */
  private cursor(heard: number): { readonly sample: number; readonly quiet: number } {
    const index = this.stretches.filter(one => one.at <= heard).length - 1;
    const { from, at } = this.stretches[index]!;
    const sample = from + Math.floor((heard - at) * SPEECH.rate);
    const last = this.stretches[index + 1]?.from ?? this.received;
    return sample < last ? { sample, quiet: 0 } : { sample: last, quiet: (sample - last) / SPEECH.rate };
  }

  /** Pieces may end in the middle of a window; then the louder part counts. */
  private measure(samples: Int16Array): void {
    for (let at = 0; at < samples.length;) {
      const window = Math.floor((this.received + at) / WINDOW);
      const part = samples.subarray(at, at + WINDOW - (this.received + at) % WINDOW);
      const power = part.reduce((sum, value) => sum + (value / 32_768) ** 2, 0) / part.length;
      const level = clamp((10 * Math.log10(power + 1e-12) - QUIET) / (FULL - QUIET), 0, 1);
      this.levels[window] = Math.max(this.levels[window] ?? 0, level);
      at += part.length;
    }
  }
}

/** The sound of her lines: streamed by a program piece by piece, or handed over whole by the page. */
export class StreamedSpeech implements LineSound {
  private line: Line | null = null;

  constructor(private readonly timeline: SoundTimeline) {}

  start(text: string, cues: CueTrack): void {
    this.stop();
    this.line = new Line(this.timeline, text, cues);
  }

  state(): SoundState { return this.line?.state() ?? SILENT; }

  /** Lines never come back: what belonged to this one is refused from now on. */
  stop(): void {
    this.line?.stop();
    this.line = null;
  }

  /** The next piece of the line under way. False when there is none; a piece that is wrong ends the line with `streamError`. */
  receive(chunk: SpeechChunk): boolean {
    this.line?.add(chunk);
    return this.line !== null;
  }

  /** Gives the line under way its whole sound at once. False when she is not waiting for the sound of this line. */
  play(text: string, { samples, cues }: Recording): boolean {
    const { line } = this;
    if (!line || line.text !== text || line.begun) return false;
    line.take(samples, cues, true);
    return true;
  }

  /** What moves her lips in the line under way: cues that came with it, or only how loud it is, which is less exact. Null until its sound has come. */
  get lips(): 'cues' | 'loudness' | null { return this.line?.begun ? this.line.spoken ? 'cues' : 'loudness' : null; }

  /** Seconds of sound that have arrived and are not heard yet, for whoever measures. */
  get queued(): number { return this.line?.queued ?? 0; }

  /** How loud she is heard right now, 0 to 1: give it to `setSpeech`, and lines without cues move her mouth too. */
  readonly loudness = (): number => this.line?.loudness() ?? 0;
}
