import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { BoundedWebSocketOutput } from './bounded-websocket-output.js';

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
});
