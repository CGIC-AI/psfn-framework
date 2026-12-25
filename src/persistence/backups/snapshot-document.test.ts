import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSnapshotDocument } from './snapshot-document.js';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Always the same numbers, so that a failure comes back. */
function randomNumbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

const NASTY_TEXT = [
  '"', '\\', '\\"', '\\\\', '{', '}', '[', ']', ',', ':', '\n', '\u2028', '\u0000',
  '\u00e4', '\u4f60', '\u{1f431}', '\n      },\n      {', '[0]', '__proto__', '',
];

function nastyDocument(random: (below: number) => number): unknown {
  const some = <T>(below: number, make: () => T): T[] => Array.from({ length: random(below) }, make);
  const text = (): string => some(5, () => NASTY_TEXT[random(NASTY_TEXT.length)]).join('');
  const scalar = (): unknown => [text(), random(1_000) / 7 - 50, null, true, 1e21][random(5)];
  const value = (depth: number): unknown => {
    const kind = depth > 6 ? 0 : random(3);
    if (kind === 0) return scalar();
    return kind === 1
      ? some(4, () => value(depth + 1))
      : Object.fromEntries(some(4, () => [text(), value(depth + 1)]));
  };
  return {
    schemaVersion: 6,
    note: text(),
    durable: Object.fromEntries(some(6, () => [text(), some(5, () => value(4))])),
    more: value(2),
  };
}

async function* cut(text: string, length: () => number): AsyncGenerator<string> {
  for (let at = 0; at < text.length;) {
    const next = at + length();
    await Promise.resolve();
    yield text.slice(at, next);
    at = next;
  }
}

async function outcome(read: () => unknown): Promise<unknown> {
  try {
    return { value: await read() };
  } catch (error) {
    return error instanceof SyntaxError ? 'refused' : error;
  }
}

describe('parseSnapshotDocument', () => {
  it('answers what JSON.parse answers, whatever the layout and wherever it is cut', async () => {
    const random = randomNumbers(7);
    for (let round = 0; round < 500; round += 1) {
      const text = JSON.stringify(nastyDocument(random), null, [0, 2, '\t'][random(3)]);
      expect(await parseSnapshotDocument(cut(text, () => 1 + random(40))))
        .toStrictEqual(JSON.parse(text));
    }
  });

  it('refuses what JSON.parse refuses', async () => {
    const random = randomNumbers(11);
    const text = JSON.stringify({ durable: { a: [{ b: [1, { c: 'd\\"' }] }, { e: null }], f: [], g: [2] } });
    const damaged = Array.from(text, (_character, at) => [
      text.slice(0, at),
      text.slice(0, at) + text.slice(at + 1),
      ...Array.from('{}[]",:\\0', other => text.slice(0, at) + other + text.slice(at + 1)),
    ]).flat();
    damaged.push(`${text}]`, `${text}{}`, `[${text}`, '');

    let refused = 0;
    for (const candidate of damaged) {
      const expected = await outcome(() => JSON.parse(candidate));
      expect(await outcome(() => parseSnapshotDocument(cut(candidate, () => 1 + random(9)))))
        .toStrictEqual(expected);
      if (expected === 'refused') refused += 1;
    }
    expect(refused).toBeGreaterThan(damaged.length / 2);
  });

  it('never parses more than a row or the frame at once, because the process waits meanwhile', async () => {
    const rows = Array.from({ length: 2_000 }, (_, n) => ({ n, text: 'x'.repeat(200) }));
    const text = JSON.stringify({ durable: { rows } }, null, 2);
    const parse = vi.spyOn(JSON, 'parse');

    expect(await parseSnapshotDocument(cut(text, () => 65_536))).toStrictEqual({ durable: { rows } });

    const longest = Math.max(...parse.mock.calls.map(([part]) => part.length));
    expect(longest).toBeLessThan(text.length / 10);
  });
});
