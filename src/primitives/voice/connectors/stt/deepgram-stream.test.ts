import { describe, expect, it } from 'vitest';
import { DeepgramStreamingSttConnector, type WebSocketLike } from './deepgram-stream.js';

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  sent: Array<string | ArrayBuffer | ArrayBufferView> = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void {
    const entries = this.listeners.get(type) ?? [];
    entries.push(listener);
    this.listeners.set(type, entries);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  emit(type: 'open' | 'message' | 'error' | 'close', event: unknown = {}): void {
    const entries = this.listeners.get(type) ?? [];
    for (const listener of entries) {
      listener(event);
    }
  }
}

async function collectAsync<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) {
    values.push(value);
  }
  return values;
}

describe('DeepgramStreamingSttConnector', () => {
  it('maps partial/final transcript chunks with confidence and timestamps', async () => {
    const socket = new FakeWebSocket();
    let openedUrl = '';
    let openedProtocols: string[] = [];

    const connector = new DeepgramStreamingSttConnector({
      apiKey: 'test-key',
      model: 'nova-3',
      webSocketFactory: (url, protocols) => {
        openedUrl = url;
        openedProtocols = protocols;
        queueMicrotask(() => {
          socket.readyState = 1;
          socket.emit('open');
        });
        return socket;
      },
      openTimeoutMs: 500,
      finalizeTimeoutMs: 50,
    });

    const session = await connector.startStream({
      sampleRateHz: 48_000,
      channels: 2,
      encoding: 'pcm_s16le',
      interimResults: true,
    });

    const transcriptPromise = collectAsync(session.transcripts);

    await session.writeAudio(new Uint8Array([1, 2, 3]));

    socket.emit('message', {
      data: JSON.stringify({
        type: 'Results',
        is_final: false,
        start: 0.25,
        duration: 0.5,
        channel: {
          alternatives: [
            {
              transcript: 'hello',
              confidence: 0.81,
            },
          ],
        },
      }),
    });

    socket.emit('message', {
      data: JSON.stringify({
        type: 'Results',
        is_final: true,
        speech_final: true,
        channel: {
          alternatives: [
            {
              transcript: 'hello world',
              confidence: 0.93,
              words: [
                { start: 0.25, end: 0.55 },
                { start: 0.56, end: 0.98 },
              ],
            },
          ],
        },
      }),
    });

    await session.endInput();
    socket.close(1000, 'done');

    const transcriptChunks = await transcriptPromise;

    expect(openedUrl).toContain('model=nova-3');
    expect(openedUrl).toContain('interim_results=true');
    expect(openedProtocols).toEqual(['token', 'test-key']);

    expect(transcriptChunks).toEqual([
      {
        type: 'partial',
        text: 'hello',
        confidence: 0.81,
        startMs: 250,
        endMs: 750,
      },
      {
        type: 'final',
        text: 'hello world',
        utteranceFinal: true,
        confidence: 0.93,
        startMs: 250,
        endMs: 980,
      },
    ]);

    expect(socket.sent[0]).toEqual(new Uint8Array([1, 2, 3]));
    expect(socket.sent.some((entry) => typeof entry === 'string' && entry.includes('Finalize'))).toBe(true);
  });

  it('takes back a guess that turned out not to be words, and tells nobody of silence', async () => {
    const socket = new FakeWebSocket();
    const connector = new DeepgramStreamingSttConnector({
      apiKey: 'test-key',
      webSocketFactory: () => {
        queueMicrotask(() => { socket.readyState = 1; socket.emit('open'); });
        return socket;
      },
      finalizeTimeoutMs: 5,
    });
    const session = await connector.startStream({ sampleRateHz: 16_000, channels: 1, encoding: 'pcm_s16le' });
    const transcripts = collectAsync(session.transcripts);
    for (const [transcript, isFinal] of [['', true], ['hm', false], ['', false], ['', true], ['', true], ['hello', false], ['hello', true], ['', true]]) {
      socket.emit('message', { data: JSON.stringify({ type: 'Results', is_final: isFinal, channel: { alternatives: [{ transcript }] } }) });
    }
    await session.endInput();
    expect((await transcripts).map(({ type, text }) => [type, text])).toEqual([
      ['partial', 'hm'], ['partial', ''], ['partial', 'hello'], ['final', 'hello'],
    ]);
  });

  it('ends the utterance also where its last result has no words', async () => {
    const socket = new FakeWebSocket();
    const connector = new DeepgramStreamingSttConnector({
      apiKey: 'test-key',
      webSocketFactory: () => {
        queueMicrotask(() => { socket.readyState = 1; socket.emit('open'); });
        return socket;
      },
      finalizeTimeoutMs: 5,
    });
    const session = await connector.startStream({ sampleRateHz: 16_000, channels: 1, encoding: 'pcm_s16le' });
    const transcripts = collectAsync(session.transcripts);
    const results: [transcript: string, isFinal: boolean, speechFinal: boolean][] = [
      ['', true, true], ['good morning', true, false], ['hm', false, false], ['', true, true], ['', true, true],
      ['good night', true, true], ['', true, true],
    ];
    for (const [transcript, isFinal, speechFinal] of results) {
      socket.emit('message', { data: JSON.stringify({
        type: 'Results', is_final: isFinal, speech_final: speechFinal, channel: { alternatives: [{ transcript }] },
      }) });
    }
    await session.endInput();
    expect((await transcripts).map(({ type, text, utteranceFinal }) => [type, text, utteranceFinal])).toEqual([
      ['final', 'good morning', undefined], ['partial', 'hm', undefined], ['partial', '', undefined], ['final', '', true],
      ['final', 'good night', true],
    ]);
  });

  it('fails the transcript stream when socket closes unexpectedly', async () => {
    const socket = new FakeWebSocket();

    const connector = new DeepgramStreamingSttConnector({
      apiKey: 'test-key',
      webSocketFactory: () => {
        queueMicrotask(() => {
          socket.readyState = 1;
          socket.emit('open');
        });
        return socket;
      },
      openTimeoutMs: 500,
    });

    const session = await connector.startStream({
      sampleRateHz: 48_000,
      channels: 1,
      encoding: 'pcm_s16le',
    });

    const iterator = session.transcripts[Symbol.asyncIterator]();
    socket.close(1011, 'upstream-error');

    await expect(iterator.next()).rejects.toThrow('unexpectedly');
  });

  it('bounds transcript buffering and applies drop_oldest overflow policy', async () => {
    const socket = new FakeWebSocket();

    const connector = new DeepgramStreamingSttConnector({
      apiKey: 'test-key',
      transcriptQueueMaxEntries: 2,
      transcriptQueueOverflowPolicy: 'drop_oldest',
      webSocketFactory: () => {
        queueMicrotask(() => {
          socket.readyState = 1;
          socket.emit('open');
        });
        return socket;
      },
      openTimeoutMs: 500,
    });

    const session = await connector.startStream({
      sampleRateHz: 16_000,
      channels: 1,
      encoding: 'pcm_s16le',
    });

    socket.emit('message', {
      data: JSON.stringify({
        type: 'Results',
        is_final: false,
        channel: { alternatives: [{ transcript: 'one' }] },
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'Results',
        is_final: false,
        channel: { alternatives: [{ transcript: 'two' }] },
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'Results',
        is_final: false,
        channel: { alternatives: [{ transcript: 'three' }] },
      }),
    });

    socket.close(1000, 'done');
    const chunks = await collectAsync(session.transcripts);

    expect(chunks.map((chunk) => chunk.text)).toEqual(['two', 'three']);
  });
});
