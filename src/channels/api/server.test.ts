import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import WebSocket from 'ws';
import { EventBus } from '../../shared/event-bus.js';
import { createTestPostgresContactStore } from '../../test-support/postgres-contact-store.js';
import { ApiServer } from './server.js';
import { GatewayApiRuntime } from './gateway-runtime.js';
import type { SubstrateAgent } from '../../core/agent/substrate-agent.js';
import type { SessionManager } from '../../core/session/manager.js';
import type { AgentResponse, IntentionalNoReplyMetadata, SubstrateMessage } from '../../shared/contracts/runtime.js';
import type { ApiServerHealthChecks } from './types.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import {
  deriveApiKeyPrincipalId,
  INSECURE_LOCAL_API_PRINCIPAL_ID,
} from '../backplane/http/auth.js';
import { parseSatelliteRegistryConfig } from '../backplane/satellite-registry.js';
import { resolveApiCorsAllowedOrigins } from './http-policy.js';
import type {
  VoiceWebSocketCloseReason,
  VoiceWebSocketRuntimeHooks,
} from './voice-websocket.js';
import { FleetAuthHttpRoutes } from './server/fleet-auth-routes.js';
import type { GatewayFleetAuthBroker } from '../../boundary/gateway/fleet-auth-broker.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import type { SatelliteRegistryConfig } from '../../shared/contracts/satellite-registry.js';
import {
  clearDiagnosticLogRingBufferForTests,
  getRecentDiagnosticLogRecords,
} from '../../shared/logger.js';

// ── Helpers ──

const WAIT_TIMEOUT_MS = 2_000;
const DEFAULT_COMPANION_ID = '11111111-1111-4111-8111-111111111111';

const SATELLITE_TEST_REGISTRY = parseSatelliteRegistryConfig({
  schemaVersion: 1,
  enabled: true,
  satellites: [
    {
      satelliteId: 'android-phone',
      displayName: 'Android Mobile Satellite',
      mobility: 'mobile',
      endpoints: [
        {
          endpointId: 'companion-app',
          displayName: 'Companion App',
          claimTypes: ['android-mobile'],
          promptChannelType: 'mobile_satellite',
          auth: { mode: 'api_key' },
          defaultIdentity: {
            authorId: 'primary-user',
            authorName: 'Primary User',
            canonicalContactId: 'contact-primary-user',
            channelPrivacy: 'private',
          },
          maxCapabilities: [
            'text',
            'audio_input',
            'speech_to_text',
            'audio_output',
            'text_to_speech',
            'vision',
            'image_upload',
            'location',
          ],
          telemetryScopes: ['location', 'timezone', 'presence'],
          runtime: {
            schemaVersion: 1,
            transport: {
              mode: 'openhome_bridge',
            },
            audio: {
              inputDevice: 'plughw:1,0',
              outputDevice: 'default',
              sampleRateHz: 16000,
              channelCount: 1,
              frameMs: 20,
            },
            refresh: {
              intervalMs: 300000,
              jitterMs: 30000,
              restartPolicy: 'restart_on_runtime_change',
              restartGraceMs: 5000,
            },
          },
        },
      ],
    },
  ],
});

function satelliteRegistryOwnedBy(companionId: string): SatelliteRegistryConfig {
  const owner = createCompanionId(companionId);
  return {
    ...SATELLITE_TEST_REGISTRY,
    satellites: SATELLITE_TEST_REGISTRY.satellites.map(satellite => ({
      ...satellite,
      sharedDevice: {
        primaryCompanionId: owner,
        observationRecipients: [{ companionId: owner, scopes: ['presence'] }],
        emanationMemberIds: [owner],
        responseLease: { durationMs: 5_000, activeConversationTtlMs: 60_000 },
      },
    })),
  };
}

function insecureSessionChannel(sessionId: string): string {
  return `api:${INSECURE_LOCAL_API_PRINCIPAL_ID}:${sessionId}`;
}

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function request(
  port: number,
  method: string,
  path: string,
  body?: object,
  headers?: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json', ...headers } },
      (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => { data += chunk.toString(); });
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

interface ParsedSseEvent {
  event: string;
  data: string;
}

function parseSseFrame(frame: string): ParsedSseEvent | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) {
      event = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  return {
    event,
    data: dataLines.join('\n'),
  };
}

function streamRequest(
  port: number,
  body: object,
  headers?: Record<string, string>,
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  chunks: string[];
  events: ParsedSseEvent[];
}> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      { hostname: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions', headers: { 'Content-Type': 'application/json', ...headers } },
      (res) => {
        const chunks: string[] = [];
        const events: ParsedSseEvent[] = [];
        let buffer = '';
        const flushFrame = (frame: string) => {
          const parsed = parseSseFrame(frame);
          if (!parsed) return;
          events.push(parsed);
          if (parsed.event === 'message') {
            chunks.push(parsed.data);
          }
        };
        res.on('data', (chunk: Buffer) => {
          buffer += chunk.toString();
          let frameEnd = buffer.indexOf('\n\n');
          while (frameEnd !== -1) {
            const frame = buffer.slice(0, frameEnd);
            buffer = buffer.slice(frameEnd + 2);
            flushFrame(frame);
            frameEnd = buffer.indexOf('\n\n');
          }
        });
        res.on('end', () => {
          if (buffer.trim()) {
            flushFrame(buffer);
          }
          resolve({ status: res.statusCode!, headers: res.headers, chunks, events });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start >= timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function openWebSocket(
  port: number,
  path: string,
  headers?: Record<string, string>,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    const cleanup = () => {
      ws.removeAllListeners('open');
      ws.removeAllListeners('error');
      ws.removeAllListeners('unexpected-response');
    };

    ws.once('open', () => {
      cleanup();
      resolve(ws);
    });

    ws.once('unexpected-response', (_request, response) => {
      cleanup();
      const status = response.statusCode ?? 0;
      response.resume();
      reject(new Error(`Unexpected websocket response: ${status}`));
    });

    ws.once('error', (error) => {
      cleanup();
      reject(error);
    });
  });
}

function openWebSocketWithProtocols(
  port: number,
  path: string,
  protocols: string[],
  headers?: Record<string, string>,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, { headers });
    const cleanup = () => {
      ws.removeAllListeners('open');
      ws.removeAllListeners('error');
      ws.removeAllListeners('unexpected-response');
    };

    ws.once('open', () => {
      cleanup();
      resolve(ws);
    });

    ws.once('unexpected-response', (_request, response) => {
      cleanup();
      const status = response.statusCode ?? 0;
      response.resume();
      reject(new Error(`Unexpected websocket response: ${status}`));
    });

    ws.once('error', (error) => {
      cleanup();
      reject(error);
    });
  });
}

function openWebSocketExpectStatus(
  port: number,
  path: string,
  headers?: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    const cleanup = () => {
      ws.removeAllListeners('open');
      ws.removeAllListeners('error');
      ws.removeAllListeners('unexpected-response');
    };

    ws.once('unexpected-response', (_request, response) => {
      cleanup();
      const status = response.statusCode ?? 0;
      response.resume();
      resolve(status);
    });

    ws.once('open', () => {
      cleanup();
      ws.close();
      reject(new Error('Expected websocket upgrade to fail'));
    });

    ws.once('error', (error) => {
      cleanup();
      reject(error);
    });
  });
}

function rawWebSocketUpgradeStatus(port: number, headers: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let response = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Timed out waiting for raw websocket upgrade response'));
    }, WAIT_TIMEOUT_MS);
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('data', (chunk: Buffer) => {
      response += chunk.toString('ascii');
      const firstLineEnd = response.indexOf('\r\n');
      if (firstLineEnd < 0) return;
      const match = /^HTTP\/1\.1 (\d{3}) /u.exec(response.slice(0, firstLineEnd));
      clearTimeout(timer);
      socket.destroy();
      if (!match?.[1]) {
        reject(new Error('Raw websocket upgrade returned an invalid status line'));
        return;
      }
      resolve(Number.parseInt(match[1], 10));
    });
    socket.once('connect', () => {
      socket.write(Buffer.from([
        'GET /v1/voice/ws HTTP/1.1',
        ...headers,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'), 'latin1'));
    });
  });
}

async function stopServer(server: ApiServer): Promise<void> {
  try {
    await server.stop();
  } catch (error) {
    const message = toErrorMessage(error);
    if (message.includes('ERR_SERVER_NOT_RUNNING') || message.includes('Server is not running')) return;
    throw error;
  }
}

