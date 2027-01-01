/** Where speech is played: one clock, in seconds, on which pieces of sound are laid out ahead of time. */
export interface SoundTimeline {
  /** Sound planned for later than this can still be heard whole. */
  readonly now: number;
  /** The moment of the clock that leaves the loudspeaker right now; a little behind `now`. */
  readonly heard: number;
  /** False when the device no longer plays, for example during a phone call. */
  readonly running: boolean;
  /** A place for the sound of one line. No two lines share one, so ending one never touches the next. */
  open: () => SoundTrack;
}

export interface SoundTrack {
  /** Samples from -1 to 1, 24,000 a second. */
  play: (wave: Float32Array<ArrayBuffer>, at: number) => void;
  /** Falls silent within 15 ms, and drops everything that was still to come. */
  stop: () => void;
}
