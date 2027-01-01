import { describe, expect, it, vi } from 'vitest';
import {
  HeadpatCoalescer,
  TouchInteractionCoalescer,
} from './touch-interactions.js';

describe('headpat coalescing', () => {
  it('turns 12 rapid taps into one bounded interaction after the quiet window', () => {
    let now = 1_000;
    let nextHandle = 0;
    const callbacks = new Map<number, () => void>();
    const emit = vi.fn();
    const coalescer = new HeadpatCoalescer({
      emit,
      now: () => now,
      schedule: (callback) => {
        const handle = ++nextHandle;
        callbacks.set(handle, callback);
        return handle;
      },
      cancel: (handle) => callbacks.delete(handle as number),
    });

    for (let index = 0; index < 12; index += 1) {
      coalescer.tap();
      now += 100;
    }

    expect(emit).not.toHaveBeenCalled();
    expect(callbacks.size).toBe(1);
    callbacks.values().next().value?.();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      kind: 'headpat',
      region: 'head',
      count: 12,
      durationMs: 1_100,
    });
  });

  it('coalesces repeated avatar gestures into one typed upstream interaction', () => {
    let now = 5_000;
    let callback: (() => void) | undefined;
    const emit = vi.fn();
    const coalescer = new TouchInteractionCoalescer({
      emit,
      now: () => now,
      schedule: (scheduled) => {
        callback = scheduled;
        return 1;
      },
      cancel: () => {
        callback = undefined;
      },
    });

    coalescer.record({ kind: 'petting', region: 'head', durationMs: 180 });
    now += 220;
    coalescer.record({ kind: 'petting', region: 'head', durationMs: 260 });
    callback?.();

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      kind: 'petting',
      region: 'head',
      count: 2,
      // From the beginning of the first stroke to the end of the last.
      durationMs: 400,
    });
  });

  it('tells touches of different kinds and places together and in their order', () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn();
      const coalescer = new TouchInteractionCoalescer({ emit });
      coalescer.record({ kind: 'poke', region: 'nose', durationMs: 60 });
      vi.advanceTimersByTime(1_000);
      coalescer.record({ kind: 'kiss', region: 'ear', durationMs: 120 });
      vi.advanceTimersByTime(1_000);
      coalescer.record({ kind: 'kiss', region: 'ear', durationMs: 100 });
      expect(emit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(3_000);
      expect(emit).toHaveBeenCalledExactlyOnceWith({
        kind: 'poke', region: 'nose', count: 1, durationMs: 60,
        next: [{ kind: 'kiss', region: 'ear', count: 2, durationMs: 1_120 }],
      });
    } finally { vi.useRealTimers(); }
  });

  it('never puts more touches into a message than the gateway takes, and loses none', () => {
    const emit = vi.fn();
    let quiet: (() => void) | undefined;
    const coalescer = new TouchInteractionCoalescer({ emit, schedule: (callback) => { quiet = callback; return 1; }, cancel: () => undefined });
    for (let at = 0; at < 7; at += 1) coalescer.record({ kind: 'poke', region: at % 2 ? 'nose' : 'ear', durationMs: 50 });
    quiet?.();
    expect(emit.mock.calls.map(([touches]) => 1 + (touches.next?.length ?? 0))).toEqual([5, 2]);
  });
});
