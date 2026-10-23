import { describe, expect, it, vi } from 'vitest';
import { ApiVoiceSocketOutput } from './voice-websocket-output.js';

function createHarness(overrides: Partial<{
  maxFrameBytes: number;
  maxBufferedBytes: number;
  maxPendingWrites: number;
  outputTimeoutMs: number;
}> = {}) {
  const callbacks: Array<(error?: Error) => void> = [];
  const frames: Array<{ type: 'data' | 'pong'; bytes: number }> = [];
  let terminations = 0;
  const socket = {
    bufferedAmount: 0,
    send(data: string | Uint8Array, _options: { binary: boolean }, callback: (error?: Error) => void) {
      frames.push({ type: 'data', bytes: typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength });
      callbacks.push(callback);
    },
    pong(data: Buffer, _mask: boolean, callback: (error?: Error) => void) {
      frames.push({ type: 'pong', bytes: data.byteLength });
      callbacks.push(callback);
    },
    close: vi.fn(),
    terminate() { terminations += 1; },
  };
  const failures: string[] = [];
  const output = new ApiVoiceSocketOutput(socket, {
    maxFrameBytes: 8,
    maxBufferedBytes: 16,
    maxPendingWrites: 2,
    outputTimeoutMs: 100,
    ...overrides,
  }, error => failures.push(error.message));
  return { output, socket, callbacks, frames, failures, terminations: () => terminations };
}

describe('ApiVoiceSocketOutput', () => {
  it('admits exact native byte capacity shared by application data and RFC pongs', () => {
    const harness = createHarness({ maxBufferedBytes: 12 });
    harness.output.send('1234');
    harness.socket.bufferedAmount = 6;

    harness.output.pong(Buffer.alloc(4));

    expect(harness.frames).toEqual([
      { type: 'data', bytes: 4 },
      { type: 'pong', bytes: 4 },
    ]);
    expect(harness.terminations()).toBe(0);
  });

  it('shares one byte/frame budget across application data and RFC pongs', () => {
    const harness = createHarness({ maxBufferedBytes: 11 });
    harness.output.send('1234');
    harness.socket.bufferedAmount = 6;

    harness.output.pong(Buffer.alloc(4));

    expect(harness.frames).toEqual([{ type: 'data', bytes: 4 }]);
    expect(harness.terminations()).toBe(1);
    expect(harness.failures).toEqual(['API voice output buffer exceeded']);
  });

  it('retains write admission until native callbacks settle and fences stale callbacks', () => {
    const harness = createHarness({ maxPendingWrites: 1 });
    harness.output.send('1234');
    harness.callbacks[0]?.();
    harness.output.send('5678');
    harness.output.closed();
    harness.callbacks[1]?.(new Error('private transport detail'));

    expect(harness.frames).toHaveLength(2);
    expect(harness.failures).toEqual([]);
    expect(harness.terminations()).toBe(0);
  });

  it('terminates a write whose native callback exceeds the absolute output deadline', async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness({ outputTimeoutMs: 10 });
      harness.output.send('1234');
      await vi.advanceTimersByTimeAsync(11);

      expect(harness.terminations()).toBe(1);
      expect(harness.failures).toEqual(['API voice output timed out']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not enqueue a close frame above the shared native byte budget', () => {
    const harness = createHarness({ maxBufferedBytes: 12 });
    harness.socket.bufferedAmount = 10;

    harness.output.close(1000);

    expect(harness.socket.close).not.toHaveBeenCalled();
    expect(harness.terminations()).toBe(1);
    expect(harness.failures).toEqual(['API voice output buffer exceeded']);
  });

  it('terminates a peer that does not complete the bounded close handshake', async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness({ maxFrameBytes: 32, maxBufferedBytes: 32, outputTimeoutMs: 10 });

      harness.output.close(1012, 'server shutdown');
      await vi.advanceTimersByTimeAsync(11);

      expect(harness.socket.close).toHaveBeenCalledWith(1012, 'server shutdown');
      expect(harness.terminations()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
