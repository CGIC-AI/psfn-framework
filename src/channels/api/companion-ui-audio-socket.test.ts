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
  const dispatchAction = vi.fn(async (
    _body: Uint8Array, _signal: AbortSignal, _onText: (text: string) => void, _mayFinish: () => Promise<void>,
  ): Promise<unknown> => ({ content: '' }));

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
      reportTurnFailure: () => false,
      others: () => [],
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

  describe('and the end of an answer that the model has written at once', () => {
    let finished = 0;
    beforeEach(() => {
      finished = 0;
      dispatchAction.mockImplementation(async (_body, _signal, _onText, mayFinish) => {
        await mayFinish();
        finished += 1;
        return { content: '' };
      });
    });
    afterEach(() => { dispatchAction.mockReset(); });

    const finishedAfter = async (ms: number): Promise<number> => {
      await vi.advanceTimersByTimeAsync(ms);
      return finished;
    };

    it('comes at once while nobody talks', async () => {
      void heard.onUtterance('Will it rain?');
      expect(await finishedAfter(0)).toBe(1);
    });

    it('waits until a guess is taken back', async () => {
      void heard.onUtterance('Will it rain?');
      heard.onPartial('Hm');
      expect(await finishedAfter(9_000)).toBe(0);
      heard.onPartial('');
      expect(await finishedAfter(0)).toBe(1);
    });

    it('waits for ten seconds at most where nobody takes the guess back', async () => {
      void heard.onUtterance('Will it rain?');
      heard.onPartial('Hm');
      expect(await finishedAfter(9_000)).toBe(0);
      expect(await finishedAfter(1_000)).toBe(1);
    });

    it('comes after half a minute although somebody goes on and on', async () => {
      void heard.onUtterance('I went out');
      for (let guess = 1; guess <= 6; guess += 1) {
        heard.onPartial(`and then ${guess}`);
        expect(await finishedAfter(5_000)).toBe(0);
      }
      heard.onPartial('and then home');
      expect(await finishedAfter(0)).toBe(1);
    });

    it('comes when somebody writes to her instead, and what is still said is answered after it', async () => {
      void heard.onUtterance('I went out');
      heard.onPartial('and then');
      expect(await finishedAfter(5_000)).toBe(0);
      session.writesInstead();
      expect(await finishedAfter(0)).toBe(1);
      heard.onPartial('and then home');
      void heard.onUtterance('and then home');
      expect(await finishedAfter(0)).toBe(2);
      expect(dispatchAction.mock.calls.map(([, signal]) => signal.aborted)).toEqual([false, false]);
      // The next one waits again.
      void heard.onUtterance('It rained');
      heard.onPartial('all day');
      expect(await finishedAfter(5_000)).toBe(2);
    });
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