function createApiServer(config: ConstructorParameters<typeof ApiServer>[0]): ApiServer {
  return new ApiServer({
    companionId: DEFAULT_COMPANION_ID,
    ...config,
  });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function emitQueuedTurnResult(
  eventBus: EventBus,
  message: SubstrateMessage,
  response: AgentResponse,
  deltas: string[] = [],
): void {
  queueMicrotask(() => {
    void (async () => {
      for (const delta of deltas) {
        await eventBus.emit('agent.stream.delta', { channelId: message.channelId, text: delta });
      }
      await eventBus.emit('agent.turn.end', { message, response });
    })();
  });
}

function makeNoReplyMetadata(channelId: string): IntentionalNoReplyMetadata {
  return {
    schemaVersion: 1,
    disposition: 'intentional_no_reply',
    source: 'response_control_tool',
    auditId: `no-reply:test-turn:${channelId}`,
    decidedAt: Date.parse('2026-03-08T12:00:00Z'),
    turnId: '018f0000-0000-7000-9000-000000000001' as IntentionalNoReplyMetadata['turnId'],
    requestId: 'api-no-reply-request',
    channelId,
    toolCallId: 'tool-call-no-reply',
    reason: 'intentional quiet',
  };
}

function toAuthSubprotocol(apiToken: string): string {
  const encoded = Buffer.from(apiToken, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `auth.b64.${encoded}`;
}

// ── Mocks ──

function createMockAgentLoop(
  eventBus: EventBus,
  onMessage?: (message: SubstrateMessage) => void,
): SubstrateAgent {
  return {
    handleMessage: vi.fn(async (msg) => {
      onMessage?.(msg);
      // Emit stream deltas for streaming tests
      await eventBus.emit('agent.stream.delta', { channelId: msg.channelId, text: 'Hello' });
      await eventBus.emit('agent.stream.delta', { channelId: msg.channelId, text: ' world' });
      return {
        content: 'Hello world',
        channelId: msg.channelId,
        metadata: { model: 'test-model', inputTokens: 10, outputTokens: 5, durationMs: 42 },
      } satisfies AgentResponse;
    }),
  } as unknown as SubstrateAgent;
}

function createMockSessionManager(): SessionManager {
  return {
    getMessageCount: vi.fn(() => 0),
    resolveSessionForIngress: vi.fn((channelId: string) => channelId),
    recordUserMessage: vi.fn(),
    recordAssistantMessage: vi.fn(),
  } as unknown as SessionManager;
}

function createVoiceHooksProbe(): {
  probe: {
    opened: string[];
    principalIds: string[];
    credentialSources: string[];
    closed: Array<{ id: string; reason: VoiceWebSocketCloseReason }>;
    messages: Array<string | Uint8Array>;
  };
  hooks: VoiceWebSocketRuntimeHooks;
} {
  const probe = {
    opened: [] as string[],
    principalIds: [] as string[],
    credentialSources: [] as string[],
    closed: [] as Array<{ id: string; reason: VoiceWebSocketCloseReason }>,
    messages: [] as Array<string | Uint8Array>,
  };

  return {
    probe,
    hooks: {
      onSessionOpen: (session, context) => {
        probe.opened.push(session.id);
        probe.principalIds.push(context.principal.id);
        probe.credentialSources.push(context.credentialSource);
      },
      onSessionClose: (session, reason) => {
        probe.closed.push({ id: session.id, reason });
      },
      onMessage: (_session, data) => {
        probe.messages.push(data);
      },
    },
  };
}

function createHealthyHealthChecks(
  overrides: ApiServerHealthChecks = {},
): ApiServerHealthChecks {
  return {
    memory: () => ({ status: 'healthy', meta: { total: 3 } }),
    llm: () => ({ status: 'healthy', meta: { provider: 'test', model: 'test-model' } }),
    discord: () => ({ status: 'healthy', meta: { accountId: 'discord-bot' } }),
    embeddings: () => ({ status: 'healthy', meta: { dims: 1024 } }),
    scheduler: () => ({ status: 'healthy', meta: { taskCount: 2 } }),
    ...overrides,
  };
}

// ── Tests ──

describe('ApiServer', () => {
  let eventBus: EventBus;
  let server: ApiServer;
  let port: number;

  beforeEach(async () => {
    eventBus = new EventBus();
    port = await allocatePort();
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
    });
    await server.init();
    await server.start();
  });

  afterEach(async () => {
    await stopServer(server);
  });

  describe('channel adapter facets', () => {
    it('exposes prompt/capability metadata for registry integration', () => {
      expect(server.id).toBe('api');
      expect(server.name).toBe('api');
      expect(server.meta.label).toBe('API Server');
      expect(server.capabilities.promptChannelType).toBe('api');
      expect(server.gateway).toBe(server);
      expect(server.prompt.resolveChannelType({
        id: 'msg-1',
        channelId: 'api:session-1',
        channelType: 'api',
        authorId: 'api-user',
        authorName: 'User',
        content: 'hello',
        timestamp: new Date(),
      } satisfies SubstrateMessage)).toBe('api');
    });

    it('routes outbound text through session manager without mutating API routes', async () => {
      const mockSessionMgr = createMockSessionManager();
      const localServer = createApiServer({
        port: await allocatePort(),
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: mockSessionMgr,
      allowInsecureWithoutAuth: true,
      });

      await localServer.outbound.sendText({ channelId: 'api:facet' }, '  assistant reply  ');
      await localServer.send('api:facet', 'second reply');

      expect(mockSessionMgr.recordAssistantMessage).toHaveBeenCalledWith(
        'api:facet',
        'assistant reply',
      );
      expect(mockSessionMgr.recordAssistantMessage).toHaveBeenCalledWith(
        'api:facet',
        'second reply',
      );
    });
  });

  describe('GET /v1/models', () => {
    it('returns model list', async () => {
      const res = await request(port, 'GET', '/v1/models');
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.object).toBe('list');
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe(DEFAULT_COMPANION_ID);
      expect(body.data[0].object).toBe('model');
      expect(body.data[0].owned_by).toBe('psfn');
    });

    it('returns custom model name', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
        modelName: 'custom-model',
      });
      await server.init();
      await server.start();

      const res = await request(port, 'GET', '/v1/models');
      const body = JSON.parse(res.body);
      expect(body.data[0].id).toBe('custom-model');
    });

    it('advertises the bearer-pinned companion in a fleet gateway', async () => {
      await server.stop();
      const pinnedCompanionId = '22222222-2222-4222-8222-222222222222';
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        apiKey: 'shared-api-key-for-test-7924cf0e8b5da631',
        testingHarnessPrincipal: {
          principalId: 'testing-harness',
          apiKey: 'dedicated-testing-harness-key',
        },
        modelName: DEFAULT_COMPANION_ID,
        bearerCompanionRouting: {
          pinnedCompanionId,
          knownCompanionIds: [DEFAULT_COMPANION_ID, pinnedCompanionId],
        },
      });
      await server.init();
      await server.start();

      const res = await request(port, 'GET', '/v1/models', undefined, {
        Authorization: 'Bearer dedicated-testing-harness-key',
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).data[0].id).toBe(pinnedCompanionId);
    });
  });

  describe('GET /v1/identity', () => {
    it('returns companion identity and configured Amica contact identity', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        modelName: 'companion',
        companionName: 'Companion',
        externalChannelProfiles: {
          'psfn-amica': {
            authorId: 'admin-user',
            authorName: 'Morgan',
            canonicalContactId: 'contact-morgan',
            channelPrivacy: 'invite_only',
          },
        },
      });
      await server.init();
      await server.start();

      const res = await request(port, 'GET', '/v1/identity');
      expect(res.status).toBe(200);

      const body = JSON.parse(res.body);
      expect(body).toEqual({
        object: 'psfn.identity',
        companion: {
          id: 'companion',
          name: 'Companion',
        },
        channels: {
          'psfn-amica': {
            user: {
              id: 'admin-user',
              name: 'Morgan',
            },
            canonicalContactId: 'contact-morgan',
            channelPrivacy: 'invite_only',
          },
        },
      });
    });
  });

  describe('GET /readyz', () => {
    it.each([true, false])('reports route readiness %s without running diagnostics', async (ready) => {
      await server.stop();
      const requestAgent = vi.fn(async () => fromAny({ status: 'degraded' }));
      const isApiReady = vi.fn(() => ready);
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        apiKey: 'readiness-test-key-931b7e2af460c85d',
        runtime: new GatewayApiRuntime({
          isApiReady,
          requestAgent,
          requestCompanionAgent: vi.fn(),
          subscribeApiStream: () => () => {},
        }),
      });
      await server.init();
      await server.start();
      const headers = { Authorization: 'Bearer readiness-test-key-931b7e2af460c85d' };
      expect((await request(port, 'GET', '/readyz')).status).toBe(401);
      expect(isApiReady).not.toHaveBeenCalled();
      const result = await request(port, 'GET', '/readyz', undefined, headers);
      expect(result.status).toBe(ready ? 200 : 503);
      expect(JSON.parse(result.body)).toEqual({ status: ready ? 'ready' : 'unavailable' });
      expect(requestAgent).not.toHaveBeenCalled();
      expect((await request(port, 'GET', '/health', undefined, headers)).status).toBe(503);
      expect(requestAgent).toHaveBeenCalledOnce();
    });

    it('rejects insecure-local admission', async () => {
      expect((await request(port, 'GET', '/readyz')).status).toBe(401);
    });

    it('fails closed without a readiness provider', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        apiKey: 'readiness-test-key-931b7e2af460c85d',
        healthChecks: createHealthyHealthChecks(),
      });
      await server.init();
      await server.start();
      const result = await request(port, 'GET', '/readyz', undefined, {
        Authorization: 'Bearer readiness-test-key-931b7e2af460c85d',
      });
      expect(result.status).toBe(503);
    });
  });

  describe('GET /health', () => {
    it('returns structured healthy subsystem status', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
        healthChecks: createHealthyHealthChecks(),
      });
      await server.init();
      await server.start();

      const res = await request(port, 'GET', '/health');
      expect(res.status).toBe(200);

      const body = JSON.parse(res.body);
      expect(body.status).toBe('healthy');
      expect(typeof body.checkedAt).toBe('string');
      expect(typeof body.uptimeSeconds).toBe('number');
      expect(body.continuity.status).toBe('healthy');
      expect(body.subsystems.memory.status).toBe('healthy');
      expect(body.subsystems.llm.status).toBe('healthy');
      expect(body.subsystems.discord.status).toBe('healthy');
      expect(body.subsystems.embeddings.status).toBe('healthy');
      expect(body.subsystems.scheduler.status).toBe('healthy');
      expect(body.continuity.checks.database.status).toBe('healthy');
      expect(body.continuity.checks.gatewayLink.status).toBe('healthy');
      expect(body.continuity.checks.gatewayLink.meta.agentConnected).toBe(true);
      expect(body.continuity.checks.schedulerHealthcheck.status).toBe('healthy');
      expect(typeof body.subsystems.llm.meta.checkLatencyMs).toBe('number');
      expect(typeof body.subsystems.embeddings.meta.checkLatencyMs).toBe('number');
    });

    it('keeps the gateway link healthy when provider discovery fails behind a reachable gateway', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
        healthChecks: createHealthyHealthChecks({
          llm: () => ({
            status: 'degraded',
            detail: 'LLM provider timeout',
            meta: { gatewayReachable: true },
          }),
        }),
      });
      await server.init();
      await server.start();

      const res = await request(port, 'GET', '/health');
      expect(res.status).toBe(503);

      const body = JSON.parse(res.body);
      expect(body.status).toBe('degraded');
      expect(body.continuity.status).toBe('healthy');
      expect(body.subsystems.llm.status).toBe('degraded');
      expect(body.subsystems.llm.detail).toContain('LLM provider timeout');
      expect(typeof body.subsystems.llm.meta.checkLatencyMs).toBe('number');
      expect(body.subsystems.memory.status).toBe('healthy');
      expect(body.subsystems.discord.status).toBe('healthy');
      expect(body.subsystems.embeddings.status).toBe('healthy');
      expect(body.subsystems.scheduler.status).toBe('healthy');
      expect(body.continuity.checks.database.status).toBe('healthy');
      expect(body.continuity.checks.gatewayLink.status).toBe('healthy');
      expect(body.continuity.checks.gatewayLink.meta.gatewayReachable).toBe(true);
      expect(body.continuity.checks.schedulerHealthcheck.status).toBe('healthy');
    });

    it('degrades the gateway link when the llm check has no gateway reachability evidence', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        healthChecks: createHealthyHealthChecks({
          llm: () => {
            throw new Error('Gateway connection closed');
          },
        }),
      });
      await server.init();
      await server.start();

      const res = await request(port, 'GET', '/health');
      expect(res.status).toBe(503);

      const body = JSON.parse(res.body);
      expect(body.subsystems.llm.status).toBe('degraded');
      // Embeddings is configuration-only and cannot prove the link.
      expect(body.subsystems.embeddings.status).toBe('healthy');
      expect(body.continuity.status).toBe('degraded');
      expect(body.continuity.checks.gatewayLink.status).toBe('degraded');
      expect(body.continuity.checks.gatewayLink.detail).toContain('Gateway connection closed');
      expect(body.continuity.checks.gatewayLink.meta.gatewayReachable).toBe(false);
    });

    it('degrades health when scheduler healthcheck is stale beyond threshold', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        healthChecks: createHealthyHealthChecks(),
        schedulerHealthcheckStaleAfterMs: 1_000,
      });
      await server.init();
      await server.start();
      await eventBus.emit('schedule.healthcheck', {
        timestamp: Date.now() - 10_000,
        taskCount: 2,
      });

      const res = await request(port, 'GET', '/health');
      expect(res.status).toBe(503);

      const body = JSON.parse(res.body);
      expect(body.status).toBe('degraded');
      expect(body.continuity.status).toBe('degraded');
      expect(body.continuity.checks.schedulerHealthcheck.status).toBe('degraded');
      expect(body.continuity.checks.schedulerHealthcheck.detail).toContain('Scheduler healthcheck stale');
    });

    it('uses fresh schedule.healthcheck events for scheduler continuity health', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        healthChecks: createHealthyHealthChecks(),
        schedulerHealthcheckStaleAfterMs: 1_000,
      });
      await server.init();
      await server.start();

      await eventBus.emit('schedule.healthcheck', {
        timestamp: Date.now(),
        taskCount: 2,
      });

      const res = await request(port, 'GET', '/health');
      expect(res.status).toBe(200);

      const body = JSON.parse(res.body);
      expect(body.status).toBe('healthy');
      expect(body.continuity.status).toBe('healthy');
      expect(body.continuity.checks.schedulerHealthcheck.status).toBe('healthy');
      expect(body.continuity.checks.schedulerHealthcheck.meta.healthcheckObserved).toBe(true);
    });
  });

  describe('POST /v1/chat/completions (non-streaming)', () => {
    it('pins testing-harness requests with different session headers to one API room', async () => {
      await server.stop();
      const observedMessages: SubstrateMessage[] = [];
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus, message => {
          observedMessages.push(message);
        }),
        eventBus,
        sessionManager: createMockSessionManager(),
        apiKey: 'shared-api-key-for-test-7924cf0e8b5da631',
        testingHarnessPrincipal: {
          principalId: 'testing-harness',
          apiKey: 'dedicated-testing-harness-key',
        },
      });
      await server.init();
      await server.start();

      for (const sessionId of ['caller-session-a', 'caller-session-b']) {
        const res = await request(port, 'POST', '/v1/chat/completions', {
          model: DEFAULT_COMPANION_ID,
          messages: [{ role: 'user', content: `Message from ${sessionId}` }],
        }, {
          Authorization: 'Bearer dedicated-testing-harness-key',
          'X-Session-ID': sessionId,
          'X-Testing-Harness-Run-ID': 'run-tool-call-matrix',
          'X-Testing-Harness-Manifest-ID': 'manifest-tool-call-matrix',
        });
        expect(res.status).toBe(200);
      }

      expect(observedMessages.map(message => message.channelId)).toEqual([
        'api:testing-harness',
        'api:testing-harness',
      ]);
      expect(observedMessages.map(message => message.routing?.testingHarness)).toEqual([
        {
          schemaVersion: 1,
          kind: 'testing_harness',
          runId: 'run-tool-call-matrix',
          manifestId: 'manifest-tool-call-matrix',
        },
        {
          schemaVersion: 1,
          kind: 'testing_harness',
          runId: 'run-tool-call-matrix',
          manifestId: 'manifest-tool-call-matrix',
        },
      ]);
    });

    it('requires complete run provenance from the authenticated testing harness', async () => {
      await server.stop();
      const agentLoop = createMockAgentLoop(eventBus);
      server = createApiServer({
        port,
        agentLoop,
        eventBus,
        sessionManager: createMockSessionManager(),
        apiKey: 'shared-api-key-for-test-7924cf0e8b5da631',
        testingHarnessPrincipal: {
          principalId: 'testing-harness',
          apiKey: 'dedicated-testing-harness-key',
        },
      });
      await server.init();
      await server.start();

      const response = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'unattributed probe' }],
      }, {
        Authorization: 'Bearer dedicated-testing-harness-key',
        'X-Testing-Harness-Run-ID': 'run-without-manifest',
      });

      expect(response.status).toBe(400);
      expect(JSON.parse(response.body).error.type).toBe('testing_harness_provenance_required');
      expect(agentLoop.handleMessage).not.toHaveBeenCalled();
    });

    it('returns valid OpenAI response shape', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Hello' }],
      });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.object).toBe('chat.completion');
      expect(body.id).toMatch(/^chatcmpl-/);
      expect(body.model).toBe(DEFAULT_COMPANION_ID);
      expect(body.choices).toHaveLength(1);
      expect(body.choices[0].message.role).toBe('assistant');
      expect(body.choices[0].message.content).toBe('Hello world');
      expect(body.choices[0].finish_reason).toBe('stop');
      expect(body.usage.prompt_tokens).toBe(10);
      expect(body.usage.completion_tokens).toBe(5);
      expect(body.usage.total_tokens).toBe(15);
    });

    it('returns an empty completion for structured intentional no-reply responses', async () => {
      await server.stop();
      const mockAgent = {
        handleMessage: vi.fn(async (msg: SubstrateMessage) => ({
          content: '',
          channelId: msg.channelId,
          metadata: {
            model: 'test-model',
            inputTokens: 4,
            outputTokens: 1,
            durationMs: 12,
            noReply: makeNoReplyMetadata(msg.channelId),
          },
        } satisfies AgentResponse)),
      } as unknown as SubstrateAgent;
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Just observe this.' }],
      });

      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.choices[0].message.content).toBe('');
      expect(body.usage.prompt_tokens).toBe(4);
      expect(body.usage.completion_tokens).toBe(1);
    });

    it('treats literal NO_REPLY API content as ordinary assistant text', async () => {
      await server.stop();
      const mockAgent = {
        handleMessage: vi.fn(async (msg: SubstrateMessage) => ({
          content: 'NO_REPLY',
          channelId: msg.channelId,
          metadata: { model: 'test-model', inputTokens: 2, outputTokens: 1, durationMs: 3 },
        } satisfies AgentResponse)),
      } as unknown as SubstrateAgent;
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Say the marker literally.' }],
      });

      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.choices[0].message.content).toBe('NO_REPLY');
    });

    it('rejects empty agent output without a no-reply marker', async () => {
      await server.stop();
      const mockAgent = {
        handleMessage: vi.fn(async (msg: SubstrateMessage) => ({
          content: '   ',
          channelId: msg.channelId,
          metadata: { model: 'test-model', inputTokens: 2, outputTokens: 0, durationMs: 3 },
        } satisfies AgentResponse)),
      } as unknown as SubstrateAgent;
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Return nothing.' }],
      });

      expect(res.status).toBe(502);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('model_error');
      expect(body.error.message).toContain('intentional no-reply marker');
    });

    it('binds author identity to the local insecure principal and ignores spoofed headers', async () => {
      await server.stop();
      const mockAgent = createMockAgentLoop(eventBus);
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Hello' }],
      }, {
        'X-User-ID': 'v-primary',
        'X-User-Name': 'Morgan',
      });
      expect(res.status).toBe(200);

      const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0];
      expect(call.authorId).toBe(INSECURE_LOCAL_API_PRINCIPAL_ID);
      expect(call.authorName).toBe('Local API Principal');
    });

    it('passes direct-provider, prompt, and style overrides to substrate messages', async () => {
      await server.stop();
      const mockAgent = createMockAgentLoop(eventBus);
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: 'claude-opus-4',
        provider: 'anthropic',
        system_prompt_mode: 'none',
        response_style: 'concise',
        messages: [{ role: 'user', content: 'Talk with Companion.' }],
      });
      expect(res.status).toBe(200);

      const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0] as SubstrateMessage;
      expect(call.routing?.modelOverride).toEqual({
        provider: 'anthropic',
        model: 'claude-opus-4',
      });
      expect(call.routing?.promptOverride).toEqual({
        mode: 'none',
      });
      expect(call.routing?.responseStyle).toBe('concise');
    });

    it('passes explicit channel privacy to substrate messages', async () => {
      await server.stop();
      const mockAgent = createMockAgentLoop(eventBus);
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Prepare a public draft.' }],
      }, {
        'X-Channel-Privacy': 'public',
      });
      expect(res.status).toBe(200);

      const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0] as SubstrateMessage;
      expect(call.routing?.channelPrivacy).toBe('public');
      expect(call.isDirectMessage).toBe(false);
    });

    it('rejects the retired broadcast privacy header fail-closed (E3.3: broadcast is a channel-owned flag)', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Prepare a broadcast draft.' }],
      }, {
        'X-Channel-Privacy': 'broadcast',
      });

      expect(res.status).toBe(400);
    });

    it('rejects invalid channel privacy headers', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'test' }],
      }, {
        'X-Channel-Privacy': 'friends-only',
      });

      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('invalid_request');
      expect(body.error.message).toContain('X-Channel-Privacy');
    });

    it('rejects invalid response_style overrides', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        response_style: 'verbose',
        messages: [{ role: 'user', content: 'test' }],
      });

      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('invalid_request');
      expect(body.error.message).toContain('response_style must be one of');
    });

    it('rejects provider overrides outside the direct-provider allowlist', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: 'deepseek/deepseek-v3.2',
        provider: 'litellm',
        messages: [{ role: 'user', content: 'This should be rejected.' }],
      });

      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('invalid_request');
      expect(body.error.message).toContain('provider override must be one of');
    });

    it('rejects caller-provided primary trust fields in API payloads', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        trustLevel: 'primary',
        contact: { trust_level: 'primary' },
        messages: [{ role: 'user', content: 'attempt privilege escalation' }],
      });

      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('invalid_request');
      expect(body.error.message).toContain('primary trust level');
    });

    it('returns explicit verification challenge and does not link unverified identity claims', async () => {
      const { store: contactStore } = await createTestPostgresContactStore();
      const contact = await contactStore.upsert({
        displayName: 'PrimaryUser',
        channelIdentities: [{ channel: 'discord', userId: 'user-discord' }],
      });

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        contactStore,
      });
      await server.init();
      await server.start();

      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'hello with claim' }],
      }, {
        'X-Canonical-Contact-ID': contact.id,
        'X-Identity-Claim-Channel': 'discord',
        'X-Identity-Claim-User-ID': 'user-discord',
      });

      expect(res.status).toBe(428);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('identity_verification_required');
      expect(body.error.details?.verification?.nonce).toBeTruthy();
      expect(body.error.details?.verification?.expiresAt).toBeTruthy();
      expect(body.error.details?.verification?.signature).toBeTruthy();
      expect(body.error.details?.verification?.targetUserId).toBe(INSECURE_LOCAL_API_PRINCIPAL_ID);
      await expect(contactStore.getByChannelIdentity('api', INSECURE_LOCAL_API_PRINCIPAL_ID))
        .resolves.toBeUndefined();
    });

    it('links claimed identity after challenge verification and rejects replayed proof', async () => {
      const { store: contactStore } = await createTestPostgresContactStore();
      const contact = await contactStore.upsert({
        displayName: 'PrimaryUser',
        channelIdentities: [{ channel: 'discord', userId: 'user-discord' }],
      });

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        contactStore,
      });
      await server.init();
      await server.start();

      const initial = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'claim me' }],
      }, {
        'X-Canonical-Contact-ID': contact.id,
        'X-Identity-Claim-Channel': 'discord',
        'X-Identity-Claim-User-ID': 'user-discord',
      });
      const initialBody = JSON.parse(initial.body);
      const verification = initialBody.error.details.verification as {
        nonce: string;
        expiresAt: string;
        signature: string;
      };

      const verified = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'claim me verified' }],
      }, {
        'X-Canonical-Contact-ID': contact.id,
        'X-Identity-Claim-Channel': 'discord',
        'X-Identity-Claim-User-ID': 'user-discord',
        'X-Identity-Claim-Nonce': verification.nonce,
        'X-Identity-Claim-Expires': verification.expiresAt,
        'X-Identity-Claim-Signature': verification.signature,
      });

      expect(verified.status).toBe(200);
      expect((await contactStore.getByChannelIdentity('api', INSECURE_LOCAL_API_PRINCIPAL_ID))?.id)
        .toBe(contact.id);

      const replay = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'replay proof' }],
      }, {
        'X-Canonical-Contact-ID': contact.id,
        'X-Identity-Claim-Channel': 'discord',
        'X-Identity-Claim-User-ID': 'user-discord',
        'X-Identity-Claim-Nonce': verification.nonce,
        'X-Identity-Claim-Expires': verification.expiresAt,
        'X-Identity-Claim-Signature': verification.signature,
      });

      expect(replay.status).toBe(409);
      expect(JSON.parse(replay.body).error.type).toBe('identity_verification_replayed');

    });

    it('rejects expired and spoofed identity claim verification attempts', async () => {
      const { pool, store: contactStore } = await createTestPostgresContactStore();
      const contact = await contactStore.upsert({
        displayName: 'PrimaryUser',
        channelIdentities: [{ channel: 'discord', userId: 'user-discord' }],
      });

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        contactStore,
      });
      await server.init();
      await server.start();

      const spoofed = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'spoofed claim' }],
      }, {
        'X-Canonical-Contact-ID': contact.id,
        'X-Identity-Claim-Channel': 'discord',
        'X-Identity-Claim-User-ID': 'not-linked-user',
      });
      expect(spoofed.status).toBe(403);
      expect(JSON.parse(spoofed.body).error.type).toBe('identity_claim_source_not_linked');

      const initial = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'issue challenge' }],
      }, {
        'X-Canonical-Contact-ID': contact.id,
        'X-Identity-Claim-Channel': 'discord',
        'X-Identity-Claim-User-ID': 'user-discord',
      });
      const initialBody = JSON.parse(initial.body);
      const verification = initialBody.error.details.verification as {
        nonce: string;
        expiresAt: string;
        signature: string;
      };

      const expiredAt = new Date(Date.now() - 60_000).toISOString();
      const verificationRow = [...pool.contactIdentityLinkVerifications.values()]
        .find(row => row.nonce === verification.nonce);
      if (!verificationRow) {
        throw new Error('Postgres contact fixture did not persist the identity verification challenge');
      }
      verificationRow.expires_at = expiredAt;

      const expired = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'use expired challenge' }],
      }, {
        'X-Canonical-Contact-ID': contact.id,
        'X-Identity-Claim-Channel': 'discord',
        'X-Identity-Claim-User-ID': 'user-discord',
        'X-Identity-Claim-Nonce': verification.nonce,
        'X-Identity-Claim-Expires': expiredAt,
        'X-Identity-Claim-Signature': verification.signature,
      });

      expect(expired.status).toBe(410);
      expect(JSON.parse(expired.body).error.type).toBe('identity_verification_expired');

    });

    it('returns 400 for missing messages', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
      });
      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('invalid_request');
    });

    it('returns 400 for empty messages array', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [],
      });
      expect(res.status).toBe(400);
    });

    it('returns 400 for invalid message roles', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'tool', content: 'unsupported role' }],
      });

      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('invalid_request');
      expect(body.error.message).toContain('messages[0].role');
    });

    it('returns 400 for malformed content parts', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{
          role: 'user',
          content: [{ type: 'image_url', image_url: { detail: 'high' } }],
        }],
      });

      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('invalid_request');
      expect(body.error.message).toContain('messages[0].content[0].image_url.url');
    });

    it('returns 400 for bad stream and max_tokens values', async () => {
      const badStream = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        stream: 'true',
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(badStream.status).toBe(400);
      expect(JSON.parse(badStream.body).error.message).toContain('stream must be a boolean');

      const badMaxTokens = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        max_tokens: 0,
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(badMaxTokens.status).toBe(400);
      expect(JSON.parse(badMaxTokens.body).error.message).toContain('max_tokens must be greater than or equal to 1');
    });

    it('accepts valid mixed text and image content parts', async () => {
      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        stream: false,
        max_tokens: 32,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'what is in these images?' },
            {
              type: 'image_url',
              image_url: {
                url: 'https://images.example.test/current.png',
                detail: 'high',
              },
            },
            {
              type: 'image',
              data: 'iVBORw0KGgo=',
              mimeType: 'image/png',
              name: 'inline.png',
            },
          ],
        }],
      });

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).choices[0].message.content).toBe('Hello world');
    });

    it('returns 400 for invalid JSON', async () => {
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions', headers: { 'Content-Type': 'application/json' } },
          (r) => {
            let data = '';
            r.on('data', (c: Buffer) => { data += c.toString(); });
            r.on('end', () => resolve({ status: r.statusCode!, body: data }));
          },
        );
        req.on('error', reject);
        req.write('not json');
        req.end();
      });
      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('invalid_json');
    });

    it('queues same-session in-flight contention through follow-up delivery when supported', async () => {
      const deferred = createDeferred<AgentResponse>();
      const mockAgent = {
        handleMessage: vi.fn().mockImplementationOnce(async () => deferred.promise),
        followUp: vi.fn((message: SubstrateMessage) => {
          emitQueuedTurnResult(eventBus, message, {
            content: 'Second done',
            channelId: insecureSessionChannel('same-session'),
            metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
          });
        }),
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const firstRequest = request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'First' }],
      }, { 'X-Session-ID': 'same-session' });

      await new Promise(resolve => setTimeout(resolve, 20));

      const secondRequest = request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Second' }],
      }, { 'X-Session-ID': 'same-session' });

      await new Promise(resolve => setTimeout(resolve, 20));
      expect(mockAgent.handleMessage).toHaveBeenCalledTimes(1);
      expect(mockAgent.followUp).not.toHaveBeenCalled();

      deferred.resolve({
        content: 'First done',
        channelId: insecureSessionChannel('same-session'),
        metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
      });

      const first = await firstRequest;
      const second = await secondRequest;
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(mockAgent.handleMessage).toHaveBeenCalledTimes(1);
      expect(mockAgent.followUp).toHaveBeenCalledTimes(1);
      const queuedFollowUp = (mockAgent.followUp as ReturnType<typeof vi.fn>).mock.calls[0][0] as SubstrateMessage;
      expect(queuedFollowUp.authorId).toBe(INSECURE_LOCAL_API_PRINCIPAL_ID);
      expect(queuedFollowUp.channelId).toBe(insecureSessionChannel('same-session'));
      expect(JSON.parse(second.body).choices[0].message.content).toBe('Second done');
    });

    it('falls back to channel lock delivery when queued same-session follow-up is unavailable', async () => {
      const deferred = createDeferred<AgentResponse>();
      const mockAgent = {
        handleMessage: vi
          .fn()
          .mockImplementationOnce(async () => deferred.promise)
          .mockResolvedValue({
            content: 'Second done',
            channelId: insecureSessionChannel('same-session-fallback'),
            metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
          }),
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const firstRequest = request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'First' }],
      }, { 'X-Session-ID': 'same-session-fallback' });

      await new Promise(resolve => setTimeout(resolve, 20));

      const secondRequest = request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Second' }],
      }, { 'X-Session-ID': 'same-session-fallback' });

      await new Promise(resolve => setTimeout(resolve, 20));
      expect(mockAgent.handleMessage).toHaveBeenCalledTimes(1);

      deferred.resolve({
        content: 'First done',
        channelId: insecureSessionChannel('same-session-fallback'),
        metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
      });

      const first = await firstRequest;
      const second = await secondRequest;
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(mockAgent.handleMessage).toHaveBeenCalledTimes(2);
      expect(JSON.parse(second.body).choices[0].message.content).toBe('Second done');
    });

    it('does not seed queued session history before the active turn releases the channel', async () => {
      const deferred = createDeferred<AgentResponse>();
      let sessionMessageCount = 0;
      const recordUserMessage = vi.fn(() => {
        sessionMessageCount += 1;
      });
      const recordAssistantMessage = vi.fn(() => {
        sessionMessageCount += 1;
      });
      const mockSessionManager = {
        getMessageCount: vi.fn(() => sessionMessageCount),
        resolveSessionForIngress: vi.fn((channelId: string) => channelId),
        recordUserMessage,
        recordAssistantMessage,
      } as unknown as SessionManager;
      const mockAgent = {
        handleMessage: vi
          .fn()
          .mockImplementationOnce(async () => deferred.promise)
          .mockResolvedValue({
            content: 'Second done',
            channelId: insecureSessionChannel('seed-queue'),
            metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
          }),
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: mockSessionManager,
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const firstRequest = request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'First' }],
      }, { 'X-Session-ID': 'seed-queue' });

      await new Promise(resolve => setTimeout(resolve, 20));

      const secondRequest = request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [
          { role: 'assistant', content: 'Queued assistant context' },
          { role: 'user', content: 'Second' },
        ],
      }, { 'X-Session-ID': 'seed-queue' });

      await new Promise(resolve => setTimeout(resolve, 20));
      expect(recordAssistantMessage).not.toHaveBeenCalled();
      expect(recordUserMessage).not.toHaveBeenCalled();

      deferred.resolve({
        content: 'First done',
        channelId: insecureSessionChannel('seed-queue'),
        metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
      });

      const first = await firstRequest;
      const second = await secondRequest;
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(recordAssistantMessage).toHaveBeenCalledTimes(1);
      expect(recordAssistantMessage).toHaveBeenCalledWith(
        insecureSessionChannel('seed-queue'),
        'Queued assistant context',
      );
    });

    it('emits queue telemetry for queued API contention', async () => {
      const deferred = createDeferred<AgentResponse>();
      const queueEvents: Array<Record<string, unknown>> = [];
      eventBus.on('channel.queue.telemetry', (event) => {
        queueEvents.push(event as unknown as Record<string, unknown>);
      });
      const mockAgent = {
        handleMessage: vi
          .fn()
          .mockImplementationOnce(async () => deferred.promise)
          .mockResolvedValue({
            content: 'Second telemetry turn',
            channelId: insecureSessionChannel('queue-telemetry'),
            metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
          }),
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const firstRequest = request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'First telemetry turn' }],
      }, { 'X-Session-ID': 'queue-telemetry' });

      await new Promise(resolve => setTimeout(resolve, 20));

      const secondRequest = request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Second telemetry turn' }],
      }, { 'X-Session-ID': 'queue-telemetry' });

      await new Promise(resolve => setTimeout(resolve, 20));
      deferred.resolve({
        content: 'First telemetry done',
        channelId: insecureSessionChannel('queue-telemetry'),
        metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
      });

      await firstRequest;
      await secondRequest;

      expect(queueEvents.some(event =>
        event.phase === 'contended'
        && event.policy === 'queue'
        && event.source === 'api'
        && event.channelId === insecureSessionChannel('queue-telemetry')
      )).toBe(true);
      expect(queueEvents.some(event =>
        event.phase === 'acquired'
        && event.policy === 'queue'
        && event.source === 'api'
      )).toBe(true);
      expect(queueEvents.some(event =>
        event.phase === 'released'
        && event.policy === 'queue'
        && event.source === 'api'
      )).toBe(true);
    });

    it('returns timeout error and recovers after in-flight settles', async () => {
      const deferred = createDeferred<AgentResponse>();
      const abortSpy = vi.fn();
      const mockAgent = {
        handleMessage: vi
          .fn()
          .mockImplementationOnce(async () => deferred.promise)
          .mockImplementation(async () => ({
            content: 'Recovered',
            channelId: insecureSessionChannel('timeout-session'),
            metadata: { model: 'test', inputTokens: 2, outputTokens: 2, durationMs: 2 },
          })),
        abort: abortSpy,
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
        requestTimeoutMs: 40,
      });
      await server.init();
      await server.start();

      const timedOut = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Long task' }],
      }, { 'X-Session-ID': 'timeout-session' });

      expect(timedOut.status).toBe(504);
      expect(JSON.parse(timedOut.body).error.type).toBe('request_timeout');
      expect(abortSpy).toHaveBeenCalledTimes(1);

      const queuedTimeout = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Retry too soon' }],
      }, { 'X-Session-ID': 'timeout-session' });
      expect(queuedTimeout.status).toBe(504);
      expect(JSON.parse(queuedTimeout.body).error.type).toBe('request_timeout');
      expect(abortSpy).toHaveBeenCalledTimes(1);

      deferred.resolve({
        content: 'Recovered from first',
        channelId: insecureSessionChannel('timeout-session'),
        metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
      });
      await new Promise(resolve => setTimeout(resolve, 10));

      const recovered = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Retry after settle' }],
      }, { 'X-Session-ID': 'timeout-session' });
      expect(recovered.status).toBe(200);
      expect(JSON.parse(recovered.body).choices[0].message.content).toBe('Recovered');
    });

    it('maps agent concurrency error to explicit busy status', async () => {
      const mockAgent = {
        handleMessage: vi.fn(async () => {
          throw new Error('Agent is already processing a prompt');
        }),
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const res = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'hello' }],
      });

      expect(res.status).toBe(503);
      expect(JSON.parse(res.body).error.type).toBe('agent_busy');
    });

    it('handles client disconnect without poisoning subsequent turns', async () => {
      const deferred = createDeferred<AgentResponse>();
      const abortSpy = vi.fn();
      const mockAgent = {
        handleMessage: vi
          .fn()
          .mockImplementationOnce(async () => deferred.promise)
          .mockImplementation(async () => ({
            content: 'After disconnect',
            channelId: insecureSessionChannel('disconnect-session'),
            metadata: { model: 'test', inputTokens: 2, outputTokens: 3, durationMs: 5 },
          })),
        followUp: vi.fn((message: SubstrateMessage) => {
          emitQueuedTurnResult(eventBus, message, {
            content: 'After disconnect',
            channelId: insecureSessionChannel('disconnect-session'),
            metadata: { model: 'test', inputTokens: 2, outputTokens: 3, durationMs: 5 },
          });
        }),
        abort: abortSpy,
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        const payload = JSON.stringify({
          model: DEFAULT_COMPANION_ID,
          messages: [{ role: 'user', content: 'disconnect me' }],
        });
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            method: 'POST',
            path: '/v1/chat/completions',
            headers: {
              'Content-Type': 'application/json',
              'X-Session-ID': 'disconnect-session',
            },
          },
          () => {
            // no-op: client disconnects before reading
          },
        );
        req.on('error', finish);
        req.on('close', finish);
        req.write(payload);
        req.end();
        setTimeout(() => req.destroy(), 10);
        setTimeout(finish, 200);
      });

      const queuedRecovery = request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'still running' }],
      }, { 'X-Session-ID': 'disconnect-session' });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(mockAgent.handleMessage).toHaveBeenCalledTimes(1);

      deferred.resolve({
        content: 'disconnected done',
        channelId: insecureSessionChannel('disconnect-session'),
        metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
      });
      const queued = await queuedRecovery;
      expect(queued.status).toBe(200);
      expect(JSON.parse(queued.body).choices[0].message.content).toBe('After disconnect');
      expect(abortSpy).toHaveBeenCalledTimes(1);

      const recovered = await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'normal turn' }],
      }, { 'X-Session-ID': 'disconnect-session' });
      expect(recovered.status).toBe(200);
      expect(JSON.parse(recovered.body).choices[0].message.content).toBe('After disconnect');
    });
  });

  describe('POST /v1/chat/completions (streaming)', () => {
    it('returns proper SSE format', async () => {
      const res = await streamRequest(port, {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/event-stream');

      // chunks: role, "Hello", " world", finish, [DONE]
      expect(res.chunks.length).toBeGreaterThanOrEqual(4);

      // First chunk has role
      const roleChunk = JSON.parse(res.chunks[0]);
      expect(roleChunk.object).toBe('chat.completion.chunk');
      expect(roleChunk.choices[0].delta.role).toBe('assistant');

      // Content chunks
      const contentChunk = JSON.parse(res.chunks[1]);
      expect(contentChunk.choices[0].delta.content).toBe('Hello');

      // Last data chunk before [DONE] has finish_reason: "stop"
      const finishChunk = JSON.parse(res.chunks[res.chunks.length - 2]);
      expect(finishChunk.choices[0].finish_reason).toBe('stop');

      // Final signal
      expect(res.chunks[res.chunks.length - 1]).toBe('[DONE]');
    });

    it('emits machine-readable SSE errors for empty streaming agent responses', async () => {
      const mockAgent = {
        handleMessage: vi.fn(async (message: SubstrateMessage) => ({
          content: '',
          channelId: message.channelId,
          metadata: { model: 'test-model', inputTokens: 1, outputTokens: 0, durationMs: 1 },
        })),
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const res = await streamRequest(port, {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      });

      expect(res.status).toBe(200);
      const errorEvent = res.events.find((event) => event.event === 'error');
      expect(errorEvent).toBeDefined();
      expect(JSON.parse(errorEvent!.data).error).toMatchObject({
        type: 'empty_response',
        message: 'Agent returned empty content',
      });
      expect(res.chunks[res.chunks.length - 1]).toBe('[DONE]');
      const nonDoneDataChunks = res.chunks.filter((chunk) => chunk !== '[DONE]');
      expect(nonDoneDataChunks.some((chunk) => {
        const parsed = JSON.parse(chunk) as { choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }> };
        return parsed.choices?.some((choice) => (
          choice.delta?.content?.includes('[Error:') === true
          || choice.finish_reason === 'stop'
        )) === true;
      })).toBe(false);
    });

    it('emits machine-readable SSE errors for streaming agent-busy failures', async () => {
      const mockAgent = {
        handleMessage: vi.fn(async () => {
          throw new Error('Agent is already processing a prompt');
        }),
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const res = await streamRequest(port, {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      });

      expect(res.status).toBe(200);
      const errorEvent = res.events.find((event) => event.event === 'error');
      expect(errorEvent).toBeDefined();
      expect(JSON.parse(errorEvent!.data).error).toMatchObject({
        type: 'agent_busy',
        message: 'Agent is already processing another prompt',
      });
      expect(res.chunks[res.chunks.length - 1]).toBe('[DONE]');
    });

    it('delivers queued streaming follow-ups after the active stream finishes', async () => {
      const releaseFirst = createDeferred<void>();
      const mockAgent = {
        handleMessage: vi.fn(async (message: SubstrateMessage) => {
          await eventBus.emit('agent.stream.delta', { channelId: message.channelId, text: 'First' });
          await releaseFirst.promise;
          await eventBus.emit('agent.stream.delta', { channelId: message.channelId, text: ' done' });
          return {
            content: 'First done',
            channelId: insecureSessionChannel('stream-queue'),
            metadata: { model: 'test', inputTokens: 1, outputTokens: 2, durationMs: 2 },
          } satisfies AgentResponse;
        }),
        followUp: vi.fn((message: SubstrateMessage) => {
          emitQueuedTurnResult(eventBus, message, {
            content: 'Second done',
            channelId: insecureSessionChannel('stream-queue'),
            metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
          }, ['Second done']);
        }),
      } as unknown as SubstrateAgent;

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      const firstStreamPromise = streamRequest(port, {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'First stream turn' }],
        stream: true,
      }, { 'X-Session-ID': 'stream-queue' });

      await new Promise(resolve => setTimeout(resolve, 20));

      const secondStreamPromise = streamRequest(port, {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'Second stream turn' }],
        stream: true,
      }, { 'X-Session-ID': 'stream-queue' });

      await new Promise(resolve => setTimeout(resolve, 20));
      expect(mockAgent.followUp).not.toHaveBeenCalled();

      releaseFirst.resolve();

      const firstStream = await firstStreamPromise;
      const secondStream = await secondStreamPromise;

      const firstContent = firstStream.chunks
        .filter((chunk) => chunk !== '[DONE]')
        .map((chunk) => JSON.parse(chunk).choices[0].delta.content)
        .filter(Boolean);
      const secondContent = secondStream.chunks
        .filter((chunk) => chunk !== '[DONE]')
        .map((chunk) => JSON.parse(chunk).choices[0].delta.content)
        .filter(Boolean);

      expect(firstContent).toEqual(['First', ' done']);
      expect(secondContent).toEqual(['Second done']);
      expect(mockAgent.handleMessage).toHaveBeenCalledTimes(1);
      expect(mockAgent.followUp).toHaveBeenCalledTimes(1);
    });
  });

  describe('body size limit', () => {
    it('returns 413 for body exceeding 1MB', async () => {
      const oversizedBody = 'x'.repeat(1_048_576 + 1);
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions', headers: { 'Content-Type': 'application/json' } },
          (r) => {
            let data = '';
            r.on('data', (c: Buffer) => { data += c.toString(); });
            r.on('end', () => resolve({ status: r.statusCode!, body: data }));
          },
        );
        req.on('error', reject);
        req.write(oversizedBody);
        req.end();
      });
      expect(res.status).toBe(413);
      expect(res.body).toBe('Payload Too Large');
    });
  });

  describe('CORS', () => {
    it('does not emit wildcard CORS headers by default', async () => {
      const res = await request(port, 'GET', '/v1/models');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('rejects preflight from non-allowlisted origins', async () => {
      const res = await request(port, 'OPTIONS', '/v1/chat/completions', undefined, {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
      });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body).error.type).toBe('cors_origin_not_allowed');
    });

    it('allows preflight when origin is in API_CORS_ALLOWLIST', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        corsAllowedOrigins: ['https://console.example'],
      });
      await server.init();
      await server.start();

      const res = await request(port, 'OPTIONS', '/v1/chat/completions', undefined, {
        Origin: 'https://console.example',
        'Access-Control-Request-Method': 'POST',
      });
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('https://console.example');
      expect(res.headers['access-control-allow-methods']).toContain('POST');
      expect(res.headers['access-control-allow-headers']).toContain('X-Session-ID');
      expect(res.headers['access-control-allow-headers']).toContain('X-Channel-Privacy');
      expect(res.headers.vary).toContain('Origin');
    });

    it('allows preflight for split-mode admin origin derived from admin host/port', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        corsAllowedOrigins: resolveApiCorsAllowedOrigins({
          explicitAllowlist: [],
          adminHost: 'psfn.local',
          adminPort: 3001,
        }),
      });
      await server.init();
      await server.start();

      const res = await request(port, 'OPTIONS', '/v1/chat/completions', undefined, {
        Origin: 'http://psfn.local:3001',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, Content-Type, X-Session-ID, X-User-ID, X-User-Name',
      });
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('http://psfn.local:3001');
      expect(res.headers['access-control-allow-headers']).toContain('X-User-ID');
      expect(res.headers['access-control-allow-headers']).toContain('X-User-Name');
      expect(res.headers.vary).toContain('Origin');
    });

    it('allows preflight for split-mode admin origin when admin host is wildcard bind', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        corsAllowedOrigins: resolveApiCorsAllowedOrigins({
          explicitAllowlist: [],
          adminHost: '0.0.0.0',
          adminPort: 3201,
        }),
      });
      await server.init();
      await server.start();

      const res = await request(port, 'OPTIONS', '/v1/chat/completions', undefined, {
        Host: `psfn.local.mesh:${port}`,
        Origin: 'http://psfn.local.mesh:3201',
        'Access-Control-Request-Method': 'POST',
      });
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('http://psfn.local.mesh:3201');
      expect(res.headers.vary).toContain('Origin');
    });

    it('rejects wildcard-bind split-mode preflight when origin host differs from request host', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        corsAllowedOrigins: resolveApiCorsAllowedOrigins({
          explicitAllowlist: [],
          adminHost: '0.0.0.0',
          adminPort: 3201,
        }),
      });
      await server.init();
      await server.start();

      const res = await request(port, 'OPTIONS', '/v1/chat/completions', undefined, {
        Host: `psfn.local.mesh:${port}`,
        Origin: 'http://evil.example:3201',
        'Access-Control-Request-Method': 'POST',
      });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body).error.type).toBe('cors_origin_not_allowed');
    });

    it('allows wildcard LAN preflight when configured origin host matches', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        corsAllowedOrigins: ['http://*.local:3201'],
      });
      await server.init();
      await server.start();

      const res = await request(port, 'OPTIONS', '/v1/chat/completions', undefined, {
        Origin: 'http://garden.local:3201',
        'Access-Control-Request-Method': 'POST',
      });
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('http://garden.local:3201');
      expect(res.headers['access-control-allow-methods']).toContain('POST');
      expect(res.headers.vary).toContain('Origin');
    });

    it('rejects wildcard LAN preflight when origin does not match configured port', async () => {
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        allowInsecureWithoutAuth: true,
        corsAllowedOrigins: ['http://*.local:3201'],
      });
      await server.init();
      await server.start();

      const res = await request(port, 'OPTIONS', '/v1/chat/completions', undefined, {
        Origin: 'http://garden.local:3202',
        'Access-Control-Request-Method': 'POST',
      });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body).error.type).toBe('cors_origin_not_allowed');
    });
  });

  describe('GET /v1/voice/ws (websocket upgrade)', () => {
    it('accepts websocket upgrades and forwards messages to runtime hooks', async () => {
      const voice = createVoiceHooksProbe();

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
        voiceWebSocketHooks: voice.hooks,
      });
      await server.init();
      await server.start();

      const ws = await openWebSocket(port, '/v1/voice/ws', {
        Forwarded: 'for=203.0.113.77',
        'X-Forwarded-For': '203.0.113.77',
      });
      ws.send('voice-frame-1');
      await waitFor(() => voice.probe.messages.includes('voice-frame-1'));

      const binaryFrame = new Uint8Array([0, 1, 2, 253, 254, 255]);
      ws.send(binaryFrame, { binary: true });
      await waitFor(() => voice.probe.messages.some(message => (
        message instanceof Uint8Array
        && Buffer.from(message).equals(Buffer.from(binaryFrame))
      )));

      ws.close();
      await waitFor(() => voice.probe.closed.length === 1);

      expect(voice.probe.opened).toHaveLength(1);
      expect(voice.probe.principalIds).toEqual([INSECURE_LOCAL_API_PRINCIPAL_ID]);
      expect(voice.probe.closed[0]).toEqual({
        id: voice.probe.opened[0],
        reason: 'client_disconnect',
      });
    });

    it('returns 404 for websocket upgrades on unknown paths', async () => {
      const status = await openWebSocketExpectStatus(port, '/v1/unknown');
      expect(status).toBe(404);
    });

    it('closes active voice websocket sessions on stop()', async () => {
      const voice = createVoiceHooksProbe();

      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
        voiceWebSocketHooks: voice.hooks,
      });
      await server.init();
      await server.start();

      const ws = await openWebSocket(port, '/v1/voice/ws');
      let closeCode: number | undefined;
      const closePromise = new Promise<void>((resolve) => {
        ws.once('close', (code) => {
          closeCode = code;
          resolve();
        });
      });

      await server.stop();
      await closePromise;
      await waitFor(() => voice.probe.closed.some((entry) => entry.reason === 'shutdown'));

      expect(closeCode).toBe(1012);
    });
  });

  describe('404', () => {
    it('returns 404 for unknown routes', async () => {
      const res = await request(port, 'GET', '/v1/unknown');
      expect(res.status).toBe(404);
    });
  });

  describe('session seeding', () => {
    it('seeds prior messages into session for new channel', async () => {
      const mockSessionMgr = createMockSessionManager();
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: mockSessionMgr,
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [
          { role: 'user', content: 'First message' },
          { role: 'assistant', content: 'First response' },
          { role: 'user', content: 'Second message' },
        ],
      }, { 'X-Session-ID': 'test-seed' });

      // Prior messages (first two) should be seeded, last user message handled by agentLoop
      expect(mockSessionMgr.recordUserMessage).toHaveBeenCalledWith(
        insecureSessionChannel('test-seed'),
        'First message',
        INSECURE_LOCAL_API_PRINCIPAL_ID,
        'Local API Principal',
      );
      expect(mockSessionMgr.recordAssistantMessage).toHaveBeenCalledWith(
        insecureSessionChannel('test-seed'),
        'First response',
      );
    });

    it('ignores spoofed author headers when seeding prior user messages', async () => {
      const mockSessionMgr = createMockSessionManager();
      await server.stop();
      server = createApiServer({
        port,
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: mockSessionMgr,
        allowInsecureWithoutAuth: true,
      });
      await server.init();
      await server.start();

      await request(port, 'POST', '/v1/chat/completions', {
        model: DEFAULT_COMPANION_ID,
        messages: [
          { role: 'user', content: 'First message' },
          { role: 'assistant', content: 'First response' },
          { role: 'user', content: 'Second message' },
        ],
      }, {
        'X-Session-ID': 'test-seed-headers',
        'X-User-ID': 'v-primary',
        'X-User-Name': 'Morgan',
      });

      expect(mockSessionMgr.recordUserMessage).toHaveBeenCalledWith(
        insecureSessionChannel('test-seed-headers'),
        'First message',
        INSECURE_LOCAL_API_PRINCIPAL_ID,
        'Local API Principal',
      );
    });
  });

  describe('POST /v1/telemetry/ingest', () => {
    it('requires apiKey to be configured', async () => {
      const res = await request(port, 'POST', '/v1/telemetry/ingest', {
        source: 'sensor-a',
        eventType: 'external.telemetry.heartbeat',
        timestamp: new Date().toISOString(),
        nonce: 'nonce-telemetry-1',
        payload: { status: 'ok' },
      });

      expect(res.status).toBe(503);
      const body = JSON.parse(res.body);
      expect(body.error.type).toBe('telemetry_auth_unconfigured');
    });
  });
});

