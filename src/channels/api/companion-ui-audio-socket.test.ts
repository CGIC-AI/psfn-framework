import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompanionUiAudioIngressCallbacks } from '../../boundary/gateway/companion-ui-audio-ingress.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { CompanionUiAudioSocketSession } from './companion-ui-audio-socket.js';
import { CompanionUiInteractions } from './companion-ui-interactions.js';

// What a whole gateway does with spoken turns is in app/gateway/companion-ui-browser-audio.test.ts.
describe('What the speech provider hears last', () => {
  const sent: unknown[] = [];
  const speech = { hold: vi.fn(), release: vi.fn(), queueTurn: vi.fn() };
  let heard: CompanionUiAudioIngressCallbacks;
  let session: CompanionUiAudioSocketSession;
  const dispatchAction = vi.fn(async (_body: Uint8Array, _signal: AbortSignal): Promise<unknown> => ({ content: '' }));

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    sent.length = 0;
    session = new CompanionUiAudioSocketSession({
      companionId: createCompanionId('11111111-1111-4111-8111-111111111111'),
      ingress: {
        start: async callbacks => {
          heard = callbacks;
          return { writePcm: async () => undefined, stop: async () => undefined, cancel: async () => undefined };
        },
      },
      maxPendingFrames: 8,
      send: value => { sent.push(value); },
      refreshAuthority: async () => undefined,
      attachment: () => undefined,
      reserveRequestId: () => undefined,
      dispatchAction,
      screenTranscript: async ({ transcript }) => transcript,
      interactions: new CompanionUiInteractions(),
      speech: fromAny(speech),
      terminateSocket: () => undefined,
    });
    await control('audio.start');
  });
  afterEach(() => { vi.useRealTimers(); });

  const control = async (type: string): Promise<void> => {
    await session.tryHandleControl(Buffer.from(JSON.stringify({ schemaVersion: 1, type, requestId: 'microphone' })));
  };
  const line = (content: string) => ({
    schemaVersion: 1, type: 'event', event: { type: 'message', data: { role: 'user', content, live: true } },
  });

  it('is a guess: it holds her for ten seconds at most, and then goes from the page', () => {
    heard.onPartial('Hm');
    vi.advanceTimersByTime(9_000);
    expect(speech.hold).toHaveBeenCalled();
    expect(speech.release).not.toHaveBeenCalled();
    // Somebody is still speaking.
    heard.onPartial('Hm, well');
    vi.advanceTimersByTime(9_000);
    expect(speech.release).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(speech.release).toHaveBeenCalledOnce();
    expect(sent.slice(1)).toEqual([line('Hm'), line('Hm, well'), line('')]);
  });

  it.each([
    ['the microphone goes off', async () => { await control('audio.stop'); }, 1],
    ['the speech provider fails', () => { heard.onProviderError(new Error('gone')); }, 0],
    ['the page is gone', () => { session.close('closed'); }, 0],
  ])('holds her no longer when %s', async (_, happens, clearedHere) => {
    heard.onPartial('Hm');
    await happens();
    expect(speech.release).toHaveBeenCalledOnce();
    // The page lets go of it by itself where the stream has failed.
    expect(sent.filter(frame => JSON.stringify(frame) === JSON.stringify(line('')))).toHaveLength(clearedHere);
    vi.advanceTimersByTime(60_000);
    expect(speech.release).toHaveBeenCalledOnce();
  });

  it('gives back after ten seconds the question she let go of for it', async () => {
    void heard.onUtterance('Will it rain?');
    heard.onPartial('Hm');
    await vi.advanceTimersByTimeAsync(9_000);
    expect(dispatchAction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dispatchAction).toHaveBeenCalledOnce();
    expect(JSON.parse(Buffer.from(dispatchAction.mock.calls[0]![0]).toString())).toMatchObject({ body: { transcript: 'Will it rain?' } });
  });

  it('does not call off the answer that goes on after the page is gone', async () => {
    dispatchAction.mockImplementationOnce(async () => await new Promise(() => undefined));
    void heard.onUtterance('Will it rain?');
    await vi.advanceTimersByTimeAsync(1_000);
    session.close('closed');
    void heard.onUtterance('And tomorrow?');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dispatchAction).toHaveBeenCalledOnce();
    expect(dispatchAction.mock.calls[0]![1].aborted).toBe(false);
  });
});
