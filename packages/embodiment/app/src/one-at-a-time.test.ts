import { expect, it } from 'vitest';
import { OneAtATime, unlessAborted } from './one-at-a-time.js';

it('begins the next thing only when the one before has let go', async () => {
  const turns = new OneAtATime();
  const seen: string[] = [];
  const first = turns.run(async (signal) => {
    try { await unlessAborted(signal, new Promise(() => undefined)); } finally {
      await Promise.resolve();
      seen.push('let go');
    }
  });
  const second = turns.run(async (signal) => { seen.push(signal.aborted ? 'ended' : 'begun'); });
  await expect(first).rejects.toThrow();
  await second;
  expect(seen).toEqual(['let go', 'begun']);
});

it('goes on after something that has failed', async () => {
  const turns = new OneAtATime();
  await expect(turns.run(() => Promise.reject(new Error('No.')))).rejects.toThrow('No.');
  await expect(turns.run(async () => undefined)).resolves.toBeUndefined();
});

it('gives what has come in time, and nothing that is late', async () => {
  const ending = new AbortController();
  await expect(unlessAborted(ending.signal, Promise.resolve(1))).resolves.toBe(1);
  ending.abort();
  await expect(unlessAborted(ending.signal, Promise.resolve(1))).rejects.toThrow();
});
