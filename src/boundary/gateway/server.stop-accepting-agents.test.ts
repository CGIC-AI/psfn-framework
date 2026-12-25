// The first step of a gateway's shutdown over real sockets: whoever is in stays until the end, nobody new gets in.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionHmacKeyring } from '../../persistence/journals/journal-utils.js';
import { EventBus } from '../../shared/event-bus.js';
import { testShadowIntakeScreening } from '../../test-support/intake-screening.js';
import { createGatewayRpcTlsFixture } from './__tests__/transport-tls.js';
import { GatewayClient } from './client.js';
import { deriveCompanionAuthToken } from './companion-auth.js';
import { GatewayServer } from './server.js';
import {
  createSocketClient,
  createWebSocketRpcClient,
  type GatewayRpcConnection,
  type GatewayRpcEndpoint,
} from './transport.js';

const FIRST = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';
const KEYRING: SessionHmacKeyring = { activeVersion: 'v1', keys: { v1: 'test-session-secret' } };

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

describe.each([
  ['fleet over TLS', { fleet: true, tls: true }],
  ['fleet over a socket file', { fleet: true, tls: false }],
  ['single companion over a socket file', { fleet: false, tls: false }],
])('a gateway that begins to stop (%s)', (_name, { fleet, tls }) => {
  let server: GatewayServer;
  let connect: () => Promise<GatewayRpcConnection>;
  const cleanups: Array<() => void> = [];

  beforeEach(async () => {
    const directory = mkdtempSync(join(tmpdir(), 'psfn-gw-stop-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const socketPath = join(directory, 's');
    let endpoint: GatewayRpcEndpoint = { kind: 'unix', socketPath };
    connect = () => createSocketClient({ socketPath, reconnect: false });
    if (tls) {
      const fixture = createGatewayRpcTlsFixture();
      cleanups.push(() => fixture.cleanup());
      const port = await freePort();
      endpoint = fromAny({ kind: 'wss', host: '127.0.0.1', port, path: '/rpc', tls: fixture.serverTls });
      connect = () => createWebSocketRpcClient({
        url: `wss://localhost:${port}/rpc`, tls: fixture.clientTls, reconnect: false,
      });
    }
    server = new GatewayServer({
      socketPath,
      gatewayRpcEndpoint: endpoint,
      llmProvider: fromAny({ stream: vi.fn(), complete: vi.fn() }),
      embeddingService: fromAny({ embed: vi.fn(), embedBatch: vi.fn(), dims: 1024 }),
      discordAdapter: fromAny({ id: 'discord', outbound: { textChunkLimit: 2000, sendText: vi.fn() } }),
      policyConfig: { workspacePath: '/workspace' },
      sessionHmacKeyring: KEYRING,
      wyomingShardRouting: { enabled: false },
      eventBus: new EventBus(),
      approvalParentLabelProvider: companionId => `Test ${companionId}`,
      intakeScreeningMode: 'shadow',
      ...(fleet
        ? {
            intakeScreeningProvider: testShadowIntakeScreening,
            visionIntakeProvider: () => null,
            multiCompanion: {
              enabled: true,
              fleetCompanionIds: [FIRST, SECOND],
              channelRouting: {},
              discordAccounts: {},
              pluginAccounts: {},
              personalWorkspaceByCompanionId: { [FIRST]: '/workspace/first', [SECOND]: '/workspace/second' },
            },
          }
        : { intakeScreening: testShadowIntakeScreening() }),
    });
    server.start();
    await vi.waitFor(async () => (await connect()).destroy());
    await connectionCount(0);
  });

  afterEach(async () => {
    await server.stop();
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  /** A connection is open for the client a moment before the gateway has taken note of it. */
  async function connectionCount(count: number): Promise<void> {
    await vi.waitFor(() => expect(server).toHaveProperty('connections.size', count));
  }

  function agent(connection: GatewayRpcConnection, companionId: string): GatewayClient {
    return new GatewayClient(connection, 16, {
      companionId,
      companionAuthToken: deriveCompanionAuthToken(companionId, 'agent', KEYRING),
    });
  }

  it('keeps the agent that is in and lets nobody new in', async () => {
    const inside = agent(await connect(), FIRST);
    await inside.identifyAsAgent();
    const lost = vi.fn();
    inside.onDisconnect(lost);

    server.stopAcceptingAgents();

    await expect(connect()).rejects.toThrow();
    await expect(inside.declareRuntimeReady()).resolves.toBeUndefined();
    expect(lost).not.toHaveBeenCalled();

    await server.stop();
    await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce());
  });

  it('closes a connection that is just about to say who it is, without an answer', async () => {
    const waiting = agent(await connect(), SECOND);
    await connectionCount(1);
    const asked = waiting.identifyAsAgent();

    server.stopAcceptingAgents();

    // Closed or reset, depending on whether the gateway had read the question.
    await expect(asked).rejects.toThrow(/^Gateway connection (?:closed|error)/u);
    expect(waiting.disconnected).toBe(true);
  });
});