describe('ApiServer startup auth guard', () => {
  it('fails startup without API key unless insecure local mode is explicit', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
    });
    await server.init();

    await expect(server.start()).rejects.toThrow(
      'API_KEY is required unless ALLOW_INSECURE_LOCAL_API=true',
    );
  });

  it('rejects insecure local mode when API_HOST is not loopback', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const server = createApiServer({
      port,
      host: '0.0.0.0',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
    });
    await server.init();

    await expect(server.start()).rejects.toThrow(
      'ALLOW_INSECURE_LOCAL_API=true requires API_HOST to be loopback',
    );
  });

  it('rejects insecure local mode on a loopback hostname instead of a literal address', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const server = createApiServer({
      port,
      host: 'localhost',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
    });
    await server.init();

    await expect(server.start()).rejects.toThrow(
      'ALLOW_INSECURE_LOCAL_API=true requires API_HOST to be loopback using a literal address',
    );
  });

  it('starts without API_KEY when another principal source is wired', async () => {
    const eventBus = new EventBus();
    for (const source of [
      { satelliteApiKeys: ['dedicated-satellite-key-0172a4cef96b35d8'] },
      { adminToken: 'dedicated-admin-token-483b62fc095ae71d' },
      { testingHarnessPrincipal: { principalId: 'testing-harness', apiKey: 'dedicated-testing-harness-key' } },
    ]) {
      const server = createApiServer({
        port: await allocatePort(),
        agentLoop: createMockAgentLoop(eventBus),
        eventBus,
        sessionManager: createMockSessionManager(),
        ...source,
      });
      await expect(server.start()).resolves.toBeUndefined();
      await stopServer(server);
    }
  });

  it('requires the configured admin credential for remote voice upgrades', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const voice = createVoiceHooksProbe();
    const server = createApiServer({
      port,
      host: '0.0.0.0',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      adminToken: 'dedicated-admin-token-483b62fc095ae71d',
      corsAllowedOrigins: ['https://console.example.test'],
      voiceWebSocketHooks: voice.hooks,
    });
    await server.init();
    const rejectedToken = 'invented-rejected-voice-token-619d742a';
    clearDiagnosticLogRingBufferForTests();

    try {
      await server.start();
      await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', {
        Forwarded: 'for=127.0.0.1;host=127.0.0.1',
        'X-Forwarded-For': '127.0.0.1',
        'X-Forwarded-Host': '127.0.0.1',
      })).resolves.toBe(401);
      await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', {
        Authorization: `Bearer ${rejectedToken}`,
      })).resolves.toBe(401);

      const unauthenticatedHttp = await request(port, 'GET', '/v1/models');
      expect(unauthenticatedHttp.status).toBe(401);
      const authenticatedHttp = await request(port, 'GET', '/v1/models', undefined, {
        Authorization: 'Bearer dedicated-admin-token-483b62fc095ae71d',
      });
      expect(authenticatedHttp.status).toBe(200);

      const authenticated = await openWebSocket(port, '/v1/voice/ws', {
        Authorization: 'Bearer dedicated-admin-token-483b62fc095ae71d',
      });
      await waitFor(() => voice.probe.opened.length === 1);
      authenticated.close();

      const cookieAuthenticated = await openWebSocket(port, '/v1/voice/ws', {
        Cookie: 'psfn_token=dedicated-admin-token-483b62fc095ae71d',
        Host: 'console.example.test',
        Origin: 'https://console.example.test',
      });
      await waitFor(() => voice.probe.opened.length === 2);
      cookieAuthenticated.close();

      const subprotocolAuthenticated = await openWebSocketWithProtocols(
        port,
        '/v1/voice/ws',
        ['voice-wire-v2', toAuthSubprotocol('dedicated-admin-token-483b62fc095ae71d')],
      );
      await waitFor(() => voice.probe.opened.length === 3);
      subprotocolAuthenticated.close();

      expect(voice.probe.principalIds).toEqual([
        deriveApiKeyPrincipalId('dedicated-admin-token-483b62fc095ae71d'),
        deriveApiKeyPrincipalId('dedicated-admin-token-483b62fc095ae71d'),
        deriveApiKeyPrincipalId('dedicated-admin-token-483b62fc095ae71d'),
      ]);
      expect(voice.probe.credentialSources).toEqual([
        'bearer',
        'admin_cookie',
        'subprotocol',
      ]);
      expect(JSON.stringify(getRecentDiagnosticLogRecords())).not.toContain(rejectedToken);
    } finally {
      await stopServer(server);
      clearDiagnosticLogRingBufferForTests();
    }
  });

  it('rejects an ambient admin cookie when the voice upgrade has no Origin', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const voice = createVoiceHooksProbe();
    const server = createApiServer({
      port,
      host: '0.0.0.0',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      adminToken: 'dedicated-admin-token-483b62fc095ae71d',
      corsAllowedOrigins: ['https://console.example.test'],
      voiceWebSocketHooks: voice.hooks,
    });
    await server.init();

    try {
      await server.start();
      await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', {
        Cookie: 'psfn_token=dedicated-admin-token-483b62fc095ae71d',
        Host: 'console.example.test',
      })).resolves.toBe(403);
      expect(voice.probe.opened).toHaveLength(0);
    } finally {
      await stopServer(server);
    }
  });

  it('rejects noncanonical raw Host authorities before ambient-cookie voice admission', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const voice = createVoiceHooksProbe();
    const adminToken = 'dedicated-admin-token-483b62fc095ae71d';
    const server = createApiServer({
      port,
      host: '0.0.0.0',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      adminToken,
      corsAllowedOrigins: [
        'https://console.example.test',
        'https://console.example.test:8443',
        'https://127.0.0.1',
        'https://[2001:db8::1]:9443',
        'https://xn--bcher-kva.example.test',
      ],
      voiceWebSocketHooks: voice.hooks,
    });
    await server.init();
    clearDiagnosticLogRingBufferForTests();

    const rejectedAuthorities = [
      { origin: 'https://console.example.test', host: 'console.example.test\\evil' },
      { origin: 'https://console.example.test', host: '%63onsole.example.test' },
      { origin: 'https://console.example.test', host: 'conso\tle.example.test' },
      { origin: 'https://console.example.test', host: 'conso le.example.test' },
      { origin: 'https://console.example.test', host: 'conso\x01le.example.test' },
      { origin: 'https://console.example.test', host: 'console.example.test@attacker.invalid' },
      { origin: 'https://console.example.test', host: 'console.example.test.' },
      { origin: 'https://console.example.test', host: 'console..example.test' },
      { origin: 'https://console.example.test', host: 'Console.example.test' },
      { origin: 'https://console.example.test', host: 'console.example.test:' },
      { origin: 'https://console.example.test', host: 'console.example.test:443' },
      { origin: 'https://console.example.test', host: 'console.example.test:0443' },
      { origin: 'https://console.example.test', host: 'console.example.test:0' },
      { origin: 'https://console.example.test', host: 'console.example.test:65536' },
      { origin: 'https://console.example.test', host: 'console.example.test/path' },
      { origin: 'https://console.example.test', host: 'console.example.test?query' },
      { origin: 'https://console.example.test', host: 'console.example.test#fragment' },
      { origin: 'https://console.example.test:8443', host: 'console.example.test' },
      { origin: 'https://console.example.test:8443', host: 'console.example.test:08443' },
      { origin: 'https://127.0.0.1', host: '127.1' },
      { origin: 'https://127.0.0.1', host: '0177.0.0.1' },
      { origin: 'https://127.0.0.1', host: '0x7f.0.0.1' },
      { origin: 'https://127.0.0.1', host: '2130706433' },
      { origin: 'https://127.0.0.1', host: '127.000.000.001' },
      { origin: 'https://[2001:db8::1]:9443', host: '2001:db8::1:9443' },
      { origin: 'https://[2001:db8::1]:9443', host: '[2001:DB8::1]:9443' },
      { origin: 'https://[2001:db8::1]:9443', host: '[2001:0db8::1]:9443' },
      { origin: 'https://[2001:db8::1]:9443', host: '[2001:db8::1]' },
      { origin: 'https://[2001:db8::1]:9443', host: '[2001:db8::1]:09443' },
      { origin: 'https://xn--bcher-kva.example.test', host: 'b\u00fccher.example.test' },
      { origin: 'https://xn--bcher-kva.example.test', host: 'XN--BCHER-KVA.example.test' },
    ] as const;

    try {
      await server.start();
      for (const { origin, host } of rejectedAuthorities) {
        const status = await rawWebSocketUpgradeStatus(port, [
          `Host: ${host}`,
          `Origin: ${origin}`,
          `Cookie: psfn_token=${adminToken}`,
        ]);
        expect([400, 403], host).toContain(status);
      }
      const duplicateHostStatus = await rawWebSocketUpgradeStatus(port, [
        'Host: console.example.test',
        'Host: attacker.invalid',
        'Origin: https://console.example.test',
        `Cookie: psfn_token=${adminToken}`,
      ]);
      expect([400, 403]).toContain(duplicateHostStatus);
      expect(voice.probe.opened).toHaveLength(0);

      const recovery = await openWebSocket(port, '/v1/voice/ws', {
        Cookie: `psfn_token=${adminToken}`,
        Host: 'console.example.test',
        Origin: 'https://console.example.test',
      });
      await waitFor(() => voice.probe.opened.length === 1);
      recovery.close();

      const diagnosticRecords = JSON.stringify(getRecentDiagnosticLogRecords());
      expect(diagnosticRecords).not.toContain(adminToken);
      for (const { host } of rejectedAuthorities) {
        expect(diagnosticRecords).not.toContain(host);
      }
    } finally {
      await stopServer(server);
      clearDiagnosticLogRingBufferForTests();
    }
  });

  it('accepts canonical DNS, IPv4 and bracketed IPv6 Host authorities for voice cookies', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const voice = createVoiceHooksProbe();
    const adminToken = 'dedicated-admin-token-483b62fc095ae71d';
    const acceptedAuthorities = [
      { origin: 'https://console.example.test', host: 'console.example.test' },
      { origin: 'https://192.0.2.80:8443', host: '192.0.2.80:8443' },
      { origin: 'https://[2001:db8::1]:9443', host: '[2001:db8::1]:9443' },
      { origin: 'https://xn--bcher-kva.example.test', host: 'xn--bcher-kva.example.test' },
    ] as const;
    const server = createApiServer({
      port,
      host: '0.0.0.0',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      adminToken,
      corsAllowedOrigins: acceptedAuthorities.map(({ origin }) => origin),
      voiceWebSocketHooks: voice.hooks,
    });
    await server.init();

    try {
      await server.start();
      for (const { origin, host } of acceptedAuthorities) {
        await expect(rawWebSocketUpgradeStatus(port, [
          `Host: ${host}`,
          `Origin: ${origin}`,
          `Cookie: psfn_token=${adminToken}`,
        ]), host).resolves.toBe(101);
      }
      await waitFor(() => voice.probe.opened.length === acceptedAuthorities.length);
      expect(voice.probe.credentialSources).toEqual(
        acceptedAuthorities.map(() => 'admin_cookie'),
      );
    } finally {
      await stopServer(server);
    }
  });

  it('binds API and admin voice cookies to one exact trusted Origin and Host', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const voice = createVoiceHooksProbe();
    const apiKey = 'legacy-api-key-0293b7efc1684a5d9c6013bf';
    const adminToken = 'dedicated-admin-token-483b62fc095ae71d';
    const server = createApiServer({
      port,
      host: '0.0.0.0',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey,
      adminToken,
      corsAllowedOrigins: ['https://console.example.test'],
      voiceWebSocketHooks: voice.hooks,
    });
    await server.init();
    clearDiagnosticLogRingBufferForTests();

    const rejectedMetadata = [
      {
        status: 403,
        headers: {
          Cookie: `psfn_api_token=${apiKey}`,
          Host: 'console.example.test',
        },
      },
      {
        status: 403,
        headers: {
          Cookie: `api_key=${apiKey}`,
          Host: 'console.example.test',
          Origin: 'null',
        },
      },
      {
        status: 403,
        headers: {
          Cookie: `psfn_token=${adminToken}`,
          Host: 'console.example.test',
          Origin: 'https://[',
        },
      },
      {
        status: 403,
        headers: {
          Cookie: `psfn_token=${adminToken}`,
          Host: 'evil.example.test',
          Origin: 'https://evil.example.test',
        },
      },
      {
        status: 403,
        headers: {
          Cookie: `psfn_api_token=${apiKey}`,
          Host: 'attacker.invalid',
          Origin: 'https://attacker.invalid',
        },
      },
      {
        status: 403,
        headers: {
          Cookie: `psfn_token=${adminToken}`,
          Host: 'attacker.invalid',
          Origin: 'https://console.example.test',
        },
      },
      {
        status: 400,
        headers: {
          Cookie: `psfn_api_token=${apiKey}`,
          Host: 'https://console.example.test',
          Origin: 'https://console.example.test',
        },
      },
    ] as const;

    try {
      await server.start();
      for (const { headers, status } of rejectedMetadata) {
        await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', headers)).resolves.toBe(status);
      }
      await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', {
        Authorization: `Bearer ${apiKey}`,
        Host: 'evil.example.test',
        Origin: 'https://evil.example.test',
      })).resolves.toBe(403);
      await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', {
        Host: 'evil.example.test',
        Origin: 'https://evil.example.test',
        'Sec-WebSocket-Protocol': `voice-wire-v2, ${toAuthSubprotocol(adminToken)}`,
      })).resolves.toBe(403);
      expect(voice.probe.opened).toHaveLength(0);

      await expect(rawWebSocketUpgradeStatus(port, [
        'Host: console.example.test',
        'Origin: https://console.example.test',
        'Origin: https://evil.example.test',
        `Cookie: psfn_token=${adminToken}`,
      ])).resolves.toBe(403);
      const duplicateHostStatus = await rawWebSocketUpgradeStatus(port, [
        'Host: console.example.test',
        'Host: evil.example.test',
        'Origin: https://console.example.test',
        `Cookie: psfn_token=${adminToken}`,
      ]);
      expect([400, 403]).toContain(duplicateHostStatus);
      const malformedHostStatus = await rawWebSocketUpgradeStatus(port, [
        'Host: [',
        'Origin: https://console.example.test',
        `Cookie: psfn_token=${adminToken}`,
      ]);
      expect([400, 403]).toContain(malformedHostStatus);
      expect(voice.probe.opened).toHaveLength(0);

      const apiCookie = await openWebSocket(port, '/v1/voice/ws', {
        Cookie: `psfn_api_token=${apiKey}`,
        Host: 'console.example.test',
        Origin: 'https://console.example.test',
      });
      const adminCookie = await openWebSocket(port, '/v1/voice/ws', {
        Cookie: `psfn_token=${adminToken}`,
        Host: 'console.example.test',
        Origin: 'https://console.example.test',
      });
      const browserBearer = await openWebSocket(port, '/v1/voice/ws', {
        Authorization: `Bearer ${apiKey}`,
        Host: 'console.example.test',
        Origin: 'https://console.example.test',
      });
      await waitFor(() => voice.probe.opened.length === 3);
      apiCookie.close();
      adminCookie.close();
      browserBearer.close();
      expect(voice.probe.credentialSources).toEqual(['api_cookie', 'admin_cookie', 'bearer']);

      const diagnosticRecords = JSON.stringify(getRecentDiagnosticLogRecords());
      for (const sensitiveValue of [
        apiKey,
        adminToken,
        'https://evil.example.test',
        'https://attacker.invalid',
        'attacker.invalid',
      ]) {
        expect(diagnosticRecords).not.toContain(sensitiveValue);
      }
    } finally {
      await stopServer(server);
      clearDiagnosticLogRingBufferForTests();
    }
  });

  it('rejects a satellite-scoped credential on the unscoped voice surface', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const server = createApiServer({
      port,
      host: '0.0.0.0',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      satelliteApiKeys: ['dedicated-satellite-key-0172a4cef96b35d8'],
    });
    await server.init();

    try {
      await server.start();
      await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', {
        Authorization: 'Bearer dedicated-satellite-key-0172a4cef96b35d8',
      })).resolves.toBe(403);
    } finally {
      await stopServer(server);
    }
  });

  it('rejects a testing-harness-scoped credential on the unscoped voice surface', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const server = createApiServer({
      port,
      host: '0.0.0.0',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      testingHarnessPrincipal: {
        principalId: 'testing-harness',
        apiKey: 'dedicated-testing-harness-key',
      },
    });
    await server.init();

    try {
      await server.start();
      await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', {
        Authorization: 'Bearer dedicated-testing-harness-key',
      })).resolves.toBe(403);
    } finally {
      await stopServer(server);
    }
  });

  it('does not turn a fleet-only authenticated server into an anonymous voice server', async () => {
    const eventBus = new EventBus();
    const port = await allocatePort();
    const server = createApiServer({
      port,
      host: '0.0.0.0',
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      fleetAuthHttpRoutes: new FleetAuthHttpRoutes({
        broker: fromAny({}),
        canonicalOrigin: 'https://fleet.example.test',
        callbackPath: '/auth/discord/callback',
      }),
    });
    await server.init();

    try {
      await server.start();
      await expect(openWebSocketExpectStatus(port, '/v1/voice/ws')).resolves.toBe(401);
    } finally {
      await stopServer(server);
    }
  });
});

