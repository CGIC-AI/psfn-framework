import { describe, expect, it, vi } from 'vitest';
import type { PcmAudioStreamPort } from '../api/pcm-audio.js';
import {
  BrowserMicrophoneCapture,
  describeMicrophoneFailure,
  openBrowserMicrophone,
  ScreenWakeLockController,
  type BrowserMicrophoneEnvironment,
  type BrowserMicrophoneOpener,
} from './browser-microphone.js';
import { COMPANION_PCM_CHUNK_BYTES } from './pcm16-downsampler.js';

function captureFixture() {
  let callbacks: Parameters<BrowserMicrophoneOpener>[0] | undefined;
  const opened = { activate: vi.fn(), close: vi.fn(async () => undefined) };
  const openMicrophone: BrowserMicrophoneOpener = vi.fn(async (next) => {
    callbacks = next;
    return opened;
  });
  const relay: PcmAudioStreamPort = {
    start: vi.fn(async () => ({ id: 'first', taken: 0 })),
    write: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
  };
  const failures: Error[] = [];
  const capture = new BrowserMicrophoneCapture(relay, {
    openMicrophone,
    onFailure: error => failures.push(error),
  });
  return { capture, relay, openMicrophone, opened, failures, get callbacks() { return callbacks; } };
}

describe('BrowserMicrophoneCapture', () => {
  it('opens only from an explicit start call and activates after gateway readiness', async () => {
    const fixture = captureFixture();
    expect(fixture.openMicrophone).not.toHaveBeenCalled();

    await fixture.capture.startFromUserGesture();

    expect(fixture.openMicrophone).toHaveBeenCalledTimes(1);
    expect(fixture.relay.start).toHaveBeenCalledTimes(1);
    expect(fixture.opened.activate).toHaveBeenCalledTimes(1);
    expect(fixture.capture.isActive()).toBe(true);
  });

  it('closes a late microphone grant without starting the relay after the wearer leaves', async () => {
    const fixture = captureFixture();
    const opening = fixture.capture.startFromUserGesture();
    await fixture.capture.stop();
    await opening;
    expect(fixture.opened.close).toHaveBeenCalledOnce();
    expect(fixture.relay.start).not.toHaveBeenCalled();
    expect(fixture.opened.activate).not.toHaveBeenCalled();
  });

  it('forwards bounded PCM sequentially through the authoritative relay', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();
    const first = new Uint8Array(COMPANION_PCM_CHUNK_BYTES).fill(1);
    const second = new Uint8Array(COMPANION_PCM_CHUNK_BYTES).fill(2);

    fixture.callbacks?.pcm(first);
    fixture.callbacks?.pcm(second);
    await vi.waitFor(() => expect(fixture.relay.write).toHaveBeenCalledTimes(2));

    expect(fixture.relay.write).toHaveBeenNthCalledWith(1, first);
    expect(fixture.relay.write).toHaveBeenNthCalledWith(2, second);
  });

  it.each([120, 500])('keeps up with speech when an answer takes %i ms', async (roundTripMs) => {
    vi.useFakeTimers();
    try {
      const fixture = captureFixture();
      vi.mocked(fixture.relay.write).mockImplementation(() => new Promise(resolve => { setTimeout(resolve, roundTripMs); }));
      await fixture.capture.startFromUserGesture();

      for (let index = 0; index < 200; index += 1) {
        fixture.callbacks?.pcm(new Uint8Array(COMPANION_PCM_CHUNK_BYTES).fill(index));
        await vi.advanceTimersByTimeAsync(20);
      }

      expect(fixture.failures).toEqual([]);
      expect(vi.mocked(fixture.relay.write).mock.calls.map(([pcm]) => pcm[0])).toEqual(Array.from({ length: 200 }, (_, index) => index));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what was said while the page was busy', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();

    for (let index = 0; index < 50; index += 1) fixture.callbacks?.pcm(new Uint8Array(COMPANION_PCM_CHUNK_BYTES).fill(index));
    await vi.waitFor(() => expect(fixture.relay.write).toHaveBeenCalledTimes(50));

    expect(fixture.failures).toEqual([]);
  });

  it('fails loudly to text and closes the gateway stream on permission loss', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();

    fixture.callbacks?.failed(new Error('Microphone permission was lost'));
    await vi.waitFor(() => expect(fixture.relay.stop).toHaveBeenCalledTimes(1));

    expect(fixture.failures).toHaveLength(1);
    expect(describeMicrophoneFailure(fixture.failures[0])).toBe('Enable microphone permission in Settings.');
    expect(fixture.opened.close).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed worklet chunks instead of forwarding them', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();

    fixture.callbacks?.pcm(Uint8Array.of(0, 1));
    await vi.waitFor(() => expect(fixture.failures).toHaveLength(1));

    expect(fixture.relay.write).not.toHaveBeenCalled();
  });

  it('fails closed when acknowledged gateway delivery cannot keep up with capture', async () => {
    const fixture = captureFixture();
    const answers: (() => void)[] = [];
    vi.mocked(fixture.relay.write).mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
    await fixture.capture.startFromUserGesture();

    let taken = 0;
    while (fixture.failures.length === 0 && taken < 1000) {
      fixture.callbacks?.pcm(new Uint8Array(COMPANION_PCM_CHUNK_BYTES));
      taken += 1;
    }
    // Fifteen seconds may wait, and no more than the gateway accepts are on their way.
    expect(taken).toBeGreaterThan(700);
    expect(taken).toBeLessThan(800);
    expect(fixture.failures[0]?.message).toMatch(/backlog/u);
    expect(answers.length).toBeLessThan(32);

    // The gateway answers every chunk it got before it says that the stream has stopped.
    expect(fixture.relay.stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(fixture.opened.close).toHaveBeenCalled());
  });

  const chunk = (value: number) => new Uint8Array(COMPANION_PCM_CHUNK_BYTES).fill(value);
  const sent = (relay: PcmAudioStreamPort) => vi.mocked(relay.write).mock.calls.map(([pcm]) => pcm[0]);

  /** The next connection: so much of the last stream is in messages already. */
  const goesOn = (relay: PcmAudioStreamPort, taken?: number) => {
    vi.mocked(relay.start).mockResolvedValueOnce({ id: 'next', ...(taken === undefined ? {} : { taken }) });
  };
  const numbers = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => (from + index) % 256);

  it('goes on after a lost connection with what was not understood yet and what came meanwhile, in order', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();
    fixture.callbacks?.pcm(chunk(1));
    fixture.callbacks?.pcm(chunk(2));
    let lose!: (error: Error) => void;
    vi.mocked(fixture.relay.write).mockImplementationOnce(() => new Promise((_, reject) => { lose = reject; }));
    fixture.callbacks?.pcm(chunk(3));

    expect(fixture.capture.hold()).toBe(true);
    // Lost once more while it waits.
    expect(fixture.capture.hold()).toBe(true);
    lose(new Error('closed'));
    // Four seconds without a connection.
    for (let index = 4; index < 204; index += 1) fixture.callbacks?.pcm(chunk(index));
    expect(sent(fixture.relay)).toEqual([1, 2, 3]);

    goesOn(fixture.relay, 1);
    await expect(fixture.capture.resume()).resolves.toBe(true);
    expect(vi.mocked(fixture.relay.start).mock.calls).toEqual([[], ['first']]);
    fixture.callbacks?.pcm(chunk(204));
    await vi.waitFor(() => expect(sent(fixture.relay).slice(3)).toEqual(numbers(2, 205)));
    expect(fixture.openMicrophone).toHaveBeenCalledTimes(1);
    expect(fixture.failures).toEqual([]);
  });

  it('keeps no more than the last twelve seconds, and leaves room for whoever goes on talking', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();
    for (let index = 0; index < 1_000; index += 1) {
      fixture.callbacks?.pcm(chunk(index));
      if (index % 20 === 0) await new Promise(resolve => { setImmediate(resolve); });
    }
    await vi.waitFor(() => expect(sent(fixture.relay)).toHaveLength(1_000));
    fixture.capture.hold();
    for (let index = 1_000; index < 1_100; index += 1) fixture.callbacks?.pcm(chunk(index));
    const answers: (() => void)[] = [];
    vi.mocked(fixture.relay.write).mockClear();
    vi.mocked(fixture.relay.write).mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
    await fixture.capture.resume();
    // The new stream has answered nothing for two seconds.
    for (let index = 1_100; index < 1_200; index += 1) fixture.callbacks?.pcm(chunk(index));
    expect(fixture.failures).toEqual([]);
    while (answers.length > 0) {
      answers.shift()!();
      await new Promise(resolve => { setImmediate(resolve); });
    }
    expect(sent(fixture.relay)).toEqual(numbers(500, 1_200));
  });

  it.each([
    ['a gateway that cannot tell what was understood', undefined],
    ['one that has understood all of it', 3],
  ])('sends nothing again to %s, only what it has not sent yet', async (_, taken) => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();
    for (const value of [1, 2, 3]) fixture.callbacks?.pcm(chunk(value));
    fixture.capture.hold();
    fixture.callbacks?.pcm(chunk(4));
    goesOn(fixture.relay, taken);
    await fixture.capture.resume();
    expect(sent(fixture.relay)).toEqual([1, 2, 3, 4]);
  });

  it('counts what is taken from the beginning of the stream, also where it no longer has all of it', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();
    for (let index = 0; index < 700; index += 1) {
      fixture.callbacks?.pcm(chunk(index));
      if (index % 20 === 0) await new Promise(resolve => { setImmediate(resolve); });
    }
    await vi.waitFor(() => expect(sent(fixture.relay)).toHaveLength(700));
    fixture.capture.hold();
    for (let index = 700; index < 750; index += 1) fixture.callbacks?.pcm(chunk(index));
    goesOn(fixture.relay, 650);
    await fixture.capture.resume();
    await vi.waitFor(() => expect(sent(fixture.relay).slice(700)).toEqual(numbers(650, 750)));
  });

  it('sends the rest of what it says again on the connection after, where that one was lost as well', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();
    for (let index = 0; index < 60; index += 1) {
      fixture.callbacks?.pcm(chunk(index));
      if (index % 20 === 0) await new Promise(resolve => { setImmediate(resolve); });
    }
    await vi.waitFor(() => expect(sent(fixture.relay)).toHaveLength(60));
    fixture.capture.hold();
    vi.mocked(fixture.relay.write).mockClear();
    vi.mocked(fixture.relay.write).mockImplementation(() => new Promise(() => undefined));
    goesOn(fixture.relay, 10);
    await fixture.capture.resume();
    // As many as may be on their way.
    expect(sent(fixture.relay)).toEqual(numbers(10, 38));
    fixture.capture.hold();
    vi.mocked(fixture.relay.write).mockClear();
    vi.mocked(fixture.relay.write).mockResolvedValue(undefined);
    goesOn(fixture.relay, 5);
    await fixture.capture.resume();
    await vi.waitFor(() => expect(sent(fixture.relay)).toEqual(numbers(38, 60)));
    expect(vi.mocked(fixture.relay.start).mock.calls).toEqual([[], ['first'], ['next']]);
  });

  it('says nothing a third time: what ended two connections may have been the reason', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();
    fixture.callbacks?.pcm(chunk(1));
    fixture.capture.hold();
    await fixture.capture.resume();
    fixture.callbacks?.pcm(chunk(2));
    fixture.capture.hold();
    await fixture.capture.resume();
    expect(sent(fixture.relay)).toEqual([1, 1, 2, 2]);
  });

  it('forgets everything it has heard when it is switched off, also while it waits', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();
    fixture.callbacks?.pcm(chunk(1));
    fixture.capture.hold();
    fixture.callbacks?.pcm(chunk(2));
    await fixture.capture.stop();
    await fixture.capture.startFromUserGesture();
    fixture.capture.hold();
    await fixture.capture.resume();
    expect(sent(fixture.relay)).toEqual([1]);
  });

  it('waits on when the next connection is lost as well, and gives up when that one refuses', async () => {
    const fixture = captureFixture();
    await expect(fixture.capture.resume()).resolves.toBe(false);
    await fixture.capture.startFromUserGesture();
    fixture.capture.hold();
    vi.mocked(fixture.relay.start).mockImplementationOnce(async () => {
      fixture.capture.hold();
      throw new Error('closed');
    });
    await expect(fixture.capture.resume()).resolves.toBe(false);

    vi.mocked(fixture.relay.start).mockRejectedValueOnce(new Error('not authorized'));
    await expect(fixture.capture.resume()).rejects.toThrow('not authorized');
  });

  it('is not switched on by a connection that comes after it was switched off', async () => {
    const fixture = captureFixture();
    await fixture.capture.startFromUserGesture();
    fixture.capture.hold();
    let ready!: () => void;
    vi.mocked(fixture.relay.start).mockImplementationOnce(() => new Promise(resolve => { ready = () => { resolve({ id: 'next' }); }; }));
    const resuming = fixture.capture.resume();
    await fixture.capture.stop();
    expect(fixture.opened.close).toHaveBeenCalledTimes(1);
    ready();
    await expect(resuming).resolves.toBe(false);
    expect(fixture.relay.stop).toHaveBeenCalledTimes(1);
    expect(fixture.capture.isActive()).toBe(false);
  });
});

