import { expect, it } from 'vitest';
import { touchReaction } from './touch-reactions.js';

it('answers differently to the same touch in different places', () => {
  const faces = (['nose', 'ear', 'forehead', 'lips'] as const).map(region => JSON.stringify(touchReaction({ kind: 'kiss', region })));
  expect(new Set(faces).size).toBe(4);
  expect(touchReaction({ kind: 'petting', region: 'tail' })).toEqual(touchReaction({ kind: 'petting' }));
});

it('melts when a touch does not end, but not when she is tickled', () => {
  const short = touchReaction({ kind: 'petting', region: 'chin', durationMs: 2_000 });
  const long = touchReaction({ kind: 'petting', region: 'chin', durationMs: 9_000, again: true });
  expect(short.expression).toBe('relief');
  expect(long).toMatchObject({ expression: 'love', tail: 'curl' });
  expect(long.intensity).toBeGreaterThan(short.intensity!);
  expect([short.eyes, long.eyes]).toEqual([undefined, 'half']);
  expect(touchReaction({ kind: 'petting', region: 'foot', durationMs: 9_000 }).expression).toBe('amusement');
});

it('closes her eyes for a kiss on the lips, and blushes when she is poked where she did not expect it', () => {
  expect(touchReaction({ kind: 'kiss', region: 'lips' })).toMatchObject({ eyes: 'closed', blush: 'light' });
  expect(touchReaction({ kind: 'kiss', region: 'lips', durationMs: 9_000 }).eyes).toBe('closed');
  for (const region of ['chest', 'butt'] as const) expect(touchReaction({ kind: 'poke', region })).toMatchObject({ expression: 'surprise', blush: 'deep' });
});

it('does not begin anew what she does once while a touch goes on', () => {
  expect(touchReaction({ kind: 'kiss', region: 'ear' })).toMatchObject({ ears: 'twitch', pose: 'mood' });
  expect(touchReaction({ kind: 'kiss', region: 'ear', again: true })).toMatchObject({ ears: 'flat', pose: undefined });
});