// S13 operator rule: fleet auth ADDS the SSO/lifecycle routes and never removes
// key authentication, disables a surface, or changes routing (beads y7pc8, hc23v).
describe('ApiServer with fleet auth configured alongside key auth', () => {
  let server: ApiServer;
  let port: number;
  let eventBus: EventBus;
  let voice: ReturnType<typeof createVoiceHooksProbe>;
  let broker: {
    beginLogin: ReturnType<typeof vi.fn>;
    beginLifecycleOAuth: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    eventBus = new EventBus();
    port = await allocatePort();
    voice = createVoiceHooksProbe();
    broker = {
      beginLogin: vi.fn(async () => ({
        authorizationUrl: 'https://discord.com/oauth2/authorize?state=opaque',
        initiatingBrowserToken: 'p'.repeat(43),
        expiresAt: new Date(Date.now() + 300_000),
      })),
      beginLifecycleOAuth: vi.fn(async () => ({
        authorizationUrl: 'https://discord.com/oauth2/authorize?state=lifecycle',
        initiatingBrowserToken: 'q'.repeat(43),
        expiresAt: new Date(Date.now() + 300_000),
      })),
    };
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'legacy-api-key-0293b7efc1684a5d9c6013bf',
      adminToken: 'dedicated-admin-token-483b62fc095ae71d',
      testingHarnessPrincipal: {
        principalId: 'testing-harness',
        apiKey: 'dedicated-testing-harness-key',
      },
      satelliteApiKeys: ['dedicated-satellite-key-0172a4cef96b35d8'],
      // The registry endpoint admits the satellite key's derived principal, as
      // a Hub deployment lists its SATELLITE_HUB_API_KEY principal in satellites.json.
      satelliteRegistry: {
        ...SATELLITE_TEST_REGISTRY,
        satellites: SATELLITE_TEST_REGISTRY.satellites.map(satellite => ({
          ...satellite,
          endpoints: satellite.endpoints.map(endpoint => ({
            ...endpoint,
            auth: {
              mode: 'api_key' as const,
              apiKeyPrincipalIds: [deriveApiKeyPrincipalId('dedicated-satellite-key-0172a4cef96b35d8')],
            },
          })),
        })),
      },
      healthChecks: createHealthyHealthChecks(),
      voiceWebSocketHooks: voice.hooks,
      fleetAuthHttpRoutes: new FleetAuthHttpRoutes({
        broker: broker as unknown as GatewayFleetAuthBroker,
        canonicalOrigin: 'https://fleet.example.test',
        callbackPath: '/auth/discord/callback',
      }),
    });
    await server.start();
  });

  afterEach(async () => {
    await stopServer(server);
    clearDiagnosticLogRingBufferForTests();
  });

  it('exposes the SSO login bootstrap and keeps API_KEY and ADMIN_TOKEN authenticating', async () => {
    const login = await request(port, 'GET', '/v1/fleet-auth/login?return_to=%2Ffleet');
    expect(login.status).toBe(302);
    expect(login.headers.location).toContain('discord.com/oauth2/authorize');

    const apiKeyAttempt = await request(port, 'GET', '/v1/models', undefined, {
      Authorization: 'Bearer legacy-api-key-0293b7efc1684a5d9c6013bf',
    });
    expect(apiKeyAttempt.status).toBe(200);
    expect(JSON.parse(apiKeyAttempt.body).data[0].id).toBe(DEFAULT_COMPANION_ID);

    const adminTokenAttempt = await request(port, 'GET', '/v1/models', undefined, {
      Authorization: 'Bearer dedicated-admin-token-483b62fc095ae71d',
    });
    expect(adminTokenAttempt.status).toBe(200);

    const unauthenticated = await request(port, 'GET', '/v1/models');
    expect(unauthenticated.status).toBe(401);
    expect(JSON.parse(unauthenticated.body).error.type).toBe('invalid_api_key');
  });

  it('admits journal escalation ceremonies from the configured fleet origin with a stale explicit allowlist', async () => {
    await stopServer(server);
    const issueCsrf = vi.fn(async () => 'b'.repeat(43));
    const issueGrant = vi.fn(async () => ({
      grantId: '00000000-0000-4000-8000-000000000901',
      routeId: 'POST /api/admin/privacy-break-glass/journal/values-journal/confirm',
      expiresAt: new Date(Date.now() + 60_000),
    }));
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'legacy-api-key-0293b7efc1684a5d9c6013bf',
      corsAllowedOrigins: resolveApiCorsAllowedOrigins({
        explicitAllowlist: ['https://old-console.example.test'],
        canonicalOrigin: 'https://fleet.example.test',
      }),
      fleetAuthHttpRoutes: new FleetAuthHttpRoutes({
        broker: fromAny({ issueCsrf }),
        escalation: fromAny({ issueGrant }),
        canonicalOrigin: 'https://fleet.example.test',
        callbackPath: '/auth/discord/callback',
      }),
    });
    await server.start();
    const headers = {
      Origin: 'https://fleet.example.test',
      Cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
      'X-PSFN-CSRF': 'b'.repeat(43),
    };
    const csrf = await request(port, 'GET', '/v1/fleet-auth/session/csrf', undefined, headers);
    expect(csrf.status).toBe(200);
    expect(issueCsrf).toHaveBeenCalledOnce();
    const body = {
      companionId: DEFAULT_COMPANION_ID,
      method: 'POST',
      target: '/api/admin/privacy-break-glass/journal/values-journal/confirm',
      reason: 'Investigate journal access',
    };
    const granted = await request(port, 'POST', '/v1/fleet-auth/escalation/grant', body, headers);
    expect(granted.status).toBe(200);
    expect(issueGrant).toHaveBeenCalledOnce();
    const denied = await request(port, 'POST', '/v1/fleet-auth/escalation/grant', body, {
      ...headers, Origin: 'https://unrelated.example.test',
    });
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body).error.type).toBe('cors_origin_not_allowed');
    expect(issueGrant).toHaveBeenCalledOnce();
  });

  it('answers /health for key principals without any SSO resolver', async () => {
    for (const bearer of ['legacy-api-key-0293b7efc1684a5d9c6013bf', 'dedicated-admin-token-483b62fc095ae71d']) {
      const health = await request(port, 'GET', '/health', undefined, {
        Authorization: `Bearer ${bearer}`,
      });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body).status).toBe('healthy');
    }
    const records = getRecentDiagnosticLogRecords();
    expect(records.some(record => (
      String(record.message).includes('fleet_auth_principal_resolver_unavailable')
    ))).toBe(false);
  });

  it('completes a satellite-key chat turn without a Hub device assertion', async () => {
    const response = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'hello from the hub' }],
    }, {
      Authorization: 'Bearer dedicated-satellite-key-0172a4cef96b35d8',
      'X-PSFN-Satellite-Claim-Type': 'android-mobile',
      'X-PSFN-Satellite-ID': 'android-phone',
      'X-PSFN-Satellite-Endpoint-ID': 'companion-app',
      'X-PSFN-Satellite-Session-ID': 'hub-turn-without-assertion',
    });

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body).choices[0].message.content).toBe('Hello world');
  });

  it('admits a speaker-named satellite turn without the endpoint contact and hands the agent the speaker identity (psfn-framework-ugstg)', async () => {
    await stopServer(server);
    const mockAgent = createMockAgentLoop(eventBus);
    server = createApiServer({
      port,
      agentLoop: mockAgent,
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'legacy-api-key-0293b7efc1684a5d9c6013bf',
      satelliteApiKeys: ['dedicated-satellite-key-0172a4cef96b35d8'],
      satelliteRegistry: {
        ...SATELLITE_TEST_REGISTRY,
        satellites: SATELLITE_TEST_REGISTRY.satellites.map(satellite => ({
          ...satellite,
          endpoints: satellite.endpoints.map(endpoint => ({
            ...endpoint,
            auth: {
              mode: 'api_key' as const,
              apiKeyPrincipalIds: [deriveApiKeyPrincipalId('dedicated-satellite-key-0172a4cef96b35d8')],
            },
          })),
        })),
      },
      healthChecks: createHealthyHealthChecks(),
    });
    await server.start();

    const response = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'hello from another companion in the world' }],
    }, {
      Authorization: 'Bearer dedicated-satellite-key-0172a4cef96b35d8',
      'X-PSFN-Satellite-Claim-Type': 'android-mobile',
      'X-PSFN-Satellite-ID': 'android-phone',
      'X-PSFN-Satellite-Endpoint-ID': 'companion-app',
      'X-PSFN-Satellite-Session-ID': 'world-speaker-turn',
      'X-PSFN-Satellite-Speaker-ID': 'nova-kube',
      'X-PSFN-Satellite-Speaker-Name': 'Nova (kube)',
      'X-PSFN-Satellite-Speaker-Kind': 'ai',
    });
    expect(response.status).toBe(200);

    const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0];
    // The endpoint's contact names its human, who did not speak: no hint, so
    // the agent resolves-or-creates the speaker's own contact from the
    // satellite channel identity and tags it machine intelligence.
    expect(call.routing?.canonicalContactId).toBeUndefined();
    expect(call.authorId.endsWith(':nova-kube')).toBe(true);
    expect(call.authorName).toBe('Nova (kube)');
    expect(call.routing?.satellite?.speaker).toEqual({ id: 'nova-kube', name: 'Nova (kube)', kind: 'ai' });
    expect(call.routing?.authorIsMachineIntelligence).toBe(true);
  });

  // Shared fixture for the two projection tests: one enrolled endpoint whose
  // projection decides which admission path an assertion enters. Each test
  // starts its own server (a stopped server's keep-alive socket cannot be
  // reused by the next request in the same test).
  const projectionFixture = async (projection: 'virtual_space' | 'human_surface') => {
    await stopServer(server);
    const mockAgent = createMockAgentLoop(eventBus);
    const verifyVirtualSpaceAssertion = vi.fn(async (input: {
      assertion: string;
      expected: { deviceId: string; enrollmentVersion: number; companionId: string; sessionId: string; placeId?: string };
      satelliteId: string;
      endpointId: string;
    }) => ({
      kind: 'virtual_space' as const,
      deviceId: input.expected.deviceId,
      enrollmentVersion: input.expected.enrollmentVersion,
      companionId: input.expected.companionId,
      satelliteId: input.satelliteId,
      endpointId: input.endpointId,
      sessionId: input.expected.sessionId,
      ...(input.expected.placeId ? { placeId: input.expected.placeId } : {}),
      jti: '018f0f10-79b2-4cc7-8c99-0242ac120005',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    }));
    const admit = vi.fn(async () => {
      throw new Error('Hub device assertion signature rejected in test');
    });
    const fenceRejectedAssertion = vi.fn(async () => undefined);
    const enrolledRegistry = (projection: 'virtual_space' | 'human_surface') => ({
      ...SATELLITE_TEST_REGISTRY,
      satellites: SATELLITE_TEST_REGISTRY.satellites.map(satellite => ({
        ...satellite,
        placeId: 'eidoverse:commons',
        endpoints: satellite.endpoints.map(endpoint => ({
          ...endpoint,
          auth: {
            mode: 'api_key' as const,
            apiKeyPrincipalIds: [deriveApiKeyPrincipalId('dedicated-satellite-key-0172a4cef96b35d8')],
          },
          hubDeviceEnrollment: {
            deviceId: 'world-emanation', enrollmentVersion: 2, enrollmentStatus: 'active' as const, projection,
          },
        })),
      })),
    });
    const startWith = async () => {
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        apiKey: 'legacy-api-key-0293b7efc1684a5d9c6013bf',
        satelliteApiKeys: ['dedicated-satellite-key-0172a4cef96b35d8'],
        satelliteRegistry: enrolledRegistry(projection),
        hubDeviceIngress: { verifyVirtualSpaceAssertion, admit, fenceRejectedAssertion } as never,
        hubDeviceCompanionId: DEFAULT_COMPANION_ID,
        healthChecks: createHealthyHealthChecks(),
      });
      await server.start();
    };
    const send = () => request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      user: 'eidoverse:world-session',
      messages: [{ role: 'user', content: 'visitor: @nova are you a registered surface?' }],
    }, {
      Authorization: 'Bearer dedicated-satellite-key-0172a4cef96b35d8',
      'X-PSFN-Satellite-Claim-Type': 'android-mobile',
      'X-PSFN-Satellite-ID': 'android-phone',
      'X-PSFN-Satellite-Endpoint-ID': 'companion-app',
      'X-PSFN-Satellite-Session-ID': 'eidoverse:world-session',
      'X-PSFN-Satellite-Speaker-ID': 'visitor',
      'X-PSFN-Satellite-Speaker-Name': 'Visitor',
      'X-PSFN-Satellite-Speaker-Kind': 'human',
      'X-PSFN-Hub-Device-Assertion': 'header.claims.signature',
    });

    await startWith();
    return { mockAgent, verifyVirtualSpaceAssertion, admit, send };
  };

  it('routes an assertion from a virtual_space projection through the ordinary satellite path (rqm6t)', async () => {
    const { mockAgent, verifyVirtualSpaceAssertion, admit, send } = await projectionFixture('virtual_space');
    const worldTurn = await send();
    expect(worldTurn.status).toBe(200);
    expect(verifyVirtualSpaceAssertion).toHaveBeenCalledWith(expect.objectContaining({
      assertion: 'header.claims.signature',
      satelliteId: 'android-phone',
      endpointId: 'companion-app',
      expected: expect.objectContaining({
        deviceId: 'world-emanation',
        enrollmentVersion: 2,
        companionId: DEFAULT_COMPANION_ID,
        sessionId: 'eidoverse:world-session',
        placeId: 'eidoverse:commons',
      }),
    }));
    expect(admit).not.toHaveBeenCalled();
    const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0];
    // The ordinary satellite identity survives: world channel, speaker, no
    // companion-ui reclassification, no hub-device guest author.
    expect(call.routing?.satellite?.speaker).toEqual({ id: 'visitor', name: 'Visitor', kind: 'human' });
    expect(call.authorId.endsWith(':visitor')).toBe(true);
    expect(String(call.channelId ?? call.routing?.channelId ?? '')).not.toMatch(/^hub-device:/);
    // The body kept `user`: the device sanitizer never ran.
    expect(call.routing?.satellite?.hubDevicePrincipal).toBeUndefined();
  });

  it('answers a virtual_space verifier fault with a correlatable 503, never its error text (u42t5)', async () => {
    const { verifyVirtualSpaceAssertion, send } = await projectionFixture('virtual_space');
    verifyVirtualSpaceAssertion.mockImplementationOnce(async () => {
      throw new Error('verifier ring file /secret/path is unreadable');
    });
    const failed = await send();
    expect(failed.status).toBe(503);
    const error = JSON.parse(failed.body).error;
    expect(error.type).toBe('hub_device_ingress_unavailable');
    expect(error.message).toMatch(/\(ref [0-9a-f-]{36}\)$/u);
    expect(failed.body).not.toContain('/secret/path');
  });

  it('routes an assertion from a human_surface projection through device admission unchanged (rqm6t)', async () => {
    const { verifyVirtualSpaceAssertion, send } = await projectionFixture('human_surface');
    const deviceTurn = await send();
    // The device path ran its body sanitizer: a caller-supplied `user` is
    // refused there, which is exactly why a world connector must not be
    // admitted as a human surface.
    expect(deviceTurn.status).toBe(400);
    expect(JSON.parse(deviceTurn.body).error.type).toBe('conflicting_hub_device_authority');
    expect(verifyVirtualSpaceAssertion).not.toHaveBeenCalled();
  });

  // ajgo2 fixture: a synthetic satellite (testProvenance) and the devices flag.
  // One server per test: a stopped server's keep-alive socket cannot serve the
  // next request in the same test.
  const harnessDeviceFixture = async (input: { withProvenance: boolean; devicesFlag: boolean }) => {
    const fixtureRegistry = (withProvenance: boolean) => ({
      ...SATELLITE_TEST_REGISTRY,
      satellites: SATELLITE_TEST_REGISTRY.satellites.map(satellite => ({
        ...satellite,
        ...(withProvenance ? {
          testProvenance: {
            schemaVersion: 1 as const,
            kind: 'testing_harness' as const,
            runId: '47023c9c-2a7e-4dad-b950-a8fe74608eee',
            manifestId: 'shakedown:fixture:server-test',
          },
        } : {}),
        endpoints: satellite.endpoints.map(endpoint => ({
          ...endpoint,
          auth: {
            mode: 'api_key' as const,
            apiKeyPrincipalIds: [deriveApiKeyPrincipalId('dedicated-satellite-key-0172a4cef96b35d8')],
          },
        })),
      })),
    });
    const startWith = async () => {
      await stopServer(server);
      const mockAgent = createMockAgentLoop(eventBus);
      server = createApiServer({
        port,
        agentLoop: mockAgent,
        eventBus,
        sessionManager: createMockSessionManager(),
        apiKey: 'legacy-api-key-0293b7efc1684a5d9c6013bf',
        satelliteApiKeys: ['dedicated-satellite-key-0172a4cef96b35d8'],
        satelliteRegistry: fixtureRegistry(input.withProvenance),
        ...(input.devicesFlag ? { testingHarnessDevices: { enabled: true as const } } : {}),
        healthChecks: createHealthyHealthChecks(),
      });
      await server.start();
      return mockAgent;
    };
    const send = () => request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'harness probe on a satellite bearer' }],
    }, {
      Authorization: 'Bearer dedicated-satellite-key-0172a4cef96b35d8',
      'X-PSFN-Satellite-Claim-Type': 'android-mobile',
      'X-PSFN-Satellite-ID': 'android-phone',
      'X-PSFN-Satellite-Endpoint-ID': 'companion-app',
      'X-PSFN-Satellite-Session-ID': 'harness-device-session',
      'x-testing-harness-run-id': '47023c9c-2a7e-4dad-b950-a8fe74608eee',
      'x-testing-harness-manifest-id': 'shakedown:coverage:47023c9c-2a7e-4dad-b950-a8fe74608eee',
    });

    const mockAgent = await startWith();
    return { mockAgent, send };
  };

  it('refuses test-run provenance on a satellite bearer by default, even on a testProvenance fixture (ajgo2)', async () => {
    const { send } = await harnessDeviceFixture({ withProvenance: true, devicesFlag: false });
    const refused = await send();
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).error.type).toBe('testing_harness_provenance_not_allowed');
  });

  it('refuses test-run provenance on a real satellite even with the devices flag on (ajgo2)', async () => {
    const { send } = await harnessDeviceFixture({ withProvenance: false, devicesFlag: true });
    const refused = await send();
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).error.type).toBe('testing_harness_provenance_not_allowed');
  });

  it('admits test-run provenance on a satellite bearer for a testProvenance fixture with the devices flag on (ajgo2)', async () => {
    const { mockAgent, send } = await harnessDeviceFixture({ withProvenance: true, devicesFlag: true });
    const admitted = await send();
    expect(admitted.status).toBe(200);
    expect(fromAny(mockAgent.handleMessage)).toHaveBeenCalled();
  });

  it('rejects an assertion-bearing chat turn clearly when no device ingress is configured', async () => {
    const response = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'hello' }],
    }, {
      Authorization: 'Bearer dedicated-satellite-key-0172a4cef96b35d8',
      'X-PSFN-Hub-Device-Assertion': 'header.claims.signature',
    });
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body).error.type).toBe('hub_device_ingress_not_configured');
  });

  it('admits every authenticated principal to companion relay routes and lets the registry decide', async () => {
    const relayPath = '/v1/companion/events?satelliteId=hub-node&endpointId=hub-endpoint&claimType=satellite-hub';
    const unauthenticated = await request(port, 'GET', relayPath);
    expect(unauthenticated.status).toBe(401);
    expect(JSON.parse(unauthenticated.body).error.type).toBe('invalid_api_key');

    for (const bearer of ['dedicated-satellite-key-0172a4cef96b35d8', 'legacy-api-key-0293b7efc1684a5d9c6013bf', 'dedicated-admin-token-483b62fc095ae71d']) {
      const attempt = await request(port, 'GET', relayPath, undefined, {
        Authorization: `Bearer ${bearer}`,
      });
      expect(attempt.status).toBe(503);
      expect(JSON.parse(attempt.body).error.type).toBe('companion_relay_not_configured');
    }
  });

  it('uses unscoped API/admin credentials and rejects scoped credentials for voice upgrades', async () => {
    for (const bearer of [
      'legacy-api-key-0293b7efc1684a5d9c6013bf',
      'dedicated-admin-token-483b62fc095ae71d',
    ]) {
      const ws = await openWebSocket(port, '/v1/voice/ws', {
        Authorization: `Bearer ${bearer}`,
      });
      ws.send(`voice-frame-${bearer.slice(0, 9)}`);
      await waitFor(() => voice.probe.messages.length === voice.probe.opened.length);
      ws.close();
    }

    for (const bearer of [
      'dedicated-satellite-key-0172a4cef96b35d8',
      'dedicated-testing-harness-key',
    ]) {
      await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', {
        Authorization: `Bearer ${bearer}`,
      })).resolves.toBe(403);
    }
    await expect(openWebSocketExpectStatus(port, '/v1/voice/ws')).resolves.toBe(401);
    await expect(openWebSocketExpectStatus(port, '/v1/voice/ws', {
      Authorization: 'Bearer invented-wrong-voice-token-4f991a',
    })).resolves.toBe(401);
  });

  it('admits only canonical-origin lifecycle initiation and its bounded CSRF preflight', async () => {
    const preflight = await request(
      port,
      'OPTIONS',
      '/v1/fleet-auth/lifecycle/oauth',
      undefined,
      {
        Origin: 'https://fleet.example.test',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, x-psfn-csrf',
      },
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(
      'https://fleet.example.test',
    );
    expect(preflight.headers['access-control-allow-methods']).toBe('POST');
    expect(preflight.headers['access-control-allow-headers']).toBe(
      'Content-Type, X-PSFN-CSRF',
    );

    const widenedPreflight = await request(
      port,
      'OPTIONS',
      '/v1/fleet-auth/lifecycle/oauth',
      undefined,
      {
        Origin: 'https://fleet.example.test',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, x-psfn-csrf, authorization',
      },
    );
    expect(widenedPreflight.status).toBe(403);
    expect(JSON.parse(widenedPreflight.body).error.type).toBe('cors_preflight_not_allowed');

    const lifecycle = await request(port, 'POST', '/v1/fleet-auth/lifecycle/oauth', {
      returnPath: '/fleet/providers',
      ceremonyId: '00000000-0000-4000-8000-000000000301',
      action: 'provider.replace',
      proofRole: 'new',
    }, {
      Origin: 'https://fleet.example.test',
      Cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
      'X-PSFN-CSRF': 'b'.repeat(43),
    });
    expect(lifecycle.status).toBe(302);
    expect(lifecycle.headers.location).toContain('state=lifecycle');
    expect(lifecycle.headers['set-cookie']?.[0]).toMatch(
      /^__Host-psfn_preauth=q{43}; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/u,
    );
    expect(broker.beginLifecycleOAuth).toHaveBeenCalledOnce();

    const untrusted = await request(port, 'POST', '/v1/fleet-auth/lifecycle/oauth', {
      returnPath: '/fleet/providers',
      ceremonyId: '00000000-0000-4000-8000-000000000301',
      action: 'provider.replace',
      proofRole: 'new',
    }, {
      Origin: 'https://attacker.example',
      Cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
      'X-PSFN-CSRF': 'b'.repeat(43),
    });
    expect(untrusted.status).toBe(403);
    expect(JSON.parse(untrusted.body).error.type).toBe('cors_origin_not_allowed');
    expect(broker.beginLifecycleOAuth).toHaveBeenCalledOnce();

    const noOrigin = await request(port, 'POST', '/v1/fleet-auth/lifecycle/oauth', {
      returnPath: '/fleet/providers',
      ceremonyId: '00000000-0000-4000-8000-000000000301',
      action: 'provider.replace',
      proofRole: 'new',
    }, {
      Cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
      'X-PSFN-CSRF': 'b'.repeat(43),
    });
    expect(noOrigin.status).toBe(403);
    expect(broker.beginLifecycleOAuth).toHaveBeenCalledOnce();

    const unrelatedPreflight = await request(
      port,
      'OPTIONS',
      '/v1/chat/completions',
      undefined,
      {
        Origin: 'https://fleet.example.test',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-psfn-csrf',
      },
    );
    expect(unrelatedPreflight.status).toBe(403);
  });
});

