import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import WebSocket from 'ws';
import { WebSocketServer } from 'ws';
import { ApiVoiceWebSocketAdapter } from './voice-websocket.js';

async function sendRawUpgrade(port: number, request: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error('raw upgrade response timed out'));
    }, 1_000);
    socket.on('connect', () => socket.end(request));
    socket.on('data', chunk => chunks.push(Buffer.from(chunk)));
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timeout);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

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

it('releases authenticated admission after every malformed raw upgrade and admits the next valid client', async () => {
  const apiKey = 'invented-malformed-upgrade-key';
  let attached = 0;
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey,
    resourceLimits: { maxConnections: 1, maxConnectionsPerPrincipal: 1 },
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
  const malformed = [
    'GET /v1/voice/ws HTTP/1.1',
    `Host: 127.0.0.1:${address.port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: invalid',
    `Authorization: Bearer ${apiKey}`,
    '',
    '',
  ].join('\r\n');
  let valid: WebSocket | undefined;
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await sendRawUpgrade(address.port, malformed);
      expect(response).toMatch(/^HTTP\/1\.1 400 /);
      expect(attached).toBe(0);
    }

    valid = new WebSocket(`ws://127.0.0.1:${address.port}/v1/voice/ws`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    await once(valid, 'open');
    expect(attached).toBe(1);
  } finally {
    valid?.terminate();
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('routes peer close replies through the byte owner and recovers after over-budget close output', async () => {
  const apiKey = 'invented-close-ownership-key';
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey,
    resourceLimits: {
      maxConnections: 1,
      maxConnectionsPerPrincipal: 1,
      maxBufferedBytes: 1,
    },
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const url = `ws://127.0.0.1:${address.port}/v1/voice/ws`;
  const headers = { Authorization: `Bearer ${apiKey}` };
  const sockets: WebSocket[] = [];
  try {
    const peerClose = new WebSocket(url, { headers }); sockets.push(peerClose);
    await once(peerClose, 'open');
    const closed = once(peerClose, 'close');
    peerClose.close(1000);
    expect((await closed)[0]).toBe(1006);

    const recovered = new WebSocket(url, { headers }); sockets.push(recovered);
    await once(recovered, 'open');
    expect(recovered.readyState).toBe(WebSocket.OPEN);
  } finally {
    for (const socket of sockets) {
      socket.on('error', () => {});
      socket.terminate();
    }
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('times out an incomplete authenticated upgrade, releases admission, and recovers', async () => {
  const apiKey = 'invented-incomplete-upgrade-key';
  let verificationCalls = 0;
  let firstVerificationStarted!: () => void;
  const firstVerification = new Promise<void>(resolve => { firstVerificationStarted = resolve; });
  const webSocketServer = new WebSocketServer({
    noServer: true,
    autoPong: false,
    verifyClient(_info, done) {
      verificationCalls += 1;
      if (verificationCalls === 1) {
        firstVerificationStarted();
        return;
      }
      done(true);
    },
  });
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey,
    createWebSocketServer: () => webSocketServer,
    resourceLimits: {
      maxConnections: 1,
      maxConnectionsPerPrincipal: 1,
      outputTimeoutMs: 20,
    },
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const url = `ws://127.0.0.1:${address.port}/v1/voice/ws`;
  const headers = { Authorization: `Bearer ${apiKey}` };
  const sockets: WebSocket[] = [];
  try {
    const stalled = new WebSocket(url, { headers }); sockets.push(stalled);
    const stalledTerminal = new Promise<void>(resolve => {
      stalled.once('error', () => resolve());
      stalled.once('close', () => resolve());
    });
    await firstVerification;
    await stalledTerminal;

    const recovered = new WebSocket(url, { headers }); sockets.push(recovered);
    await once(recovered, 'open');
    expect(verificationCalls).toBe(2);
  } finally {
    for (const socket of sockets) {
      socket.on('error', () => {});
      socket.terminate();
    }
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('releases admission after repeated authenticated upgrades abort during verification', async () => {
  const apiKey = 'invented-aborted-upgrade-key';
  let verificationCalls = 0;
  const webSocketServer = new WebSocketServer({
    noServer: true,
    autoPong: false,
    verifyClient(_info, done) {
      verificationCalls += 1;
      if (verificationCalls > 3) done(true);
    },
  });
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey,
    createWebSocketServer: () => webSocketServer,
    resourceLimits: {
      maxConnections: 1,
      maxConnectionsPerPrincipal: 1,
      outputTimeoutMs: 20,
    },
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  const serverSockets = new Set<net.Socket>();
  server.on('connection', (socket) => {
    serverSockets.add(socket);
    socket.once('close', () => serverSockets.delete(socket));
  });
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const url = `ws://127.0.0.1:${address.port}/v1/voice/ws`;
  const headers = { Authorization: `Bearer ${apiKey}` };
  const request = [
    'GET /v1/voice/ws HTTP/1.1',
    `Host: 127.0.0.1:${address.port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    `Authorization: Bearer ${apiKey}`,
    '',
    '',
  ].join('\r\n');
  const sockets: WebSocket[] = [];
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const aborted = net.connect(address.port, '127.0.0.1');
      aborted.on('error', () => {});
      await once(aborted, 'connect');
      aborted.write(request);
      await vi.waitFor(() => expect(verificationCalls).toBe(attempt + 1));
      aborted.destroy();
      await vi.waitFor(() => expect(serverSockets.size).toBe(0));
    }

    const recovered = new WebSocket(url, { headers }); sockets.push(recovered);
    await once(recovered, 'open');
    expect(verificationCalls).toBe(4);
  } finally {
    const closed = sockets
      .filter(socket => socket.readyState !== WebSocket.CLOSED)
      .map(socket => new Promise<void>(resolve => socket.once('close', () => resolve())));
    for (const socket of sockets) {
      socket.on('error', () => {});
      socket.terminate();
    }
    await Promise.all(closed);
    for (const socket of serverSockets) socket.destroy();
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('terminates and joins an authenticated upgrade pending during shutdown', async () => {
  const apiKey = 'invented-stop-upgrade-key';
  let verificationStarted!: () => void;
  const started = new Promise<void>(resolve => { verificationStarted = resolve; });
  const webSocketServer = new WebSocketServer({
    noServer: true,
    autoPong: false,
    verifyClient(_info, _done) {
      verificationStarted();
    },
  });
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey,
    createWebSocketServer: () => webSocketServer,
    resourceLimits: { maxConnections: 1, maxConnectionsPerPrincipal: 1 },
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const pending = new WebSocket(`ws://127.0.0.1:${address.port}/v1/voice/ws`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  pending.on('error', () => {});
  try {
    await started;
    const terminal = new Promise<void>(resolve => {
      pending.once('error', () => resolve());
      pending.once('close', () => resolve());
    });
    await adapter.stop();
    await terminal;
    expect(pending.readyState).toBe(WebSocket.CLOSED);
  } finally {
    pending.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('routes protocol-error close output through the byte owner and releases admission', async () => {
  const apiKey = 'invented-protocol-close-key';
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey,
    resourceLimits: {
      maxConnections: 1,
      maxConnectionsPerPrincipal: 1,
      maxBufferedBytes: 1,
    },
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => adapter.handleUpgrade(request, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const url = `ws://127.0.0.1:${address.port}/v1/voice/ws`;
  const headers = { Authorization: `Bearer ${apiKey}` };
  const sockets: WebSocket[] = [];
  try {
    const abusive = new WebSocket(url, { headers }); sockets.push(abusive);
    await once(abusive, 'open');
    const closed = once(abusive, 'close');
    const transport = (abusive as unknown as { _socket: net.Socket })._socket;
    // Client-to-server frames must be masked. This deliberately unmasked text
    // frame exercises ws's protocol-error close path.
    transport.write(Buffer.from([0x81, 0x01, 0x61]));
    expect((await closed)[0]).toBe(1006);

    const recovered = new WebSocket(url, { headers }); sockets.push(recovered);
    await once(recovered, 'open');
    expect(recovered.readyState).toBe(WebSocket.OPEN);
  } finally {
    for (const socket of sockets) {
      socket.on('error', () => {});
      socket.terminate();
    }
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('releases pending admission when the websocket upgrader throws synchronously', async () => {
  const apiKey = 'invented-throwing-upgrade-key';
  let throws = 0;
  const throwingWebSocketServer = fromAny({
    handleUpgrade() {
      throw new Error('invented upgrade failure');
    },
    close(callback: (error?: Error) => void) {
      callback();
    },
  });
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey,
    createWebSocketServer: () => throwingWebSocketServer,
    resourceLimits: { maxConnections: 1, maxConnectionsPerPrincipal: 1 },
  });
  const server = http.createServer((_request, response) => response.end('healthy'));
  server.on('upgrade', (request, socket, head) => {
    try {
      adapter.handleUpgrade(request, socket, head);
    } catch {
      throws += 1;
      socket.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const request = [
    'GET /v1/voice/ws HTTP/1.1',
    `Host: 127.0.0.1:${address.port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    `Authorization: Bearer ${apiKey}`,
    '',
    '',
  ].join('\r\n');
  try {
    await sendRawUpgrade(address.port, request);
    await sendRawUpgrade(address.port, request);
    expect(throws).toBe(2);
  } finally {
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('owns concurrent successful and malformed authenticated upgrades independently', async () => {
  const apiKey = 'invented-concurrent-upgrade-key';
  let attached = 0;
  const adapter = new ApiVoiceWebSocketAdapter({
    apiKey,
    resourceLimits: { maxConnections: 2, maxConnectionsPerPrincipal: 2 },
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
  const malformed = [
    'GET /v1/voice/ws HTTP/1.1',
    `Host: 127.0.0.1:${address.port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: invalid',
    `Authorization: Bearer ${apiKey}`,
    '',
    '',
  ].join('\r\n');
  const valid = new WebSocket(`ws://127.0.0.1:${address.port}/v1/voice/ws`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  try {
    const malformedResponse = sendRawUpgrade(address.port, malformed);
    await once(valid, 'open');
    expect(await malformedResponse).toMatch(/^HTTP\/1\.1 400 /);
    expect(attached).toBe(1);

    valid.terminate();
    await once(valid, 'close');
    expect(attached).toBe(0);
  } finally {
    valid.on('error', () => {});
    valid.terminate();
    await adapter.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
