import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { createElevenLabsStreamingSttConnector } from './elevenlabs-stream.js';
import { mixToPcm, voice } from './generated-audio.test-support.js';
import type { SttStreamConfig, SttStreamSession, SttTranscriptChunk } from './types.js';

const KEY = 'invented-elevenlabs-key';
const MICROPHONE: SttStreamConfig = { sampleRateHz: 16_000, channels: 1, encoding: 'pcm_s16le' };
const servers: WebSocketServer[] = [];

interface AudioMessage {
  message_type: string;
  audio_base_64: string;
  commit: boolean;
  sample_rate: number;
}

/** Scribe's side of the conversation: starts the session and keeps what it hears. */
class FakeScribe {
  readonly heard: AudioMessage[] = [];
  request!: IncomingMessage;
  socket!: ServerSocket;
  onCommit = (): void => undefined;

  constructor(readonly endpointBase: string) {}

  say(message_type: string, fields: Record<string, unknown> = {}): void {
    this.socket.send(JSON.stringify({ message_type, ...fields }));
  }

  get audio(): Buffer {
    return Buffer.concat(this.heard.map(message => Buffer.from(message.audio_base_64, 'base64')));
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
    socket.on('message', data => {
      const message = JSON.parse(String(data)) as AudioMessage;
      scribe.heard.push(message);
      if (message.commit) scribe.onCommit();
    });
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
  it('opens a session that ends an utterance after the same pause as our own turn detection', async () => {
    const scribe = await fakeScribe();

    const session = await listenTo(scribe, { ...MICROPHONE, language: 'en' });
    await session.cancel();

    const url = new URL(scribe.request.url!, scribe.endpointBase);
    expect(url.pathname).toBe('/v1/speech-to-text/realtime');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      model_id: 'scribe-test',
      audio_format: 'pcm_16000',
      commit_strategy: 'vad',
      vad_silence_threshold_secs: '0.7',
      language_code: 'en',
    });
    expect(scribe.request.headers['xi-api-key']).toBe(KEY);
    expect(scribe.request.url).not.toContain(KEY);
  });

  it('sends every sample as 16 kHz mono in messages of a tenth of a second to a second', async () => {
    const scribe = await fakeScribe();
    scribe.onCommit = () => scribe.say('committed_transcript', { text: '' });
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
    expect(sizes.slice(0, 10)).toEqual(Array(10).fill(3_200));
    expect(Math.max(...sizes)).toBe(32_000);
    expect(scribe.heard.map(message => message.commit)).toEqual([...Array(sizes.length - 1).fill(false), true]);
    expect(scribe.heard.every(({ message_type, sample_rate }) =>
      message_type === 'input_audio_chunk' && sample_rate === 16_000)).toBe(true);
  });

  it('converts the 48 kHz stereo of a Discord call', async () => {
    const scribe = await fakeScribe();
    scribe.onCommit = () => scribe.say('committed_transcript', { text: '' });

    const session = await listenTo(scribe, { ...MICROPHONE, sampleRateHz: 48_000, channels: 2 });
    await session.writeAudio(Buffer.alloc(48_000 * 4));
    await session.endInput();
    await collect(session);

    expect(scribe.audio.length / 32_000).toBeCloseTo(1, 2);
  });

  it('gives one final transcript per committed segment', async () => {
    const scribe = await fakeScribe();
    const session = await listenTo(scribe);

    scribe.say('partial_transcript', { text: '' });
    scribe.say('partial_transcript', { text: 'Are you' });
    scribe.say('committed_transcript', { text: ' Are you there? ' });
    scribe.say('committed_transcript_entities', { text: 'Are you there?', entities: [] });
    scribe.say('committed_transcript', { text: '' });
    scribe.say('committed_transcript', { text: 'Good.' });
    scribe.onCommit = () => scribe.say('committed_transcript', { text: '' });
    await session.endInput();

    expect(await collect(session)).toEqual([
      { type: 'partial', text: 'Are you' },
      { type: 'final', text: 'Are you there?', utteranceFinal: true },
      { type: 'final', text: 'Good.', utteranceFinal: true },
    ]);
  });

  it('leaves partial transcripts out when nobody asked for them', async () => {
    const scribe = await fakeScribe();
    const session = await listenTo(scribe, { ...MICROPHONE, interimResults: false });

    scribe.say('partial_transcript', { text: 'Are you' });
    scribe.onCommit = () => scribe.say('committed_transcript', { text: 'Are you there?' });
    await session.endInput();

    expect(await collect(session)).toMatchObject([{ type: 'final', text: 'Are you there?' }]);
  });

  describe('at the end of the input', () => {
    it('waits for the text of the last words, then hangs up', async () => {
      const scribe = await fakeScribe();
      const session = await listenTo(scribe);
      const hungUp = once(scribe.socket, 'close');
      scribe.onCommit = () => {
        setTimeout(() => scribe.say('committed_transcript', { text: 'One more thing.' }), 500);
      };

      await session.writeAudio(new Uint8Array(640));
      await session.endInput();
      await session.endInput();

      expect(await collect(session)).toMatchObject([{ text: 'One more thing.' }]);
      expect((await hungUp)[0]).toBe(1000);
      expect(scribe.heard.filter(message => message.commit)).toHaveLength(1);
    });

    it('does not take the turn before for the last words', async () => {
      const scribe = await fakeScribe();
      const session = await listenTo(scribe);
      scribe.onCommit = () => {
        scribe.say('committed_transcript', { text: 'Wait.' });
        setTimeout(() => scribe.say('committed_transcript', { text: 'One more thing.' }), 100);
      };

      await session.endInput();

      expect(await collect(session)).toMatchObject([{ text: 'Wait.' }, { text: 'One more thing.' }]);
    });

    it('does not lose a turn when there was nothing left to commit', async () => {
      const scribe = await fakeScribe();
      const session = await listenTo(scribe);
      scribe.onCommit = () => {
        scribe.say('commit_throttled', { error: 'nothing to commit' });
        setTimeout(() => scribe.say('committed_transcript', { text: 'One more thing.' }), 100);
      };

      await session.endInput();

      expect(await collect(session)).toMatchObject([{ text: 'One more thing.' }]);
    });

    it('ends when the service hangs up or never answers', async () => {
      const hangsUp = await fakeScribe();
      const first = await listenTo(hangsUp);
      hangsUp.onCommit = () => hangsUp.socket.close(1011);
      await first.endInput();
      expect(await collect(first)).toEqual([]);

      const second = await listenTo(await fakeScribe());
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await second.endInput();
      const chunks = collect(second);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await chunks).toEqual([]);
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
    ])('stops at once on %s', async (_name, leave) => {
      const controller = new AbortController();
      const scribe = await fakeScribe();
      const session = await listenTo(scribe, MICROPHONE, controller.signal);
      const hungUp = once(scribe.socket, 'close');

      const chunks = collect(session);
      leave(session, controller);

      expect(await chunks).toEqual([]);
      await hungUp;
      expect(scribe.heard).toEqual([]);
      expect((await failureOf(session.writeAudio(new Uint8Array(640)))).message).toBe('ElevenLabs STT stream is closed');
      await session.endInput();
    });
  });
});
