import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { createElevenLabsStreamingSttConnector } from './elevenlabs-stream.js';
import { mixToPcm, roomNoise, voice } from './generated-audio.test-support.js';
import type { SttStreamConfig, SttStreamSession, SttTranscriptChunk } from './types.js';

const KEY = 'invented-elevenlabs-key';
const MICROPHONE: SttStreamConfig = { sampleRateHz: 16_000, channels: 1, encoding: 'pcm_s16le' };
const SHORTEST_SEGMENT_BYTES = 9_600;
const servers: WebSocketServer[] = [];

interface AudioMessage {
  message_type: string;
  audio_base_64: string;
  commit: boolean;
  sample_rate: number;
}

/** The generated voices are this loud; the room never is. */
function holdsVoice(pcm: Buffer): boolean {
  for (let at = 0; at < pcm.length; at += 2) if (pcm.readInt16LE(at) > 1_000) return true;
  return false;
}

/**
 * Scribe's side of the conversation, after its documentation and the LiveKit
 * plugin: it answers every commit once and in order, with an empty text when
 * nobody spoke, and hangs up on a commit of less than 0.3 seconds.
 */
class FakeScribe {
  readonly heard: AudioMessage[] = [];
  /** What the voices say: one text for each segment that holds a voice. */
  words: string[] = [];
  answerMs = 0;
  request!: IncomingMessage;
  socket!: ServerSocket;
  private answered = Promise.resolve();

  constructor(readonly endpointBase: string) {}

  say(message_type: string, fields: Record<string, unknown> = {}): void {
    this.socket.send(JSON.stringify({ message_type, ...fields }));
  }

  answer = (segment: Buffer): void => {
    const text = holdsVoice(segment) ? this.words.shift() : '';
    this.answered = this.answered.then(async () => {
      if (this.answerMs > 0) await new Promise(resolve => { setTimeout(resolve, this.answerMs); });
      this.say('committed_transcript', { text });
    });
  };

  hear(message: AudioMessage): void {
    this.heard.push(message);
    if (!message.commit) return;
    const segment = this.segments.at(-1)!;
    if (segment.length >= SHORTEST_SEGMENT_BYTES) {
      this.answer(segment);
    } else {
      this.say('commit_throttled', { error: 'invented' });
      this.socket.close(1008);
    }
  }

  get audio(): Buffer {
    return Buffer.concat(this.heard.map(message => Buffer.from(message.audio_base_64, 'base64')));
  }

  /** The audio of each commit. */
  get segments(): Buffer[] {
    const segments: Buffer[] = [];
    let audio: Buffer[] = [];
    for (const message of this.heard) {
      audio.push(Buffer.from(message.audio_base_64, 'base64'));
      if (message.commit) segments.push(Buffer.concat(audio.splice(0)));
    }
    return segments;
  }

  /** How many seconds of audio had come before each commit. */
  get commitTimes(): number[] {
    let bytes = 0;
    return this.segments.map(segment => (bytes += segment.length) / 32_000);
  }
}

async function fakeScribe(
  greet = (scribe: FakeScribe): void => scribe.say('session_started', { session_id: 'invented' }),
): Promise<FakeScribe> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  servers.push(server);
  await once(server, 'listening');
  const scribe = new FakeScribe(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
  server.on('connection', (socket, request) => {
    Object.assign(scribe, { socket, request });
    socket.on('message', data => { scribe.hear(JSON.parse(String(data)) as AudioMessage); });
    greet(scribe);
  });
  return scribe;
}

const listenTo = (scribe: FakeScribe, stream = MICROPHONE, signal?: AbortSignal): Promise<SttStreamSession> =>
  createElevenLabsStreamingSttConnector({
    apiKey: KEY, model: 'scribe-test', endpointBase: scribe.endpointBase,
  }).startStream(stream, signal);

async function collect(session: SttStreamSession): Promise<SttTranscriptChunk[]> {
  const chunks: SttTranscriptChunk[] = [];
  for await (const chunk of session.transcripts) chunks.push(chunk);
  return chunks;
}

