import http from 'node:http';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { WebSocketServer } from 'ws';
import { ApiVoiceWebSocketAdapter } from './voice-websocket.js';

it('enforces the downstream voice frame limit on the real transport and recovers after abuse', async () => {
  const received: number[] = [];
  const apiKey = 'invented-voice-transport-key';
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey,
    runtime: {
      maxFrameBytes: 64,
      attach(connection) {
        return connection.onMessage(raw => { received.push(Buffer.byteLength(raw)); });
      },
      stop() {},
    },
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const url = `ws://127.0.0.1:${address.port}/v1/voice/ws`;
  const sockets: WebSocket[] = [];
  try {
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } }); sockets.push(socket);
    await once(socket, 'open');
    socket.send('a'.repeat(64));
    await new Promise(resolve => setImmediate(resolve));
    const closed = once(socket, 'close');
    socket.send('b'.repeat(65));
    expect((await closed)[0]).toBe(1009);
    expect(received).toEqual([64]);
    const recovered = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } }); sockets.push(recovered);
    await once(recovered, 'open');
    recovered.send('c'.repeat(64));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(received).toEqual([64, 64]);
  } finally {
    for (const socket of sockets) socket.terminate();
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it.each([
  { cap: 'global', maxConnections: 1, maxConnectionsPerPrincipal: 2 },
  { cap: 'per-principal', maxConnections: 2, maxConnectionsPerPrincipal: 1 },
])('rejects connections above the $cap cap before runtime allocation and recovers', async ({
  maxConnections,
  maxConnectionsPerPrincipal,
}) => {
  let attached = 0;
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey: 'invented-voice-key',
    resourceLimits: {
      maxConnections,
      maxConnectionsPerPrincipal,
    },
    runtime: {
      attach() {
        attached += 1;
        return () => { attached -= 1; };
      },
      stop() {},
    },
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const url = `ws://127.0.0.1:${address.port}/v1/voice/ws`;
  const headers = { Authorization: 'Bearer invented-voice-key' };
  const sockets: WebSocket[] = [];
  try {
    const admitted = new WebSocket(url, { headers }); sockets.push(admitted);
    await once(admitted, 'open');
    expect(attached).toBe(1);

    const rejected = new WebSocket(url, { headers }); sockets.push(rejected);
    rejected.on('error', () => {});
    const [, response] = await once(rejected, 'unexpected-response');
    expect(response.statusCode).toBe(503);
    response.resume();
    expect(attached).toBe(1);

    admitted.close();
    await once(admitted, 'close');
    expect(attached).toBe(0);

    const recovered = new WebSocket(url, { headers }); sockets.push(recovered);
    await once(recovered, 'open');
    expect(attached).toBe(1);
  } finally {
    for (const socket of sockets) {
      socket.on('error', () => {});
      socket.terminate();
    }
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('answers RFC pings through the owned output path when automatic pong is disabled', async () => {
  const apiKey = 'invented-pong-ownership-key';
  const adapter = new ApiVoiceWebSocketAdapter({ apiKey });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/v1/voice/ws`, {
    autoPong: false,
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  try {
    await once(socket, 'open');
    const pong = once(socket, 'pong');
    socket.ping(Buffer.from('owned-pong'));
    const winner = await Promise.race([
      pong.then(args => ({ type: 'pong' as const, args })),
      new Promise<{ type: 'timeout'; args: [] }>(resolve => {
        setTimeout(() => resolve({ type: 'timeout', args: [] }), 250);
      }),
    ]);
    expect(winner.type).toBe('pong');
    expect(winner.args[0]).toEqual(Buffer.from('owned-pong'));
  } finally {
    socket.terminate();
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('terminates an authenticated unread peer before RFC pong output exceeds its byte budget', async () => {
  const webSocketServer = new WebSocketServer({ noServer: true, autoPong: false });
  const originalHandleUpgrade = webSocketServer.handleUpgrade.bind(webSocketServer);
  webSocketServer.handleUpgrade = ((request, socket, head, callback) => {
    originalHandleUpgrade(request, socket, head, (serverSocket, upgradedRequest) => {
      let simulatedNativeBytes = 0;
      Object.defineProperty(serverSocket, 'bufferedAmount', {
        configurable: true,
        get: () => simulatedNativeBytes,
      });
      serverSocket.pong = ((data: Buffer) => {
        simulatedNativeBytes += data.byteLength + 2;
        // Deliberately retain the native callback: this models an authenticated
        // peer that stops reading while continuing to send legal pings.
      }) as typeof serverSocket.pong;
      callback(serverSocket, upgradedRequest);
    });
  }) as typeof webSocketServer.handleUpgrade;

  let attached = 0;
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey: 'invented-voice-key',
    createWebSocketServer: () => webSocketServer,
    resourceLimits: {
      maxBufferedBytes: 64,
      maxPendingWrites: 32,
      outputTimeoutMs: 5_000,
    },
    runtime: {
      attach() {
        attached += 1;
        return () => { attached -= 1; };
      },
      stop() {},
    },
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const url = `ws://127.0.0.1:${address.port}/v1/voice/ws`;
  const headers = { Authorization: 'Bearer invented-voice-key' };
  const sockets: WebSocket[] = [];
  try {
    const abusive = new WebSocket(url, { headers, autoPong: false }); sockets.push(abusive);
    await once(abusive, 'open');
    const closed = once(abusive, 'close');
    for (let index = 0; index < 32 && abusive.readyState === WebSocket.OPEN; index += 1) {
      abusive.ping(Buffer.alloc(8));
    }
    await closed;
    expect(attached).toBe(0);

    const recovered = new WebSocket(url, { headers, autoPong: false }); sockets.push(recovered);
    await once(recovered, 'open');
    expect(attached).toBe(1);
  } finally {
    for (const socket of sockets) {
      socket.on('error', () => {});
      socket.terminate();
    }
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
