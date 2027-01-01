import { expect, it } from 'vitest';
import { within } from '@cgic/psfn-embodiment/worlds';
import { degreesOf, sameTurn, seenFrom, turnedPlace, turnOf } from './turns.js';

const close = (one: readonly number[], other: readonly number[]): void => { one.forEach((value, at) => { expect(value).toBeCloseTo(other[at]!, 6); }); };

it('writes degrees and reads them back as the same turn', () => {
  for (const degrees of [[10, 0, 0], [0, -170, 0], [0, 0, 45], [30, 60, -80], [-89, 12, 7], [90, 30, 0], [-90, 120, 0]] as const) {
    const q = turnOf(degrees);
    close(degreesOf(q), degrees);
    expect(sameTurn(turnOf(degreesOf(q)), q)).toBe(true);
  }
});

it('turns a quarter around y from looking along z to looking along x', () => { close(turnedPlace(turnOf([0, 90, 0]), [0, 0, 1]), [1, 0, 0]); });

it('goes from the room to her and back', () => {
  const her = { p: [1, 0, -2], q: turnOf([0, 35, 0]) } as const;
  const hand = { p: [0.4, 1.1, 0.2], q: turnOf([10, 20, 30]) } as const;
  const back = within(her, seenFrom(her, hand));
  close(back.p, hand.p);
  expect(sameTurn(back.q, hand.q)).toBe(true);
});
