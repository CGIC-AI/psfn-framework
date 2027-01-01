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
    ['petting', 'head', 1, 900, 'Your Partner briefly strokes your head.'],
    ['petting', 'head', 1, 5_000, 'Your Partner strokes your head for about five seconds.'],
    ['petting', 'ear', 1, 12_000, 'Your Partner takes their time stroking your ear, for about twelve seconds.'],
    ['petting', 'chin', 1, 36_000, 'Your Partner goes on and on scratching you under the chin, for about forty seconds.'],
    ['petting', 'cheek', 1, 60_000, 'Your Partner goes on and on caressing your cheek, for a minute or more.'],
    ['petting', 'ear', 2, 1_000, 'Your Partner strokes your ear twice.'],
    ['petting', 'tail', 4, 24_000, 'Your Partner goes back to stroking your tail again and again, four times over about twenty seconds.'],
    ['hug', 'body', 1, 600, 'Your Partner gives you a quick hug.'],
    ['hug', 'body', 1, 4_000, 'Your Partner hugs you for about four seconds.'],
    ['hug', 'body', 1, 10_000, 'Your Partner holds you close in a long hug, for about ten seconds.'],
    ['hug', 'body', 1, 57_000, 'Your Partner holds you close and does not let go, for about a minute.'],
    ['kiss', 'ear', 1, 60, 'Your Partner gives your ear a quick kiss.'],
    ['kiss', 'head', 1, 60, 'Your Partner gives the top of your head a quick kiss.'],
    ['kiss', 'ear', 1, 3_000, 'Your Partner kisses your ear tenderly for about three seconds.'],
    ['kiss', 'lips', 1, 9_000, 'Your Partner gives your lips a long, lingering kiss, for about nine seconds.'],
    ['kiss', 'ear', 1, 30_000, 'Your Partner does not stop kissing your ear, for about thirty seconds.'],
    ['kiss', 'cheek', 3, 900, 'Your Partner kisses your cheek three times.'],
    ['kiss', 'ear', 7, 4_000, 'Your Partner covers your ear in kisses, seven of them.'],
    ['hold', 'hand', 1, 700, 'Your Partner holds your hand for a moment.'],
    ['hold', 'hand', 1, 12_000, 'Your Partner holds your hand for a good while, about twelve seconds.'],
    ['hold', 'cheek', 1, 30_000, 'Your Partner cups your cheek in their hand and stays like that, for about thirty seconds.'],
    ['hold', 'belly', 1, 3_000, 'Your Partner rests a hand on your belly for about three seconds.'],
    ['poke', 'nose', 1, 40, 'Your Partner boops your nose.'],
    ['poke', 'shoulder', 2, 400, 'Your Partner taps you on the shoulder twice.'],
    ['poke', 'belly', 20, 9_000, 'Your Partner pokes your belly twenty times.'],
    ['poke', 'butt', 1, 60, 'Your Partner playfully pokes your butt to get your attention.'],
    ['poke', 'chest', 2, 400, 'Your Partner playfully pokes your boobs twice to get your attention.'],
  ])('%s on the %s, %i times in %i ms', (kind, region, count, durationMs, words) => {
    expect(describeCompanionTouch({ kind, region, count, durationMs })).toBe(words);
  });

  it('has a whole sentence for every touch that can come, and never a number of milliseconds', () => {
    for (const kind of COMPANION_TOUCH_STIMULUS_KINDS) for (const region of COMPANION_TOUCH_KIND_REGIONS[kind]) {
      for (const count of [1, 2, 7, 20]) for (let durationMs = 0; durationMs <= 60_000; durationMs += 500) {
        expect(describeCompanionTouch({ kind, region, count, durationMs })).toMatch(/^Your Partner [a-z]+(?:,? [a-z]+)+\.$/u);
      }
    }
  });
});

it('knows no touch of her chest and butt but a poke', () => {
  const kindsFor = (region: CompanionTouch['region']) => COMPANION_TOUCH_STIMULUS_KINDS.filter(kind => (COMPANION_TOUCH_KIND_REGIONS[kind] as readonly string[]).includes(region));
  expect([kindsFor('chest'), kindsFor('butt')]).toEqual([['poke'], ['poke']]);
});

it('tells several touches in one sentence, in their order', () => {
  expect(describeCompanionTouch({
    kind: 'poke', region: 'nose', count: 1, durationMs: 50,
    next: [{ kind: 'kiss', region: 'ear', count: 1, durationMs: 60 }, { kind: 'hug', region: 'body', count: 1, durationMs: 9_000 }],
  })).toBe('Your Partner boops your nose, then gives your ear a quick kiss, then holds you close in a long hug, for about nine seconds.');
});

it('the Satellite Hub, which cannot import this file, knows the same kinds and regions', () => {
  expect([...HUB_TOUCH_STIMULUS_KINDS]).toEqual([...COMPANION_TOUCH_STIMULUS_KINDS]);
  expect([...HUB_TOUCH_REGIONS]).toEqual([...COMPANION_TOUCH_REGIONS]);
});
