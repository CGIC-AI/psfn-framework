import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  createInitialHubStreamState,
  reduceHubStreamState,
  type HubStreamState,
} from '../lib/stream/hub-stream.js';
import { useVoicePlayback } from './use-voice-playback.js';

const AT = '2026-08-30T00:00:00.000Z';

class FakeBufferSource {
  buffer: unknown = null;
  onended: (() => void) | null = null;
  readonly stop = vi.fn(() => this.onended?.());
  connect(): void {}
  start(): void {}
}

const sources: FakeBufferSource[] = [];

class FakeAudioContext {
  readonly destination = { connect: () => undefined };
  readonly resume = vi.fn(async () => undefined);
  readonly close = vi.fn(async () => undefined);

  async decodeAudioData(): Promise<{
    sampleRate: number;
    length: number;
    getChannelData(channel: number): Float32Array;
    copyToChannel(source: Float32Array, channel: number): void;
  }> {
    const samples = new Float32Array(9_600).fill(0.8);
    return {
      sampleRate: 48_000,
      length: samples.length,
      getChannelData: () => samples,
      copyToChannel: () => undefined,
    };
  }

  createBuffer(_channels: number, length: number, sampleRate: number) {
    const samples = new Float32Array(length);
    return {
      sampleRate,
      length,
      getChannelData: () => samples,
      copyToChannel: (source: Float32Array) => samples.set(source),
    };
  }

  createBufferSource(): FakeBufferSource {
    const source = new FakeBufferSource();
    sources.push(source);
    return source;
  }
}

function stateWithQueuedAudio(): HubStreamState {
  let state = reduceHubStreamState(createInitialHubStreamState(AT), {
    type: 'client.session',
    at: AT,
    session: { capabilities: { output: ['streamed_audio'] } },
  });
  for (const message of [
    { type: 'text', data: 'audio-init' },
    { type: 'audio', data: 'AQID' },
    { type: 'text', data: 'audio-end' },
  ] as const) {
    state = reduceHubStreamState(state, {
      type: 'hub.inbound',
      at: AT,
      event: { message },
    });
  }
  return state;
}

afterEach(() => {
  vi.unstubAllGlobals();
  sources.length = 0;
});

describe('what a mouth can listen to', () => {
  it('hears the voice on its way to the speakers, with an audio device that outlives the connection', async () => {
    const analyser = { connect: vi.fn() };
    const connected = vi.spyOn(FakeBufferSource.prototype, 'connect');
    vi.stubGlobal('AudioContext', class extends FakeAudioContext { createAnalyser() { return analyser; } });
    const store = { consumeVoiceUtterance: vi.fn() };
    const initial = stateWithQueuedAudio();
    const { result, rerender } = renderHook(({ state }) => useVoicePlayback(state.voicePlayback, store as never), { initialProps: { state: initial } });
    await waitFor(() => expect(result.current.active).toBe(true));
    expect(result.current.analyser).toBe(analyser);
    expect(connected).toHaveBeenCalledWith(analyser);
    expect(analyser.connect).toHaveBeenCalledOnce();
    const playing = sources[0]!;
    rerender({ state: createInitialHubStreamState(AT) });
    // A phone gives another device only for another touch.
    expect(playing.stop).toHaveBeenCalledOnce();
    expect(result.current).toMatchObject({ analyser, active: false });
  });
});

