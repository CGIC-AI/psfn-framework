import { generateKeyPairSync } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createGatewayRequestCapabilitySigner,
  createRequestCapabilityVerifier,
} from '../fleet-auth/request-capability.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { GatewayFleetSsoRouter } from './fleet-sso-router.js';

const COMPANION_ID = createCompanionId('11111111-1111-4111-8111-111111111111');
const SESSION_TOKEN = 'S'.repeat(43);
const CANONICAL_ORIGIN = 'https://fleet.example.test';

function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind TCP');
    return address.port;
  });
}

function request(
  port: number,
  path: string,
  options: {
    method?: string; session?: string; origin?: string; accept?: string; headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({
      hostname: '127.0.0.1',
      port,
      method: options.method ?? 'GET',
      path,
      headers: {
        host: 'fleet.example.test',
        'x-forwarded-host': 'fleet.example.test',
        'x-forwarded-proto': 'https',
        'x-forwarded-port': '443',
        'x-forwarded-for': '198.51.100.9',
        ...(options.session ? { cookie: `__Host-psfn_session=${options.session}` } : {}),
        ...(options.origin ? { origin: options.origin } : {}),
        ...(options.accept ? { accept: options.accept } : {}),
        ...options.headers,
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({
          status: response.statusCode ?? 0, headers: response.headers, body: bytes.toString('utf8'), bytes,
        });
      });
    });
    outgoing.once('error', reject);
    outgoing.end();
  });
}

