import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtomicRequestCapabilityReplayPort } from '../../operator/garden/atomic-request-capability-replay.js';
import { FleetGardenControlPlane } from '../../operator/garden/fleet-garden-control-plane.js';
import { FleetGardenTargetRegistry } from '../../operator/garden/fleet-garden-target-registry.js';
import { GardenOperatorSurface } from '../../operator/garden/operator-surface.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  createGatewayRequestCapabilitySigner,
  createRequestCapabilityVerifier,
} from '../fleet-auth/request-capability.js';
import type { FleetAuthorizationContext } from './fleet-authorization-context.js';
import { GatewayFleetSsoRouter } from './fleet-sso-router.js';

/**
 * A page keeps the policy of the document it was loaded with, so these tests
 * read the headers where the browser does: behind the gateway for a fleet, and
 * at the operator's own port for a single companion.
 */
const COMPANION = createCompanionId('11111111-1111-4111-8111-111111111111');
const INDEX_HTML = '<!doctype html><html><body><script>globalThis.startGarden()</script></body></html>';
const SCRIPT_HASH = /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/u;
const NOTHING_ALLOWED = 'camera=(), display-capture=(), geolocation=(), microphone=()';

function context(action: FleetAuthorizationContext['authorization']['action']): FleetAuthorizationContext {
  return {
    principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    providerSubject: { provider: 'discord', subjectId: '12345678901234567' },
    companionId: COMPANION,
    contact: {
      bindingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      contactId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      bindingVersion: 1,
    },
    operator: { grantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', role: 'admin', grantVersion: 1 },
    session: {
      recordId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      audience: 'fleet',
      assurance: 'oauth',
      authnVersion: 1,
      authzVersion: 1,
      bindingVersion: 1,
      grantVersion: 1,
      policyVersion: 1,
      provider: 'discord',
      providerSubjectId: '12345678901234567',
    },
    authorization: { action, decision: 'allow' },
    authority: { authorityGeneration: 1, globalAuthEpoch: 1 },
    provenance: {
      source: 'gateway_fleet_authorization_snapshot',
      authorizationEventId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      resolvedAt: new Date().toISOString(),
    },
  };
}

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind TCP');
  return address.port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  probe.close();
  await once(probe, 'close');
  return port;
}

function get(
  port: number,
  path: string,
  headers: IncomingHttpHeaders = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.once('error', reject);
    request.end();
  });
}

