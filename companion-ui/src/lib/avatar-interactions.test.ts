import { describe, expect, it } from 'vitest';
import {
  COMPANION_TOUCH_KIND_REGIONS, COMPANION_TOUCH_REGIONS, isCompanionTouchKind,
} from '../../../src/shared/contracts/companion-relay.js';
import { classifyAvatarGesture, DOUBLE_TAP_MS, mapAvatarInteraction, placeOf } from './avatar-interactions.js';
import { LONG_PRESS_MS, MOVE_GESTURE_PX } from './embodiment/finger.js';

const TAP = { durationMs: 80, distancePx: 0, sinceLastTapMs: DOUBLE_TAP_MS + 1 };

describe('avatar gesture classification', () => {
  it('ports the Device Studio thresholds without fuzzy boundary drift', () => {
    expect(classifyAvatarGesture({ ...TAP, durationMs: LONG_PRESS_MS - 1, distancePx: MOVE_GESTURE_PX }, 'head')).toBe('drag');
    expect(classifyAvatarGesture({ ...TAP, distancePx: MOVE_GESTURE_PX - 1 }, 'head')).toBe('tap');
    expect(classifyAvatarGesture({ ...TAP, durationMs: LONG_PRESS_MS }, 'body')).toBe('long-press');
    expect(classifyAvatarGesture({ ...TAP, sinceLastTapMs: DOUBLE_TAP_MS }, 'cheek')).toBe('double-tap');
    expect(classifyAvatarGesture(TAP, 'cheek')).toBe('tap');
  });

  it('counts two quick taps as two where a double tap means nothing, and a held hand as held although it swings', () => {
    expect(classifyAvatarGesture({ ...TAP, sinceLastTapMs: 100 }, 'head')).toBe('tap');
    expect(classifyAvatarGesture({ ...TAP, durationMs: 2_000, distancePx: 2 * MOVE_GESTURE_PX - 1 }, 'hand')).toBe('long-press');
  });
});

describe('avatar region and gesture mapping', () => {
  it.each([
    ['head', 'tap', 'headpat'],
    ['head', 'long-press', 'headpat'],
    ['head', 'drag', 'petting'],
    ['cheek', 'tap', 'poke'],
    ['cheek', 'double-tap', 'kiss'],
    ['cheek', 'drag', 'petting'],
    ['ear', 'drag', 'petting'],
    ['ear', 'long-press', 'petting'],
    ['tail', 'drag', 'petting'],
    ['tail', 'long-press', 'petting'],
    ['hand', 'long-press', 'hold'],
    ['body', 'long-press', 'hug'],
    ['ear', 'tap', 'poke'],
    ['ear', 'double-tap', 'kiss'],
    ['nose', 'tap', 'poke'],
    ['cheek', 'long-press', 'hold'],
    ['belly', 'long-press', 'hold'],
    ['hand', 'tap', 'poke'],
    ['body', 'tap', 'glance'],
  ] as const)('maps %s %s to %s', (region, gesture, answer) => {
    expect(mapAvatarInteraction(region, gesture)).toBe(answer);
  });

  it.each([
    ['tail', 'double-tap'],
    ['body', 'drag'],
  ] as const)('leaves unsupported %s %s combinations inert', (region, gesture) => {
    expect(mapAvatarInteraction(region, gesture)).toBeNull();
  });

  it('kisses wherever she can be kissed, and leaves the rest to the hand', () => {
    for (const gesture of ['tap', 'long-press', 'drag'] as const) {
      for (const region of COMPANION_TOUCH_KIND_REGIONS.kiss) expect(mapAvatarInteraction(region, gesture, true)).toBe('kiss');
      for (const region of ['body', 'belly', 'back', 'foot', 'chest', 'butt'] as const) expect(mapAvatarInteraction(region, gesture, true)).toBe(mapAvatarInteraction(region, gesture));
    }
  });

  it('only ever means what the gateway accepts', () => {
    for (const kissing of [false, true]) for (const region of COMPANION_TOUCH_REGIONS) for (const gesture of ['tap', 'double-tap', 'long-press', 'drag'] as const) {
      const answer = mapAvatarInteraction(region, gesture, kissing);
      if (isCompanionTouchKind(answer)) expect(COMPANION_TOUCH_KIND_REGIONS[answer]).toContain(placeOf(answer, region));
    }
  });
});