describe('unified-origin fleet portal routing', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
      server.close(() => resolve());
    })));
  });

  async function start(
    options: Partial<ConstructorParameters<typeof GatewayFleetSsoRouter>[0]> = {},
  ): Promise<{
    port: number;
    resolveProjection: ReturnType<typeof vi.fn>;
    resolveModelUsageProjection: ReturnType<typeof vi.fn>;
    router: GatewayFleetSsoRouter;
  }> {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const signer = createGatewayRequestCapabilitySigner({
      issuer: 'portal-route-test',
      kid: 'portal-key',
      privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      ttlSeconds: 30,
      nowSeconds: () => 1_783_000_000,
    });
    const verifier = createRequestCapabilityVerifier({
      issuer: 'portal-route-test',
      maxTtlSeconds: 30,
      keys: [{
        issuer: 'portal-route-test',
        kid: 'portal-key',
        publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
        notBefore: '2026-07-16T00:00:00.000Z',
        notAfter: '2026-07-17T00:00:00.000Z',
        status: 'active',
      }],
    });
    const resolveProjection = vi.fn(async () => ({
      schemaVersion: 3 as const,
      generatedAt: '2026-07-16T20:00:00.000Z',
      session: { state: 'authenticated' as const },
      icp: {
        state: 'inactive_singleton' as const,
        activity: { status: 'not_applicable' as const },
      },
      companions: [],
    }));
    const resolveModelUsageProjection = vi.fn(async () => ({
      schemaVersion: 1 as const,
      generatedAt: '2026-07-16T20:00:00.000Z',
      resolvedRange: {
        range: 'today' as const,
        timezone: 'UTC',
        sinceMs: 1_752_710_400_000,
        untilMs: 1_752_796_800_000,
        bucket: 'hour' as const,
        boundary: '[sinceMs, untilMs)' as const,
        calendarWeekStartsOn: 'monday' as const,
      },
      combined: {
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
      },
      companions: [],
    }));
    const router = new GatewayFleetSsoRouter({
      canonicalOrigin: CANONICAL_ORIGIN,
      trustProxy: true,
      broker: { resolveAuthorizationContext: async () => { throw new Error('not used'); } },
      signer,
      verifier,
      replay: { consume: async input => ({ outcome: 'consumed', result: input.consumeResult }) },
      portalProjection: { resolve: resolveProjection },
      portalUi: {
        isEnabled: () => true,
        servePage: (_request, response) => {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          response.end('<!doctype html><title>Authenticated fleet portal</title>');
        },
        serveAsset: (_path, _request, response) => {
          response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
          response.end('export{}');
        },
      },
      modelUsageProjection: { resolve: resolveModelUsageProjection },
      upstreams: [{ companionId: COMPANION_ID, origin: new URL('http://127.0.0.1:3211') }],
      ...options,
    });
    const server = createServer((incoming, response) => { void router.handle(incoming, response); });
    servers.push(server);
    return {
      port: await listen(server),
      resolveProjection,
      resolveModelUsageProjection,
      router,
    };
  }

  // The app keeps its files for offline use and refuses an answer that is not public.
  it('hands the files of the companion app on exactly as cacheable as their server made them', async () => {
    const asked: string[] = [];
    const files = createServer((incoming, response) => {
      asked.push(incoming.url ?? '');
      response.writeHead(200, {
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Content-Type': 'text/javascript; charset=utf-8',
      });
      response.end('export{}');
    });
    servers.push(files);
    const harness = await start({
      companionUi: { companionId: COMPANION_ID, origin: new URL(`http://127.0.0.1:${await listen(files)}`) },
      broker: {
        resolveAuthorizationContext: async input => fromAny({
          companionId: COMPANION_ID,
          authorization: { action: fromAny<{ action: string }>(input).action },
        }),
      },
    });
    const path = '/companion-ui/assets/index-abc.js';

    const signedOut = await request(harness.port, path);
    expect(signedOut.body).toContain('Login with Discord');
    expect(signedOut.headers['cache-control']).toBe('no-store');
    expect(asked).toEqual([]);

    const signedIn = await request(harness.port, path, { session: SESSION_TOKEN });
    expect(signedIn.body).toBe('export{}');
    expect(signedIn.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(signedIn.headers.vary).toBeUndefined();
    expect(signedIn.headers['set-cookie']).toBeUndefined();
    expect(asked).toEqual([path]);
  });

  it('hands a compressed file of the companion app on as it is, and the plain file to whoever takes no gzip', async () => {
    const plain = Buffer.from('export const greeting = "Grüße";\n'.repeat(20));
    const packed = gzipSync(plain);
    // As nginx does it with a compressed copy beside the file.
    const files = createServer((incoming, response) => {
      const takesGzip = incoming.headers['accept-encoding']?.includes('gzip') === true;
      const body = takesGzip ? packed : plain;
      const headers = {
        'Cache-Control': 'no-cache', ETag: takesGzip ? '"packed"' : '"plain"', Vary: 'Accept-Encoding',
      };
      if (incoming.headers['if-none-match'] === headers.ETag) {
        response.writeHead(304, headers).end();
        return;
      }
      response.writeHead(200, {
        ...headers, 'Content-Length': body.length, ...(takesGzip ? { 'Content-Encoding': 'gzip' } : {}),
      }).end(body);
    });
    servers.push(files);
    const harness = await start({
      companionUi: { companionId: COMPANION_ID, origin: new URL(`http://127.0.0.1:${await listen(files)}`) },
      broker: {
        resolveAuthorizationContext: async input => fromAny({
          companionId: COMPANION_ID,
          authorization: { action: fromAny<{ action: string }>(input).action },
        }),
      },
    });
    const get = (headers: Record<string, string>) => (
      request(harness.port, '/companion-ui/index.html', { session: SESSION_TOKEN, headers })
    );

    const compressed = await get({ 'accept-encoding': 'gzip, deflate, br, zstd' });
    expect(compressed.bytes.equals(packed)).toBe(true);
    expect(compressed.headers).toMatchObject({
      'content-encoding': 'gzip', 'content-length': String(packed.length), etag: '"packed"', vary: 'Accept-Encoding',
    });

    const unchanged = await get({ 'accept-encoding': 'gzip', 'if-none-match': '"packed"' });
    expect([unchanged.status, unchanged.body]).toEqual([304, '']);
    expect(unchanged.headers).toMatchObject({ etag: '"packed"', vary: 'Accept-Encoding' });

    const uncompressed = await get({});
    expect(uncompressed.bytes.equals(plain)).toBe(true);
    expect(uncompressed.headers).toMatchObject({ etag: '"plain"', vary: 'Accept-Encoding' });
    expect(uncompressed.headers['content-encoding']).toBeUndefined();
  });

  it('renders the login landing without fleet disclosure and authenticates both portal surfaces', async () => {
    const harness = await start();
    expect(harness.router.matches('/')).toBe(true);
    expect(harness.router.matches('/v1/fleet/portal')).toBe(true);
    expect(harness.router.matches('/v1/fleet/portal/')).toBe(true);
    expect(harness.router.matches('/v1/fleet/model-usage')).toBe(true);
    expect(harness.router.matches('/fleet/status.json')).toBe(false);

    const root = await request(harness.port, '/');
    expect(root.status).toBe(302);
    expect(root.headers.location).toBe('/fleet');
    expect(root.headers['cache-control']).toBe('no-store');
    expect(root.body).toBe('');

    const authenticatedRoot = await request(harness.port, '/', { session: SESSION_TOKEN });
    expect(authenticatedRoot.status).toBe(302);
    expect(authenticatedRoot.headers.location).toBe('/fleet');

    expect((await request(harness.port, '/?unexpected=true')).status).toBe(404);
    expect((await request(harness.port, '/', { method: 'POST' })).status).toBe(404);

    const fleet = await request(harness.port, '/fleet', { accept: 'text/html' });
    expect(fleet.status).toBe(302);
    expect(fleet.headers.location).toBe('/v1/fleet-auth/login?return_to=%2Ffleet');
    expect(fleet.headers['cache-control']).toBe('no-store');
    expect(fleet.body).toBe('');
    expect(harness.resolveProjection).not.toHaveBeenCalled();

    const login = await request(harness.port, '/fleet/login');
    expect(login.status).toBe(200);
    expect(login.body).toContain('PSFN');
    expect(login.body).toContain('Login with Discord');
    expect(login.body).toContain('href="/v1/fleet-auth/login?return_to=%2Ffleet"');
    expect(login.body).not.toMatch(/Emergency administrator login|companion|version/iu);

    const appLogin = await request(harness.port, '/fleet/login/companion-ui');
    expect(appLogin.status).toBe(200);
    expect(appLogin.body).toContain('href="/v1/fleet-auth/login?return_to=%2Fcompanion-ui%2F"');

    const hudLogin = await request(harness.port, '/fleet/login/companion-hud');
    expect(hudLogin.status).toBe(200);
    expect(hudLogin.body).toContain('href="/v1/fleet-auth/login?return_to=%2Fcompanion-ui%2Fhud"');

    const authenticatedLogin = await request(harness.port, '/fleet/login', {
      session: SESSION_TOKEN,
    });
    expect(authenticatedLogin.status).toBe(200);
    expect(authenticatedLogin.body).toBe(login.body);
    expect(harness.resolveProjection).not.toHaveBeenCalled();

    const api = await request(harness.port, '/v1/fleet/portal');
    expect(api.status).toBe(401);
    expect(api.body).toBe('{"error":{"type":"fleet_portal_denied"}}');
    expect(api.headers.vary).toBe('Cookie');
    expect(api.headers['access-control-allow-origin']).toBeUndefined();
    expect(harness.resolveProjection).not.toHaveBeenCalled();

    const modelUsage = await request(harness.port, '/v1/fleet/model-usage');
    expect(modelUsage.status).toBe(401);
    expect(modelUsage.body).toBe('{"error":{"type":"fleet_model_usage_denied"}}');
    expect(harness.resolveModelUsageProjection).not.toHaveBeenCalled();

    const authenticatedPortal = await request(harness.port, '/fleet', {
      session: SESSION_TOKEN,
    });
    expect(authenticatedPortal.status).toBe(200);
    expect(authenticatedPortal.body).toContain('Authenticated fleet portal');
    expect(harness.resolveProjection).toHaveBeenCalledOnce();

    const rawStatus = await request(harness.port, '/fleet/status.json', {
      session: SESSION_TOKEN,
    });
    expect(rawStatus.status).toBe(404);
    expect(rawStatus.body).not.toMatch(/companionCount|gardenPort|recentViolationWindowMs/u);

    const authenticated = await request(harness.port, '/v1/fleet/portal', {
      session: SESSION_TOKEN,
    });
    expect(authenticated.status).toBe(200);
    expect(harness.resolveProjection).toHaveBeenCalledTimes(2);

    const authenticatedUsage = await request(
      harness.port,
      '/v1/fleet/model-usage?range=today&timezone=UTC',
      { session: SESSION_TOKEN },
    );
    expect(authenticatedUsage.status).toBe(200);
    expect(JSON.parse(authenticatedUsage.body)).toMatchObject({
      schemaVersion: 1,
      combined: { totalTokens: 0 },
      companions: [],
    });
    expect(harness.resolveModelUsageProjection).toHaveBeenCalledWith({
      sessionToken: SESSION_TOKEN,
      query: { range: 'today', timezone: 'UTC' },
    });
  });

  it('redirects an unauthenticated Garden page through login with its exact companion path', async () => {
    const harness = await start();
    const returnPath = `/companions/${COMPANION_ID}/garden/subsystem-health?tab=observer`;
    const page = await request(harness.port, returnPath, { accept: 'text/html' });

    expect(page.status).toBe(302);
    expect(page.headers.location).toBe(
      `/v1/fleet-auth/login?return_to=${encodeURIComponent(returnPath)}`,
    );
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.body).toBe('');

    const api = await request(
      harness.port,
      `/companions/${COMPANION_ID}/garden/api/admin/subsystem-health`,
      { accept: 'application/json' },
    );
    expect(api.status).toBe(401);
    expect(api.headers.location).toBeUndefined();
  });

  it('renders the break-glass entry only for an explicit login registration', async () => {
    const harness = await start({
      breakGlassLogin: { loginPath: '/v1/fleet-auth/emergency-login' },
    });
    const login = await request(harness.port, '/fleet/login');

    expect(login.status).toBe(200);
    expect(login.body).toContain(
      'href="/v1/fleet-auth/emergency-login">Emergency administrator login</a>',
    );
    await expect(start({
      breakGlassLogin: { loginPath: 'https://attacker.example.test/login' },
    })).rejects.toThrow('requires a strict same-origin path');
  });

  it('rejects cross-origin reads, aliases, and mutations before portal projection', async () => {
    const harness = await start();
    for (const path of [
      '/fleet',
      '/fleet/login',
      '/v1/fleet/portal',
    ]) {
      const denied = await request(harness.port, path, {
        origin: 'https://attacker.example.test',
      });
      expect(denied.status).toBe(400);
    }
    for (const input of [
      { path: '/v1/fleet/portal/', session: SESSION_TOKEN, expectedStatus: 404 },
      {
        // An encoded slash in a query value is a VALID target since the
        // hrmrq.27 outer-parser fix (encoded timezones must survive the door);
        // the portal route's own no-query guard still rejects it before the
        // projection — as not-found, no longer as malformed.
        path: '/v1/fleet/portal?return_to=%2Fcompanions',
        session: SESSION_TOKEN,
        expectedStatus: 404,
      },
      {
        path: '/v1/fleet/portal',
        method: 'POST',
        session: SESSION_TOKEN,
        expectedStatus: 404,
      },
    ]) {
      const denied = await request(harness.port, input.path, input);
      expect(denied.status).toBe(input.expectedStatus);
    }
    expect(harness.resolveProjection).not.toHaveBeenCalled();
  });
});

