import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { WEBSOCKET_OUTPUT_LIMITS } from '../../shared/net/bounded-websocket-output.js';
import { GardenAdminTransportProxy } from './transport-client.js';

interface RawUpgrade {
  socket: Socket;
  status: Promise<number>;
}

async function listen(server: Server, target: number | string): Promise<void> {
  server.listen(target, typeof target === 'number' ? '127.0.0.1' : undefined);
  await once(server, 'listening');
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

function rawUpgrade(port: number, key?: string): RawUpgrade {
  const socket = connect(port, '127.0.0.1');
  let response = '';
  const status = new Promise<number>((resolve, reject) => {
    socket.on('data', chunk => {
      response += chunk.toString('latin1');
      const match = /^HTTP\/1\.1 (\d{3})/u.exec(response);
      if (match) resolve(Number(match[1]));
    });
    socket.once('error', reject);
    socket.once('close', () => {
      const match = /^HTTP\/1\.1 (\d{3})/u.exec(response);
      if (match) resolve(Number(match[1]));
      else reject(new Error('raw websocket upgrade closed without an HTTP status'));
    });
  });
  const keyHeader = key === undefined ? '' : `Sec-WebSocket-Key: ${key}\r\n`;
  socket.once('connect', () => {
    socket.write([
      'GET /api/admin/events HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      keyHeader.trimEnd(),
      '',
      '',
    ].filter((line, index) => line !== '' || index >= 5).join('\r\n'));
  });
  return { socket, status };
}

it('owns 128 delayed upstreams through malformed downstream rejection and drains before recovery', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'garden-ws-admission-'));
  const socketPath = join(tempDir, 'upstream.sock');
  const upstreamHttp = createServer();
  const upstreamWebSockets = new WebSocketServer({ noServer: true });
  const queuedUpgrades: Array<{
    request: IncomingMessage;
    socket: Duplex;
    head: Buffer;
  }> = [];
  const liveUpstreams = new Set<WebSocket>();
  let upstreamAttempts = 0;
  let maxLiveUpstreams = 0;
  let acceptImmediately = false;
  const accept = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    upstreamWebSockets.handleUpgrade(request, socket, head, webSocket => {
      liveUpstreams.add(webSocket);
      maxLiveUpstreams = Math.max(maxLiveUpstreams, liveUpstreams.size);
      webSocket.once('close', () => liveUpstreams.delete(webSocket));
    });
  };
  upstreamHttp.on('upgrade', (request, socket, head) => {
    upstreamAttempts += 1;
    if (acceptImmediately) accept(request, socket, head);
    else queuedUpgrades.push({ request, socket, head });
  });
  await listen(upstreamHttp, socketPath);

  let proxy = new GardenAdminTransportProxy({ mode: 'socket', socketPath, timeoutMs: 3_000 });
  const downstream = createServer();
  downstream.on('upgrade', (request, socket, head) => {
    proxy.handleTelemetryUpgrade(request, socket, head);
  });
  await listen(downstream, 0);
  const address = downstream.address();
  if (!address || typeof address === 'string') throw new Error('missing downstream address');
  const rawSockets: Socket[] = [];
  let proxyClosed = false;

  try {
    const exact = Array.from(
      { length: WEBSOCKET_OUTPUT_LIMITS.maxConnections },
      () => {
        const upgrade = rawUpgrade(address.port);
        rawSockets.push(upgrade.socket);
        return upgrade.status;
      },
    );
    await vi.waitFor(() => expect(upstreamAttempts).toBe(WEBSOCKET_OUTPUT_LIMITS.maxConnections));

    const oneOver = rawUpgrade(address.port);
    rawSockets.push(oneOver.socket);
    await expect(oneOver.status).resolves.toBe(503);
    expect(upstreamAttempts).toBe(WEBSOCKET_OUTPUT_LIMITS.maxConnections);

    acceptImmediately = true;
    for (const upgrade of queuedUpgrades.splice(0)) {
      accept(upgrade.request, upgrade.socket, upgrade.head);
    }
    await expect(Promise.all(exact)).resolves.toEqual(
      Array.from({ length: WEBSOCKET_OUTPUT_LIMITS.maxConnections }, () => 400),
    );

    for (let index = 0; index < 12; index += 1) {
      const malformed = rawUpgrade(address.port, `invalid-${index}`);
      rawSockets.push(malformed.socket);
      await expect(malformed.status).resolves.toBe(400);
    }
    await vi.waitFor(() => expect(upstreamAttempts).toBe(140));

    await new Promise<void>(resolve => proxy.close(resolve));
    proxyClosed = true;
    await vi.waitFor(() => expect(liveUpstreams.size).toBe(0));
    expect(maxLiveUpstreams).toBeLessThanOrEqual(WEBSOCKET_OUTPUT_LIMITS.maxConnections);

    proxy = new GardenAdminTransportProxy({ mode: 'socket', socketPath, timeoutMs: 3_000 });
    proxyClosed = false;

    const recovered = new WebSocket(`ws://127.0.0.1:${address.port}/api/admin/events`);
    await once(recovered, 'open');
    await vi.waitFor(() => expect(liveUpstreams.size).toBe(1));
    const message = once(recovered, 'message');
    [...liveUpstreams][0]!.send('recovered');
    const [payload] = await message;
    expect(payload.toString()).toBe('recovered');

    const recoveredClosed = once(recovered, 'close');
    await new Promise<void>(resolve => proxy.close(resolve));
    proxyClosed = true;
    await recoveredClosed;
    await vi.waitFor(() => expect(liveUpstreams.size).toBe(0));
  } finally {
    for (const socket of rawSockets) socket.destroy();
    for (const webSocket of liveUpstreams) webSocket.terminate();
    if (!proxyClosed) await new Promise<void>(resolve => proxy.close(resolve));
    await closeServer(downstream);
    await new Promise<void>(resolve => upstreamWebSockets.close(() => resolve()));
    await closeServer(upstreamHttp);
    rmSync(tempDir, { recursive: true, force: true });
  }
}, 20_000);
