import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BoundedWebSocketOutput,
  WEBSOCKET_AUTOMATIC_CLOSE_RESERVE_BYTES,
  WEBSOCKET_MAX_PENDING_BYTES,
  WEBSOCKET_OUTPUT_HARD_LIMIT_BYTES,
} from './bounded-websocket-output.js';

interface RawHarness {
  server: Server;
  socket: Socket;
  failures: string[];
}

function maskedFrame(opcode: number, payload: Buffer): Buffer {
  if (payload.byteLength > 125) throw new Error('control-frame fixture exceeds RFC 6455 maximum');
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const frame = Buffer.alloc(2 + mask.byteLength + payload.byteLength);
  frame[0] = 0x80 | opcode;
  frame[1] = 0x80 | payload.byteLength;
  mask.copy(frame, 2);
  for (let index = 0; index < payload.byteLength; index += 1) {
    frame[6 + index] = payload[index]! ^ mask[index % mask.byteLength]!;
  }
  return frame;
}

async function openRawHarness(): Promise<RawHarness> {
  const failures: string[] = [];
  const server = createServer();
  const webSockets = new WebSocketServer({ noServer: true, autoPong: false, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    webSockets.handleUpgrade(request, socket, head, webSocket => {
      const output = new BoundedWebSocketOutput(webSocket, {
        maxFrameBytes: 1,
        maxPendingFrames: 1,
        maxPendingBytes: 1,
        writeTimeoutMs: 1_000,
      }, reason => failures.push(reason));
      webSocket.on('error', () => undefined);
      webSocket.once('close', () => output.closed());
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing websocket test address');
  const socket = connect(address.port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write([
    'GET / HTTP/1.1',
    `Host: 127.0.0.1:${address.port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==',
    '',
    '',
  ].join('\r\n'));
  let handshake = Buffer.alloc(0);
  while (handshake.indexOf('\r\n\r\n') < 0) {
    const [chunk] = await once(socket, 'data') as [Buffer];
    handshake = Buffer.concat([handshake, chunk]);
  }
  expect(handshake.subarray(0, 12).toString('latin1')).toBe('HTTP/1.1 101');
  return { server, socket, failures };
}

async function readServerFrame(socket: Socket): Promise<Buffer> {
  let frame = Buffer.alloc(0);
  while (frame.byteLength < 2) {
    const [chunk] = await once(socket, 'data') as [Buffer];
    frame = Buffer.concat([frame, chunk]);
  }
  const payloadLength = frame[1]! & 0x7f;
  const headerBytes = payloadLength === 126 ? 4 : payloadLength === 127 ? 10 : 2;
  if (payloadLength >= 126) throw new Error('close reply fixture received an oversized frame');
  while (frame.byteLength < headerBytes + payloadLength) {
    const [chunk] = await once(socket, 'data') as [Buffer];
    frame = Buffer.concat([frame, chunk]);
  }
  return frame.subarray(0, headerBytes + payloadLength);
}

async function openHarness(maxPendingBytes: number): Promise<{
  server: Server;
  client: WebSocket;
  failures: string[];
  output: BoundedWebSocketOutput;
}> {
  const failures: string[] = [];
  let output!: BoundedWebSocketOutput;
  const server = createServer();
  const webSockets = new WebSocketServer({
    server,
    autoPong: false,
    maxPayload: 1_024,
    perMessageDeflate: false,
  });
  webSockets.on('connection', socket => {
    output = new BoundedWebSocketOutput(socket, {
      maxFrameBytes: 1_024,
      maxPendingFrames: 2,
      maxPendingBytes,
      writeTimeoutMs: 1_000,
    }, reason => failures.push(reason));
    socket.on('ping', data => output.pong(data));
    socket.once('close', () => output.closed());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing websocket test address');
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await once(client, 'open');
  return { server, client, failures, output };
}

describe('BoundedWebSocketOutput', () => {
  const harnesses: Array<Awaited<ReturnType<typeof openHarness>>> = [];

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) {
      harness.client.terminate();
      await new Promise<void>(resolve => harness.server.close(() => resolve()));
    }
  });

  it('budgets explicit protocol ping and manual pong at the complete wire-frame boundary', async () => {
    const accepted = await openHarness(15);
    harnesses.push(accepted);
    const ping = once(accepted.client, 'ping');
    expect(accepted.output.ping(Buffer.of(1))).toBe(true);
    await ping;

    const pong = once(accepted.client, 'pong');
    accepted.client.ping(Buffer.of(1));
    await pong;
    expect(accepted.failures).toEqual([]);

    accepted.client.ping(Buffer.alloc(2));
    await once(accepted.client, 'close');
    expect(accepted.failures).toEqual(['websocket output pressure exceeded']);

    const recovered = await openHarness(15);
    harnesses.push(recovered);
    const recoveredPong = once(recovered.client, 'pong');
    recovered.client.ping(Buffer.of(2));
    await recoveredPong;
    expect(recovered.failures).toEqual([]);
  });

  it('enforces exact and one-over data frames, including fragmented output', async () => {
    const accepted = await openHarness(1_052);
    harnesses.push(accepted);
    const message = once(accepted.client, 'message');
    expect(accepted.output.send(Buffer.alloc(512), { binary: true, fin: false })).toBe(true);
    expect(accepted.output.send(Buffer.alloc(512), { binary: true, fin: true })).toBe(true);
    const [raw] = await message;
    expect(raw).toHaveLength(1_024);

    expect(accepted.output.send(Buffer.alloc(1_025))).toBe(false);
    await once(accepted.client, 'close');
    expect(accepted.failures).toEqual(['websocket output pressure exceeded']);

    const fragmentedOver = await openHarness(1_052);
    harnesses.push(fragmentedOver);
    expect(fragmentedOver.output.send(Buffer.alloc(513), { binary: true, fin: false })).toBe(true);
    expect(fragmentedOver.output.send(Buffer.alloc(512), { binary: true, fin: true })).toBe(false);
    await once(fragmentedOver.client, 'close');
    expect(fragmentedOver.failures).toEqual(['websocket output pressure exceeded']);

    const recovered = await openHarness(1_052);
    harnesses.push(recovered);
    const recoveredMessage = once(recovered.client, 'message');
    expect(recovered.output.send(Buffer.alloc(1_024))).toBe(true);
    await recoveredMessage;
  });

  it('charges close output until the terminal socket event', async () => {
    const exact = await openHarness(17);
    harnesses.push(exact);
    exact.output.close(1_000, 'x');
    const [exactCode] = await once(exact.client, 'close');
    expect(exactCode).toBe(1_000);
    expect(exact.failures).toEqual([]);

    const oneOver = await openHarness(16);
    harnesses.push(oneOver);
    oneOver.output.close(1_000, 'x');
    const [oneOverCode] = await once(oneOver.client, 'close');
    expect(oneOverCode).toBe(1_006);
    expect(oneOver.failures).toEqual(['websocket output pressure exceeded']);
  });

  it.each([
    {
      name: 'maximum peer close',
      frame: maskedFrame(0x08, Buffer.concat([
        Buffer.from([0x03, 0xe8]),
        Buffer.alloc(123, 0x61),
      ])),
    },
    {
      name: 'protocol-error close',
      // Client-to-server frames must be masked. `ws` emits a 1002 close reply.
      frame: Buffer.from([0x81, 0x01, 0x61]),
    },
  ])('reserves one bounded automatic $name reply with maxPendingBytes=1', async ({ frame }) => {
    const harness = await openRawHarness();
    try {
      harness.socket.write(frame);
      const reply = await readServerFrame(harness.socket);
      expect(reply[0]! & 0x0f).toBe(0x08);
      expect(reply.byteLength).toBeLessThanOrEqual(WEBSOCKET_AUTOMATIC_CLOSE_RESERVE_BYTES);
      expect(1 + reply.byteLength).toBeLessThanOrEqual(
        1 + WEBSOCKET_AUTOMATIC_CLOSE_RESERVE_BYTES,
      );
      expect(WEBSOCKET_OUTPUT_HARD_LIMIT_BYTES).toBe(
        WEBSOCKET_MAX_PENDING_BYTES + WEBSOCKET_AUTOMATIC_CLOSE_RESERVE_BYTES,
      );
      expect(harness.failures).toEqual([]);
    } finally {
      harness.socket.destroy();
      await new Promise<void>(resolve => harness.server.close(() => resolve()));
    }
  });
});
