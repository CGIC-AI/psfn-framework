import type { MouthShape } from '../mouth.js';
import type { Abilities, Anchor, FailureReason, GestureHand, Hand, Target } from './catalog.js';
import type { CueTrack } from './cues.js';

/** What she stands, walks or sits on right now; `changing` is every moment between standing and sitting. */
export type Posture = 'standing' | 'walking' | 'changing' | 'seated';
/** What each hand holds, by the id of the thing. */
export type HeldObjects = Readonly<Partial<Record<Hand, string>>>;
/** Where to: an anchor of that kind, or back on her feet from wherever she sits. */
export type Destination = { readonly to: 'approach' | 'seat'; readonly target: string } | { readonly to: 'standing' };
/** True while it goes on, false once it is done, or why it will never be. */
export type Doing = boolean | Extract<FailureReason, 'unreachable' | 'blocked' | 'missingTarget' | 'unsupported'>;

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
  /** The anchor she sits on, from the moment she turns her back to it until she has left it. */
  readonly seat: string | null;
  readonly held: HeldObjects;
  /** Null gives the eyes back to her own habits. */
  look: (target: Target | null) => void;
  /** Whether what she was told to look at is in her sight. Follows an anchor that moves. */
  seeing: () => Doing;
  /** Null gives the face back; the mouth goes on speaking. */
  express: (name: string | null, weight: number) => void;
  /** Plays it once, with this hand alone. */
  gesture: (name: string, hand: GestureHand) => void;
  /** True from the call of `gesture` until she is back from it, and then false; `blocked` when something cut it short. */
  gesturing: (hand: GestureHand) => Doing;
  /** Blends back from wherever the gesture is. After its end this does nothing. */
  dropGesture: (hand: GestureHand) => void;
  reach: (hand: Hand, target: Target | null) => void;
  /** Metres between this hand and its target, or why it will never get there. */
  gap: (hand: Hand) => number | Extract<Doing, string>;
  /** Takes her there. While she is still coming back from an interrupted way, this one waits for that. */
  go: (to: Destination) => void;
  /** True until both her feet, or the seat and her feet, have held her up there for six steps in a row. */
  travelling: () => Doing;
  /** Ends `go`. In the middle of it she goes on to the closer place where she is held up; her posture tells when. */
  stay: () => void;
  /** Takes the thing with this grip, or puts what the hand holds on this surface. */
  handle: (hand: Hand, task: 'pickUp' | 'place', target: string) => void;
  handling: (hand: Hand) => Doing;
  /** Ends `handle`. What the hand holds by then stays in it. */
  dropTask: (hand: Hand) => void;
  caption: (text: string | null) => void;
  /** The host plays the line and adds its cues, if it has any, before they are due. */
  startSound: (text: string, cues: CueTrack) => void;
  sound: () => SoundState;
  /** Fades out within 15 ms and drops what is still buffered. */
  stopSound: () => void;
  /** The mouth of this moment, only for lines with cues. Null gives it back. The object is used again: copy it to keep it. */
  mouth: (shape: Readonly<MouthShape> | null) => void;
}
