import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GardenAdminTransportProxy } from './transport-client.js';

const HOP_TIMEOUT_MS = 100;
const REPORT = { status: 'completed', processedChunkCount: 4 };
const BACKFILL_PATH = '/api/admin/group-memory/api%3Aroom/backfill';

describe('Garden admin proxy and a route with long work', () => {
  let scratch: string;
  let agent: Server;
  let operator: Server;

  const listen = async (server: Server, target: string | number): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      if (typeof target === 'string') server.listen(target, resolve);
      else server.listen(target, '127.0.0.1', resolve);
    });
  };
  const close = async (server: Server): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  };

  /** The agent finishes its work well after the proxy's ordinary timeout. */
  const slowAgent: RequestListener = (req, res) => {
    req.resume();
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(REPORT));
    }, HOP_TIMEOUT_MS * 4);
  };

  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'psfn-garden-work-'));
    const socketPath = join(scratch, 'admin.sock');
    agent = createServer(slowAgent);
    await listen(agent, socketPath);
    const proxy = new GardenAdminTransportProxy({ mode: 'socket', socketPath, timeoutMs: HOP_TIMEOUT_MS });
    operator = createServer((req, res) => {
      if (req.headers['x-test-buffered']) {
        req.resume();
        proxy.proxyBufferedApiRequest(req, res, Buffer.from('{"mode":"live"}'), {}, req.url, 503);
      } else {
        proxy.proxyApiRequest(req, res);
      }
    });
    await listen(operator, 0);
  });

  afterEach(async () => {
    await close(operator);
    await close(agent);
    rmSync(scratch, { recursive: true, force: true });
  });

  async function post(path: string, buffered: boolean): Promise<{ status?: number; body: string }> {
    return await new Promise((resolve, reject) => {
      const outgoing = request({
        host: '127.0.0.1',
        port: (operator.address() as AddressInfo).port,
        method: 'POST',
        path,
        headers: buffered ? { 'x-test-buffered': '1' } : {},
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      outgoing.on('error', reject);
      outgoing.end('{"mode":"live"}');
    });
  }

  it.each([['streamed', false], ['buffered fleet', true]] as const)(
    'returns the real report of a long backfill over the %s path',
    async (_name, buffered) => {
      const { status, body } = await post(BACKFILL_PATH, buffered);
      expect(body).toBe(JSON.stringify(REPORT));
      expect(status).toBe(200);
    },
  );

  it('still gives up on any other silent route after the ordinary timeout', async () => {
    await expect(post('/api/admin/memory/bulk-update', false)).resolves.toEqual({
      status: 502,
      body: 'Bad Gateway: admin transport timed out',
    });
    await expect(post('/api/admin/memory/bulk-update', true)).resolves.toMatchObject({ status: 503 });
  });
});
