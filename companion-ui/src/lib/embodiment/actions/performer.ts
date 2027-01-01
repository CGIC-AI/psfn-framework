import type { MouthShape } from '../mouth.js';
import type { Abilities, Anchor, FailureReason, GestureHand, Hand, Target } from './catalog.js';
import type { CueTrack } from './cues.js';

/** What she stands or walks on right now; more postures come with the actions that lead to them. */
export type Posture = 'standing' | 'walking';

/** Where the host is with the sound of a line. */
export type SoundState =
  | { readonly phase: 'waiting' }
  /** `sample` is the one that can be heard now, counted from the start of the line. */
  | { readonly phase: 'playing'; readonly sample: number }
  /** The last sample has been heard. */
  | { readonly phase: 'ended' }
  | { readonly phase: 'failed'; readonly reason: Extract<FailureReason, 'audioUnavailable' | 'streamError'> };

/**
 * The body behind the actions. Whatever the scheduler starts it also ends, once: with `null`, `dropGesture` or
 * `stopSound`, whether the action succeeded, failed or was interrupted. It never starts the same thing twice before.
 * Every way in and out is a blend, and the body sees to that itself.
 */
export interface Performer {
  /** Asked anew for every command, so it may change, for example when sound is switched on. */
  readonly abilities: Abilities;
  readonly anchors: readonly Anchor[];
  readonly posture: Posture;
  /** Null gives the eyes back to her own habits. */
  look: (target: Target | null) => void;
  /** Null gives the face back; the mouth goes on speaking. */
  express: (name: string | null, weight: number) => void;
  /** Plays it once, with this hand alone. */
  gesture: (name: string, hand: GestureHand) => void;
  /** True from the call of `gesture` until she is back from it, and then false; `blocked` when something cut it short. */
  gesturing: (hand: GestureHand) => boolean | 'blocked';
  /** Blends back from wherever the gesture is. After its end this does nothing. */
  dropGesture: (hand: GestureHand) => void;
  reach: (hand: Hand, target: Target | null) => void;
  /** Metres between this hand and its target, or why it will never get there. */
  gap: (hand: Hand) => number | Extract<FailureReason, 'unreachable' | 'blocked' | 'missingTarget'>;
  caption: (text: string | null) => void;
  /** The host plays the line and adds its cues, if it has any, before they are due. */
  startSound: (text: string, cues: CueTrack) => void;
  sound: () => SoundState;
  /** Fades out within 15 ms and drops what is still buffered. */
  stopSound: () => void;
  /** The mouth of this moment, only for lines with cues. Null gives it back. The object is used again: copy it to keep it. */
  mouth: (shape: Readonly<MouthShape> | null) => void;
}