const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'garden-page-policy-'));
  mkdirSync(join(root, 'admin-ui', 'build'), { recursive: true });
  writeFileSync(join(root, 'admin-ui', 'build', 'index.html'), INDEX_HTML);
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  closers.push(async () => rmSync(root, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function startOperator(
  options: Omit<ConstructorParameters<typeof GardenOperatorSurface>[0], 'port' | 'host'>,
): Promise<number> {
  const port = await freePort();
  const surface = new GardenOperatorSurface({ ...options, port, host: '127.0.0.1' });
  await surface.init();
  await surface.start();
  closers.push(() => surface.stop());
  return port;
}

/** The real gateway door in front of the real operator listener. */
async function startFleet(): Promise<(page: string, headers?: IncomingHttpHeaders) => ReturnType<typeof get>> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const requestCapabilities = {
    issuer: 'fleet-auth',
    maxTtlSeconds: 30,
    keys: [{
      issuer: 'fleet-auth',
      kid: 'active',
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: '2020-01-01T00:00:00.000Z',
      notAfter: '2040-01-01T00:00:00.000Z',
      status: 'active' as const,
    }],
  };
  const verifier = createRequestCapabilityVerifier(requestCapabilities);
  const operatorPort = await startOperator({
    config: {
      companionId: COMPANION,
      companionFleet: {
        persistenceRoot: '/runtime',
        workspacesRoot: '/runtime/workspaces',
        sharedWorkspacePath: '/runtime/workspaces/shared',
        companions: [{
          companionId: COMPANION,
          companionDataDir: '/runtime/companion',
          characterCardPath: '/runtime/companion/companion.json',
          personalWorkspacePath: '/runtime/workspaces/personal',
          postgresSchema: 'companion_a',
          postgresRole: 'companion_a_runtime',
        }],
      },
      fleetAuthVerifier: { requestCapabilities },
    } as unknown as SubstrateConfig,
    fleetControlPlane: new FleetGardenControlPlane({
      registry: new FleetGardenTargetRegistry([{
        companionId: COMPANION,
        endpoint: { mode: 'socket', socketPath: '/run/not-used.sock', timeoutMs: 1_000 },
      }]),
      verifier,
      replay: new AtomicRequestCapabilityReplayPort(),
    }),
    fleetTransport: {
      close: callback => callback(),
      probeAll: async () => undefined,
      proxyBufferedApiRequest: () => { throw new Error('not used'); },
      handleTelemetryUpgrade: () => { throw new Error('not used'); },
    },
  });
  const router = new GatewayFleetSsoRouter({
    canonicalOrigin: 'https://fleet.example.test',
    trustProxy: true,
    upstreams: [{
      companionId: COMPANION,
      origin: new URL(`http://127.0.0.1:${operatorPort}`),
      companionScopedTarget: true,
    }],
    broker: {
      resolveAuthorizationContext: async input => (
        context((input as { action: FleetAuthorizationContext['authorization']['action'] }).action)
      ),
    },
    signer: createGatewayRequestCapabilitySigner({
      issuer: 'fleet-auth',
      kid: 'active',
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      ttlSeconds: 30,
    }),
    verifier,
    replay: { consume: async input => ({ outcome: 'consumed', result: input.consumeResult }) },
    portalProjection: { resolve: async () => { throw new Error('not used'); } },
    modelUsageProjection: { resolve: async () => { throw new Error('not used'); } },
  });
  const edge = createServer((request, response) => { void router.handle(request, response); });
  const edgePort = await listen(edge);
  closers.push(() => new Promise<void>((resolve) => {
    edge.closeAllConnections();
    edge.close(() => resolve());
  }));
  return (page, headers = {}) => get(edgePort, `/companions/${COMPANION}/garden${page}`, {
    host: 'fleet.example.test',
    cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
    'x-forwarded-host': 'fleet.example.test',
    'x-forwarded-proto': 'https',
    'x-forwarded-port': '443',
    'x-forwarded-for': '198.51.100.9',
    ...headers,
  });
}

describe('the policy a Garden document reaches the browser with', () => {
  it('lets Presence compile the 3D decoder, read blobs and ask for the camera and microphone', async () => {
    const page = await (await startFleet())('/presence');

    expect(page.status).toBe(200);
    expect(page.body).toBe(INDEX_HTML);
    const policy = String(page.headers['content-security-policy']);
    expect(policy).toMatch(SCRIPT_HASH);
    expect(policy).toMatch(/script-src [^;]*'wasm-unsafe-eval'/u);
    expect(policy).toMatch(/connect-src 'self' blob:(;|$)/u);
    expect(policy).toContain("img-src 'self' data: blob:");
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy).not.toMatch(/script-src [^;]*'unsafe-inline'/u);
    expect(page.headers['permissions-policy'])
      .toBe('camera=(self), display-capture=(), geolocation=(), microphone=(self)');
  });

  it.each(['/', '/chat'])('keeps %s strict behind the gateway', async (path) => {
    const page = await (await startFleet())(path);

    expect(page.status).toBe(200);
    const policy = String(page.headers['content-security-policy']);
    expect(policy).toMatch(SCRIPT_HASH);
    expect(policy).not.toContain('wasm-unsafe-eval');
    expect(policy).toMatch(/connect-src 'self'(;|$)/u);
    expect(policy).toContain("frame-ancestors 'none'");
    expect(page.headers['permissions-policy']).toBe(NOTHING_ALLOWED);
  });

  it.each(['/', '/chat', '/presence'])(
    'keeps %s strict on the server of a single companion, which has no browser socket',
    async (path) => {
      const port = await startOperator({
        allowInsecureWithoutToken: true,
        config: { companionId: 'test-companion' } as unknown as SubstrateConfig,
        transportEndpoint: { mode: 'socket', socketPath: '/run/not-used.sock', timeoutMs: 1_000 },
      });
      const page = await get(port, path);

      expect(page.status).toBe(200);
      const policy = String(page.headers['content-security-policy']);
      expect(policy).toMatch(SCRIPT_HASH);
      expect(policy).not.toContain('wasm-unsafe-eval');
      expect(policy).toMatch(/connect-src 'self'(;|$)/u);
      expect(page.headers['permissions-policy']).toBe(NOTHING_ALLOWED);
    },
  );
});
