import { describe, expect, it } from 'vitest';
import { combineAbortSignal, settledOrAborted } from './abort-signal.js';

describe('combineAbortSignal', () => {
  it('returns the available signal without wrapping it', () => {
    const controller = new AbortController();

    expect(combineAbortSignal(controller.signal)).toBe(controller.signal);
    expect(combineAbortSignal(undefined, controller.signal)).toBe(controller.signal);
    expect(combineAbortSignal()).toBeUndefined();
  });

  it('aborts when either constituent signal aborts', () => {
    const primary = new AbortController();
    const secondary = new AbortController();
    const combined = combineAbortSignal(primary.signal, secondary.signal);

    expect(combined?.aborted).toBe(false);
    secondary.abort();
    expect(combined?.aborted).toBe(true);
  });
});

describe('settledOrAborted', () => {
  const never = new Promise<void>(() => undefined);

  it('waits for what is to come, with or without a signal', async () => {
    await settledOrAborted(Promise.resolve(), undefined);
    await settledOrAborted(Promise.resolve(), new AbortController().signal);
    await expect(settledOrAborted(Promise.reject(new Error('broken')), undefined)).rejects.toThrow('broken');
  });

  it('waits no longer than until the signal, also where that was before', async () => {
    const controller = new AbortController();
    const waiting = settledOrAborted(never, controller.signal);
    controller.abort();
    await waiting;
    await settledOrAborted(never, controller.signal);
  });
});
