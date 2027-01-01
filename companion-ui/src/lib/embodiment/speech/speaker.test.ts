// @vitest-environment node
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

it('goes down to silence in 15 ms and ends every sound of the line, also those that have not begun', () => {
  const ramps: string[] = [];
  const sources: { begun: number; end: number | null; over: () => void }[] = [];
  const disconnect = vi.fn();
  vi.stubGlobal('GainNode', class { connect() {} disconnect = disconnect;
    gain = { setValueAtTime(value: number, at: number) { ramps.push(`${value} at ${at}`); }, linearRampToValueAtTime(value: number, at: number) { ramps.push(`to ${value} at ${at}`); } }; });
  vi.stubGlobal('AudioBuffer', class { copyToChannel() {} });
  vi.stubGlobal('AudioBufferSourceNode', class extends EventTarget {
    private readonly own = { begun: 0, end: null as number | null, over: () => { this.dispatchEvent(new Event('ended')); } };
    constructor() { super(); sources.push(this.own); }
    connect() {}
    disconnect() {}
    start(at: number) { this.own.begun = at; }
    stop(at: number) { this.own.end = at; }
  });
  const track = speakerOn({ currentTime: 2, destination: {} } as AudioContext).open();
  for (const at of [1, 1.9, 2.5]) track.play(new Float32Array(10), at);
  sources[0]!.over();
  track.stop();
  track.stop();
  expect(ramps).toEqual(['1 at 2', 'to 0 at 2.015']);
  expect(sources.map(({ end }) => end)).toEqual([null, 2.015, 2.015]);
  expect(disconnect).not.toHaveBeenCalled();
  for (const { over } of sources.slice(1)) over();
  expect(disconnect).toHaveBeenCalledOnce();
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