/** Within half a second. */
const atAbout = (...times: number[]): unknown[] => times.map(seconds => expect.closeTo(seconds, 0));

/** One second of speech. */
const goodNight = (): Buffer => mixToPcm(roomNoise(1, -62), [[0, voice(1, -24)]]);

const failureOf = async (promise: Promise<unknown>): Promise<Error> =>
  promise.then(() => { throw new Error('expected a failure'); }, (error: Error) => error);

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(servers.splice(0).map(server => {
    server.clients.forEach(client => { client.terminate(); });
    return new Promise(resolve => { server.close(resolve); });
  }));
});

describe('ElevenLabs Scribe realtime STT', () => {
  it('opens a session in which we say where an utterance ends', async () => {
    const scribe = await fakeScribe();

    const session = await listenTo(scribe, { ...MICROPHONE, language: 'en' });
    await session.cancel();

    const url = new URL(scribe.request.url!, scribe.endpointBase);
    expect(url.pathname).toBe('/v1/speech-to-text/realtime');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      model_id: 'scribe-test',
      audio_format: 'pcm_16000',
      commit_strategy: 'manual',
      language_code: 'en',
    });
    expect(scribe.request.headers['xi-api-key']).toBe(KEY);
    expect(scribe.request.url).not.toContain(KEY);
  });

  it('sends every sample as 16 kHz mono, a tenth of a second at a time', async () => {
    const scribe = await fakeScribe();
    const speech = mixToPcm(new Float64Array(16_000 * 3), [[0, voice(3, -20)]]);

    const session = await listenTo(scribe);
    // 20 ms frames first, then one large block.
    const frames = speech.subarray(0, 32_000);
    for (let at = 0; at < frames.length; at += 640) await session.writeAudio(frames.subarray(at, at + 640));
    await session.writeAudio(speech.subarray(32_000));
    await session.writeAudio(new Uint8Array(100));
    await session.endInput();
    await collect(session);

    expect(scribe.audio.equals(Buffer.concat([speech, Buffer.alloc(100)]))).toBe(true);
    const sizes = scribe.heard.map(message => Buffer.from(message.audio_base_64, 'base64').length);
    expect(sizes).toEqual([...Array(30).fill(3_200), 100, 0]);
    expect(scribe.heard.map(message => message.commit)).toEqual([...Array(31).fill(false), true]);
    expect(scribe.heard.every(({ message_type, sample_rate }) =>
      message_type === 'input_audio_chunk' && sample_rate === 16_000)).toBe(true);
  });

  it('converts the 48 kHz stereo of a Discord call', async () => {
    const scribe = await fakeScribe();

    const session = await listenTo(scribe, { ...MICROPHONE, sampleRateHz: 48_000, channels: 2 });
    await session.writeAudio(Buffer.alloc(48_000 * 4));
    await session.endInput();
    await collect(session);

    expect(scribe.audio.length / 32_000).toBeCloseTo(1, 2);
  });

  it('commits in the pause after each turn and gives its text as one utterance', async () => {
    const scribe = await fakeScribe();
    scribe.words = [' Are you there? ', 'Good morning.'];
    const session = await listenTo(scribe);
    scribe.say('partial_transcript', { text: '' });
    scribe.say('partial_transcript', { text: 'Are you' });
    scribe.say('committed_transcript_entities', { text: 'Are you', entities: [] });

    // The voices end at 1.8 s and 4.2 s, the microphone goes off at 5.5 s.
    await session.writeAudio(mixToPcm(roomNoise(5.5, -62), [[0.8, voice(1, -24)], [3, voice(1.2, -24)]]));
    await session.endInput();

    expect(await collect(session)).toEqual([
      { type: 'partial', text: 'Are you' },
      { type: 'final', text: 'Are you there?', utteranceFinal: true },
      { type: 'final', text: 'Good morning.', utteranceFinal: true },
    ]);
    expect(scribe.commitTimes).toEqual(atAbout(2.5, 4.9, 5.5));
  });

  it('takes partial transcripts back when the segment holds no words after all', async () => {
    const scribe = await fakeScribe();
    scribe.words = ['', ''];
    const session = await listenTo(scribe);
    scribe.say('partial_transcript', { text: 'Mm' });

    await session.writeAudio(mixToPcm(roomNoise(5.5, -62), [[0.8, voice(1, -24)], [3, voice(1.2, -24)]]));
    await session.endInput();

    expect(await collect(session)).toEqual([{ type: 'partial', text: 'Mm' }, { type: 'partial', text: '' }]);
  });

  it('leaves partial transcripts out when nobody asked for them', async () => {
    const scribe = await fakeScribe();
    scribe.words = ['Good night.'];
    const session = await listenTo(scribe, { ...MICROPHONE, interimResults: false });
    scribe.say('partial_transcript', { text: 'Good' });

    await session.writeAudio(goodNight());
    await session.endInput();

    expect(await collect(session)).toMatchObject([{ type: 'final', text: 'Good night.' }]);
  });

  it('commits before Scribe would do it on its own, and early while nobody speaks', async () => {
    const scribe = await fakeScribe();
    const session = await listenTo(scribe);

    // Five seconds of speech after a long silence, later 40 seconds without a pause.
    await session.writeAudio(mixToPcm(roomNoise(95, -62), [[29, voice(5, -24)], [50, voice(40, -24)]]));
    await session.endInput();
    await collect(session);

    // Not at 30 s: that is one second into a sentence.
    expect(scribe.commitTimes).toEqual(atAbout(10, 20, 34.7, 44.7, 74.7, 90.7, 95));
  });

  describe('at the end of the input', () => {
    it('waits for the text of the last words, then hangs up', async () => {
      const scribe = await fakeScribe();
      scribe.words = ['Good night.'];
      scribe.answerMs = 500;
      const session = await listenTo(scribe);
      const hungUp = once(scribe.socket, 'close');

      await session.writeAudio(goodNight());
      await session.endInput();
      await session.endInput();

      expect(await collect(session)).toMatchObject([{ text: 'Good night.' }]);
      expect((await hungUp)[0]).toBe(1000);
      expect(scribe.segments).toHaveLength(1);
    });

    it('waits for the answer to every turn, however far apart they come', async () => {
      const scribe = await fakeScribe();
      scribe.words = ['Good night.', 'Love you.'];
      scribe.answerMs = 5_000;
      const session = await listenTo(scribe);
      const transcripts = session.transcripts[Symbol.asyncIterator]();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      // One second of speech, 0.75 s of pause, two short words, and the microphone goes off.
      await session.writeAudio(mixToPcm(roomNoise(2.1, -62), [[0, voice(1, -24)], [1.75, voice(0.35, -24)]]));
      await session.endInput();
      await vi.waitFor(() => expect(scribe.segments).toHaveLength(2));

      for (const text of ['Good night.', 'Love you.']) {
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await transcripts.next()).value).toMatchObject({ text });
      }
      expect((await transcripts.next()).done).toBe(true);
    });

    it('makes a commit of a short last word long enough for Scribe', async () => {
      const scribe = await fakeScribe();
      scribe.words = ['Good night.', 'Bye.'];
      const session = await listenTo(scribe);

      await session.writeAudio(mixToPcm(roomNoise(1.88, -62), [[0, voice(1, -24)], [1.68, voice(0.2, -24)]]));
      await session.endInput();

      expect(await collect(session)).toMatchObject([{ text: 'Good night.' }, { text: 'Bye.' }]);
      expect(scribe.segments.map(segment => segment.length / 32_000)).toEqual([1.6, 0.3]);
    });

    it('does not ask about the last moment of a pause, but waits for the text before it', async () => {
      const scribe = await fakeScribe();
      scribe.words = ['Good night.'];
      scribe.answerMs = 200;
      const session = await listenTo(scribe);

      await session.writeAudio(mixToPcm(roomNoise(1.85, -62), [[0, voice(1, -24)]]));
      await session.endInput();

      expect(await collect(session)).toMatchObject([{ text: 'Good night.' }]);
      expect(scribe.commitTimes).toEqual(atAbout(1.7));
    });

    it('asks Scribe even when we heard nobody', async () => {
      const scribe = await fakeScribe();
      scribe.answer = () => scribe.say('committed_transcript', { text: 'Hello?' });
      const session = await listenTo(scribe);

      await session.writeAudio(mixToPcm(roomNoise(1, -62), []));
      await session.endInput();

      expect(await collect(session)).toMatchObject([{ text: 'Hello?' }]);
    });

    it('hangs up at once when there was no sound at all', async () => {
      const scribe = await fakeScribe();
      const session = await listenTo(scribe);
      const hungUp = once(scribe.socket, 'close');

      await session.endInput();

      expect(await collect(session)).toEqual([]);
      await hungUp;
      expect(scribe.heard).toEqual([]);
    });

    it.each<[string, (scribe: FakeScribe) => void, string]>([
      ['a lost connection', scribe => scribe.socket.terminate(), 'ElevenLabs STT connection closed (1006)'],
      ['a server that shuts down', scribe => scribe.socket.close(1011), 'ElevenLabs STT connection closed (1011)'],
      ['a closed session', scribe => scribe.socket.close(1000), 'ElevenLabs STT connection closed (1000)'],
    ])('does not take %s for silence', async (_name, breakOff, message) => {
      const scribe = await fakeScribe();
      scribe.answer = () => breakOff(scribe);
      const session = await listenTo(scribe);

      await session.writeAudio(goodNight());
      await session.endInput();

      expect((await failureOf(collect(session))).message).toBe(message);
    });

    it('does not take a missing answer for silence', async () => {
      const scribe = await fakeScribe();
      scribe.answer = () => undefined;
      const session = await listenTo(scribe);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      await session.writeAudio(goodNight());
      await session.endInput();
      const failure = failureOf(collect(session));
      await vi.advanceTimersByTimeAsync(8_000);

      expect((await failure).message).toBe('ElevenLabs STT timed out after 8 s');
    });
  });

  describe('when it cannot start', () => {
    it('names the reason the service gives, and nothing else it says', async () => {
      const scribe = await fakeScribe(fake => fake.say('auth_error', { error: `no account for ${KEY}` }));

      const failure = await failureOf(listenTo(scribe));

      expect(failure.message).toBe('ElevenLabs STT failed: auth_error');
    });

    it('fails when the service refuses the connection or is not there', async () => {
      const scribe = await fakeScribe();
      servers[0]!.options.verifyClient = () => false;
      expect((await failureOf(listenTo(scribe))).message).toBe('ElevenLabs STT connection closed (1006)');

      await new Promise(resolve => { servers.pop()!.close(resolve); });
      expect((await failureOf(listenTo(scribe))).message).toBe('ElevenLabs STT connection closed (1006)');
    });

    it('gives up on a service that never starts the session', async () => {
      let connected = (): void => undefined;
      const connection = new Promise<void>(resolve => { connected = resolve; });
      const scribe = await fakeScribe(() => connected());
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      const failure = failureOf(listenTo(scribe));
      await connection;
      const hungUp = once(scribe.socket, 'close');
      await vi.advanceTimersByTimeAsync(8_000);

      expect((await failure).message).toBe('ElevenLabs STT timed out after 8 s');
      await hungUp;
    });

    it('stops connecting when the caller leaves', async () => {
      const controller = new AbortController();
      const scribe = await fakeScribe(() => controller.abort());

      expect((await failureOf(listenTo(scribe, MICROPHONE, controller.signal))).message)
        .toBe('ElevenLabs STT stream aborted before it started');
      expect((await failureOf(listenTo(scribe, MICROPHONE, controller.signal))).message)
        .toBe('ElevenLabs STT stream aborted before it started');
    });

    it('never repeats a key that cannot be sent', async () => {
      const connector = createElevenLabsStreamingSttConnector({
        apiKey: 'invented\nkey', model: 'scribe-test', endpointBase: 'http://127.0.0.1:19199/v1',
      });

      const failure = await failureOf(connector.startStream(MICROPHONE));

      expect(failure.message).toBe('ElevenLabs STT could not connect: check ELEVENLABS_API_KEY and elevenLabsEndpointBase');
    });

    it('takes PCM only', async () => {
      const scribe = await fakeScribe();

      expect((await failureOf(listenTo(scribe, { ...MICROPHONE, encoding: 'opus' }))).message)
        .toBe('ElevenLabs STT takes PCM16 audio, not opus');
    });
  });

  describe('while it listens', () => {
    it.each<[string, (scribe: FakeScribe) => void, string]>([
      [
        'an error', scribe => scribe.say('transcriber_error', { error: 'heard "my secret plan"' }),
        'ElevenLabs STT failed: transcriber_error',
      ],
      ['a lost connection', scribe => scribe.socket.terminate(), 'ElevenLabs STT connection closed (1006)'],
      ['a closed session', scribe => scribe.socket.close(1000), 'ElevenLabs STT connection closed (1000)'],
      ['no JSON', scribe => scribe.socket.send('my secret plan'), 'ElevenLabs STT sent an unreadable message'],
      [
        'an endless message', scribe => scribe.say('committed_transcript', { text: 'my secret plan '.repeat(9_000) }),
        'ElevenLabs STT sent an unreadable message',
      ],
    ])('reports %s after the text it already had', async (_name, breakOff, message) => {
      const scribe = await fakeScribe();
      const session = await listenTo(scribe);
      scribe.say('committed_transcript', { text: 'Hello.' });
      breakOff(scribe);

      const chunks: SttTranscriptChunk[] = [];
      const failure = await failureOf((async () => {
        for await (const chunk of session.transcripts) chunks.push(chunk);
      })());

      expect(chunks).toMatchObject([{ text: 'Hello.' }]);
      expect(failure.message).toBe(message);
      expect((await failureOf(session.writeAudio(new Uint8Array(640)))).message).toBe('ElevenLabs STT stream is closed');
    });

    it('waits as long as nobody speaks', async () => {
      const scribe = await fakeScribe();
      scribe.words = ['Good night.'];
      const session = await listenTo(scribe);
      const transcripts = session.transcripts[Symbol.asyncIterator]();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      await session.writeAudio(mixToPcm(roomNoise(2, -62), [[0, voice(1, -24)]]));
      expect((await transcripts.next()).value).toMatchObject({ text: 'Good night.' });
      await vi.advanceTimersByTimeAsync(60_000);
      await session.writeAudio(goodNight());
      await session.cancel();

      expect((await transcripts.next()).done).toBe(true);
    });

    it('fails instead of storing audio for a service that stopped reading', async () => {
      const scribe = await fakeScribe();
      const session = await listenTo(scribe);
      scribe.socket.pause();

      const second = Buffer.alloc(32_000);
      const writing = failureOf((async () => {
        for (let sent = 0; sent < 2_000; sent += 1) await session.writeAudio(second);
      })());

      await writing;
      expect((await failureOf(collect(session))).message).toBe('ElevenLabs STT fell behind the audio');
    });

    it.each<[string, (session: SttStreamSession, controller: AbortController) => void]>([
      ['cancel', session => { void session.cancel(); }],
      ['the signal', (_session, controller) => { controller.abort(); }],
    ])('stops at once on %s and asks for nothing more', async (_name, leave) => {
      const controller = new AbortController();
      const scribe = await fakeScribe();
      scribe.answer = () => undefined;
      const session = await listenTo(scribe, MICROPHONE, controller.signal);
      const hungUp = once(scribe.socket, 'close');
      await session.writeAudio(mixToPcm(roomNoise(3, -62), [[0, voice(1, -24)], [2, voice(1, -24)]]));

      const chunks = collect(session);
      leave(session, controller);

      expect(await chunks).toEqual([]);
      await hungUp;
      expect(scribe.commitTimes).toEqual(atAbout(1.7));
      expect((await failureOf(session.writeAudio(new Uint8Array(640)))).message).toBe('ElevenLabs STT stream is closed');
      await session.endInput();
    });
  });
});
