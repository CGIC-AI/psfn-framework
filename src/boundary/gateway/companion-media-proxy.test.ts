import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders, type RequestListener, type Server } from 'node:http';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { COMPANION_MEDIA_PATH } from './companion-media-proxy.js';
import { FleetAuthorizationDeniedError, type FleetAuthorizationContext } from './fleet-authorization-context.js';
import { GatewayFleetSsoRouter } from './fleet-sso-router.js';

const companionId = createCompanionId('11111111-1111-4111-8111-111111111111');
const origin = 'https://fleet.example.test';
const session = 's'.repeat(43);
const key = 'operator-for-test';
const jpeg = Buffer.from('ffd8ffd9', 'hex');
const movie = Buffer.from('000000146674797069736f6d0000000069736f6d0000000866726565', 'hex');
const servers: Server[] = [];
const chunk = 8 * 1024 ** 2;
const upload = 'c1'.repeat(16);

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP test socket');
  return address.port;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

async function harness(convert: RequestListener) {
  const url = new URL('http://127.0.0.1:' + await listen(convert));
  let principalId = 'account-A';
  const resolveAuthorizationContext = vi.fn(async (..._args: unknown[]): Promise<FleetAuthorizationContext> => fromAny({
    principalId, companionId, authorization: { action: 'companion.interact' },
    authority: { authorityGeneration: 1, globalAuthEpoch: 1 },
  }));
  const router = new GatewayFleetSsoRouter({
    canonicalOrigin: origin, trustProxy: true, adminToken: key, adminTokenAudit: { record: vi.fn() },
    broker: { resolveAuthorizationContext }, signer: fromAny({}), verifier: fromAny({}), replay: fromAny({}),
    portalProjection: { resolve: vi.fn() }, modelUsageProjection: { resolve: vi.fn(), resolveAdminToken: vi.fn() },
    denialLogger: { warn: vi.fn() },
    upstreams: [{ companionId, origin: url }], companionUi: { companionId, origin: url },
  });
  const port = await listen((incoming, response) => { void router.handle(incoming, response); });
  function prepareHeaders(size: number, headers: Record<string, string | undefined> = {}) {
    const outbound: IncomingHttpHeaders = {
      host: 'fleet.example.test', origin, 'x-forwarded-host': 'fleet.example.test',
      'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.9',
      cookie: '__Host-psfn_session=' + session, 'content-type': 'application/octet-stream',
      'content-length': String(size), 'x-psfn-media': 'auto', 'x-psfn-bytes': '16777216', ...headers,
    };
    for (const name of Object.keys(outbound)) if (outbound[name] === undefined) delete outbound[name];
    return outbound;
  }
  function send(headers: Record<string, string | undefined> = {}, data = jpeg, path = COMPANION_MEDIA_PATH, method = 'POST') {
    const outbound = prepareHeaders(data.length, headers);
    return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const call = request({ hostname: '127.0.0.1', port, method, path, headers: outbound, agent: false }, response => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => resolve({
          status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks),
        }));
      });
      call.once('error', reject);
      call.write(data);
      call.end();
    });
  }
  return { send, port, prepareHeaders, resolveAuthorizationContext, switchAccount: () => { principalId = 'account-B'; } };
}

