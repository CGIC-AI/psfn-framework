import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSpeechServerSttConnector, createSpeechServerTtsConnector } from './speech-server.js';
import { mixToPcm, roomNoise, voice } from './stt/generated-audio.test-support.js';
import type { SttTranscriptChunk } from './stt/types.js';
import type { TtsAudioChunk } from './tts/types.js';

const KEY = 'invented-speech-key';
const servers: Server[] = [];

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(servers.splice(0).map(server => {
    server.closeAllConnections();
    return new Promise(resolve => { server.close(resolve); });
  }));
});

describe('speech server STT', () => {
  const speech = mixToPcm(roomNoise(4, -62), [[1, voice(1, -24)]]);

  async function transcribeOnce(url: string, apiKey?: string): Promise<SttTranscriptChunk[]> {
    const connector = createSpeechServerSttConnector({ url, apiKey, model: 'parakeet-test' });
    const session = await connector.startStream({
      sampleRateHz: 16_000, channels: 1, encoding: 'pcm_s16le', language: 'en',
    });
    await session.writeAudio(speech);
    await session.endInput();
    const chunks: SttTranscriptChunk[] = [];
    for await (const chunk of session.transcripts) chunks.push(chunk);
    return chunks;
  }

  it('uploads each turn as a WAV recording and reads the text back', async () => {
    let seen: { url?: string; method?: string; authorization?: string; form?: FormData } = {};
    const url = await listen((request, response) => {
      void (async () => {
        const body = await bodyOf(request);
        seen = {
          url: request.url,
          method: request.method,
          authorization: request.headers.authorization,
          form: await new Response(body, {
            headers: { 'content-type': request.headers['content-type']! },
          }).formData(),
        };
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ text: 'Hello there.', language: 'en' }));
      })();
    });

    const chunks = await transcribeOnce(`${url}/`, KEY);

    expect(chunks).toMatchObject([{ type: 'final', text: 'Hello there.', utteranceFinal: true }]);
    expect(seen).toMatchObject({
      url: '/v1/audio/transcriptions', method: 'POST', authorization: `Bearer ${KEY}`,
    });
    const file = seen.form!.get('file') as File;
    expect(file.type).toBe('audio/wav');
    expect(Buffer.from(await file.arrayBuffer()).subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect([...seen.form!.entries()].filter(([name]) => name !== 'file')).toEqual([
      ['model', 'parakeet-test'], ['response_format', 'json'], ['language', 'en'],
    ]);
  });

  it('sends no authorization header without a key and stays silent on noise', async () => {
    let authorization: string | undefined = 'unset';
    const url = await listen((request, response) => {
      authorization = request.headers.authorization;
      request.resume();
      response.end(JSON.stringify({ text: '', language: 'en' }));
    });

    expect(await transcribeOnce(url)).toEqual([]);
    expect(authorization).toBeUndefined();
  });

  it('tries again when the server is busy', async () => {
    let calls = 0;
    const url = await listen((request, response) => {
      request.resume();
      calls += 1;
      response.statusCode = calls === 1 ? 429 : 200;
      response.end(JSON.stringify({ text: 'Second try.' }));
    });

    expect(await transcribeOnce(url)).toMatchObject([{ text: 'Second try.' }]);
    expect(calls).toBe(2);
  });

  it.each([
    ['a refused key', 401, 'bad key: said "my secret plan"', 'Speech server answered HTTP 401'],
    ['no JSON', 200, 'my secret plan', 'Speech server did not answer with JSON'],
    ['no text', 200, '{"words":"my secret plan"}', 'Speech server answered without a text'],
    ['an endless answer', 200, JSON.stringify({ text: 'my secret plan '.repeat(9_000) }), 'Speech server sent more than'],
  ])('fails on %s without repeating what was said', async (_name, status, body, message) => {
    const url = await listen((request, response) => {
      request.resume();
      response.statusCode = status;
      response.end(body);
    });

    const failure = await transcribeOnce(url, KEY).catch((error: Error) => error) as Error;

    expect(failure.message).toContain(message);
    expect(failure.message).not.toContain('secret plan');
    expect(failure.message).not.toContain(KEY);
  });

  it('never takes the key or the audio along to another address', async () => {
    let stolen = 0;
    const elsewhere = await listen((_request, response) => { stolen += 1; response.end('{"text":"x"}'); });
    const url = await listen((request, response) => {
      request.resume();
      response.writeHead(307, { location: `${elsewhere}/v1/audio/transcriptions` }).end();
    });

    await expect(transcribeOnce(url, KEY)).rejects.toThrow('Speech server answered HTTP 307');
    expect(stolen).toBe(0);
  });

  it('says that the server cannot be reached, without its address', async () => {
    const url = await listen(() => undefined);
    await new Promise(resolve => { servers.pop()!.close(resolve); });

    const failure = await transcribeOnce(url).catch((error: Error) => error) as Error;

    expect(failure.message).toBe('Speech server could not be reached: ECONNREFUSED');
  });
});

