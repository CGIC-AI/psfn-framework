import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PcmAudioNotUnderstoodError, type PcmAudioStreamPort } from '../lib/api/pcm-audio.js';
import {
  shouldInterruptForMicrophoneSpeech,
  useBrowserMicrophone,
} from './use-browser-microphone.js';

const relay: PcmAudioStreamPort = {
  start: async () => undefined,
  write: async () => undefined,
  stop: async () => undefined,
};

function captureFixture() {
  return {
    startFromUserGesture: vi.fn(async () => undefined),
    hold: vi.fn(() => true),
    resume: vi.fn(async () => true),
    stop: vi.fn(async () => undefined),
  };
}

describe('useBrowserMicrophone', () => {
  it('acquires and releases a wake lock with avatar hands-free capture', async () => {
    const capture = captureFixture();
    const wakeLock = {
      supported: () => true,
      acquire: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const { result } = renderHook(() => useBrowserMicrophone(relay, {
      supported: true,
      createCapture: () => capture,
      createWakeLock: () => wakeLock,
    }));

    await act(() => result.current.startFromUserGesture({ handsFree: true }));
    expect(result.current.state).toMatchObject({
      phase: 'active', handsFree: true, wakeLockHeld: true,
    });
    expect(wakeLock.acquire).toHaveBeenCalledTimes(1);

    await act(() => result.current.stop());
    expect(capture.stop).toHaveBeenCalledTimes(1);
    expect(wakeLock.release).toHaveBeenCalledTimes(1);
    expect(result.current.state.phase).toBe('idle');
  });

  it('surfaces permission loss as a loud text-composer fallback', async () => {
    let fail: ((error: Error) => void) | undefined;
    const capture = captureFixture();
    const { result } = renderHook(() => useBrowserMicrophone(relay, {
      supported: true,
      createCapture: onFailure => {
        fail = onFailure;
        return capture;
      },
    }));
    await act(() => result.current.startFromUserGesture());

    act(() => fail?.(new Error('Microphone permission was lost')));

    expect(result.current.state.phase).toBe('error');
    expect(result.current.state.detail).toMatch(/continue in the text composer/iu);
  });

  async function listening(capture = captureFixture()) {
    const hook = renderHook(() => useBrowserMicrophone(relay, { supported: true, createCapture: () => capture }));
    await act(() => hook.result.current.startFromUserGesture({ handsFree: true }));
    return { capture, ...hook };
  }

  it('is off at once, and says afterwards when the last words were lost', async () => {
    const { capture, result } = await listening();
    let lost!: (error: Error) => void;
    capture.stop.mockImplementation(() => new Promise((_, reject) => { lost = reject; }));

    let stopping!: Promise<void>;
    act(() => { stopping = result.current.stop(); });
    expect(result.current.state.phase).toBe('idle');

    await act(async () => { lost(new PcmAudioNotUnderstoodError()); await stopping; });
    expect(result.current.state.phase).toBe('error');
    expect(result.current.state.detail).toMatch(/could not be transcribed/u);
  });

  it('keeps quiet about lost words once the microphone is on again, and about a lost connection', async () => {
    const { capture, result } = await listening();
    let lost!: (error: Error) => void;
    capture.stop.mockImplementationOnce(() => new Promise((_, reject) => { lost = reject; }));
    let stopping!: Promise<void>;
    act(() => { stopping = result.current.stop(); });
    await act(() => result.current.startFromUserGesture());
    await act(async () => { lost(new PcmAudioNotUnderstoodError()); await stopping; });
    expect(result.current.state.phase).toBe('active');

    capture.stop.mockRejectedValueOnce(new Error('Companion gateway disconnected during audio streaming'));
    await act(() => result.current.stop());
    expect(result.current.state.phase).toBe('idle');
  });

  it('waits a minute for a lost connection, then switches off and says so', async () => {
    vi.useFakeTimers();
    try {
      const { capture, result } = await listening();
      const { detail } = result.current.state;
      act(() => { result.current.hold(); });
      expect(result.current.state).toMatchObject({ phase: 'active', handsFree: true });
      expect(result.current.state.detail).toMatch(/connection was lost/u);
      act(() => { vi.advanceTimersByTime(59_000); });
      await act(() => result.current.resume());
      expect(result.current.state).toMatchObject({ phase: 'active', handsFree: true, detail });

      act(() => { result.current.hold(); });
      act(() => { vi.advanceTimersByTime(30_000); });
      // Lost once more while it waits: that starts no new minute.
      capture.hold.mockReturnValue(false);
      capture.resume.mockResolvedValue(false);
      await act(() => result.current.resume());
      act(() => { result.current.hold(); });
      act(() => { vi.advanceTimersByTime(30_000); });
      expect(result.current.state).toMatchObject({ phase: 'error', handsFree: false });
      expect(result.current.state.detail).toMatch(/gone for a minute/u);
      expect(capture.stop).toHaveBeenCalledTimes(1);

      await act(() => result.current.resume());
      expect(result.current.state.phase).toBe('error');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays off when it was switched off while it waited, and says why it could not go on', async () => {
    const first = await listening();
    act(() => { first.result.current.hold(); });
    await act(() => first.result.current.stop());
    await act(() => first.result.current.resume());
    expect(first.capture.resume).not.toHaveBeenCalled();
    expect(first.result.current.state.phase).toBe('idle');

    const second = await listening();
    second.capture.resume.mockRejectedValue(new PcmAudioNotUnderstoodError());
    act(() => { second.result.current.hold(); });
    await act(() => second.result.current.resume());
    expect(second.result.current.state.phase).toBe('error');
    expect(second.capture.stop).toHaveBeenCalledTimes(1);
  });

  it('stays inert when AudioWorklet microphone capture is unsupported', async () => {
    const createCapture = vi.fn();
    const { result } = renderHook(() => useBrowserMicrophone(relay, {
      supported: false,
      createCapture,
    }));

    await act(() => result.current.startFromUserGesture({ handsFree: true }));

    expect(createCapture).not.toHaveBeenCalled();
    expect(result.current.state.detail).toMatch(/text composer/iu);
  });
});

describe('microphone speech interruption', () => {
  it('interrupts once when hands-free partial speech overlaps a companion reply', () => {
    expect(shouldInterruptForMicrophoneSpeech({
      captureActive: true,
      companionTalking: true,
      liveUserId: 'utterance-1',
      lastInterruptedLiveUserId: null,
    })).toBe(true);
    expect(shouldInterruptForMicrophoneSpeech({
      captureActive: true,
      companionTalking: true,
      liveUserId: 'utterance-1',
      lastInterruptedLiveUserId: 'utterance-1',
    })).toBe(false);
  });

  it('stays inert without active capture, live speech, or a companion reply', () => {
    for (const input of [
      { captureActive: false, companionTalking: true, liveUserId: 'utterance-1' },
      { captureActive: true, companionTalking: false, liveUserId: 'utterance-1' },
      { captureActive: true, companionTalking: true, liveUserId: null },
    ]) {
      expect(shouldInterruptForMicrophoneSpeech({
        ...input,
        lastInterruptedLiveUserId: null,
      })).toBe(false);
    }
  });
});