describe('useVoicePlayback interruption bridge', () => {
  it('counts her as speaking until the last sentence is over, also while the next one is on its way', async () => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    const store = { consumeVoiceUtterance: vi.fn() };
    const initial = stateWithQueuedAudio();
    const next = (state: HubStreamState, data: string) => reduceHubStreamState(state, {
      type: 'hub.inbound', at: AT, event: { message: { type: 'text', data } },
    });
    const { result, rerender } = renderHook(({ state }) => useVoicePlayback(state.voicePlayback, store as never), { initialProps: { state: initial } });
    await waitFor(() => expect(sources).toHaveLength(1));
    expect(result.current).toMatchObject({ active: true, playing: true });
    const between = next({ ...initial, voicePlayback: { ...initial.voicePlayback, queue: [] } }, 'audio-init');
    rerender({ state: between });
    act(() => sources[0]!.onended?.());
    await act(async () => undefined);
    expect(result.current).toMatchObject({ active: true, playing: false });
    rerender({ state: next(between, 'audio-end') });
    expect(result.current.active).toBe(false);
  });

  it('opens the audio device inside a touch, once', () => {
    const opened: FakeAudioContext[] = [];
    vi.stubGlobal('AudioContext', class extends FakeAudioContext { constructor() { super(); opened.push(this); } });
    const { result, unmount } = renderHook(() => useVoicePlayback(createInitialHubStreamState(AT).voicePlayback, null));
    expect(opened).toHaveLength(0);
    act(() => { result.current.prepare(); result.current.prepare(); });
    expect(opened).toHaveLength(1);
    expect(opened[0]!.resume).toHaveBeenCalledTimes(2);
    unmount();
    expect(opened[0]!.close).toHaveBeenCalledOnce();
  });

  it('knows that nobody can hear her without an audio device, and tries again with the next touch', () => {
    const playback = () => renderHook(() => useVoicePlayback(createInitialHubStreamState(AT).voicePlayback, null)).result;
    vi.stubGlobal('AudioContext', undefined);
    expect(playback().current.audible).toBe(false);

    let broken = true;
    vi.stubGlobal('AudioContext', class extends FakeAudioContext { constructor() { super(); if (broken) throw new Error('no device'); } });
    const page = playback();
    const touch = () => { act(() => { expect(page.current.prepare()).toBe(!broken); }); };
    expect(page.current.audible).toBe(true);
    touch();
    expect(page.current.audible).toBe(false);
    broken = false;
    touch();
    expect(page.current.audible).toBe(true);
  });

  it('opens the audio device with any touch while replies are read aloud, and with none otherwise', () => {
    const opened: FakeAudioContext[] = [];
    vi.stubGlobal('AudioContext', class extends FakeAudioContext { constructor() { super(); opened.push(this); } });
    const { voicePlayback } = createInitialHubStreamState(AT);
    const { rerender } = renderHook(({ aloud }) => useVoicePlayback(voicePlayback, null, aloud), { initialProps: { aloud: false } });
    const touch = () => { act(() => { document.body.dispatchEvent(new Event('touchend', { bubbles: true })); }); };
    touch();
    expect(opened).toHaveLength(0);
    rerender({ aloud: true });
    expect(opened).toHaveLength(0);
    // Her body on the page keeps its touches to itself.
    document.body.addEventListener('touchend', event => { event.stopPropagation(); }, { once: true });
    touch();
    expect(opened).toHaveLength(1);
    rerender({ aloud: false });
    touch();
    expect(opened[0]!.resume).toHaveBeenCalledOnce();
  });

  it.each([
    ['assistant.interrupted', (state: HubStreamState) => reduceHubStreamState(state, {
      type: 'hub.inbound' as const,
      at: AT,
      event: { message: { type: 'assistant.interrupted' as const, sessionId: 'browser-session-1' } },
    })],
    ['pause-audio', (state: HubStreamState) => reduceHubStreamState(state, {
      type: 'hub.inbound' as const,
      at: AT,
      event: { message: { type: 'action' as const, data: 'pause-audio' as const } },
    })],
    ['authority loss', (state: HubStreamState) => reduceHubStreamState(state, {
      type: 'client.state' as const,
      at: AT,
      event: { previous: 'ready' as const, current: 'closed' as const },
    })],
  ])('stops in-flight playback and closes the mouth on %s', async (_label, interrupt) => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    const store = { consumeVoiceUtterance: vi.fn() };
    const initial = stateWithQueuedAudio();
    const { result, rerender, unmount } = renderHook(
      ({ state }) => useVoicePlayback(state.voicePlayback, store as never),
      { initialProps: { state: initial } },
    );

    await waitFor(() => expect(sources).toHaveLength(1));
    await waitFor(() => expect(result.current.active).toBe(true));
    await waitFor(() => expect(result.current.mouthOpen).toBe(true));
    const playing = sources[0]!;

    rerender({ state: interrupt(initial) });

    await waitFor(() => expect(playing.stop).toHaveBeenCalled());
    await waitFor(() => expect(result.current).toMatchObject({ active: false, mouthOpen: false }));
    unmount();
  });
});
