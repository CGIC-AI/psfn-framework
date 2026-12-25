import http from 'node:http';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type {
  StreamingSttConnector,
  SttStreamSession,
} from '../../primitives/voice/connectors/stt/types.js';
import type { StreamingTtsConnector } from '../../primitives/voice/connectors/tts/types.js';
import { WebSocketVoiceRuntime } from '../../primitives/voice/transports/websocket/runtime.js';
import { WebSocketVoiceServer } from '../../primitives/voice/transports/websocket/server.js';
import { serializeVoiceWireFrame } from '../../primitives/voice/transports/websocket/serializer.js';
import {
  VOICE_WIRE_PROTOCOL,
  type WebSocketVoiceConnection,
  type VoiceWireOutboundFrame,
} from '../../primitives/voice/transports/websocket/types.js';
import {
  GatewayBufferedDeepgramSttConnector,
} from './voice-websocket-runtime.js';
import {
  ApiVoiceWebSocketAdapter,
  type VoiceWebSocketRuntime,
} from './voice-websocket.js';

const API_KEY = 'invented-resource-matrix-key';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

function silentSttSession(onAudio: () => void): SttStreamSession {
  const finished = deferred();
  let closed = false;
  const finish = (): void => {
    if (closed) return;
    closed = true;
    finished.resolve();
  };
  return {
    transcripts: (async function* silent() { await finished.promise; })(),
    writeAudio: async () => { onAudio(); },
    endInput: async () => { finish(); },
    cancel: async () => { finish(); },
  };
}

function createRuntime(
  stt: StreamingSttConnector,
  counters: { model: number; tts: number },
  maxPendingFrames = 128,
  runtimeLimits: {
    maxActiveSessions?: number;
    maxActiveSessionsPerConnection?: number;
  } = {},
): VoiceWebSocketRuntime {
  const connections = new Map<string, WebSocketVoiceConnection>();
  const tts: StreamingTtsConnector = {
    id: 'tts-resource-test',
    synthesizeBuffer: async () => Buffer.alloc(0),
    synthesizeStream: async () => {
      counters.tts += 1;
      return {
        audio: (async function* emptyAudio() {})(),
        cancel: async () => {},
      };
    },
  };
  const core = new WebSocketVoiceRuntime({
    stt,
    tts,
    security: {
      validatePcmAudio: () => {},
      validateTranscriptText: text => text,
      validateTtsInputText: text => text,
      validateTtsAudioChunk: (chunk, total) => total + chunk.byteLength,
    },
    onAssistantTurn: async () => {
      counters.model += 1;
      return { text: '' };
    },
    emitFrame(session, frame) {
      connections.get(session.connectionId)?.send(serializeVoiceWireFrame(frame));
    },
    sttConfig: {
      sampleRateHz: 48_000,
      channels: 1,
      encoding: 'pcm_s16le',
      interimResults: true,
    },
    ...runtimeLimits,
  });
  const transport = new WebSocketVoiceServer(
    {
      maxFrameBytes: 1024,
      maxPendingFrames,
      maxPendingControlFrames: 8,
      sessionTimeoutMs: 30_000,
    },
    {
      onFrame: (session, frame) => core.handleFrame(session, frame),
      onSessionClose: async (session) => {
        connections.delete(session.connectionId);
        await core.closeConnection(session.connectionId);
      },
    },
  );
  return {
    maxFrameBytes: 1024,
    attach(connection) {
      connections.set(connection.id, connection);
      const detach = transport.attach(connection);
      return () => {
        detach();
        connections.delete(connection.id);
        void core.closeConnection(connection.id);
      };
    },
    async stop() {
      transport.stop();
      await core.stop();
      connections.clear();
    },
  };
}

