import { LONG_PRESS_MS, MOVE_GESTURE_PX } from './embodiment/finger.js';
import { COMPANION_TOUCH_KIND_REGIONS } from '../../../src/shared/contracts/companion-relay.js';
import type { TouchRegion, TouchStimulusKind } from './touch-interactions.js';

export type AvatarGesture = 'tap' | 'double-tap' | 'long-press' | 'drag';

/** What a gesture is to her: a touch the conversation hears about, or something only her body answers. */
export type TouchAnswer = TouchStimulusKind | 'glance';

export interface AvatarGestureSample {
  readonly durationMs: number;
  /** The furthest the finger has been from where it went down. */
  readonly distancePx: number;
  readonly sinceLastTapMs: number;
}

export const DOUBLE_TAP_MS = 340;

type Meanings = Readonly<Partial<Record<AvatarGesture, TouchAnswer>>>;
const MEANINGS: Readonly<Record<TouchRegion, Meanings>> = {
  head: { tap: 'headpat', 'long-press': 'headpat', drag: 'petting' },
  forehead: { tap: 'poke', 'double-tap': 'kiss', 'long-press': 'hold', drag: 'petting' },
  // These are so small in the picture that a stroke along them can be too short for a drag.
  nose: { tap: 'poke', 'double-tap': 'kiss', 'long-press': 'petting', drag: 'petting' },
  lips: { tap: 'glance', 'double-tap': 'kiss', 'long-press': 'petting', drag: 'petting' },
  chin: { tap: 'poke', 'double-tap': 'kiss', 'long-press': 'petting', drag: 'petting' },
  ear: { tap: 'poke', 'double-tap': 'kiss', 'long-press': 'petting', drag: 'petting' },
  tail: { tap: 'poke', 'long-press': 'petting', drag: 'petting' },
  foot: { tap: 'poke', 'long-press': 'petting', drag: 'petting' },
  cheek: { tap: 'poke', 'double-tap': 'kiss', 'long-press': 'hold', drag: 'petting' },
  shoulder: { tap: 'poke', 'long-press': 'hold', drag: 'petting' },
  arm: { tap: 'poke', 'long-press': 'hold', drag: 'petting' },
  hand: { tap: 'poke', 'double-tap': 'kiss', 'long-press': 'hold', drag: 'petting' },
  back: { tap: 'poke', 'long-press': 'hold', drag: 'petting' },
  belly: { tap: 'poke', 'long-press': 'hold', drag: 'petting' },
  chest: { tap: 'poke', 'long-press': 'hug' },
  butt: { tap: 'poke', 'long-press': 'hug' },
  body: { tap: 'glance', 'long-press': 'hug' },
};
/** With kisses instead of hands. Where nobody is kissed, a hand stays a hand. */
const KISSES: Meanings = { tap: 'kiss', 'long-press': 'kiss', drag: 'kiss' };
/** What a finger there stands for. */
export const touchesWith = (region: TouchRegion, kissing: boolean): 'hand' | 'lips' =>
  kissing && COMPANION_TOUCH_KIND_REGIONS.kiss.includes(region) ? 'lips' : 'hand';
const meaningsOf = (region: TouchRegion, kissing: boolean): Meanings =>
  touchesWith(region, kissing) === 'lips' ? KISSES : MEANINGS[region];

/** Where that answer takes place. Arms go around all of her, wherever the finger was. */
export const placeOf = (answer: TouchAnswer, region: TouchRegion): TouchRegion => answer === 'hug' ? 'body' : region;
/** These are where people take hold of the picture, so a finger there is hers only once it has lain still. */
const HANDLES: readonly TouchRegion[] = ['body', 'hand', 'arm', 'shoulder', 'chest', 'back', 'belly', 'butt', 'foot'];
export const turnsTheView = (region: TouchRegion): boolean => HANDLES.includes(region);

/** Port of the Hub Device Studio gesture priority and thresholds. */
export function classifyAvatarGesture(sample: AvatarGestureSample, region: TouchRegion, kissing = false): AvatarGesture {
  const supported = meaningsOf(region, kissing);
  // A hand that has come to rest may shift a little before it strokes.
  if (sample.distancePx >= MOVE_GESTURE_PX * (turnsTheView(region) ? 2 : 1) && supported.drag) return 'drag';
  if (sample.durationMs >= LONG_PRESS_MS) return 'long-press';
  if (sample.sinceLastTapMs <= DOUBLE_TAP_MS && supported['double-tap']) return 'double-tap';
  return 'tap';
}

export function mapAvatarInteraction(region: TouchRegion, gesture: AvatarGesture, kissing = false): TouchAnswer | null {
  return meaningsOf(region, kissing)[gesture] ?? null;
}