describe('openBrowserMicrophone', () => {
  it('unlocks audio and requests a mono microphone before activating the worklet graph', async () => {
    const trackListeners = new Set<() => void>();
    const track = {
      addEventListener: vi.fn((_type: 'ended', listener: () => void) => trackListeners.add(listener)),
      removeEventListener: vi.fn((_type: 'ended', listener: () => void) => trackListeners.delete(listener)),
      stop: vi.fn(),
    };
    const source = { connect: vi.fn(), disconnect: vi.fn() };
    const port: Pick<MessagePort, 'onmessage' | 'onmessageerror'> = {
      onmessage: null,
      onmessageerror: null,
    };
    const worklet = { connect: vi.fn(), disconnect: vi.fn(), port, onprocessorerror: null };
    const context = {
      audioWorklet: { addModule: vi.fn(async () => undefined) },
      sampleRate: 48_000,
      destination: { connect: vi.fn(), disconnect: vi.fn() },
      createMediaStreamSource: vi.fn(() => source),
      resume: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [track] }));
    const environment: BrowserMicrophoneEnvironment = {
      createAudioContext: () => context,
      createWorkletNode: () => worklet,
      getUserMedia,
      readPermission: async () => null,
    };
    const pcm = vi.fn();
    const failed = vi.fn();

    const microphone = await openBrowserMicrophone({ pcm, failed }, environment);

    expect(context.resume).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: { ideal: 1 },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    expect(source.connect).not.toHaveBeenCalled();
    microphone.activate();
    expect(source.connect).toHaveBeenCalledWith(worklet);
    expect(worklet.connect).toHaveBeenCalledWith(context.destination);

    const bytes = new Uint8Array(COMPANION_PCM_CHUNK_BYTES).fill(7);
    port.onmessage?.call(
      port as MessagePort,
      { data: { type: 'pcm', pcm: bytes.buffer } } as MessageEvent,
    );
    expect(pcm).toHaveBeenCalledWith(bytes);
    for (const listener of trackListeners) listener();
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/access was lost/u) }));

    await microphone.close();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);
  });
});

describe('ScreenWakeLockController', () => {
  it('holds one screen lock for hands-free capture and releases it on exit', async () => {
    const release = vi.fn(async () => undefined);
    const request = vi.fn(async () => ({ release }));
    const wakeLock = new ScreenWakeLockController(request);

    await wakeLock.acquire();
    await wakeLock.acquire();
    await wakeLock.release();

    expect(request).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