describe('ApiServer with auth', () => {
  let eventBus: EventBus;
  let server: ApiServer;
  let port: number;

  beforeEach(async () => {
    eventBus = new EventBus();
    port = await allocatePort();
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
    });
    await server.init();
    await server.start();
  });

  afterEach(async () => {
    await stopServer(server);
  });

  it('rejects requests without auth', async () => {
    const res = await request(port, 'GET', '/v1/models');
    expect(res.status).toBe(401);
    const body = JSON.parse(res.body);
    expect(body.error.type).toBe('invalid_api_key');
  });

  it('rejects requests with wrong key', async () => {
    const res = await request(port, 'GET', '/v1/models', undefined, {
      Authorization: 'Bearer wrong-key',
    });
    expect(res.status).toBe(401);
  });

  it('accepts requests with correct key', async () => {
    const res = await request(port, 'GET', '/v1/models', undefined, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });
    expect(res.status).toBe(200);
  });

  it('serves authorized satellite config pulls from the core registry', async () => {
    await server.stop();
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      satelliteRegistry: SATELLITE_TEST_REGISTRY,
    });
    await server.init();
    await server.start();

    const res = await request(
      port,
      'GET',
      '/v1/satellites/config?satelliteId=android-phone&endpointId=companion-app&claimType=android-mobile',
      undefined,
      { Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5' },
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      object: 'companion.satellite_config',
      schemaVersion: 1,
      satellite: {
        satelliteId: 'android-phone',
        displayName: 'Android Mobile Satellite',
        mobility: 'mobile',
      },
      endpoint: {
        endpointId: 'companion-app',
        promptChannelType: 'mobile_satellite',
        claimType: 'android-mobile',
      },
      identity: {
        authorId: 'primary-user',
        authorName: 'Primary User',
        canonicalContactId: 'contact-primary-user',
        channelPrivacy: 'private',
      },
      session: {
        channelIdTemplate: 'satellite:android-mobile:{sessionId}',
        fixedHeaders: {
          claimType: 'android-mobile',
          satelliteId: 'android-phone',
          endpointId: 'companion-app',
        },
      },
      runtime: {
        transport: { mode: 'openhome_bridge' },
        audio: {
          inputDevice: 'plughw:1,0',
          sampleRateHz: 16000,
        },
        refresh: {
          intervalMs: 300000,
          restartPolicy: 'restart_on_runtime_change',
        },
      },
    });
    expect(body.configVersion).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('fails closed when satellite config pulls are not registry-backed', async () => {
    const res = await request(
      port,
      'GET',
      '/v1/satellites/config?satelliteId=android-phone&endpointId=companion-app&claimType=android-mobile',
      undefined,
      { Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5' },
    );
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body).error.type).toBe('satellite_registry_not_configured');
  });

  it('accepts requests with admin token when configured as alternate auth token', async () => {
    await server.stop();
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      adminToken: 'test-admin-token-1548e02bf76ca39d',
    });
    await server.init();
    await server.start();

    const res = await request(port, 'GET', '/v1/models', undefined, {
      Authorization: 'Bearer test-admin-token-1548e02bf76ca39d',
    });
    expect(res.status).toBe(200);
  });

  it('accepts requests with admin auth cookie when configured as alternate auth token', async () => {
    await server.stop();
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      adminToken: 'test-admin-token-1548e02bf76ca39d',
    });
    await server.init();
    await server.start();

    const res = await request(port, 'GET', '/v1/models', undefined, {
      Cookie: 'psfn_token=test-admin-token-1548e02bf76ca39d',
    });
    expect(res.status).toBe(200);
  });

  it('requires authentication for health probes and accepts valid bearer auth', async () => {
    const unauthenticated = await request(port, 'GET', '/health');
    expect(unauthenticated.status).toBe(401);
    const unauthenticatedBody = JSON.parse(unauthenticated.body);
    expect(unauthenticatedBody.error.type).toBe('invalid_api_key');

    const authenticated = await request(port, 'GET', '/health', undefined, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });
    expect(authenticated.status).not.toBe(401);
    const authenticatedBody = JSON.parse(authenticated.body);
    expect(['healthy', 'degraded']).toContain(authenticatedBody.status);
    expect(authenticatedBody.continuity).toBeDefined();
  });

  it('binds message identity to authenticated principal and ignores spoofed user headers', async () => {
    await server.stop();
    const mockAgent = createMockAgentLoop(eventBus);
    server = createApiServer({
      port,
      agentLoop: mockAgent,
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      externalChannelProfiles: {
        'psfn-amica': {
          canonicalContactId: 'contact-primary-user',
          channelPrivacy: 'invite_only',
        },
      },
    });
    await server.init();
    await server.start();

    const res = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'identity test' }],
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-User-ID': 'spoofed-user',
      'X-User-Name': 'Spoof Name',
      'X-Session-ID': 'identity-session',
    });
    expect(res.status).toBe(200);

    const principalId = deriveApiKeyPrincipalId('test-secret-key-6714bd2fc093e8a5');
    const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0];
    expect(call.authorId).toBe(principalId);
    expect(call.authorName).toBe('API Principal');
    expect(call.channelId).toBe(`api:${principalId}:identity-session`);
  });

  it('routes authenticated PSFN Amica claims into psfn-amica channel sessions', async () => {
    await server.stop();
    const mockAgent = createMockAgentLoop(eventBus);
    server = createApiServer({
      port,
      agentLoop: mockAgent,
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      externalChannelProfiles: {
        'psfn-amica': {
          canonicalContactId: 'contact-primary-user',
          channelPrivacy: 'invite_only',
        },
      },
    });
    await server.init();
    await server.start();

    const res = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'satellite hello' }],
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Channel-Type': 'psfn-amica',
      'X-PSFN-Channel-ID': 'psfn-amica:test:display',
      'X-PSFN-Author-ID': 'primary-user',
      'X-PSFN-Author-Name': 'Primary User',
    });
    expect(res.status).toBe(200);

    const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0];
    expect(call.channelId).toBe('psfn-amica:test:display');
    expect(call.channelType).toBe('psfn-amica');
    expect(call.authorId).toBe('primary-user');
    expect(call.authorName).toBe('Primary User');
    expect(call.routing?.source).toBe('psfn-amica');
    expect(call.routing?.canonicalContactId).toBe('contact-primary-user');
    expect(call.routing?.channelPrivacy).toBe('invite_only');
  });

  it('routes registry-backed satellite claims with effective speech and vision capabilities', async () => {
    await server.stop();
    const mockAgent = createMockAgentLoop(eventBus);
    server = createApiServer({
      port,
      agentLoop: mockAgent,
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      satelliteRegistry: SATELLITE_TEST_REGISTRY,
    });
    await server.init();
    await server.start();

    const res = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'walk with me' }],
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Satellite-Claim-Type': 'android-mobile',
      'X-PSFN-Satellite-ID': 'android-phone',
      'X-PSFN-Satellite-Endpoint-ID': 'companion-app',
      'X-PSFN-Satellite-Session-ID': 'weekend-walk',
      'X-PSFN-Satellite-Capabilities': 'text,audio_input,speech_to_text,audio_output,text_to_speech,vision,image_upload,location',
      'X-PSFN-Satellite-Telemetry-Scopes': 'location,timezone,presence',
    });
    expect(res.status).toBe(200);

    const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0];
    expect(call.channelId).toBe('satellite:android-mobile:weekend-walk');
    expect(call.channelType).toBe('api');
    expect(call.authorId).toBe('primary-user');
    expect(call.authorName).toBe('Primary User');
    expect(call.routing?.source).toBe('satellite');
    expect(call.routing?.canonicalContactId).toBe('contact-primary-user');
    expect(call.routing?.channelPrivacy).toBe('private');
    expect(call.isDirectMessage).toBeUndefined();
    expect(call.routing?.satellite).toMatchObject({
      satelliteId: 'android-phone',
      endpointId: 'companion-app',
      claimType: 'android-mobile',
      promptChannelType: 'mobile_satellite',
      mobility: 'mobile',
      telemetryScopes: ['location', 'timezone', 'presence'],
    });
    expect(call.routing?.satellite.capabilities.effective).toEqual([
      'text',
      'audio_input',
      'speech_to_text',
      'audio_output',
      'text_to_speech',
      'vision',
      'image_upload',
      'location',
    ]);
  });

  it('reads current satellite ownership for every authenticated chat claim and fails closed on provider errors', async () => {
    await server.stop();
    const receivedMessages: SubstrateMessage[] = [];
    let currentRegistry = satelliteRegistryOwnedBy('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    let providerFailure = false;
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus, message => receivedMessages.push(message)),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      satelliteRegistryProvider: () => {
        if (providerFailure) {
          throw new Error('satellite owner file unavailable');
        }
        return currentRegistry;
      },
    });
    await server.init();
    await server.start();

    const sendSatelliteTurn = async (sessionId: string) => await request(
      port,
      'POST',
      '/v1/chat/completions',
      {
        model: DEFAULT_COMPANION_ID,
        messages: [{ role: 'user', content: 'who owns this app?' }],
      },
      {
        Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
        'X-PSFN-Satellite-Claim-Type': 'android-mobile',
        'X-PSFN-Satellite-ID': 'android-phone',
        'X-PSFN-Satellite-Endpoint-ID': 'companion-app',
        'X-PSFN-Satellite-Session-ID': sessionId,
      },
    );

    expect((await sendSatelliteTurn('owner-a')).status).toBe(200);
    currentRegistry = satelliteRegistryOwnedBy('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    expect((await sendSatelliteTurn('owner-b')).status).toBe(200);
    expect(receivedMessages.map(
      message => message.routing?.satellite?.sharedDevice?.primaryCompanionId,
    )).toEqual([
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ]);

    providerFailure = true;
    expect((await sendSatelliteTurn('owner-failure')).status).toBe(503);
    expect(receivedMessages).toHaveLength(2);
  });

  it('applies configured psfn-amica defaults when the caller only claims channel type and id', async () => {
    await server.stop();
    const mockAgent = createMockAgentLoop(eventBus);
    server = createApiServer({
      port,
      agentLoop: mockAgent,
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      externalChannelProfiles: {
        'psfn-amica': {
          authorId: 'primary-user',
          authorName: 'Primary User',
          canonicalContactId: 'contact-primary-user',
          channelPrivacy: 'invite_only',
        },
      },
    });
    await server.init();
    await server.start();

    const res = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'satellite hello' }],
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Channel-Type': 'psfn-amica',
      'X-PSFN-Channel-ID': 'psfn-amica:test:display',
    });
    expect(res.status).toBe(200);

    const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0];
    expect(call.channelId).toBe('psfn-amica:test:display');
    expect(call.channelType).toBe('psfn-amica');
    expect(call.authorId).toBe('primary-user');
    expect(call.authorName).toBe('Primary User');
    expect(call.routing?.source).toBe('psfn-amica');
    expect(call.routing?.canonicalContactId).toBe('contact-primary-user');
    expect(call.routing?.channelPrivacy).toBe('invite_only');
  });

  it('fails closed for psfn-amica claims when the PSFN-side profile is missing', async () => {
    await server.stop();
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
    });
    await server.init();
    await server.start();

    const res = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'satellite hello' }],
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Channel-Type': 'psfn-amica',
      'X-PSFN-Channel-ID': 'psfn-amica:test:display',
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body).error.type).toBe('external_channel_not_configured');
  });

  it('binds identity claims to the authenticated principal and prevents X-User-ID spoofing', async () => {
    const { store: contactStore } = await createTestPostgresContactStore();
    const contact = await contactStore.upsert({
      displayName: 'PrimaryUser',
      channelIdentities: [{ channel: 'discord', userId: 'user-discord' }],
    });

    await server.stop();
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      contactStore,
    });
    await server.init();
    await server.start();

    const principalId = deriveApiKeyPrincipalId('test-secret-key-6714bd2fc093e8a5');
    const challenge = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'claim identity' }],
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-User-ID': 'spoofed-a',
      'X-Canonical-Contact-ID': contact.id,
      'X-Identity-Claim-Channel': 'discord',
      'X-Identity-Claim-User-ID': 'user-discord',
    });
    expect(challenge.status).toBe(428);
    const challengeBody = JSON.parse(challenge.body);
    expect(challengeBody.error.details?.verification?.targetUserId).toBe(principalId);

    const verification = challengeBody.error.details.verification as {
      nonce: string;
      expiresAt: string;
      signature: string;
    };
    const verified = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'claim identity verified' }],
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-User-ID': 'spoofed-b',
      'X-Canonical-Contact-ID': contact.id,
      'X-Identity-Claim-Channel': 'discord',
      'X-Identity-Claim-User-ID': 'user-discord',
      'X-Identity-Claim-Nonce': verification.nonce,
      'X-Identity-Claim-Expires': verification.expiresAt,
      'X-Identity-Claim-Signature': verification.signature,
    });
    expect(verified.status).toBe(200);
    expect((await contactStore.getByChannelIdentity('api', principalId))?.id).toBe(contact.id);
    await expect(contactStore.getByChannelIdentity('api', 'spoofed-a')).resolves.toBeUndefined();
    await expect(contactStore.getByChannelIdentity('api', 'spoofed-b')).resolves.toBeUndefined();
  });

  it('allows OPTIONS without auth (CORS preflight)', async () => {
    const res = await request(port, 'OPTIONS', '/v1/chat/completions');
    expect(res.status).toBe(204);
  });

  it('rejects websocket upgrades without auth', async () => {
    const status = await openWebSocketExpectStatus(port, '/v1/voice/ws');
    expect(status).toBe(401);
  });

  it('rejects websocket upgrades with wrong key', async () => {
    const status = await openWebSocketExpectStatus(port, '/v1/voice/ws', {
      Authorization: 'Bearer wrong-key',
    });
    expect(status).toBe(401);
  });

  it('rejects websocket upgrades with api_key query token', async () => {
    const status = await openWebSocketExpectStatus(port, '/v1/voice/ws?api_key=test-secret-key-6714bd2fc093e8a5');
    expect(status).toBe(401);
  });

  it('rejects websocket upgrades with token query token', async () => {
    const status = await openWebSocketExpectStatus(port, '/v1/voice/ws?token=test-secret-key-6714bd2fc093e8a5');
    expect(status).toBe(401);
  });

  it('rejects websocket upgrades with wrong query token', async () => {
    const status = await openWebSocketExpectStatus(port, '/v1/voice/ws?api_key=wrong-key');
    expect(status).toBe(401);
  });

  it('accepts websocket upgrades with correct key', async () => {
    const ws = await openWebSocket(port, '/v1/voice/ws', {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });
    ws.close();
  });

  it('accepts websocket upgrades with secure auth subprotocol token', async () => {
    const ws = await openWebSocketWithProtocols(
      port,
      '/v1/voice/ws',
      ['voice-wire-v2', toAuthSubprotocol('test-secret-key-6714bd2fc093e8a5')],
    );
    ws.close();
  });

  it('rejects telemetry ingestion without auth', async () => {
    const res = await request(port, 'POST', '/v1/telemetry/ingest', {
      source: 'sensor-a',
      eventType: 'external.telemetry.heartbeat',
      timestamp: new Date().toISOString(),
      nonce: 'nonce-telemetry-auth',
      payload: { status: 'ok' },
    });

    expect(res.status).toBe(401);
    const body = JSON.parse(res.body);
    expect(body.error.type).toBe('invalid_api_key');
  });

  it('rejects telemetry payloads that fail schema validation', async () => {
    const res = await request(port, 'POST', '/v1/telemetry/ingest', fromAny({
      source: 'sensor-a',
      eventType: 'external.telemetry.heartbeat',
      timestamp: new Date().toISOString(),
      payload: { status: 'ok' },
    }), {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.type).toBe('invalid_request');
  });

  it('rejects telemetry payloads with invalid JSON bodies', async () => {
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          method: 'POST',
          path: '/v1/telemetry/ingest',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
          },
        },
        (response) => {
          let data = '';
          response.on('data', (chunk: Buffer) => { data += chunk.toString(); });
          response.on('end', () => resolve({ status: response.statusCode!, body: data }));
        },
      );
      req.on('error', reject);
      req.write('{bad json');
      req.end();
    });

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.type).toBe('invalid_json');
  });

  it('rejects telemetry event types outside the allowlist', async () => {
    const res = await request(port, 'POST', '/v1/telemetry/ingest', {
      source: 'sensor-a',
      eventType: 'external.telemetry.exec_shell',
      timestamp: new Date().toISOString(),
      nonce: 'nonce-telemetry-unsafe',
      payload: { cmd: 'rm -rf /' },
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });

    expect(res.status).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.error.type).toBe('event_type_not_allowed');
  });

  it('ingests valid telemetry and emits normalized EventBus event', async () => {
    const seen: Array<any> = [];
    eventBus.on('external.telemetry.ingested', ({ event }) => {
      seen.push(event);
    });

    const res = await request(port, 'POST', '/v1/telemetry/ingest', {
      source: 'sensor-a',
      eventType: 'external.telemetry.heartbeat',
      timestamp: new Date().toISOString(),
      nonce: 'nonce-telemetry-ok',
      payload: { status: 'green', load: 0.42 },
      channelId: 'ops-room',
      scope: 'cluster-a',
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });

    expect(res.status).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.acceptedEventType).toBe('external.telemetry.heartbeat');
    expect(typeof body.id).toBe('string');

    expect(seen).toHaveLength(1);
    expect(seen[0].id).toBe(body.id);
    expect(seen[0].source).toBe('sensor-a');
    expect(seen[0].eventType).toBe('external.telemetry.heartbeat');
    expect(seen[0].payload).toEqual({ status: 'green', load: 0.42 });
    expect(seen[0].channelId).toBe('ops-room');
    expect(seen[0].scope).toBe('cluster-a');
    expect(seen[0].occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(seen[0].receivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('rejects biometric-shaped telemetry payloads before any emit (H5)', async () => {
    const cases: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: 'faceVector key', payload: { status: 'ok', faceVector: [0.1, 0.2, 0.3] } },
      { label: 'embedding key', payload: { status: 'ok', embedding: 'AAA' } },
      { label: 'descriptor key', payload: { status: 'ok', descriptor: 'x' } },
      { label: 'iris key', payload: { status: 'ok', iris: 'x' } },
      { label: 'raw image blob key', payload: { status: 'ok', image: 'x' } },
      {
        label: 'deeply nested vector',
        payload: { status: 'ok', origin: { satelliteId: 'sat', meta: { data: { faceVector: [1, 2] } } } },
      },
      {
        label: 'renamed numeric vector under innocuous key',
        payload: { status: 'ok', load: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9] },
      },
    ];

    for (const { label, payload } of cases) {
      const seen: Array<any> = [];
      const unsub = eventBus.on('external.telemetry.ingested', ({ event }) => {
        seen.push(event);
      });

      const res = await request(port, 'POST', '/v1/telemetry/ingest', {
        source: 'sensor-a',
        eventType: 'external.telemetry.status',
        timestamp: new Date().toISOString(),
        nonce: `nonce-bio-${label.replace(/\s+/g, '-')}-${Date.now()}`,
        payload,
      }, {
        Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      });

      expect(res.status, label).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.type, label).toBe('biometric_payload_rejected');
      expect(seen, `${label}: must not emit`).toHaveLength(0);
      unsub();
    }
  });

  it('rejects oversized telemetry payloads before any emit (H5)', async () => {
    const seen: Array<any> = [];
    const unsub = eventBus.on('external.telemetry.ingested', ({ event }) => {
      seen.push(event);
    });

    const res = await request(port, 'POST', '/v1/telemetry/ingest', {
      source: 'sensor-a',
      eventType: 'external.telemetry.status',
      timestamp: new Date().toISOString(),
      nonce: `nonce-oversize-${Date.now()}`,
      payload: { status: 'ok', detail: 'x'.repeat(20 * 1024) },
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });

    // 20KB single string trips the per-field string-length cap first.
    expect([400, 413]).toContain(res.status);
    expect(seen).toHaveLength(0);
    unsub();
  });

  it('rejects telemetry payloads with fields outside the per-eventType allowlist (H5)', async () => {
    const seen: Array<any> = [];
    const unsub = eventBus.on('external.telemetry.ingested', ({ event }) => {
      seen.push(event);
    });

    const res = await request(port, 'POST', '/v1/telemetry/ingest', {
      source: 'sensor-a',
      eventType: 'external.telemetry.heartbeat',
      timestamp: new Date().toISOString(),
      nonce: `nonce-unknown-field-${Date.now()}`,
      payload: { status: 'ok', ssn: '123-45-6789' },
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });

    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.type).toBe('payload_field_not_allowed');
    expect(seen).toHaveLength(0);
    unsub();
  });

  it('accepts a legit presence status payload after screening (H5)', async () => {
    const seen: Array<any> = [];
    const unsub = eventBus.on('external.telemetry.ingested', ({ event }) => {
      seen.push(event);
    });

    const res = await request(port, 'POST', '/v1/telemetry/ingest', {
      source: 'sensor-a',
      eventType: 'external.telemetry.status',
      timestamp: new Date().toISOString(),
      nonce: `nonce-presence-ok-${Date.now()}`,
      payload: { satelliteId: 'sat-a', present: true, confidence: 0.91, occupancyCount: 1 },
      scope: 'presence',
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });

    expect(res.status).toBe(202);
    expect(seen).toHaveLength(1);
    expect(seen[0].payload).toEqual({
      satelliteId: 'sat-a',
      present: true,
      confidence: 0.91,
      occupancyCount: 1,
    });
    unsub();
  });

  it('rejects replayed telemetry nonces', async () => {
    const body = {
      source: 'sensor-a',
      eventType: 'external.telemetry.status',
      timestamp: new Date().toISOString(),
      nonce: 'nonce-telemetry-replay',
      payload: { state: 'ok' },
    };

    const first = await request(port, 'POST', '/v1/telemetry/ingest', body, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });
    const second = await request(port, 'POST', '/v1/telemetry/ingest', body, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });

    expect(first.status).toBe(202);
    expect(second.status).toBe(409);
    const secondBody = JSON.parse(second.body);
    expect(secondBody.error.type).toBe('replay_detected');
  });
});

