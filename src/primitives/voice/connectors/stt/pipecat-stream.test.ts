import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { createPipecatSttConnector } from './pipecat-stream.js';
import type { SttStreamConfig, SttStreamSession, SttTranscriptChunk } from './types.js';

const KEY = 'invented-speech-key';
const MICROPHONE: SttStreamConfig = { sampleRateHz: 16_000, channels: 1, encoding: 'pcm_s16le' };
const servers: WebSocketServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => {
    server.clients.forEach(client => { client.terminate(); });
    return new Promise(resolve => { server.close(resolve); });
  }));
});

/** Pipecat's side: sound in, and what the test lets it say out. */
async function open(options: { stream?: Partial<SttStreamConfig>; accepts?: boolean; signal?: AbortSignal } = {}) {
  const server = new WebSocketServer({
    host: '127.0.0.1', port: 0, verifyClient: () => options.accepts ?? true,
  });
  servers.push(server);
  await once(server, 'listening');
  const connector = createPipecatSttConnector({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, apiKey: KEY, model: 'parakeet',
  });
  const met = once(server, 'connection') as Promise<[ServerSocket, IncomingMessage]>;
  const starting = connector.startStream({ ...MICROPHONE, ...options.stream }, options.signal);
  const first = await Promise.race([met, starting.then(() => met)]);
  const [socket, request] = first;
  const audio: Buffer[] = [];
  const texts: string[] = [];
  socket.on('message', (data, isBinary) => {
    if (isBinary) audio.push(data as Buffer);
    else texts.push(String(data));
  });
  return {
    session: await starting, socket, request, audio, texts,
    say: (message: unknown): void => { socket.send(JSON.stringify(message)); },
  };
}

async function all(session: SttStreamSession): Promise<SttTranscriptChunk[]> {
  const chunks: SttTranscriptChunk[] = [];
  for await (const chunk of session.transcripts) chunks.push(chunk);
  return chunks;
}

describe('Pipecat speech-to-text', () => {
  it('sends the microphone as it is and hands on what is heard', async () => {
    const { session, socket, request, audio, texts, say } = await open({ stream: { language: 'en' } });
    expect(request.url).toBe('/v1/listen?language=en');
    expect(request.headers.authorization).toBe(`Bearer ${KEY}`);

    await session.writeAudio(Uint8Array.of(1, 0, 2, 0));
    say({ type: 'partial', text: 'Are you' });
    say({ type: 'final', text: 'Are you there?', startMs: 120, endMs: 900 });
    const heard = all(session);
    await session.endInput();
    await expect.poll(() => texts).toEqual(['{"type":"end"}']);
    expect(Buffer.concat(audio)).toEqual(Buffer.from([1, 0, 2, 0]));
    say({ type: 'final', text: 'Good night.' });
    socket.close(1000);

    await expect(heard).resolves.toEqual([
      { type: 'partial', text: 'Are you' },
      { type: 'final', text: 'Are you there?', utteranceFinal: true, startMs: 120, endMs: 900 },
      { type: 'final', text: 'Good night.', utteranceFinal: true },
    ]);
    await expect(session.writeAudio(Uint8Array.of(1, 0))).rejects.toThrow('closed');
  });

  it('gives mono sound at 16 kHz, whatever the source sends', async () => {
    const { session, audio } = await open({ stream: { sampleRateHz: 48_000, channels: 2 } });
    await session.writeAudio(new Uint8Array(48_000 * 4));
    await expect.poll(() => Buffer.concat(audio).byteLength).toBeGreaterThan(31_000);
    expect(Buffer.concat(audio).byteLength).toBeLessThanOrEqual(32_000);
  });

  it('keeps guesses to itself for a caller that wants none', async () => {
    const { session, say } = await open({ stream: { interimResults: false } });
    say({ type: 'partial', text: 'Are' });
    say({ type: 'final', text: 'Are you there?' });
    const { value } = await session.transcripts[Symbol.asyncIterator]().next();
    expect(value).toMatchObject({ type: 'final', text: 'Are you there?' });
  });

  it.each([
    ['a failure it was told of', (socket: ServerSocket) => socket.send('{"type":"error","message":"private words"}'), 'Pipecat could not write down the speech'],
    ['an answer it cannot read', (socket: ServerSocket) => socket.send('private words'), 'Pipecat sent an unreadable message'],
    ['a connection that ends early', (socket: ServerSocket) => socket.close(1000), 'Pipecat connection closed (1000)'],
  ])('ends with an error after %s, and never quotes it', async (_name, fail, message) => {
    const { session, socket } = await open();
    fail(socket);
    await expect(all(session)).rejects.toEqual(new Error(message));
  });

  it('hears nothing when the server refuses the connection', async () => {
    await expect(open({ accepts: false })).rejects.toThrow('Pipecat connection closed');
  });

  it('hangs up when the caller gives up', async () => {
    const controller = new AbortController();
    const { session, socket } = await open({ signal: controller.signal });
    const closed = once(socket, 'close');
    controller.abort();
    await closed;
    await expect(all(session)).resolves.toEqual([]);
  });

  it('refuses compressed audio', async () => {
    await expect(createPipecatSttConnector({ url: 'http://127.0.0.1:1', model: 'parakeet' })
      .startStream({ ...MICROPHONE, encoding: 'opus' })).rejects.toThrow('PCM16');
  });
});