describe('signed-in Companion media conversion', () => {
  it('streams large input and releases only a verified, no-store output without request credentials or upstream cookies', async () => {
    let received = 0;
    let forwarded: IncomingHttpHeaders = {};
    const { send, resolveAuthorizationContext } = await harness((req, res) => {
      forwarded = req.headers;
      req.on('data', (part: Buffer) => { received += part.length; });
      req.on('end', () => res.writeHead(200, {
        'Content-Type': 'video/mp4', 'Content-Length': movie.length,
        'Set-Cookie': 'unexpected=1', 'X-Leak': 'internal-value', 'Cache-Control': 'public', Location: '/redirect',
      }).end(movie));
    });
    const bytes = 18 * 1024 ** 2;
    const result = await send({ 'x-psfn-media': 'video', 'x-private': 'private', authorization: 'Bearer ignored' }, Buffer.alloc(bytes));
    expect(received).toBe(bytes);
    expect(Object.keys(forwarded).sort()).toEqual(['connection', 'content-length', 'content-type', 'host', 'x-psfn-bytes', 'x-psfn-media']);
    expect(forwarded['x-psfn-media']).toBe('video');
    expect(resolveAuthorizationContext).toHaveBeenCalledWith(expect.objectContaining({
      action: 'companion.interact', companionId, sessionToken: session,
    }));
    expect(result.status).toBe(200);
    expect(result.body).toEqual(movie);
    expect(result.headers).toMatchObject({ 'content-type': 'video/mp4', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    for (const name of ['set-cookie', 'x-leak', 'location']) expect(result.headers[name]).toBeUndefined();
  });

  it('forwards the first bytes while uploading and closes the converter connection if the phone disconnects', async () => {
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<boolean>();
    const { port, prepareHeaders } = await harness(req => {
      req.once('data', () => started.resolve());
      req.once('error', () => {});
      req.once('close', () => stopped.resolve(req.complete));
    });
    const call = request({
      hostname: '127.0.0.1', port, agent: false, method: 'POST', path: COMPANION_MEDIA_PATH, headers: prepareHeaders(chunk),
    });
    call.once('error', started.reject);
    call.write(Buffer.alloc(1024));
    await started.promise;
    call.destroy();
    expect(await stopped.promise).toBe(false);
  });

  it('binds consecutive 8 MiB chunks to one account through refresh and separates another account or the operator', async () => {
    const ids: string[] = [];
    const { send, switchAccount, resolveAuthorizationContext } = await harness((req, res) => {
      ids.push(String(req.headers['x-psfn-upload']));
      req.resume();
      req.on('end', () => {
        if (String(req.headers['content-range']).startsWith('bytes 0-')) res.writeHead(204).end();
        else res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length }).end(jpeg);
      });
    });
    const first = { 'x-psfn-upload': upload, 'content-range': 'bytes 0-' + (chunk - 1) + '/' + (chunk + jpeg.length) };
    const last = { 'x-psfn-upload': upload, 'content-range': 'bytes ' + chunk + '-' + (chunk + jpeg.length - 1) + '/' + (chunk + jpeg.length) };
    const partial = await send(first, Buffer.alloc(chunk));
    expect(partial.status).toBe(204);
    expect(partial.headers['cache-control']).toBe('no-store');
    expect((await send({ ...last, cookie: '__Host-psfn_session=' + 'r'.repeat(43) })).body).toEqual(jpeg);
    switchAccount();
    expect((await send(last)).status).toBe(200);
    expect((await send({ ...last, cookie: 'psfn_token=' + key })).status).toBe(200);
    expect(resolveAuthorizationContext).toHaveBeenCalledTimes(3);
    expect(ids).toHaveLength(4);
    expect(ids[0]).toEqual(ids[1]);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) {
      expect(id).toMatch(/^[a-f0-9]{64}$/u);
      expect(id).not.toContain(upload);
    }
  });

  it('requires the exact POST target, origin and live interaction authority, with no login landing or converter traffic', async () => {
    const convert = vi.fn();
    const { send, resolveAuthorizationContext } = await harness(convert);
    expect((await send({}, jpeg, COMPANION_MEDIA_PATH + '?anything')).status).toBe(404);
    expect((await send({}, jpeg, COMPANION_MEDIA_PATH + '?')).status).toBe(404);
    expect((await send({}, jpeg, COMPANION_MEDIA_PATH, 'GET')).status).toBe(404);
    expect((await send({ origin: undefined })).status).toBe(400);
    expect((await send({ origin: 'https://foreign.example.test' })).status).toBe(400);
    expect((await send({ cookie: undefined })).status).toBe(401);
    resolveAuthorizationContext.mockRejectedValueOnce(new FleetAuthorizationDeniedError('session_revoked'));
    const denied = await send();
    expect(denied.status).toBe(403);
    expect(denied.headers['content-type']).toContain('application/json');
    expect(denied.headers['cache-control']).toBe('no-store');
    resolveAuthorizationContext.mockResolvedValueOnce(fromAny({ companionId, authorization: { action: 'companion.read' } }));
    expect((await send()).status).toBe(404);
    expect(convert).not.toHaveBeenCalled();
  });

  it('rejects bogus lengths, types, chunk ids and inconsistent or overlapping ranges before forwarding', async () => {
    const convert = vi.fn();
    const { send } = await harness(convert);
    for (const headers of [
      { 'content-length': undefined }, { 'content-type': 'text/plain' }, { 'content-encoding': 'gzip' },
      { 'x-psfn-media': 'pdf' }, { 'x-psfn-bytes': '01' }, { 'x-psfn-bytes': '1e6' }, { 'x-psfn-bytes': '0' },
      { 'x-psfn-upload': upload }, { 'content-range': 'bytes 0-3/4' },
      { 'x-psfn-upload': 'A'.repeat(32), 'content-range': 'bytes 0-3/4' },
      ...['bytes 0-3/10', 'bytes 1-4/5', 'bytes 0-4/5', 'bytes 0-3/3', 'bytes 0-3/*', 'bytes 00-3/4']
        .map(range => ({ 'x-psfn-upload': upload, 'content-range': range })),
    ]) expect((await send(headers)).status).toBe(400);
    expect((await send({ 'x-psfn-bytes': '16777217' })).status).toBe(413);
    expect((await send({ 'content-length': '2147483649' })).status).toBe(413);
    expect((await send({ 'x-psfn-upload': upload, 'content-range': 'bytes 0-3/2147483649' })).status).toBe(413);
    expect(convert).not.toHaveBeenCalled();
  });

  it('rejects invalid output without copying converter text or accepting partial transfers', async () => {
    let reply: [number, Record<string, string>, Buffer];
    const { send } = await harness((req, res) => {
      req.resume();
      req.on('end', () => res.writeHead(reply[0], reply[1]).end(reply[2]));
    });
    const privateBody = Buffer.from('converter-details');
    for (const code of [409, 413, 422, 429, 500, 503, 504]) {
      reply = [code, { 'Content-Type': 'text/plain' }, privateBody];
      const result = await send();
      expect(result.status).toBe(code);
      expect(result.body.toString()).not.toContain('converter-details');
    }
    for (reply of [
      [200, { 'Content-Type': 'image/jpeg', 'Content-Length': String(privateBody.length) }, privateBody],
      [200, { 'Content-Type': 'text/html', 'Content-Length': '4' }, jpeg],
      [200, { 'Content-Type': 'image/jpeg', 'Content-Length': '4', 'Content-Encoding': 'gzip' }, jpeg],
      [200, { 'Content-Type': 'image/jpeg' }, jpeg],
      [200, { 'Content-Type': 'image/jpeg', 'Content-Length': '40' }, jpeg],
      [204, {}, Buffer.alloc(0)],
    ] satisfies typeof reply[]) {
      expect((await send()).status).toBe(502);
    }
    reply = [200, { 'Content-Type': 'image/jpeg', 'Content-Length': '4' }, jpeg];
    expect((await send({ 'x-psfn-bytes': '3' })).status).toBe(502);
  });
});
