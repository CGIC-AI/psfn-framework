import { afterEach, expect, it, vi } from 'vitest';
import { openSpeaker, speakerOn } from './speaker.js';

/* What comes out of it is checked in a real browser: packages/embodiment/peer/browser.mjs. */

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function heard(output: AudioTimestamp, latency: Partial<AudioContext> = {}): number {
  vi.spyOn(performance, 'now').mockReturnValue(5020);
  return speakerOn({ currentTime: 3, getOutputTimestamp: () => output, ...latency } as AudioContext).heard;
}

it('follows the clock of the device between two of its reports', () => {
  expect(heard({ contextTime: 2.9, performanceTime: 5000 })).toBeCloseTo(2.92);
  expect(heard({ contextTime: 2.99, performanceTime: 5000 })).toBe(3);
});

it('estimates where the device cannot tell', () => {
  expect(heard({ contextTime: 0, performanceTime: 0 }, { outputLatency: 0.04, baseLatency: 0.01 })).toBeCloseTo(2.96);
  expect(heard({ contextTime: 0, performanceTime: 5000 }, { baseLatency: 0.01 })).toBeCloseTo(2.99);
  expect(heard({})).toBe(3);
});

it('does not open while the browser refuses to play', async () => {
  vi.useFakeTimers();
  const close = vi.fn(() => Promise.resolve());
  vi.stubGlobal('AudioContext', class { state = 'suspended'; resume = () => new Promise(() => undefined); close = close; });
  const opening = expect(openSpeaker()).rejects.toThrow('does not play');
  await vi.advanceTimersByTimeAsync(2000);
  await opening;
  expect(close).toHaveBeenCalledOnce();
});