async function startHarness(
  runtime: VoiceWebSocketRuntime,
  options: {
    webSocketServer?: WebSocketServer;
    maxPendingWrites?: number;
    maxBufferedBytes?: number;
  } = {},
) {
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey: API_KEY,
    runtime,
    ...(options.webSocketServer ? { createWebSocketServer: () => options.webSocketServer } : {}),
    ...(options.maxPendingWrites || options.maxBufferedBytes
      ? { resourceLimits: {
        ...(options.maxPendingWrites ? { maxPendingWrites: options.maxPendingWrites } : {}),
        ...(options.maxBufferedBytes ? { maxBufferedBytes: options.maxBufferedBytes } : {}),
      } }
      : {}),
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const url = `ws://127.0.0.1:${address.port}/v1/voice/ws`;
  return {
    connect: async (): Promise<WebSocket> => {
      const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${API_KEY}` } });
      await once(socket, 'open');
      return socket;
    },
    close: async (): Promise<void> => {
      await adapter.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function collectJsonFrames(socket: WebSocket): VoiceWireOutboundFrame[] {
  const frames: VoiceWireOutboundFrame[] = [];
  socket.on('message', (raw, isBinary) => {
    if (!isBinary) frames.push(JSON.parse(raw.toString()) as VoiceWireOutboundFrame);
  });
  return frames;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

it('bounds 64 rapid distinct starts before provider allocation and recovers on a fresh client', async () => {
  const startGate = deferred();
  let providerStarts = 0;
  let audioWrites = 0;
  const counters = { model: 0, tts: 0 };
  const stt: StreamingSttConnector = {
    id: 'gated-resource-test',
    startStream: async () => {
      providerStarts += 1;
      await startGate.promise;
      return silentSttSession(() => { audioWrites += 1; });
    },
  };
  const harness = await startHarness(createRuntime(stt, counters), { maxPendingWrites: 128 });
  const sockets: WebSocket[] = [];
  try {
    const socket = await harness.connect(); sockets.push(socket);
    const frames = collectJsonFrames(socket);
    for (let index = 0; index < 64; index += 1) {
      socket.send(JSON.stringify({
        wire: VOICE_WIRE_PROTOCOL,
        type: 'session.start',
        sessionId: `session-${index}`,
      }));
    }
    await waitFor(() => providerStarts === 1, 'first provider allocation');
    expect({ providerStarts, audioWrites, ...counters }).toEqual({
      providerStarts: 1,
      audioWrites: 0,
      model: 0,
      tts: 0,
    });

    startGate.resolve();
    await waitFor(() => frames.length === 64, 'bounded start responses');
    expect(providerStarts).toBe(1);
    expect(frames.filter(frame => frame.type === 'ack')).toHaveLength(1);
    expect(frames.filter(frame => frame.type === 'error')).toHaveLength(63);

    socket.send(serializeVoiceWireFrame({
      wire: VOICE_WIRE_PROTOCOL,
      type: 'audio.chunk',
      sessionId: 'session-63',
      seq: 0,
      audio: new Uint8Array([1]),
    }));
    await waitFor(() => frames.length === 65, 'rejected-session audio response');
    expect(audioWrites).toBe(0);

    socket.send(serializeVoiceWireFrame({
      wire: VOICE_WIRE_PROTOCOL,
      type: 'audio.chunk',
      sessionId: 'session-0',
      seq: 1,
      audio: new Uint8Array([1]),
    }));
    await waitFor(() => frames.length === 66, 'accepted-session audio response');
    expect(audioWrites).toBe(1);

    const recovered = await harness.connect(); sockets.push(recovered);
    const recoveredFrames = collectJsonFrames(recovered);
    recovered.send(JSON.stringify({
      wire: VOICE_WIRE_PROTOCOL,
      type: 'session.start',
      sessionId: 'fresh-session',
    }));
    await waitFor(() => recoveredFrames.length === 1, 'fresh session acknowledgement');
    expect(providerStarts).toBe(2);
  } finally {
    for (const socket of sockets) socket.terminate();
    await harness.close();
  }
});

it('admits exactly one of two concurrent authenticated starts before provider allocation', async () => {
  const startGate = deferred();
  let providerStarts = 0;
  const counters = { model: 0, tts: 0 };
  const stt: StreamingSttConnector = {
    id: 'concurrent-start-resource-test',
    startStream: async () => {
      providerStarts += 1;
      await startGate.promise;
      return silentSttSession(() => {});
    },
  };
  const harness = await startHarness(createRuntime(stt, counters, 128, {
    maxActiveSessions: 1,
    maxActiveSessionsPerConnection: 1,
  }));
  const sockets: WebSocket[] = [];
  try {
    const first = await harness.connect(); sockets.push(first);
    const second = await harness.connect(); sockets.push(second);
    const firstFrames = collectJsonFrames(first);
    const secondFrames = collectJsonFrames(second);

    first.send(JSON.stringify({
      wire: VOICE_WIRE_PROTOCOL,
      type: 'session.start',
      sessionId: 'concurrent-first',
    }));
    second.send(JSON.stringify({
      wire: VOICE_WIRE_PROTOCOL,
      type: 'session.start',
      sessionId: 'concurrent-second',
    }));

    await waitFor(() => providerStarts === 1, 'single concurrent provider allocation');
    expect([...firstFrames, ...secondFrames]).toHaveLength(1);
    expect([...firstFrames, ...secondFrames][0]).toEqual(expect.objectContaining({
      type: 'error',
      code: 'RESOURCE_EXHAUSTED',
    }));
    startGate.resolve();
    await waitFor(() => firstFrames.length + secondFrames.length === 2, 'concurrent start responses');
    expect([...firstFrames, ...secondFrames].filter(frame => frame.type === 'ack')).toHaveLength(1);
    expect({ providerStarts, ...counters }).toEqual({ providerStarts: 1, model: 0, tts: 0 });

    const closed = sockets.map(socket => once(socket, 'close'));
    for (const socket of sockets) socket.terminate();
    await Promise.all(closed);

    const recovered = await harness.connect(); sockets.push(recovered);
    const recoveredFrames = collectJsonFrames(recovered);
    recovered.send(JSON.stringify({
      wire: VOICE_WIRE_PROTOCOL,
      type: 'session.start',
      sessionId: 'concurrent-recovered',
    }));
    await waitFor(() => recoveredFrames.length === 1, 'concurrent-start recovery');
    expect(providerStarts).toBe(2);
  } finally {
    for (const socket of sockets) socket.terminate();
    await harness.close();
  }
});

it('shares exact callback capacity across data output and an authenticated application-ping flood', async () => {
  let retainedWrites = 0;
  const webSocketServer = new WebSocketServer({ noServer: true, autoPong: false });
  const originalHandleUpgrade = webSocketServer.handleUpgrade.bind(webSocketServer);
  webSocketServer.handleUpgrade = ((request, socket, head, callback) => {
    originalHandleUpgrade(request, socket, head, (serverSocket, upgradedRequest) => {
      serverSocket.send = (() => { retainedWrites += 1; }) as typeof serverSocket.send;
      callback(serverSocket, upgradedRequest);
    });
  }) as typeof webSocketServer.handleUpgrade;
  let providerStarts = 0;
  let audioWrites = 0;
  const counters = { model: 0, tts: 0 };
  const stt: StreamingSttConnector = {
    id: 'mixed-output-test',
    startStream: async () => {
      providerStarts += 1;
      return silentSttSession(() => { audioWrites += 1; });
    },
  };
  const harness = await startHarness(createRuntime(stt, counters), {
    webSocketServer,
    maxPendingWrites: 3,
  });
  const sockets: WebSocket[] = [];
  try {
    const socket = await harness.connect(); sockets.push(socket);
    socket.send(JSON.stringify({ wire: VOICE_WIRE_PROTOCOL, type: 'session.start', sessionId: 'mixed' }));
    socket.send(serializeVoiceWireFrame({
      wire: VOICE_WIRE_PROTOCOL,
      type: 'audio.chunk',
      sessionId: 'mixed',
      seq: 0,
      audio: new Uint8Array([1]),
    }));
    socket.send(JSON.stringify({ wire: VOICE_WIRE_PROTOCOL, type: 'ping', sessionId: 'mixed' }));
    await waitFor(() => retainedWrites === 3, 'exact mixed output capacity');
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect({ providerStarts, audioWrites, ...counters }).toEqual({
      providerStarts: 1,
      audioWrites: 1,
      model: 0,
      tts: 0,
    });

    const closed = once(socket, 'close');
    for (let index = 0; index < 64; index += 1) {
      socket.send(JSON.stringify({ wire: VOICE_WIRE_PROTOCOL, type: 'ping', sessionId: 'mixed' }));
    }
    await closed;
    expect(retainedWrites).toBe(3);

    const recovered = await harness.connect(); sockets.push(recovered);
    expect(recovered.readyState).toBe(WebSocket.OPEN);
    expect({ providerStarts, audioWrites, ...counters }).toEqual({
      providerStarts: 1,
      audioWrites: 1,
      model: 0,
      tts: 0,
    });
  } finally {
    for (const socket of sockets) socket.terminate();
    await harness.close();
  }
});

it('accounts 4,096 authenticated one-byte PCM frames linearly, rejects one-over, and recovers', async () => {
  const connector = new GatewayBufferedDeepgramSttConnector(
    { transcribeWav: async () => '' },
    8 * 1024 * 1024,
    4_096,
  );
  let providerStarts = 0;
  const stt: StreamingSttConnector = {
    id: connector.id,
    startStream: async (config, signal) => {
      providerStarts += 1;
      return await connector.startStream(config, signal);
    },
  };
  const counters = { model: 0, tts: 0 };
  const harness = await startHarness(createRuntime(stt, counters, 4_096), {
    maxPendingWrites: 8_192,
    maxBufferedBytes: 2 * 1024 * 1024,
  });
  const sockets: WebSocket[] = [];
  try {
    const socket = await harness.connect(); sockets.push(socket);
    const frames = collectJsonFrames(socket);
    socket.send(JSON.stringify({ wire: VOICE_WIRE_PROTOCOL, type: 'session.start', sessionId: 'tiny' }));
    await waitFor(() => frames.length === 1, 'tiny session start');

    const startedAt = performance.now();
    for (let seq = 0; seq < 4_096; seq += 1) {
      socket.send(serializeVoiceWireFrame({
        wire: VOICE_WIRE_PROTOCOL,
        type: 'audio.chunk',
        sessionId: 'tiny',
        seq,
        audio: new Uint8Array([seq & 0xff]),
      }));
    }
    await waitFor(() => frames.length === 4_097, 'exact tiny-frame capacity');
    const elapsedMs = performance.now() - startedAt;
    expect(connector.getPcmAccountingSnapshot()).toEqual({
      operations: 4_096,
      acceptedChunks: 4_096,
      acceptedBytes: 4_096,
    });
    expect(elapsedMs).toBeLessThan(10_000);

    socket.send(serializeVoiceWireFrame({
      wire: VOICE_WIRE_PROTOCOL,
      type: 'audio.chunk',
      sessionId: 'tiny',
      seq: 4_096,
      audio: new Uint8Array([1]),
    }));
    await waitFor(() => frames.length === 4_098, 'one-over tiny-frame rejection');
    expect(frames.at(-1)).toEqual(expect.objectContaining({ type: 'error' }));
    expect(connector.getPcmAccountingSnapshot()).toEqual({
      operations: 4_097,
      acceptedChunks: 4_096,
      acceptedBytes: 4_096,
    });

    const recovered = await harness.connect(); sockets.push(recovered);
    const recoveredFrames = collectJsonFrames(recovered);
    recovered.send(JSON.stringify({ wire: VOICE_WIRE_PROTOCOL, type: 'session.start', sessionId: 'fresh' }));
    await waitFor(() => recoveredFrames.length === 1, 'fresh tiny-frame session');
    expect(providerStarts).toBe(2);
    expect(counters).toEqual({ model: 0, tts: 0 });
  } finally {
    for (const socket of sockets) socket.terminate();
    await harness.close();
  }
});