// ── Sprint-10 C1/H4/04-M1: satellite auth hardening ──

describe('ApiServer satellite auth hardening (Sprint-10 C1/H4/04-M1)', () => {
  const FINGERPRINT = 'a1'.repeat(32);
  const SUBJECT = 'CN=pi-voice, O=PSFN';
  const PROXY_TOKEN = 'proxy-shared-secret-of-32-chars!';
  const KEY_A = 'satellite-key-alpha-0001-93e42f6078a1b5cd';
  const KEY_B = 'satellite-key-beta-0002-605b18cf3a9e42d7';
  const PRINCIPAL_A = `api-key-${createHash('sha256').update(KEY_A).digest('hex').slice(0, 24)}`;
  const PRINCIPAL_B = `api-key-${createHash('sha256').update(KEY_B).digest('hex').slice(0, 24)}`;

  const MTLS_REGISTRY = parseSatelliteRegistryConfig({
    schemaVersion: 1,
    enabled: true,
    satellites: [
      {
        satelliteId: 'pi-voice',
        displayName: 'Kitchen Voice Pi',
        mobility: 'static',
        endpoints: [
          {
            endpointId: 'wyoming-voice',
            displayName: 'Wyoming Voice Endpoint',
            claimTypes: ['voice-pi'],
            promptChannelType: 'voice_satellite',
            auth: {
              mode: 'mtls',
              clientCertFingerprintSha256: FINGERPRINT,
              clientCertSubject: SUBJECT,
            },
            defaultIdentity: {
              authorId: 'primary-user',
              authorName: 'Primary User',
              canonicalContactId: 'contact-primary-user',
              channelPrivacy: 'private',
            },
            maxCapabilities: ['text'],
            runtime: {
              schemaVersion: 1,
              transport: { mode: 'openhome_bridge' },
              refresh: { intervalMs: 300000, restartPolicy: 'manual' },
            },
          },
        ],
      },
    ],
  });

  const PER_KEY_REGISTRY = parseSatelliteRegistryConfig({
    schemaVersion: 1,
    enabled: true,
    satellites: [
      {
        satelliteId: 'sat-a',
        displayName: 'Satellite A',
        mobility: 'static',
        endpoints: [
          {
            endpointId: 'endpoint-a',
            displayName: 'Endpoint A',
            claimTypes: ['claim-a'],
            promptChannelType: 'voice_satellite',
            auth: { mode: 'api_key', apiKeyPrincipalIds: [PRINCIPAL_A] },
            defaultIdentity: {
              authorId: 'user-a',
              authorName: 'User A',
              canonicalContactId: 'contact-a',
              channelPrivacy: 'private',
            },
            maxCapabilities: ['text'],
          },
        ],
      },
      {
        satelliteId: 'sat-b',
        displayName: 'Satellite B',
        mobility: 'static',
        endpoints: [
          {
            endpointId: 'endpoint-b',
            displayName: 'Endpoint B',
            claimTypes: ['claim-b'],
            promptChannelType: 'voice_satellite',
            auth: { mode: 'api_key', apiKeyPrincipalIds: [PRINCIPAL_B] },
            defaultIdentity: {
              authorId: 'user-b',
              authorName: 'User B',
              canonicalContactId: 'contact-b',
              channelPrivacy: 'private',
            },
            maxCapabilities: ['text'],
          },
        ],
      },
    ],
  });

  let eventBus: EventBus;
  let server: ApiServer;
  let port: number;

  beforeEach(async () => {
    eventBus = new EventBus();
    port = await allocatePort();
  });

  afterEach(async () => {
    await stopServer(server);
  });

  async function startServer(config: Partial<ConstructorParameters<typeof ApiServer>[0]> = {}): Promise<void> {
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5',
      ...config,
    });
    await server.init();
    await server.start();
  }

  const CONFIG_PULL_PATH = '/v1/satellites/config?satelliteId=pi-voice&endpointId=wyoming-voice&claimType=voice-pi';

  it('REJECTS mTLS config pulls that present only forged X-PSFN-Client-Cert-* headers (C1)', async () => {
    await startServer({ satelliteRegistry: MTLS_REGISTRY });

    const res = await request(port, 'GET', CONFIG_PULL_PATH, undefined, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Client-Cert-Fingerprint-SHA256': FINGERPRINT,
      'X-PSFN-Client-Cert-Subject': SUBJECT,
      'X-PSFN-Client-Cert-SPKI-SHA256': 'b2'.repeat(32),
      'X-PSFN-Client-Cert-SAN': 'DNS:pi-voice.local',
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.type).toBe('satellite_client_certificate_required');
  });

  it('REJECTS mTLS satellite chat claims that replay cert headers without an authenticated cert (C1)', async () => {
    await startServer({ satelliteRegistry: MTLS_REGISTRY });

    const res = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'hello' }],
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Satellite-Claim-Type': 'voice-pi',
      'X-PSFN-Satellite-ID': 'pi-voice',
      'X-PSFN-Satellite-Endpoint-ID': 'wyoming-voice',
      'X-PSFN-Satellite-Session-ID': 'kitchen',
      'X-PSFN-Client-Cert-Fingerprint-SHA256': FINGERPRINT,
      'X-PSFN-Client-Cert-Subject': SUBJECT,
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.type).toBe('satellite_client_certificate_required');
  });

  it('accepts trusted-proxy asserted certs only with the proxy token, and requires ALL bindings to match (C1)', async () => {
    await startServer({
      satelliteRegistry: MTLS_REGISTRY,
      trustedProxyClientCertToken: PROXY_TOKEN,
    });

    // Full binding set + authenticated proxy → allowed.
    const allowed = await request(port, 'GET', CONFIG_PULL_PATH, undefined, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Trusted-Proxy-Token': PROXY_TOKEN,
      'X-PSFN-Client-Cert-Fingerprint-SHA256': FINGERPRINT,
      'X-PSFN-Client-Cert-Subject': SUBJECT,
    });
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.body).auth.certBound).toBe(true);

    // Same headers WITHOUT the proxy token → rejected.
    const noToken = await request(port, 'GET', CONFIG_PULL_PATH, undefined, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Client-Cert-Fingerprint-SHA256': FINGERPRINT,
      'X-PSFN-Client-Cert-Subject': SUBJECT,
    });
    expect(noToken.status).toBe(403);
    expect(JSON.parse(noToken.body).error.type).toBe('satellite_client_certificate_required');

    // Single-attribute match (fingerprint only, subject binding unmet) → rejected.
    const partial = await request(port, 'GET', CONFIG_PULL_PATH, undefined, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Trusted-Proxy-Token': PROXY_TOKEN,
      'X-PSFN-Client-Cert-Fingerprint-SHA256': FINGERPRINT,
    });
    expect(partial.status).toBe(403);
    expect(JSON.parse(partial.body).error.type).toBe('satellite_certificate_not_allowed');
  });

  it('strips inbound client-cert headers before anything downstream sees them (C1)', async () => {
    const forwardedHeaders: Array<Record<string, string | undefined>> = [];
    await startServer({
      runtime: {
        handleHealth: async () => { throw new Error('not under test'); },
        handleTelemetryIngest: async () => { throw new Error('not under test'); },
        handleChatCompletion: async (input) => {
          forwardedHeaders.push({ ...input.headers });
          return {
            ok: true,
            response: { content: 'ok', channelId: 'api:test', inputTokens: 1, outputTokens: 1 },
          };
        },
      },
    });

    const res = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'hello' }],
    }, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
      'X-PSFN-Client-Cert-Fingerprint-SHA256': FINGERPRINT,
      'X-PSFN-Client-Cert-Subject': SUBJECT,
      'X-PSFN-Trusted-Proxy-Token': PROXY_TOKEN,
      'X-Harmless-Header': 'kept',
    });

    expect(res.status).toBe(200);
    expect(forwardedHeaders).toHaveLength(1);
    const headerNames = Object.keys(forwardedHeaders[0]!);
    expect(headerNames).toContain('x-harmless-header');
    expect(headerNames.filter(name => name.startsWith('x-psfn-client-cert-'))).toEqual([]);
    expect(headerNames).not.toContain('x-psfn-trusted-proxy-token');
  });

  it('gives distinct satellite keys distinct principals; a header swap cannot claim the other endpoint (H4)', async () => {
    const mockAgent = createMockAgentLoop(eventBus);
    await startServer({
      agentLoop: mockAgent,
      satelliteRegistry: PER_KEY_REGISTRY,
      satelliteApiKeys: [KEY_A, KEY_B],
    });

    const claimHeaders = (key: string, satelliteId: string, endpointId: string, claimType: string) => ({
      Authorization: `Bearer ${key}`,
      'X-PSFN-Satellite-Claim-Type': claimType,
      'X-PSFN-Satellite-ID': satelliteId,
      'X-PSFN-Satellite-Endpoint-ID': endpointId,
      'X-PSFN-Satellite-Session-ID': 'session-1',
    });
    const chatBody = {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'hello' }],
    };

    // Key A on its own endpoint → accepted with endpoint A's identity.
    const own = await request(port, 'POST', '/v1/chat/completions', chatBody,
      claimHeaders(KEY_A, 'sat-a', 'endpoint-a', 'claim-a'));
    expect(own.status).toBe(200);
    const call = (fromAny(mockAgent.handleMessage)).mock.calls[0][0];
    expect(call.authorId).toBe('user-a');
    expect(call.routing?.satellite?.auth?.principalId).toBe(PRINCIPAL_A);

    // Key A swapping headers to endpoint B → rejected.
    const swapped = await request(port, 'POST', '/v1/chat/completions', chatBody,
      claimHeaders(KEY_A, 'sat-b', 'endpoint-b', 'claim-b'));
    expect(swapped.status).toBe(403);
    expect(JSON.parse(swapped.body).error.type).toBe('satellite_principal_not_allowed');
    expect((fromAny(mockAgent.handleMessage)).mock.calls).toHaveLength(1);
  });

  it('confines satellite-scoped keys to satellite surfaces (H4)', async () => {
    await startServer({
      satelliteRegistry: PER_KEY_REGISTRY,
      satelliteApiKeys: [KEY_A],
    });

    const models = await request(port, 'GET', '/v1/models', undefined, {
      Authorization: `Bearer ${KEY_A}`,
    });
    expect(models.status).toBe(403);
    expect(JSON.parse(models.body).error.type).toBe('satellite_scoped_principal_not_allowed');

    const chatWithoutClaim = await request(port, 'POST', '/v1/chat/completions', {
      model: DEFAULT_COMPANION_ID,
      messages: [{ role: 'user', content: 'hello' }],
    }, {
      Authorization: `Bearer ${KEY_A}`,
    });
    expect(chatWithoutClaim.status).toBe(403);
    expect(JSON.parse(chatWithoutClaim.body).error.type).toBe('satellite_scoped_principal_requires_satellite_claim');

    // The shared operator key keeps full API access.
    const sharedModels = await request(port, 'GET', '/v1/models', undefined, {
      Authorization: 'Bearer test-secret-key-6714bd2fc093e8a5',
    });
    expect(sharedModels.status).toBe(200);
  });

  it('refuses to start with satellite keys colliding with the shared API key (H4, fail closed)', () => {
    expect(() => createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      apiKey: 'test-secret-key-6714bd2fc093e8a5-16ch',
      satelliteApiKeys: ['test-secret-key-6714bd2fc093e8a5-16ch'],
    })).toThrow('must not reuse API_KEY or ADMIN_TOKEN');
    // afterEach stop guard: give it something stoppable.
    server = createApiServer({
      port,
      agentLoop: createMockAgentLoop(eventBus),
      eventBus,
      sessionManager: createMockSessionManager(),
      allowInsecureWithoutAuth: true,
    });
  });

  it('stamps telemetry with the authenticated origin context (04-M1)', async () => {
    await startServer({ satelliteApiKeys: [KEY_A] });

    const ingested: any[] = [];
    eventBus.on('external.telemetry.ingested', ({ event }) => {
      ingested.push(event);
    });

    const res = await request(port, 'POST', '/v1/telemetry/ingest', {
      source: 'sat-a',
      eventType: 'external.telemetry.status',
      timestamp: new Date().toISOString(),
      nonce: `nonce-${Date.now()}`,
      payload: { satelliteId: 'sat-a', present: true },
    }, {
      Authorization: `Bearer ${KEY_A}`,
    });

    expect(res.status).toBe(202);
    expect(ingested).toHaveLength(1);
    expect(ingested[0].auth).toEqual({
      principalId: PRINCIPAL_A,
      principalMode: 'api_key',
      satelliteScoped: true,
    });
  });
});