describe('unified-origin fleet lifecycle door', () => {
  it('routes only the operator credential to lifecycle commands and 401s anonymous callers', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const handle = vi.fn(async (input: { response: import('node:http').ServerResponse }) => {
      input.response.writeHead(204);
      input.response.end();
    });
    const router = new GatewayFleetSsoRouter({
      canonicalOrigin: CANONICAL_ORIGIN,
      trustProxy: true,
      adminToken: 'operator-token-for-lifecycle-route-test',
      adminTokenAudit: { record: vi.fn() },
      broker: { resolveAuthorizationContext: async () => { throw new Error('not used'); } },
      signer: createGatewayRequestCapabilitySigner({
        issuer: 'lifecycle-route-test',
        kid: 'lifecycle-key',
        privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
        ttlSeconds: 30,
        nowSeconds: () => 1_783_000_000,
      }),
      verifier: createRequestCapabilityVerifier({
        issuer: 'lifecycle-route-test',
        maxTtlSeconds: 30,
        keys: [{
          issuer: 'lifecycle-route-test',
          kid: 'lifecycle-key',
          publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
          notBefore: '2026-07-16T00:00:00.000Z',
          notAfter: '2026-07-17T00:00:00.000Z',
          status: 'active',
        }],
      }),
      replay: { consume: async input => ({ outcome: 'consumed', result: input.consumeResult }) },
      portalProjection: { resolve: async () => { throw new Error('not used'); } },
      modelUsageProjection: { resolve: async () => { throw new Error('not used'); } },
      upstreams: [{ companionId: COMPANION_ID, origin: new URL('http://127.0.0.1:3211') }],
      lifecycleRoutes: {
        matches: rawPath => rawPath.startsWith('/v1/fleet/lifecycle/plans'),
        handle,
      },
    });
    expect(router.matches('/v1/fleet/lifecycle/plans')).toBe(true);
    const server = createServer((incoming, response) => { void router.handle(incoming, response); });
    try {
      const port = await listen(server);
      expect((await request(port, '/v1/fleet/lifecycle/plans')).status).toBe(401);
      expect(handle).not.toHaveBeenCalled();

      expect((await request(port, '/v1/fleet/lifecycle/plans', { session: SESSION_TOKEN })).status).toBe(204);
      expect(handle.mock.calls[0]?.[0]).toMatchObject({ requester: { kind: 'session' } });

      const operator = await new Promise<number>((resolve, reject) => {
        const outgoing = httpRequest({
          hostname: '127.0.0.1',
          port,
          path: '/v1/fleet/lifecycle/plans',
          headers: {
            host: 'fleet.example.test',
            'x-forwarded-host': 'fleet.example.test',
            'x-forwarded-proto': 'https',
            'x-forwarded-port': '443',
            'x-forwarded-for': '198.51.100.9',
            authorization: 'Bearer operator-token-for-lifecycle-route-test',
          },
        }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
        outgoing.once('error', reject);
        outgoing.end();
      });
      expect(operator).toBe(204);
      expect(handle.mock.calls[1]?.[0]).toMatchObject({
        requester: { kind: 'operator', actor: 'operator:admin-token' },
      });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
