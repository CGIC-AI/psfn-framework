import { describe, expect, it } from 'vitest';
import {
  COMPANION_TOUCH_KIND_REGIONS, COMPANION_TOUCH_REGIONS, isCompanionTouchKind,
} from '../../../src/shared/contracts/companion-relay.js';
import { classifyAvatarGesture, DOUBLE_TAP_MS, mapAvatarInteraction } from './avatar-interactions.js';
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
    expect(classifyAvatarGesture({ ...TAP, durationMs: 2_000, distancePx: 60 }, 'hand')).toBe('long-press');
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
    ['ear', 'tap', 'twitch'],
    ['hand', 'tap', 'glance'],
    ['body', 'tap', 'glance'],
  ] as const)('maps %s %s to %s', (region, gesture, answer) => {
    expect(mapAvatarInteraction(region, gesture)).toBe(answer);
  });

  it.each([
    ['cheek', 'long-press'],
    ['tail', 'tap'],
    ['body', 'drag'],
  ] as const)('leaves unsupported %s %s combinations inert', (region, gesture) => {
    expect(mapAvatarInteraction(region, gesture)).toBeNull();
  });

  it('only ever means what the gateway accepts', () => {
    for (const region of COMPANION_TOUCH_REGIONS) for (const gesture of ['tap', 'double-tap', 'long-press', 'drag'] as const) {
      const answer = mapAvatarInteraction(region, gesture);
      if (isCompanionTouchKind(answer)) expect(COMPANION_TOUCH_KIND_REGIONS[answer]).toContain(region);
    }
  });
});
