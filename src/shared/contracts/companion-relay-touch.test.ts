import { describe, expect, it } from 'vitest';
import {
  TOUCH_REGIONS as HUB_TOUCH_REGIONS,
  TOUCH_STIMULUS_KINDS as HUB_TOUCH_STIMULUS_KINDS,
} from '../../../apps/satellite-hub/src/ts/shared/protocol.js';
import {
  COMPANION_TOUCH_KIND_REGIONS,
  COMPANION_TOUCH_REGIONS,
  COMPANION_TOUCH_STIMULUS_KINDS,
  describeCompanionTouch,
  type CompanionTouch,
} from './companion-relay.js';

describe('describing a touch', () => {
  it.each<[CompanionTouch['kind'], CompanionTouch['region'], number, number, string]>([
    ['headpat', 'head', 1, 0, 'Your Partner gives you a gentle headpat.'],
    ['headpat', 'head', 1, 5_100, 'Your Partner rests a hand on your head for about five seconds.'],
    ['headpat', 'head', 3, 2_400, 'Your Partner gives you three gentle headpats.'],
    ['petting', 'head', 1, 900, 'Your Partner gently strokes your head.'],
    ['petting', 'head', 1, 8_000, 'Your Partner strokes your head for about eight seconds.'],
    ['petting', 'ear', 2, 1_000, 'Your Partner strokes your ear twice.'],
    ['petting', 'tail', 4, 24_000, 'Your Partner strokes your tail four times over about twenty seconds.'],
    ['petting', 'cheek', 1, 36_000, 'Your Partner strokes your cheek for about forty seconds.'],
    ['petting', 'cheek', 1, 57_000, 'Your Partner strokes your cheek for about a minute.'],
    ['petting', 'cheek', 1, 60_000, 'Your Partner strokes your cheek for a minute or more.'],
    ['hug', 'body', 1, 600, 'Your Partner gives you a gentle hug.'],
    ['hug', 'body', 1, 4_000, 'Your Partner hugs you for about four seconds.'],
    ['kiss', 'cheek', 1, 60, 'Your Partner gives you a gentle kiss on the cheek.'],
    ['kiss', 'cheek', 3, 900, 'Your Partner kisses your cheek three times.'],
    ['hold', 'hand', 1, 700, 'Your Partner holds your hand for a moment.'],
    ['hold', 'hand', 1, 12_000, 'Your Partner holds your hand for about twelve seconds.'],
    ['poke', 'cheek', 1, 40, 'Your Partner playfully pokes your cheek.'],
    ['poke', 'cheek', 20, 9_000, 'Your Partner playfully pokes your cheek twenty times.'],
  ])('%s on the %s, %i times in %i ms', (kind, region, count, durationMs, words) => {
    expect(describeCompanionTouch({ kind, region, count, durationMs })).toBe(words);
  });

  it('has a whole sentence for every touch that can come, and never a number of milliseconds', () => {
    for (const kind of COMPANION_TOUCH_STIMULUS_KINDS) for (const region of COMPANION_TOUCH_KIND_REGIONS[kind]) {
      for (const count of [1, 2, 7, 20]) for (let durationMs = 0; durationMs <= 60_000; durationMs += 500) {
        expect(describeCompanionTouch({ kind, region, count, durationMs })).toMatch(/^Your Partner [a-z ]+\.$/u);
      }
    }
  });
});

it('the Satellite Hub, which cannot import this file, knows the same kinds and regions', () => {
  expect([...HUB_TOUCH_STIMULUS_KINDS]).toEqual([...COMPANION_TOUCH_STIMULUS_KINDS]);
  expect([...HUB_TOUCH_REGIONS]).toEqual([...COMPANION_TOUCH_REGIONS]);
});
