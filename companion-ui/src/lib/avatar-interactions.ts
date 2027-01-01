import { LONG_PRESS_MS, MOVE_GESTURE_PX } from './embodiment/finger.js';
import type { TouchRegion, TouchStimulusKind } from './touch-interactions.js';

export type AvatarGesture = 'tap' | 'double-tap' | 'long-press' | 'drag';

/** What a gesture is to her: a touch the conversation hears about, or something only her body answers. */
export type TouchAnswer = TouchStimulusKind | 'twitch' | 'glance';

export interface AvatarGestureSample {
  readonly durationMs: number;
  /** The furthest the finger has been from where it went down. */
  readonly distancePx: number;
  readonly sinceLastTapMs: number;
}

export const DOUBLE_TAP_MS = 340;

const MEANINGS: Readonly<Record<TouchRegion, Readonly<Partial<Record<AvatarGesture, TouchAnswer>>>>> = {
  head: { tap: 'headpat', 'long-press': 'headpat', drag: 'petting' },
  cheek: { tap: 'poke', 'double-tap': 'kiss', drag: 'petting' },
  // Both are so small in the picture that a stroke along them can be too short for a drag.
  ear: { tap: 'twitch', 'long-press': 'petting', drag: 'petting' },
  tail: { 'long-press': 'petting', drag: 'petting' },
  hand: { tap: 'glance', 'long-press': 'hold' },
  body: { tap: 'glance', 'long-press': 'hug' },
};

/** Port of the Hub Device Studio gesture priority and thresholds. */
export function classifyAvatarGesture(sample: AvatarGestureSample, region: TouchRegion): AvatarGesture {
  const supported = MEANINGS[region];
  if (sample.distancePx >= MOVE_GESTURE_PX && supported.drag) return 'drag';
  if (sample.durationMs >= LONG_PRESS_MS) return 'long-press';
  if (sample.sinceLastTapMs <= DOUBLE_TAP_MS && supported['double-tap']) return 'double-tap';
  return 'tap';
}

export function mapAvatarInteraction(region: TouchRegion, gesture: AvatarGesture): TouchAnswer | null {
  return MEANINGS[region][gesture] ?? null;
}