describe('speech server TTS', () => {
  function connectorFor(url: string, apiKey?: string) {
    return createSpeechServerTtsConnector({
      url, apiKey, model: 'omnivoice', voice: 'companion-default',
    });
  }

  async function collect(audio: AsyncIterable<TtsAudioChunk>): Promise<TtsAudioChunk[]> {
    const chunks: TtsAudioChunk[] = [];
    for await (const chunk of audio) chunks.push(chunk);
    return chunks;
  }

  const pcm = Buffer.from(Int16Array.from({ length: 4_000 }, (_, index) => index * 8 - 16_000).buffer);
  const pcmHeaders = { 'content-type': 'audio/pcm', 'x-sample-rate': '24000' };

  it('asks for PCM in exactly the agreed words and streams whole samples', async () => {
    let seen: { url?: string; authorization?: string; body?: unknown } = {};
    const url = await listen((request, response) => {
      void (async () => {
        seen = {
          url: request.url,
          authorization: request.headers.authorization,
          body: JSON.parse((await bodyOf(request)).toString()),
        };
        response.writeHead(200, pcmHeaders);
        // Pieces of odd length: a network cuts where it likes.
        for (let offset = 0; offset < pcm.byteLength; offset += 1_333) {
          response.write(pcm.subarray(offset, offset + 1_333));
          await new Promise(resolve => { setTimeout(resolve, 2); });
        }
        response.end();
      })();
    });
    const connector = connectorFor(url, KEY);

    const session = await connector.synthesizeStream({ text: 'Good evening.', encoding: 'pcm_s16le' });
    const chunks = await collect(session.audio);

    expect(seen).toEqual({
      url: '/v1/audio/speech',
      authorization: `Bearer ${KEY}`,
      body: { model: 'omnivoice', input: 'Good evening.', voice: 'companion-default', response_format: 'pcm' },
    });
    expect(connector.id).toBe('speech_server');
    expect(connector.pcmSampleRateHz).toBe(24_000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.audio.byteLength % 2).toBe(0);
      expect(chunk.encoding).toBe('pcm_s16le');
    }
    expect(Buffer.concat(chunks.map(chunk => chunk.audio)).equals(pcm)).toBe(true);
  });

  it('hands on each sentence when it arrives, not when the next one does', async () => {
    let sendSecondSentence = (): void => undefined;
    const url = await listen((request, response) => {
      request.resume();
      response.writeHead(200, pcmHeaders).write(pcm);
      sendSecondSentence = () => { response.end(pcm); };
    });

    const session = await connectorFor(url).synthesizeStream({ text: 'Good evening. Sleep well.' });
    const audio = session.audio[Symbol.asyncIterator]();
    const first = await Promise.race([
      audio.next(),
      new Promise(resolve => { setTimeout(resolve, 1_000, 'still waiting for the second sentence'); }),
    ]);

    expect(first).toMatchObject({ done: false, value: { sequence: 0 } });
    sendSecondSentence();
    expect((await collect(session.audio)).length).toBeGreaterThan(0);
  });

  it('returns one sentence as one buffer, in the voice asked for', async () => {
    let voiceAsked: unknown;
    const url = await listen((request, response) => {
      void (async () => {
        voiceAsked = (JSON.parse((await bodyOf(request)).toString()) as { voice: unknown }).voice;
        response.writeHead(200, pcmHeaders).end(pcm);
      })();
    });

    const audio = await connectorFor(url).synthesizeBuffer({ text: 'Good evening.', voiceId: 'lyra' });

    expect(audio.equals(pcm)).toBe(true);
    expect(voiceAsked).toBe('lyra');
  });

  it.each(['mp3', 'opus'] as const)('refuses %s before asking: the server only makes PCM', async (encoding) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const connector = createSpeechServerTtsConnector({
      url: 'http://speech.example.test', model: 'omnivoice', voice: 'companion-default', fetchImpl,
    });

    const message = `Speech server TTS only makes pcm_s16le at 24000 Hz, not ${encoding}`;
    await expect(connector.synthesizeStream({ text: 'Hi.', encoding })).rejects.toThrow(message);
    await expect(connector.synthesizeBuffer({ text: 'Hi.', encoding })).rejects.toThrow(message);
    await expect(connector.synthesizeBuffer({ text: 'Hi.', encoding: 'pcm_s16le', sampleRateHz: 48_000 }))
      .rejects.toThrow('Speech server TTS only makes pcm_s16le at 24000 Hz, not pcm_s16le at 48000 Hz');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['another sample rate', { ...pcmHeaders, 'x-sample-rate': '44100' }, 'Speech server sent 44100 Hz audio instead of 24000 Hz'],
    ['another format', { 'content-type': 'audio/mpeg' }, 'Speech server sent audio/mpeg instead of audio/pcm'],
  ])('refuses %s instead of playing it as noise', async (_name, headers, message) => {
    const url = await listen((request, response) => {
      request.resume();
      response.writeHead(200, headers).end(pcm);
    });

    await expect(connectorFor(url).synthesizeStream({ text: 'Hi.' })).rejects.toThrow(message);
    await expect(connectorFor(url).synthesizeBuffer({ text: 'Hi.' })).rejects.toThrow(message);
  });

  it('reports a failure by its status only and follows no redirect', async () => {
    let stolen = 0;
    const elsewhere = await listen((_request, response) => { stolen += 1; response.end(); });
    const statuses = [500, 308];
    const url = await listen((request, response) => {
      request.resume();
      response.writeHead(statuses.shift()!, { location: `${elsewhere}/v1/audio/speech` }).end('could not say: my secret plan');
    });
    const connector = connectorFor(url, KEY);

    await expect(connector.synthesizeStream({ text: 'my secret plan' })).rejects.toThrow(/^Speech server answered HTTP 500$/);
    await expect(connector.synthesizeBuffer({ text: 'my secret plan' })).rejects.toThrow(/^Speech server answered HTTP 308$/);
    expect(stolen).toBe(0);
  });

  it('closes the connection when playback is cancelled', async () => {
    let closed = (): void => undefined;
    const connectionClosed = new Promise<void>(resolve => { closed = resolve; });
    const url = await listen((request, response) => {
      request.resume();
      response.on('close', closed);
      response.writeHead(200, pcmHeaders);
      const timer = setInterval(() => response.write(pcm), 5);
      response.on('close', () => { clearInterval(timer); });
    });

    const session = await connectorFor(url).synthesizeStream({ text: 'A long story.' });
    const audio = session.audio[Symbol.asyncIterator]();
    await audio.next();
    await session.cancel('interrupted');

    await expect(audio.next()).rejects.toMatchObject({ name: 'AbortError' });
    await connectionClosed;
  });

  it('bounds how much audio one answer may bring', async () => {
    const url = await listen((request, response) => {
      request.resume();
      response.writeHead(200, pcmHeaders);
      const megabyte = Buffer.alloc(1024 * 1024);
      const send = (): void => {
        while (!response.destroyed && response.write(megabyte)) { /* until the socket is full */ }
      };
      response.on('drain', send);
      send();
    });

    await expect(connectorFor(url).synthesizeBuffer({ text: 'Hi.' })).rejects.toThrow(
      'Speech server sent more than 25165824 bytes',
    );
  });

  it('gives up on a server that never finishes, and does not call that an interruption', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => { reject(init!.signal!.reason as Error); });
    }));
    const connector = createSpeechServerTtsConnector({
      url: 'http://speech.example.test', model: 'omnivoice', voice: 'companion-default', fetchImpl,
    });

    const answer = connector.synthesizeBuffer({ text: 'Hi.' }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(125_000);

    // Voice runtimes drop "abort" errors silently as an interruption.
    expect((await answer as Error).message).toBe('Speech server timed out after 125 s');
  });
});

describe('speech server address', () => {
  it.each([
    ['', 'speechServerUrl is not a valid URL'],
    ['speech.example.test:9100', 'speechServerUrl must be a plain http or https address'],
    ['ftp://speech.example.test', 'speechServerUrl must be a plain http or https address'],
    ['http://someone:pass-phrase@speech.example.test', 'speechServerUrl must be a plain http or https address'],
    ['http://speech.example.test?key=pass-phrase', 'speechServerUrl must be a plain http or https address'],
  ])('refuses %s', (url, message) => {
    for (const create of [
      () => createSpeechServerSttConnector({ url, model: 'm' }),
      () => createSpeechServerTtsConnector({ url, model: 'm', voice: 'v' }),
    ]) {
      expect(create).toThrow(message);
      expect(create).not.toThrow('pass-phrase');
    }
  });

  it('refuses a key that cannot be sent, without repeating it', () => {
    const create = () => createSpeechServerSttConnector({
      url: 'http://speech.example.test', model: 'm', apiKey: 'broken\nkey',
    });

    expect(create).toThrow('SPEECH_SERVER_API_KEY contains characters that cannot be sent');
    expect(create).not.toThrow('broken');
  });
});
