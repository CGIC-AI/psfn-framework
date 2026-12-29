import { afterEach, describe, expect, it, vi } from 'vitest';
import { openBrowserMicrophone } from './browser-microphone.js';
import { createPhoneClipSource, phoneVoice } from './phone-voice.js';
import { keepAudioRunning, registerWebAudio } from './web-audio-session.js';

afterEach(() => { vi.unstubAllGlobals(); });

function nativePhone() {
  const postMessage = vi.fn(async (_message: { action: string; id: string; samples?: string }) => undefined);
  vi.stubGlobal('webkit', { messageHandlers: { companionVoice: { postMessage } } });
  const frame = (detail: Record<string, unknown>) => window.dispatchEvent(new CustomEvent('psfn-voice', { detail }));
  return { postMessage, frame };
}

describe('live phone voice', () => {
  it('only sends complete 20 ms samples from the active session after the server accepts it', async () => {
    const { postMessage, frame } = nativePhone();
    const pcm = vi.fn();
    const failed = vi.fn();
    const opened = await openBrowserMicrophone({ pcm, failed });
    const { id, action } = postMessage.mock.calls[0]![0];
    expect(action).toBe('listen');
    const batch = btoa('a'.repeat(640) + 'b'.repeat(640));
    frame({ id, pcm: batch });
    opened.activate();
    frame({ id: 'another session', pcm: batch });
    expect(pcm).not.toHaveBeenCalled();
    frame({ id, pcm: batch });
    expect(pcm.mock.calls.map(([bytes]) => [bytes.length, bytes[0]])).toEqual([[640, 97], [640, 98]]);
    frame({ id, pcm: btoa('partial') });
    expect(failed).toHaveBeenCalledOnce();
    await opened.close();
    await opened.close();
    frame({ id, pcm: batch });
    frame({ id, error: true });
    expect(pcm).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenLastCalledWith({ action: 'unlisten', id });
  });

  it('cancels a pending iOS permission request without reopening a late microphone', async () => {
    const { postMessage, frame } = nativePhone();
    const abort = new AbortController();
    const pcm = vi.fn();
    let finish!: () => void;
    postMessage.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(undefined); }));
    const result = openBrowserMicrophone({ pcm, failed: vi.fn(), signal: abort.signal });
    const { id } = postMessage.mock.calls[0]![0];
    abort.abort();
    expect(postMessage).toHaveBeenLastCalledWith({ action: 'unlisten', id });
    finish();
    (await result).activate();
    frame({ id, pcm: btoa('z'.repeat(640)) });
    expect(pcm).not.toHaveBeenCalled();
  });

  it('reports a device interruption and removes the event listener on rejection', async () => {
    const { postMessage, frame } = nativePhone();
    const failed = vi.fn();
    postMessage.mockRejectedValueOnce(new Error('Permission denied'));
    await expect(openBrowserMicrophone({ pcm: vi.fn(), failed })).rejects.toThrow(/permission denied/i);
    frame({ id: postMessage.mock.calls[0]![0].id, error: true });
    expect(failed).not.toHaveBeenCalled();
    const opened = await openBrowserMicrophone({ pcm: vi.fn(), failed });
    frame({ id: postMessage.mock.calls.at(-1)![0].id, error: true });
    expect(failed).toHaveBeenCalledWith(new Error('Microphone interrupted.'));
    await opened.close();
  });

  it('sends just the float samples and waits for the native output to finish or stop', async () => {
    const { postMessage } = nativePhone();
    let finish!: () => void;
    postMessage.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(undefined); }));
    vi.stubGlobal('OfflineAudioContext', class {});
    const source = createPhoneClipSource(phoneVoice()!);
    const clip = source.play({ sampleRate: 24_000, samples: Float32Array.of(2, 0.5, -1, 2).subarray(1, 3) });
    const { id, samples } = postMessage.mock.calls[0]![0];
    expect(samples).toBe('AAAAPwAAgL8=');
    const done = vi.fn();
    void clip.finished.then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    clip.stop();
    expect(postMessage).toHaveBeenLastCalledWith({ action: 'stop', id });
    finish();
    await clip.finished;
    expect(done).toHaveBeenCalledOnce();
  });
});

describe('WebKit audio routes', () => {
  it('holds duplex across overlapping replies and restores the previous mode when idle', () => {
    const audioSession = { type: 'auto' };
    vi.stubGlobal('navigator', { audioSession });
    const input = {};
    const output = {};
    registerWebAudio(output, 'playback');
    expect(audioSession.type).toBe('playback');
    registerWebAudio(input, 'play-and-record');
    registerWebAudio(output, 'auto');
    registerWebAudio(output, 'playback');
    expect(audioSession.type).toBe('play-and-record');
    registerWebAudio(input, 'auto');
    expect(audioSession.type).toBe('playback');
    registerWebAudio(output, 'auto');
    expect(audioSession.type).toBe('auto');
  });

  it('recovers interrupted contexts and detaches all resume hooks on teardown', async () => {
    const device = Object.assign(new EventTarget(), { state: 'interrupted', resume: vi.fn(async () => undefined) });
    const unwatch = keepAudioRunning(device);
    device.dispatchEvent(new Event('statechange'));
    window.dispatchEvent(new Event('focus'));
    expect(device.resume).toHaveBeenCalledOnce();
    await new Promise(resolve => { setTimeout(resolve, 0); });
    window.dispatchEvent(new Event('pageshow'));
    expect(device.resume).toHaveBeenCalledTimes(2);
    await new Promise(resolve => { setTimeout(resolve, 0); });
    unwatch();
    document.dispatchEvent(new Event('visibilitychange'));
    device.dispatchEvent(new Event('statechange'));
    window.dispatchEvent(new Event('pointerup'));
    expect(device.resume).toHaveBeenCalledTimes(2);
  });
});
