import { createServer, type ServerResponse } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Agent } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import {
  LOOPBACK_TLS_CERTIFICATE,
  LOOPBACK_TLS_PRIVATE_KEY,
} from '../../../test-support/loopback-tls-certificate.js';
import type { DnsResolver } from '../url-policy.js';
import { createMcpSecureFetchController } from './secure-fetch.js';

function resolver(address: string, family = 4): DnsResolver {
  return vi.fn(async () => ({ address, family }));
}

async function settleIo(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

async function cancelBody(response: Response | undefined): Promise<void> {
  if (response?.body && !response.body.locked) await response.body.cancel();
}

describe('MCP secure fetch', () => {
  it('pins an allowlisted HTTPS target, disables redirects, and attaches a bounded dispatcher', async () => {
    const networkFetch = vi.fn(async () => new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const controller = createMcpSecureFetchController({
      targets: [{ url: 'https://mcp.example.com/mcp', allowInternalNetwork: false }],
      dnsResolver: resolver('93.184.216.34'),
      connectTimeoutMs: 5_000,
      requestTimeoutMs: 30_000,
      maxResponseBytes: 1_048_576,
      networkFetch,
    });

    await expect(controller.fetch('https://mcp.example.com/mcp', { method: 'POST' }))
      .resolves.toMatchObject({ status: 200 });
    expect(networkFetch).toHaveBeenCalledWith(
      'https://mcp.example.com/mcp',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        dispatcher: expect.anything(),
      }),
    );
    await controller.close();
  });

  it('rejects URLs outside the exact configured endpoint and always-blocked DNS answers', async () => {
    const networkFetch = vi.fn(async () => new Response('{}'));
    const controller = createMcpSecureFetchController({
      targets: [{ url: 'https://mcp.example.com/mcp', allowInternalNetwork: false }],
      dnsResolver: resolver('169.254.169.254'),
      connectTimeoutMs: 5_000,
      requestTimeoutMs: 30_000,
      maxResponseBytes: 1_048_576,
      networkFetch,
    });

    await expect(controller.fetch('https://evil.example/mcp')).rejects.toThrow(/not allowlisted/);
    await expect(controller.fetch('https://mcp.example.com/mcp')).rejects.toThrow(/blocked IP/);
    expect(networkFetch).not.toHaveBeenCalled();
    await controller.close();
  });

  it('allows configured loopback TLS while still rejecting link-local metadata targets', async () => {
    const networkFetch = vi.fn(async () => new Response('{}'));
    const controller = createMcpSecureFetchController({
      targets: [
        { url: 'https://localhost:8443/mcp', allowInternalNetwork: true },
        { url: 'https://metadata.local/token', allowInternalNetwork: true },
      ],
      dnsResolver: async (hostname) => hostname === 'localhost'
        ? { address: '127.0.0.1', family: 4 }
        : { address: '169.254.169.254', family: 4 },
      connectTimeoutMs: 5_000,
      requestTimeoutMs: 30_000,
      maxResponseBytes: 1_048_576,
      networkFetch,
    });

    await expect(controller.fetch('https://localhost:8443/mcp')).resolves.toBeInstanceOf(Response);
    await expect(controller.fetch('https://metadata.local/token')).rejects.toThrow(/blocked IP/);
    await controller.close();
  });

  it('refuses use after close', async () => {
    const controller = createMcpSecureFetchController({
      targets: [{ url: 'https://mcp.example.com/mcp', allowInternalNetwork: false }],
      dnsResolver: resolver('93.184.216.34'),
      connectTimeoutMs: 5_000,
      requestTimeoutMs: 30_000,
      maxResponseBytes: 1_048_576,
      networkFetch: vi.fn(async () => new Response('{}')),
    });
    await controller.close();

    await expect(controller.fetch('https://mcp.example.com/mcp')).rejects.toThrow(/closed/);
  });

  it('does not create a dispatcher when shutdown wins a pending DNS resolution', async () => {
    let releaseResolution!: (value: { address: string; family: number }) => void;
    let markResolutionStarted!: () => void;
    const resolutionStarted = new Promise<void>(resolve => {
      markResolutionStarted = resolve;
    });
    const networkFetch = vi.fn(async () => new Response('{}'));
    const controller = createMcpSecureFetchController({
      targets: [{ url: 'https://mcp.example.com/mcp', allowInternalNetwork: false }],
      dnsResolver: async () => {
        markResolutionStarted();
        return new Promise(resolve => {
          releaseResolution = resolve;
        });
      },
      connectTimeoutMs: 5_000,
      requestTimeoutMs: 30_000,
      maxResponseBytes: 1_048_576,
      networkFetch,
    });

    const pendingFetch = controller.fetch('https://mcp.example.com/mcp');
    await resolutionStarted;
    await controller.close();
    releaseResolution({ address: '93.184.216.34', family: 4 });

    await expect(pendingFetch).rejects.toThrow(/closed/);
    expect(networkFetch).not.toHaveBeenCalled();
  });

  it('retires the previous pinned dispatcher whenever the DNS address rotates', async () => {
    const addresses = Array.from({ length: 24 }, (_, index) => `2606:4700:4700::${index + 1}`);
    const dispatched: Agent[] = [];
    let resolution = 0;
    const controller = createMcpSecureFetchController({
      targets: [{ url: 'https://mcp.example.com/mcp', allowInternalNetwork: false }],
      dnsResolver: async () => ({ address: addresses[resolution++]!, family: 6 }),
      connectTimeoutMs: 5_000,
      requestTimeoutMs: 30_000,
      maxResponseBytes: 1_048_576,
      networkFetch: async (_input, init) => {
        dispatched.push(init!.dispatcher as Agent);
        return new Response('{}');
      },
    });

    try {
      for (let index = 0; index < addresses.length; index += 1) {
        await controller.fetch('https://mcp.example.com/mcp');
        expect(dispatched.filter(dispatcher => !dispatcher.destroyed)).toHaveLength(1);
      }
      expect(new Set(dispatched).size).toBe(addresses.length);
    } finally {
      await controller.close();
    }
    expect(dispatched.every(dispatcher => dispatcher.destroyed)).toBe(true);
  });

  it('holds DNS rotation at one current and one draining pinned connection', async () => {
    const destinations: string[] = [];
    const responses = new Set<ServerResponse>();
    let markFirstSocketClosed!: () => void;
    const firstSocketClosed = new Promise<void>(resolve => {
      markFirstSocketClosed = resolve;
    });
    const server = createServer({
      cert: LOOPBACK_TLS_CERTIFICATE,
      key: LOOPBACK_TLS_PRIVATE_KEY,
    }, (request, response) => {
      const destination = request.socket.localAddress ?? 'missing';
      destinations.push(destination);
      if (destination === '127.0.0.1') request.socket.once('close', markFirstSocketClosed);
      responses.add(response);
      response.once('close', () => responses.delete(response));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"pending":');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '0.0.0.0', resolve);
    });
    const port = (server.address() as AddressInfo).port;
    const addresses = ['127.0.0.1', '127.0.0.2', '127.0.0.3'];
    let resolution = 0;
    const controller = createMcpSecureFetchController({
      targets: [{
        url: `https://localhost:${port}/mcp`,
        allowInternalNetwork: true,
        tlsCa: LOOPBACK_TLS_CERTIFICATE,
      }],
      dnsResolver: async () => ({ address: addresses[resolution++]!, family: 4 }),
      connectTimeoutMs: 40,
      requestTimeoutMs: 30_000,
      maxResponseBytes: 1_048_576,
    });
    let first: Response | undefined;
    let second: Response | undefined;
    let third: Response | undefined;

    try {
      first = await controller.fetch(`https://localhost:${port}/mcp`);
      second = await controller.fetch(`https://localhost:${port}/mcp`);
      const thirdRequest = controller.fetch(`https://localhost:${port}/mcp`).then(response => {
        third = response;
        return response;
      });

      await settleIo();
      expect(destinations).toEqual(['127.0.0.1', '127.0.0.2']);

      const thirdOutcome = await Promise.race([
        thirdRequest,
        new Promise<'timed-out'>(resolve => setTimeout(() => resolve('timed-out'), 250)),
      ]);
      expect(thirdOutcome).not.toBe('timed-out');
      if (thirdOutcome === 'timed-out') throw new Error('DNS rotation did not settle');
      third = thirdOutcome;
      expect(destinations).toEqual(addresses);
      await firstSocketClosed;
      expect(responses.size).toBe(2);
    } finally {
      await Promise.allSettled([cancelBody(first), cancelBody(second), cancelBody(third)]);
      for (const response of responses) response.end('false}');
      const firstClose = controller.close();
      const repeatedClose = controller.close();
      expect(repeatedClose).toBe(firstClose);
      await firstClose;
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('force-closes an unread response within the transport shutdown deadline', async () => {
    let requestCount = 0;
    let markFirstSocketClosed!: () => void;
    const firstSocketClosed = new Promise<void>(resolve => {
      markFirstSocketClosed = resolve;
    });
    const responses = new Set<ServerResponse>();
    const server = createServer({
      cert: LOOPBACK_TLS_CERTIFICATE,
      key: LOOPBACK_TLS_PRIVATE_KEY,
    }, (request, response) => {
      requestCount += 1;
      if (requestCount > 1) {
        response.writeHead(200, {
          connection: 'close',
          'content-type': 'application/json',
        });
        response.end('{"recovered":true}');
        return;
      }
      responses.add(response);
      response.once('close', () => responses.delete(response));
      request.socket.once('close', markFirstSocketClosed);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"pending":');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as AddressInfo).port;
    const target = `https://localhost:${port}/mcp`;
    const createController = () => createMcpSecureFetchController({
      targets: [{
        url: target,
        allowInternalNetwork: true,
        tlsCa: LOOPBACK_TLS_CERTIFICATE,
      }],
      dnsResolver: resolver('127.0.0.1'),
      connectTimeoutMs: 40,
      requestTimeoutMs: 5_000,
      maxResponseBytes: 1_048_576,
    });
    const controller = createController();
    let unread: Response | undefined;
    let closePromise: Promise<void> | undefined;
    const closeState = { settled: false };
    let recoveredController: ReturnType<typeof createController> | undefined;

    try {
      unread = await controller.fetch(target);
      closePromise = controller.close();
      void closePromise.then(
        () => { closeState.settled = true; },
        () => { closeState.settled = true; },
      );
      expect(controller.close()).toBe(closePromise);
      const closeOutcome = await Promise.race([
        closePromise.then(() => 'closed' as const),
        new Promise<'timed-out'>(resolve => setTimeout(() => resolve('timed-out'), 250)),
      ]);
      expect(closeOutcome).toBe('closed');
      await firstSocketClosed;

      recoveredController = createController();
      const recovered = await recoveredController.fetch(target);
      await expect(recovered.json()).resolves.toEqual({ recovered: true });
      await recoveredController.close();
    } finally {
      if (!closeState.settled) await cancelBody(unread).catch(() => undefined);
      for (const response of responses) response.end('false}');
      await Promise.allSettled([
        closePromise ?? controller.close(),
        recoveredController?.close() ?? Promise.resolve(),
      ]);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
