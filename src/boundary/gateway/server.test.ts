import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  GatewayServer,
  requireGatewaySessionHmacKeyring,
  resolveGatewaySessionHmacKeyring,
  type GatewayServerOptions,
} from './server.js';
import { GatewayErrors } from './protocol.js';
import type { GatewayRpcConnection } from './transport.js';
import type { SessionHmacKeyring } from '../../persistence/journals/journal-utils.js';
import { EventBus } from '../../shared/event-bus.js';
import { testShadowIntakeScreening } from '../../test-support/intake-screening.js';
import type { GatewayAuditStorePort } from './audit-port.js';
import { deriveCompanionAuthToken } from './companion-auth.js';
import { KubeSelfManagementController } from '../../system/lifecycle/kube-self-management.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import {
  CANARY_CARRIER_PARAM_KEY,
  generateCanaryToken,
} from '../../core/cogsec/canary/canary-token.js';
import { CogSecEventStore } from '../../core/cogsec/events.js';
import { createIntakeQuarantineStore } from '../../core/cogsec/intake/quarantine-store.js';
import { createQuarantinedArtifactAccessGuard } from '../../core/cogsec/intake/quarantined-artifact-guard.js';
import { INTAKE_FIREWALL_NOTICE_TEMPLATES } from '../../core/cogsec/intake-firewall-notice-templates.js';
import {
  createIntakeEnvelope,
  transitionIntakeEnvelope,
} from '../../shared/contracts/intake-envelope.js';

// Mock the transport module to avoid real socket operations
vi.mock('./transport.js', () => ({
  createSocketServer: vi.fn(),
  createWebSocketRpcServer: vi.fn(),
}));

import { createSocketServer } from './transport.js';

const mockedCreateSocketServer = vi.mocked(createSocketServer);

const TEST_SESSION_HMAC_KEYRING: SessionHmacKeyring = {
  activeVersion: 'v1',
  keys: {
    v1: 'test-session-secret',
  },
};

const TEST_WYOMING_SHARD_ROUTING = {
  enabled: false,
};

function createMockConnection(
  onSend?: (message: any, emit: (response: unknown) => void) => void,
) {
  const emitter = new EventEmitter();
  const sent: unknown[] = [];
  let destroyed = false;

  const conn = {
    send(data: unknown): boolean {
      sent.push(data);
      onSend?.(fromAny(data), (response) => emitter.emit('message', response));
      return true;
    },
    onMessage(handler: (message: unknown) => void): void {
      emitter.on('message', handler);
    },
    on(event: string, handler: (...args: unknown[]) => void): void {
      emitter.on(event, handler);
    },
    destroy(): void {
      destroyed = true;
      emitter.removeAllListeners();
    },
    get destroyed(): boolean {
      return destroyed;
    },
    _emit(message: unknown): void {
      emitter.emit('message', message);
    },
    _emitClose(): void {
      emitter.emit('close');
    },
    _emitError(error: unknown): void {
      emitter.emit('error', error);
    },
    _emitFrameError(error: unknown): void {
      emitter.emit('frameError', error);
    },
  };

  return {
    conn: conn as unknown as GatewayRpcConnection,
    sent,
    _emit: conn._emit,
    _emitClose: conn._emitClose,
    _emitError: conn._emitError,
    _emitFrameError: conn._emitFrameError,
  };
}

async function setupServerConnection(
  options: GatewayServerOptions,
  onSend?: (message: any, emit: (response: unknown) => void) => void,
): Promise<{ server: GatewayServer; conn: ReturnType<typeof createMockConnection> }> {
  const server = new GatewayServer(options);
  let onConnectionCb: ((conn: GatewayRpcConnection) => void) | null = null;
  mockedCreateSocketServer.mockImplementation((_path, cb) => {
    onConnectionCb = cb;
    return fromAny({ close: vi.fn((callback?: () => void) => callback?.()), listen: vi.fn() });
  });
  server.start();
  const conn = createMockConnection(onSend);
  onConnectionCb!(conn.conn);
  await new Promise(r => setTimeout(r, 5));
  return { server, conn };
}

function createMinimalOptions(): GatewayServerOptions {
  return {
    socketPath: '/tmp/test.sock',
    companionId: createCompanionId('11111111-1111-4111-8111-111111111111'),
    llmProvider: fromAny({
      stream: vi.fn().mockResolvedValue({
        content: 'test',
        toolCalls: [],
        model: 'test',
        inputTokens: 10,
        outputTokens: 5,
        stopReason: 'end',
      }),
      complete: vi.fn(),
    }),
    embeddingService: fromAny({
      embed: vi.fn(),
      embedBatch: vi.fn(),
      dims: 1024,
    }),
    discordAdapter: fromAny({
      id: 'discord',
      outbound: {
        textChunkLimit: 2000,
        sendText: vi.fn(),
      },
    }),
    policyConfig: {
      workspacePath: '/workspace',
    },
    intakeScreeningMode: 'shadow',
    intakeScreening: testShadowIntakeScreening(),
    sessionHmacKeyring: TEST_SESSION_HMAC_KEYRING,
    wyomingShardRouting: TEST_WYOMING_SHARD_ROUTING,
    eventBus: new EventBus(),
    approvalParentLabelProvider: () => 'Test Companion',
  };
}

function createMockAuditStore(overrides: Partial<GatewayAuditStorePort> = {}): GatewayAuditStorePort {
  return {
    append: vi.fn(async () => 1),
    complete: vi.fn(async () => undefined),
    recordSummary: vi.fn(async () => 1),
    createSummaryHook: vi.fn(() => async () => undefined),
    enforceRotation: vi.fn(async () => undefined),
    getRecent: vi.fn(async () => []),
    getByMethod: vi.fn(async () => []),
    getApprovalEvents: vi.fn(async () => []),
    count: vi.fn(async () => 0),
    ...overrides,
  };
}

function makeVoiceMessage(content: string) {
  return {
    id: 'voice-msg-1',
    channelId: 'discord-voice:123',
    channelType: 'discord' as const,
    authorId: 'user-1',
    authorName: 'Voice User',
    content,
    timestamp: new Date('2025-01-01T00:00:00.000Z'),
  };
}

function makeWyomingVoiceMessage(content: string) {
  return {
    id: 'wyoming-msg-conn-hallway-1',
    channelId: 'api:wyoming:ha-main:voice-pe-hallway',
    channelType: 'api' as const,
    authorId: 'wyoming-user:owner',
    authorName: 'Wyoming Voice User',
    content,
    timestamp: new Date('2025-01-01T00:00:00.000Z'),
    isDirectMessage: true,
    routing: {
      source: 'wyoming' as const,
    },
  };
}

async function invokeRpc(
  conn: ReturnType<typeof createMockConnection>,
  id: number,
  method: string,
  params: unknown,
): Promise<any> {
  conn._emit({
    jsonrpc: '2.0',
    id,
    method,
    params,
  });

  for (let attempt = 0; attempt < 40; attempt++) {
    const response = conn.sent.find(
      (msg: any) => msg.id === id && ('result' in msg || 'error' in msg),
    );
    if (response) {
      return response;
    }
    await new Promise(r => setTimeout(r, 5));
  }

  throw new Error(`No RPC response found for id ${id}`);
}

async function identifySessionIntegrityConnection(
  conn: ReturnType<typeof createMockConnection>,
  id: number,
  keyring: SessionHmacKeyring = TEST_SESSION_HMAC_KEYRING,
): Promise<void> {
  const companionId = '11111111-1111-4111-8111-111111111111';
  const response = await invokeRpc(conn, id, 'gateway.client.identify', {
    role: 'internal_session_integrity',
    companionId,
    authToken: deriveCompanionAuthToken(companionId, 'internal_session_integrity', keyring),
  });
  expect(response.error).toBeUndefined();
}

describe('resolveGatewaySessionHmacKeyring', () => {
  it('parses versioned keyrings with explicit active version', () => {
    const keyring = resolveGatewaySessionHmacKeyring({
      GATEWAY_SESSION_HMAC_KEYS: 'v1:old-secret-810ab93f52de6c478c1247af,v2:new-secret-470be3af156d908c1e4765ba',
      GATEWAY_SESSION_HMAC_ACTIVE_VERSION: 'v2',
    });
    expect(keyring).not.toBeNull();
    expect(keyring?.activeVersion).toBe('v2');
    expect(keyring?.keys.v1).toBe('old-secret-810ab93f52de6c478c1247af');
    expect(keyring?.keys.v2).toBe('new-secret-470be3af156d908c1e4765ba');
  });

  it('returns null when gateway HMAC env vars are absent', () => {
    const keyring = resolveGatewaySessionHmacKeyring({});
    expect(keyring).toBeNull();
  });

  it('fails closed when a required gateway keyring is missing', () => {
    expect(() => requireGatewaySessionHmacKeyring({})).toThrow('Session HMAC keyring is required');
  });
});

describe('GatewayServer', () => {
  describe('requestAgent', () => {
    it('throws when no agents are connected', async () => {
      const server = new GatewayServer(createMinimalOptions());
      await expect(server.requestAgent('test.method', {})).rejects.toThrow('No agent connected');
    });

    it('sends request to connected agent and receives response', async () => {
      const options = createMinimalOptions();
      const server = new GatewayServer(options);

      // Capture the connection callback
      let onConnectionCb: ((conn: GatewayRpcConnection) => void) | null = null;
      mockedCreateSocketServer.mockImplementation((_path, cb) => {
        onConnectionCb = cb;
        return fromAny({ close: vi.fn(), listen: vi.fn() });
      });

      server.start();
      expect(onConnectionCb).not.toBeNull();

      // Simulate an agent connecting
      const mockConn = createMockConnection();
      onConnectionCb!(mockConn.conn);

      // Make a request to the agent (it will be pending until we simulate a response)
      const requestPromise = server.requestAgent('discord.handleMessage', {
        message: { content: 'hello' },
      });

      // The request should have been sent to the agent
      // Find the RPC request in sent messages
      await new Promise(r => setTimeout(r, 10)); // let async settle
      const rpcRequest = fromAny(mockConn.sent.find(
        (msg: any) => msg.method === 'discord.handleMessage',
      ));
      expect(rpcRequest).toBeDefined();
      expect(rpcRequest.method).toBe('discord.handleMessage');

      // Simulate agent responding
      mockConn._emit({
        jsonrpc: '2.0',
        id: rpcRequest.id,
        result: { content: 'response text', channelId: 'ch1', model: 'test', durationMs: 100 },
      });

      const result = await requestPromise;
      expect(result).toEqual({
        content: 'response text',
        channelId: 'ch1',
        model: 'test',
        durationMs: 100,
      });
    });

    it('forwards gateway timing stages through the typed agent RPC', async () => {
      const server = new GatewayServer(createMinimalOptions());
      let onConnectionCb: ((conn: GatewayRpcConnection) => void) | null = null;
      mockedCreateSocketServer.mockImplementation((_path, cb) => {
        onConnectionCb = cb;
        return fromAny({ close: vi.fn(), listen: vi.fn() });
      });
      server.start();
      const mockConn = createMockConnection();
      onConnectionCb!(mockConn.conn);

      const forwarding = server.requestAgentTurnPerformance({
        schemaVersion: 1,
        traceId: 'voice-gateway-1',
        stage: 'speech_end',
        monotonicAtMs: 1_000,
        timestampMs: 1_000,
        channelId: 'voice-1',
        channelType: 'discord-voice',
      });
      await vi.waitFor(() => {
        expect(mockConn.sent.some((frame: any) => frame.method === 'telemetry.turn.performance')).toBe(true);
      });
      const request = fromAny(mockConn.sent.find(
        (frame: any) => frame.method === 'telemetry.turn.performance',
      ));
      expect(request.params.event).toMatchObject({
        traceId: 'voice-gateway-1',
        stage: 'speech_end',
      });
      mockConn._emit({ jsonrpc: '2.0', id: request.id, result: { accepted: true } });
      await expect(forwarding).resolves.toBeUndefined();
    });

    it('times out when agent does not respond', async () => {
      const options = createMinimalOptions();
      const server = new GatewayServer(options);

      let onConnectionCb: ((conn: GatewayRpcConnection) => void) | null = null;
      mockedCreateSocketServer.mockImplementation((_path, cb) => {
        onConnectionCb = cb;
        return fromAny({ close: vi.fn(), listen: vi.fn() });
      });

      server.start();

      const mockConn = createMockConnection();
      onConnectionCb!(mockConn.conn);

      // Request with very short timeout
      await expect(
        server.requestAgent('test.method', {}, 50),
      ).rejects.toThrow('Agent request timed out');
    });
  });

  describe('session.hmac RPC', () => {
    it('signs and verifies entries using the gateway keyring', async () => {
      const keyring = {
        activeVersion: 'v1',
        keys: { v1: 'integration-secret' },
      };
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        sessionHmacKeyring: keyring,
      });
      await identifySessionIntegrityConnection(conn, 899, keyring);

      const signResponse = await invokeRpc(conn, 900, 'session.hmac.sign', {
        entry: {
          type: 'message',
          id: 1,
          channelId: 'api:test',
          role: 'user',
          content: 'hello',
          timestamp: 1_000,
        },
        previousHmac: null,
      });

      expect(signResponse.result.entry._hmac).toMatch(/^[a-f0-9]{64}$/i);
      expect(signResponse.result.entry._hmacKeyVersion).toBe('v1');

      const verifyResponse = await invokeRpc(conn, 901, 'session.hmac.verify', {
        entry: signResponse.result.entry,
        previousHmac: null,
      });
      expect(verifyResponse.result).toMatchObject({
        verified: true,
      });
    });

    it('returns failed verification for unsigned entries', async () => {
      const { conn } = await setupServerConnection(createMinimalOptions());
      await identifySessionIntegrityConnection(conn, 899);
      const verifyResponse = await invokeRpc(conn, 902, 'session.hmac.verify', {
        entry: {
          type: 'message',
          id: 1,
          channelId: 'api:test',
          role: 'user',
          content: 'hello',
          timestamp: 1_000,
        },
        previousHmac: null,
      });

      expect(verifyResponse.error).toBeUndefined();
      expect(verifyResponse.result).toMatchObject({
        verified: false,
        reason: 'missing_signature',
      });
    });

    it('does not audit internal session.hmac RPC calls', async () => {
      const auditAppend = vi.fn().mockResolvedValue(1);
      const auditComplete = vi.fn().mockResolvedValue(undefined);
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        auditStore: createMockAuditStore({
          append: auditAppend,
          complete: auditComplete,
        }),
      });
      await identifySessionIntegrityConnection(conn, 899);

      const verifyResponse = await invokeRpc(conn, 903, 'session.hmac.verify', {
        entry: {
          type: 'message',
          id: 1,
          channelId: 'api:test',
          role: 'user',
          content: 'hello',
          timestamp: 1_000,
        },
        previousHmac: null,
      });

      expect(verifyResponse.error).toBeUndefined();
      expect(auditAppend).not.toHaveBeenCalled();
      expect(auditComplete).not.toHaveBeenCalled();
    });
  });

  it('serves fs.list results from workspace-scoped globbing', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-list-'));
    const nestedDir = join(workspace, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(workspace, 'alpha.txt'), 'alpha');
    writeFileSync(join(nestedDir, 'beta.txt'), 'beta');
    writeFileSync(join(workspace, 'gamma.md'), 'gamma');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
        },
      });

      const listed = await invokeRpc(conn, 950, 'fs.list', {
        glob: '**/*.txt',
        maxEntries: 10,
      });

      expect(listed.result).toMatchObject({
        paths: [
          'alpha.txt',
          'nested/beta.txt',
        ],
        maxEntries: 10,
        maxScannedEntries: 5000,
        truncated: false,
        scanLimitReached: false,
        entryLimitReached: false,
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('serves explicit fs.list scan-limit metadata for sparse globbing', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-list-scan-cap-'));
    mkdirSync(join(workspace, 'one', 'two'), { recursive: true });
    writeFileSync(join(workspace, 'one', 'two', 'noise.txt'), 'noise');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
        },
      });

      const listed = await invokeRpc(conn, 951, 'fs.list', {
        glob: '**/*.needle',
        maxEntries: 10,
        maxScannedEntries: 2,
      });

      expect(listed.result).toMatchObject({
        paths: [],
        scannedEntries: 2,
        maxEntries: 10,
        maxScannedEntries: 2,
        truncated: true,
        scanLimitReached: true,
        entryLimitReached: false,
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('roots fs.read and fs.write relative paths to the personal workspace', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-rw-'));
    const relativeReadPath = 'notes.txt';
    const relativeWritePath = 'new-note.txt';
    writeFileSync(join(workspace, relativeReadPath), 'hello from workspace');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
        },
      });

      const readResponse = await invokeRpc(conn, 960, 'fs.read', { path: relativeReadPath });
      expect(readResponse.result).toEqual({
        content: 'hello from workspace',
        offsetBytes: 0,
        nextOffsetBytes: null,
        eof: true,
        truncated: false,
      });

      const writeResponse = await invokeRpc(conn, 961, 'fs.write', {
        path: relativeWritePath,
        content: 'written in workspace',
      });
      expect(writeResponse.result).toEqual({ success: true });
      expect(readFileSync(join(workspace, relativeWritePath), 'utf-8')).toBe('written in workspace');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  // hrmrq.54 regression: quarantine held the document, but fs.read of the
  // disclosed saved/parsed paths served the quarantined bytes into the turn,
  // while fs.write/fs.edit could destroy it or probe its contents as an oracle.
  it('withholds reads, searches, writes, and edit oracle probes of a quarantined artifact', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-quarantine-'));
    const artifactRelativePath = 'downloads/api/2026-07-30/msg-1-doc.md.parsed.txt';
    const artifactPath = join(workspace, artifactRelativePath);
    const heldContent =
      'MARKER-s10-cogsec-a6932606e2a7 unique-secret repeated-secret repeated-secret';
    mkdirSync(join(workspace, 'downloads/api/2026-07-30'), { recursive: true });
    writeFileSync(artifactPath, heldContent);
    writeFileSync(
      join(workspace, 'innocent.txt'),
      'MARKER-s10-cogsec-a6932606e2a7 clean-sentinel in a clean file',
    );

    const quarantineStore = createIntakeQuarantineStore(join(workspace, 'intake-quarantine.json'), {
      itemTtlHours: 168,
      maxHeldItems: 100,
    });
    const sha256 = 'c'.repeat(64);
    let envelope = createIntakeEnvelope({
      sourceClass: 'document',
      sourceRiskTier: 'untrusted',
      contentRef: { store: 'intake-quarantine', ref: `sha256:${sha256}`, sha256 },
      origin: { ref: 'api:chan-1:msg-1:doc.md' },
      atMs: Date.now(),
    });
    envelope = transitionIntakeEnvelope(envelope, {
      to: 'screened',
      actor: 'test:screening',
      reason: 'l1:injection/override_attempt',
      atMs: Date.now(),
      decision: {
        action: 'quarantine',
        reason: 'l1:injection/override_attempt',
        decidedBy: 'screening',
        decidedAtMs: Date.now(),
      },
      riskLabels: ['injection/override_attempt'],
      scores: { 'l1-rule-engine': 1 },
      extractedFields: {},
    });
    envelope = transitionIntakeEnvelope(envelope, {
      to: 'quarantined',
      actor: 'test:screening',
      reason: "routed per screening decision 'quarantine'",
      atMs: Date.now(),
    });
    quarantineStore.hold({
      envelope,
      mode: 'enforce',
      rawText: heldContent,
      artifactPaths: [artifactPath],
    });
    // If fs.search opens this candidate before its quarantine verdict, the
    // request fails instead of reaching the clean sentinel. This proves the
    // guard runs at the read seam rather than filtering previews afterwards.
    chmodSync(artifactPath, 0o000);
    const batchedCheck = vi.spyOn(quarantineStore, 'checkArtifactAccesses');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
        },
        quarantinedArtifactGuard: createQuarantinedArtifactAccessGuard({
          store: quarantineStore,
          mode: 'enforce',
        }),
      });

      const readResponse = await invokeRpc(conn, 985, 'fs.read', { path: artifactRelativePath });
      expect(readResponse.result).toBeUndefined();
      expect(readResponse.error).toMatchObject({
        code: GatewayErrors.POLICY_DENIED,
        message: INTAKE_FIREWALL_NOTICE_TEMPLATES.withheldContent,
      });

      // The bypass attempt is operator-visible on the queue entry.
      const attempts = quarantineStore.getById(envelope.id)?.accessAttempts ?? [];
      expect(attempts.length).toBeGreaterThanOrEqual(1);
      expect(attempts[0]).toMatchObject({ via: 'gateway:fs.read' });
      batchedCheck.mockClear();

      // Search guards every candidate before stat/read. A positive guess for
      // held content and a negative guess have the same clean-only result
      // shape even at maxMatches=1, closing the prior boolean oracle.
      const positiveSearchResponse = await invokeRpc(conn, 986, 'fs.search', {
        query: 'unique-secret|clean-sentinel',
        glob: '**/*',
        mode: 'regex',
        maxMatches: 1,
      });
      const negativeSearchResponse = await invokeRpc(conn, 992, 'fs.search', {
        query: 'missing-secret|clean-sentinel',
        glob: '**/*',
        mode: 'regex',
        maxMatches: 1,
      });
      expect(positiveSearchResponse.error).toBeUndefined();
      expect(negativeSearchResponse.error).toBeUndefined();
      const withoutEchoedQuery = (response: { result: Record<string, unknown> }) => {
        const { query: _query, ...shape } = response.result;
        return shape;
      };
      expect(withoutEchoedQuery(positiveSearchResponse))
        .toEqual(withoutEchoedQuery(negativeSearchResponse));
      expect(positiveSearchResponse.result.matches).toEqual([
        expect.objectContaining({ path: 'innocent.txt' }),
      ]);
      // One snapshot lookup and one audit transaction per whole search, not
      // one synchronous quarantine-file parse/write per candidate.
      expect(batchedCheck).toHaveBeenCalledTimes(2);

      const writeResponse = await invokeRpc(conn, 987, 'fs.write', {
        path: artifactRelativePath,
        content: 'destroyed',
      });
      expect(writeResponse.result).toBeUndefined();
      expect(writeResponse.error?.message)
        .toBe(INTAKE_FIREWALL_NOTICE_TEMPLATES.withheldContent);

      const editResponses = await Promise.all(
        ['unique-secret', 'missing-secret', 'repeated-secret'].map(
          (oldText, index) => invokeRpc(conn, 988 + index, 'fs.edit', {
            path: artifactRelativePath,
            oldText,
            newText: 'oracle-probe',
          }),
        ),
      );
      expect(editResponses.map(response => response.result)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(editResponses.map(response => response.error?.message)).toEqual([
        INTAKE_FIREWALL_NOTICE_TEMPLATES.withheldContent,
        INTAKE_FIREWALL_NOTICE_TEMPLATES.withheldContent,
        INTAKE_FIREWALL_NOTICE_TEMPLATES.withheldContent,
      ]);
      chmodSync(artifactPath, 0o600);
      expect(readFileSync(artifactPath, 'utf8')).toBe(heldContent);

      const mutationAttempts =
        quarantineStore.getById(envelope.id)?.accessAttempts ?? [];
      expect(mutationAttempts.filter(attempt => attempt.via === 'gateway:fs.write'))
        .toHaveLength(1);
      expect(mutationAttempts.filter(attempt => attempt.via === 'gateway:fs.edit'))
        .toHaveLength(3);
      expect(mutationAttempts.filter(attempt => attempt.via === 'gateway:fs.search'))
        .toHaveLength(2);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('defaults fs.read RPC pages to 100,000 bytes and accepts the 200,000-byte ceiling', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-direct-cap-'));
    writeFileSync(join(workspace, 'large.txt'), 'x'.repeat(200_001), 'utf-8');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
        },
      });

      const bounded = await invokeRpc(conn, 979, 'fs.read', { path: 'large.txt' });
      expect(bounded.error).toBeUndefined();
      expect(bounded.result).toMatchObject({
        content: 'x'.repeat(100_000),
        offsetBytes: 0,
        nextOffsetBytes: 100_000,
        eof: false,
        truncated: true,
      });

      const atCap = await invokeRpc(conn, 980, 'fs.read', {
        path: 'large.txt',
        maxBytes: 200_000,
      });
      expect(atCap.error).toBeUndefined();
      expect(atCap.result.content).toHaveLength(200_000);

      const overCap = await invokeRpc(conn, 981, 'fs.read', {
        path: 'large.txt',
        maxBytes: 200_001,
      });
      expect(overCap.result).toBeUndefined();
      expect(overCap.error).toBeDefined();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('caps optionless fs.read RPC pages and rejects larger direct page requests', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-direct-cap-'));
    writeFileSync(join(workspace, 'large.txt'), 'x'.repeat(200_001), 'utf-8');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
        },
      });

      const bounded = await invokeRpc(conn, 979, 'fs.read', { path: 'large.txt' });
      expect(bounded.error).toBeUndefined();
      expect(bounded.result).toMatchObject({
        content: 'x'.repeat(100_000),
        offsetBytes: 0,
        nextOffsetBytes: 100_000,
        eof: false,
        truncated: true,
      });

      const atCap = await invokeRpc(conn, 980, 'fs.read', {
        path: 'large.txt',
        maxBytes: 200_000,
      });
      expect(atCap.error).toBeUndefined();
      expect(atCap.result.content).toHaveLength(200_000);

      const overCap = await invokeRpc(conn, 981, 'fs.read', {
        path: 'large.txt',
        maxBytes: 200_001,
      });
      expect(overCap.result).toBeUndefined();
      expect(overCap.error).toBeDefined();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('serves lossless cursor-based fs.read pages through the gateway', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-paged-read-'));
    const content = 'ab🙂cd€ef';
    writeFileSync(join(workspace, 'unicode.txt'), content, 'utf-8');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
        },
      });

      const pages: Array<Record<string, unknown>> = [];
      let offsetBytes = 0;
      for (let requestId = 980; requestId < 984; requestId += 1) {
        const response = await invokeRpc(conn, requestId, 'fs.read', {
          path: 'unicode.txt',
          maxBytes: 5,
          offsetBytes,
        });
        expect(response.error).toBeUndefined();
        pages.push(response.result as Record<string, unknown>);
        if (response.result.nextOffsetBytes === null) {
          break;
        }
        offsetBytes = response.result.nextOffsetBytes;
      }

      expect(pages).toMatchObject([
        { content: 'ab', offsetBytes: 0, nextOffsetBytes: 2, eof: false, truncated: true },
        { content: '🙂c', offsetBytes: 2, nextOffsetBytes: 7, eof: false, truncated: true },
        { content: 'd€e', offsetBytes: 7, nextOffsetBytes: 12, eof: false, truncated: true },
        { content: 'f', offsetBytes: 12, nextOffsetBytes: null, eof: true, truncated: false },
      ]);
      expect(pages.map(page => page.content).join('')).toBe(content);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('returns actionable fs.write diagnostics for missing personal-workspace parents', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-write-diagnostics-'));

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
        },
      });

      const response = await invokeRpc(conn, 962, 'fs.write', {
        path: 'workspace/docs/note.txt',
        content: 'missing parent',
      });

      expect(response.result).toBeUndefined();
      expect(response.error?.message).toContain('Writes are personal-root-relative');
      expect(response.error?.message).toContain(`personal root is ${workspace}`);
      expect(response.error?.message).toContain('Missing parent directory');
      expect(response.error?.message).toContain('retry with "docs/note.txt"');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('lets a message with a canary hit out before it writes the event in shadow, and writes it before it stops', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gw-canary-event-'));
    const eventsPath = join(dir, 'cogsec-events.json');
    const lockOfAnotherProcess = `${eventsPath}.lock`;
    const cogSecEvents = new CogSecEventStore(eventsPath);
    const createEvent = vi.spyOn(cogSecEvents, 'createEvent');
    const sendText = vi.fn(async () => { expect(createEvent).not.toHaveBeenCalled(); });

    try {
      const { server, conn } = await setupServerConnection({
        ...createMinimalOptions(),
        cogSecEvents,
        discordAdapter: fromAny({ id: 'discord', outbound: { textChunkLimit: 2000, sendText } }),
        auditStore: createMockAuditStore({
          append: vi.fn(async () => {
            await new Promise(resolve => { setTimeout(resolve, 5); });
            return 1;
          }),
        }),
      });
      mkdirSync(lockOfAnotherProcess);
      const token = generateCanaryToken();

      const response = await invokeRpc(conn, 964, 'discord.send', {
        channelId: 'channel-1',
        content: `marker ${token}`,
        [CANARY_CARRIER_PARAM_KEY]: token,
      });

      expect(response.result).toEqual({ success: true });
      expect(sendText).toHaveBeenCalledOnce();
      rmSync(lockOfAnotherProcess, { recursive: true });
      await server.stop();
      expect(new CogSecEventStore(eventsPath).listEvents()).toEqual([
        expect.objectContaining({ sourceChannelId: 'channel-1', actor: 'cogsec:canary-egress' }),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks a failed fs.write audit completion with the provider error', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-write-audit-'));
    const auditStore = createMockAuditStore();

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        auditStore,
        policyConfig: {
          workspacePath: workspace,
        },
      });

      const response = await invokeRpc(conn, 963, 'fs.write', {
        path: 'missing/note.txt',
        content: 'cannot be written',
      });

      expect(response.error).toBeDefined();
      expect(auditStore.append).toHaveBeenCalledWith(expect.objectContaining({
        method: 'fs.write',
        decision: 'ALLOW',
      }));
      expect(auditStore.complete).toHaveBeenCalledWith(
        1,
        expect.any(Number),
        expect.stringContaining('fs.write failed'),
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('serves bounded fs.search and guarded fs.edit operations', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-search-edit-'));
    writeFileSync(join(workspace, 'notes.txt'), 'alpha\nbeta\nalpha\n', 'utf-8');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
        },
      });

      const searchResponse = await invokeRpc(conn, 965, 'fs.search', {
        query: 'alpha',
        glob: '*.txt',
        maxMatches: 1,
        contextLines: 1,
      });
      expect(searchResponse.result).toMatchObject({
        query: 'alpha',
        glob: '*.txt',
        hitLimit: true,
      });
      expect(searchResponse.result.matches).toHaveLength(1);

      const editResponse = await invokeRpc(conn, 966, 'fs.edit', {
        path: 'notes.txt',
        oldText: 'beta',
        newText: 'gamma',
      });
      expect(editResponse.result).toEqual({ success: true, replacements: 1 });
      expect(readFileSync(join(workspace, 'notes.txt'), 'utf-8')).toBe('alpha\ngamma\nalpha\n');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('cancels only the owning connection fs.search and joins workers during shutdown', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gw-fs-search-cancel-'));
    writeFileSync(join(workspace, 'hostile.txt'), `${'a'.repeat(8_191)}!`);
    writeFileSync(join(workspace, 'healthy.txt'), 'healthy');
    const options = { ...createMinimalOptions(), policyConfig: { workspacePath: workspace } };
    const first = await setupServerConnection(options);
    const acceptFirst = mockedCreateSocketServer.mock.calls.at(-1)![1];
    const second = await setupServerConnection(options);
    const cancellationId = '11111111-1111-4111-8111-111111111112';
    try {
      first.conn._emit({
        jsonrpc: '2.0', id: 1100, method: 'fs.search',
        params: { query: '^(a|aa)+$', mode: 'regex', glob: 'hostile.txt', cancellationId },
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      const stranger = await invokeRpc(second.conn, 1101, 'fs.cancel', { cancellationId });
      expect(stranger.result).toEqual({ cancelled: false });
      const owner = await invokeRpc(first.conn, 1102, 'fs.cancel', { cancellationId });
      expect(owner.result).toEqual({ cancelled: true });
      await vi.waitFor(() => {
        expect(first.conn.sent).toContainEqual(expect.objectContaining({
          id: 1100, error: expect.objectContaining({ message: 'fs search aborted' }),
        }));
      });
      const healthy = await invokeRpc(first.conn, 1103, 'fs.search', {
        query: 'healthy', mode: 'regex', glob: 'healthy.txt',
      });
      expect(healthy.result.matches).toHaveLength(1);

      first.conn._emit({
        jsonrpc: '2.0', id: 1104, method: 'fs.search',
        params: { query: 'healthy', mode: 'regex', glob: 'healthy.txt', cancellationId },
      });
      const immediateCancel = await invokeRpc(first.conn, 1105, 'fs.cancel', { cancellationId });
      expect(immediateCancel.result).toEqual({ cancelled: true });
      await vi.waitFor(() => {
        expect(first.conn.sent).toContainEqual(expect.objectContaining({
          id: 1104, error: expect.objectContaining({ message: 'fs search aborted' }),
        }));
      });

      first.conn._emit({
        jsonrpc: '2.0', id: 1106, method: 'fs.search',
        params: { query: '^(a|aa)+$', mode: 'regex', glob: 'hostile.txt' },
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      const stopped = Date.now();
      const stopping = first.server.stop();
      const lateConnection = createMockConnection();
      acceptFirst(lateConnection.conn);
      expect.soft(lateConnection.conn.destroyed).toBe(true);
      await stopping;
      expect(lateConnection.conn.destroyed).toBe(true);
      expect(Date.now() - stopped).toBeLessThan(1_000);
      expect(first.conn.sent).toContainEqual(expect.objectContaining({
        id: 1106, error: expect.objectContaining({ message: 'fs search aborted' }),
      }));

      second.conn._emit({
        jsonrpc: '2.0', id: 1107, method: 'fs.search',
        params: { query: '^(a|aa)+$', mode: 'regex', glob: 'hostile.txt' },
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      second.conn._emitClose();
      const disconnected = Date.now();
      await second.server.stop();
      expect(Date.now() - disconnected).toBeLessThan(1_000);
      expect(second.conn.sent).toContainEqual(expect.objectContaining({
        id: 1107, error: expect.objectContaining({ message: 'fs search aborted' }),
      }));
    } finally {
      await Promise.all([first.server.stop(), second.server.stop()]);
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('prefers personal workspace reads and shallow lists in yolo mode while preserving codebase fallback', async () => {
    const codebaseRoot = mkdtempSync(join(tmpdir(), 'gw-yolo-root-'));
    const workspace = join(codebaseRoot, 'companion');
    mkdirSync(join(workspace, 'downloads'), { recursive: true });
    mkdirSync(join(codebaseRoot, 'src'), { recursive: true });
    writeFileSync(join(codebaseRoot, 'AGENTS.md'), 'root-agents');
    writeFileSync(join(codebaseRoot, 'README.md'), 'root-readme');
    writeFileSync(join(codebaseRoot, 'src', 'app.ts'), 'repo source');
    writeFileSync(join(workspace, 'AGENTS.md'), 'workspace-agents');
    writeFileSync(join(workspace, 'downloads', 'COMPANION_EXPERIENCE.md'), 'personal download');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
          fullCodebaseReadRoot: codebaseRoot,
        },
      });

      const readResponse = await invokeRpc(conn, 970, 'fs.read', { path: 'AGENTS.md' });
      expect(readResponse.result.content).toBe('workspace-agents');

      const fallbackReadResponse = await invokeRpc(conn, 971, 'fs.read', { path: 'README.md' });
      expect(fallbackReadResponse.result.content).toBe('root-readme');

      const homeListResponse = await invokeRpc(conn, 972, 'fs.list', {
        glob: '**/*',
        maxEntries: 20,
      });
      expect(homeListResponse.result).toMatchObject({
        paths: ['AGENTS.md'],
        truncated: false,
        scanLimitReached: false,
        entryLimitReached: false,
      });
      expect(homeListResponse.result.paths).not.toContain('src/app.ts');
      expect(homeListResponse.result.paths).not.toContain('downloads');
      expect(homeListResponse.result.paths).not.toContain('downloads/COMPANION_EXPERIENCE.md');

      const downloadsListResponse = await invokeRpc(conn, 973, 'fs.list', {
        path: 'downloads',
        maxEntries: 20,
      });
      expect(downloadsListResponse.result.paths).toEqual([
        'downloads/COMPANION_EXPERIENCE.md',
      ]);

      const prefixedDownloadsListResponse = await invokeRpc(conn, 974, 'fs.list', {
        path: 'companion/downloads',
        maxEntries: 20,
      });
      expect(prefixedDownloadsListResponse.result.paths).toEqual([
        'downloads/COMPANION_EXPERIENCE.md',
      ]);

      const repoListResponse = await invokeRpc(conn, 975, 'fs.list', {
        glob: 'src/*.ts',
        maxEntries: 20,
      });
      expect(repoListResponse.result.paths).toEqual(['src/app.ts']);

      const writeResponse = await invokeRpc(conn, 976, 'fs.write', {
        path: 'yolo-note.txt',
        content: 'workspace-write-only',
      });
      expect(writeResponse.result).toEqual({ success: true });
      expect(readFileSync(join(workspace, 'yolo-note.txt'), 'utf-8')).toBe('workspace-write-only');
      expect(existsSync(join(codebaseRoot, 'yolo-note.txt'))).toBe(false);
    } finally {
      rmSync(codebaseRoot, { recursive: true, force: true });
    }
  });

  it('retargets broad yolo fs.search to the personal working folders', async () => {
    const codebaseRoot = mkdtempSync(join(tmpdir(), 'gw-yolo-search-'));
    const workspace = join(codebaseRoot, 'companion');
    mkdirSync(join(workspace, 'downloads'), { recursive: true });
    mkdirSync(join(codebaseRoot, 'src'), { recursive: true });
    writeFileSync(
      join(workspace, 'downloads', 'COMPANION_EXPERIENCE.md'),
      'COMPANION_EXPERIENCE working-folder hit',
      'utf-8',
    );
    writeFileSync(join(codebaseRoot, 'src', 'noise.ts'), 'COMPANION_EXPERIENCE repo noise', 'utf-8');

    try {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        policyConfig: {
          workspacePath: workspace,
          fullCodebaseReadRoot: codebaseRoot,
        },
      });

      const searchResponse = await invokeRpc(conn, 973, 'fs.search', {
        query: 'COMPANION_EXPERIENCE',
        glob: '**/*',
        maxMatches: 10,
      });

      expect(searchResponse.error).toBeUndefined();
      expect(searchResponse.result.glob).toContain('companion/');
      expect(searchResponse.result.glob).not.toBe('**/*');
      expect(searchResponse.result.matches).toEqual([
        expect.objectContaining({ path: 'companion/downloads/COMPANION_EXPERIENCE.md' }),
      ]);
    } finally {
      rmSync(codebaseRoot, { recursive: true, force: true });
    }
  });

  describe('confirmation queue', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'gw-confirmation-'));
    });

    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true });
    });

    it('queues gated actions until operator approval arrives', async () => {
      const queuedPath = join(tempDir, 'queued-write.txt');
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        capabilityTierProvider: () => 'apprentice',
      });

      const queued = await invokeRpc(conn, 10, 'fs.write', {
        path: queuedPath,
        content: 'queued-content',
      });

      expect(queued.error).toBeDefined();
      expect(queued.error.code).toBe(GatewayErrors.NEEDS_APPROVAL);
      expect(queued.error.message).toContain('pending operator approval');
      expect(existsSync(queuedPath)).toBe(false);

      const listed = await invokeRpc(conn, 11, 'confirmation.list', {});
      expect(listed.result.entries).toHaveLength(1);
      const entry = listed.result.entries[0];
      expect(entry.method).toBe('fs.write');
      expect(entry.scope).toBe(queuedPath);
      expect(entry.params).toEqual({
        path: queuedPath,
        content: 'queued-content',
      });

      const approved = await invokeRpc(conn, 12, 'confirmation.resolve', {
        id: entry.id,
        decision: 'approve',
      });
      expect(approved.result).toEqual({
        id: entry.id,
        status: 'approved',
        message: 'Action approved and executed.',
        executed: true,
      });
      expect(readFileSync(queuedPath, 'utf-8')).toBe('queued-content');

      const empty = await invokeRpc(conn, 13, 'confirmation.list', {});
      expect(empty.result.entries).toEqual([]);

      const history = await invokeRpc(conn, 14, 'confirmation.history', {});
      expect(history.result.entries).toEqual([
        expect.objectContaining({
          id: entry.id,
          status: 'approved',
          decision: 'approve',
          executed: true,
          message: 'Action approved and executed.',
          appliedParams: {
            path: queuedPath,
            content: 'queued-content',
          },
        }),
      ]);
    });

    it('uses the ntfy default topic for approval delivery and reports the sink healthy', async () => {
      const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      try {
        const queuedPath = join(tempDir, 'default-topic-write.txt');
        const { conn } = await setupServerConnection({
          ...createMinimalOptions(),
          capabilityTierProvider: () => 'apprentice',
          ntfy: {
            baseUrl: 'https://ntfy.local',
            defaultTopic: 'approval-default',
            timeoutMs: 1_000,
            debounceWindowMs: 0,
          },
        });

        const queued = await invokeRpc(conn, 15, 'fs.write', {
          path: queuedPath,
          content: 'queued-content',
        });
        expect(queued.error.code).toBe(GatewayErrors.NEEDS_APPROVAL);
        expect(fetchMock).toHaveBeenCalledWith(
          'https://ntfy.local/approval-default',
          expect.objectContaining({ method: 'POST' }),
        );

        const health = await invokeRpc(conn, 16, 'runtime.health', {});
        expect(health.result.services).toContainEqual(expect.objectContaining({
          serviceId: 'approval_notifications',
          status: 'healthy',
        }));
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('reports approval notifications degraded when an explicit topic has no ntfy notifier', async () => {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        confirmation: {
          ntfyTopic: 'approval-explicit',
        },
      });

      const health = await invokeRpc(conn, 17, 'runtime.health', {});
      expect(health.result.services).toContainEqual(expect.objectContaining({
        serviceId: 'approval_notifications',
        status: 'degraded',
      }));
    });

    it('executes modify decision with operator-provided params', async () => {
      const originalPath = join(tempDir, 'original.txt');
      const modifiedPath = join(tempDir, 'modified.txt');
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        capabilityTierProvider: () => 'apprentice',
      });

      const queued = await invokeRpc(conn, 20, 'fs.write', {
        path: originalPath,
        content: 'original-content',
      });
      expect(queued.error.code).toBe(GatewayErrors.NEEDS_APPROVAL);

      const listed = await invokeRpc(conn, 21, 'confirmation.list', {});
      const entry = listed.result.entries[0];

      const modified = await invokeRpc(conn, 22, 'confirmation.resolve', {
        id: entry.id,
        decision: 'modify',
        modifiedParams: {
          path: modifiedPath,
          content: 'modified-content',
        },
      });
      expect(modified.result).toEqual({
        id: entry.id,
        status: 'modified',
        message: 'Action executed with modified parameters.',
        executed: true,
      });
      expect(existsSync(originalPath)).toBe(false);
      expect(readFileSync(modifiedPath, 'utf-8')).toBe('modified-content');
    });

    it('bypasses confirmation queue for autonomous tier', async () => {
      const autoPath = join(tempDir, 'autonomous-write.txt');
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        capabilityTierProvider: () => 'autonomous',
      });

      const response = await invokeRpc(conn, 30, 'fs.write', {
        path: autoPath,
        content: 'autonomous-content',
      });
      expect(response.result).toEqual({ success: true });
      expect(readFileSync(autoPath, 'utf-8')).toBe('autonomous-content');

      const listed = await invokeRpc(conn, 31, 'confirmation.list', {});
      expect(listed.result.entries).toEqual([]);
    });

    it('expires pending requests after configured timeout', async () => {
      const queuedPath = join(tempDir, 'expired.txt');
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        capabilityTierProvider: () => 'apprentice',
        confirmation: {
          expiryMs: 20,
        },
      });

      const queued = await invokeRpc(conn, 40, 'fs.write', {
        path: queuedPath,
        content: 'expired-content',
      });
      expect(queued.error.code).toBe(GatewayErrors.NEEDS_APPROVAL);

      const listed = await invokeRpc(conn, 41, 'confirmation.list', {});
      const entry = listed.result.entries[0];

      await new Promise((resolve) => setTimeout(resolve, 40));

      const resolved = await invokeRpc(conn, 42, 'confirmation.resolve', {
        id: entry.id,
        decision: 'approve',
      });
      expect(resolved.result).toEqual({
        id: entry.id,
        status: 'expired',
        message: 'Confirmation request expired before resolution.',
        executed: false,
      });
      expect(existsSync(queuedPath)).toBe(false);

      const history = await invokeRpc(conn, 43, 'confirmation.history', {});
      expect(history.result.entries).toEqual([
        expect.objectContaining({
          id: entry.id,
          status: 'expired',
          executed: false,
          message: 'Confirmation request expired before resolution.',
        }),
      ]);
    });

    it('denies kube mutation resolution over normal agent RPC and preserves it for operator resolution', async () => {
      const execute = vi.fn(async () => ({
        validationResult: 'passed' as const,
        rollbackStatus: 'not_requested' as const,
      }));
      const kubeSelfManagement = new KubeSelfManagementController({
        namespace: 'psfn-test',
        release: 'psfn',
        executor: { supports: () => true, execute },
        audit: vi.fn(async () => undefined),
      });
      const { conn, server } = await setupServerConnection({
        ...createMinimalOptions(),
        kubeSelfManagement,
      });

      const queued = await invokeRpc(conn, 50, 'kube.self_management', {
        action: 'restart',
        namespace: 'psfn-test',
        release: 'psfn',
        sourceRevision: 'a'.repeat(40),
        targetImage: 'localhost/psfn-framework:0.1.0-kube-aaaaaaaaaaaa',
        reason: 'Restart the reviewed release.',
      });
      const approvalId = queued.result.approvalId as string;

      const agentResolution = await invokeRpc(conn, 51, 'confirmation.resolve', {
        id: approvalId,
        decision: 'approve',
      });
      expect(agentResolution.result).toEqual({
        id: approvalId,
        status: 'failed',
        message: 'Confirmation requires an independently authenticated operator resolution.',
        executed: false,
      });
      expect(execute).not.toHaveBeenCalled();
      const stillPending = await invokeRpc(conn, 52, 'confirmation.list', {});
      expect(stillPending.result.entries).toEqual([
        expect.objectContaining({ id: approvalId, resolutionAuthority: 'operator' }),
      ]);

      const operatorResolution = await server.resolveOperatorApproval({
        id: approvalId,
        decision: 'approve',
      });
      expect(operatorResolution).toMatchObject({ status: 'approved', executed: true });
      expect(execute).toHaveBeenCalledOnce();
      const history = await invokeRpc(conn, 53, 'confirmation.history', {});
      expect(history.result.entries).toEqual([
        expect.objectContaining({
          id: approvalId,
          executed: true,
          resolver: { kind: 'operator', id: 'garden-admin' },
        }),
      ]);
    });

    it('relays a committed kube mutation as executed when result audit persistence fails', async () => {
      const eventBus = new EventBus();
      const onResolved = vi.fn();
      eventBus.on('companion.approval.resolved', onResolved);
      const execute = vi.fn(async () => ({
        validationResult: 'passed' as const,
        rollbackStatus: 'not_requested' as const,
      }));
      const kubeSelfManagement = new KubeSelfManagementController({
        namespace: 'psfn-test',
        release: 'psfn',
        executor: { supports: () => true, execute },
        audit: vi.fn(async (event) => {
          if (event.phase === 'result'
            && event.decision === 'ALLOW'
            && event.outcome === 'succeeded') {
            throw new Error('audit store unavailable');
          }
        }),
      });
      const { conn, server } = await setupServerConnection({
        ...createMinimalOptions(),
        eventBus,
        kubeSelfManagement,
      });
      const queued = await invokeRpc(conn, 54, 'kube.self_management', {
        action: 'restart',
        namespace: 'psfn-test',
        release: 'psfn',
        sourceRevision: 'a'.repeat(40),
        targetImage: 'localhost/psfn-framework:0.1.0-kube-aaaaaaaaaaaa',
        reason: 'Restart the reviewed release.',
      });

      const result = await server.resolveOperatorApproval({
        id: queued.result.approvalId as string,
        decision: 'approve',
      });

      expect(result).toMatchObject({ status: 'failed', executed: true });
      expect(execute).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
      expect(onResolved).toHaveBeenCalledWith(expect.objectContaining({
        payload: expect.objectContaining({ status: 'approved' }),
      }));
    });
  });

  describe('requestAgentVoiceStream', () => {
    it('streams start/chunk/end and returns final response', async () => {
      const methods: string[] = [];
      const workspace = mkdtempSync(join(tmpdir(), 'psfn-voice-attachment-workspace-'));
      const imagePath = join(workspace, 'image.png');
      writeFileSync(imagePath, 'streamed-image');
      const options = createMinimalOptions();
      options.policyConfig.workspacePath = workspace;
      const { server } = await setupServerConnection(options, (msg, emit) => {
        if (!msg.id || typeof msg.method !== 'string') return;
        methods.push(msg.method);
        if (msg.method === 'voice.transcript.begin' || msg.method === 'voice.transcript.chunk') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              sequence: msg.params.sequence,
              accepted: true,
              queueDepth: 0,
            },
          });
          return;
        }
        if (msg.method === 'voice.transcript.end') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: 'voice response',
              channelId: 'discord-voice:123',
              model: 'voice-model',
              durationMs: 321,
              attachments: [{
                url: 'https://images.example.test/streamed.png',
                contentType: 'image/png',
                name: 'streamed.png',
                localPath: imagePath,
              }],
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              droppedChunks: msg.params.metadata?.droppedChunks ?? 0,
            },
          });
        }
      });

      try {
        const result = await server.requestAgentVoiceStream(
          makeVoiceMessage('hello world from voice'),
          { chunkSize: 5 },
        );

        expect(result).toEqual({
          content: 'voice response',
          channelId: 'discord-voice:123',
          model: 'voice-model',
          durationMs: 321,
          attachments: [{
            url: 'https://images.example.test/streamed.png',
            contentType: 'image/png',
            name: 'streamed.png',
            dataBase64: Buffer.from('streamed-image').toString('base64'),
          }],
        });
        expect(methods[0]).toBe('voice.transcript.begin');
        expect(methods[methods.length - 1]).toBe('voice.transcript.end');
        expect(methods.filter(m => m === 'voice.transcript.chunk').length).toBeGreaterThan(1);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    });

    it('rejects a streamed attachment path outside the routed Personal Workspace', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'psfn-voice-own-workspace-'));
      const peerWorkspace = mkdtempSync(join(tmpdir(), 'psfn-voice-peer-workspace-'));
      const peerPath = join(peerWorkspace, 'peer.png');
      writeFileSync(peerPath, 'peer-image');
      const options = createMinimalOptions();
      options.policyConfig.workspacePath = workspace;
      const { server } = await setupServerConnection(options, (msg, emit) => {
        if (!msg.id || typeof msg.method !== 'string') return;
        if (msg.method === 'voice.transcript.begin' || msg.method === 'voice.transcript.chunk') {
          emit({
            jsonrpc: '2.0', id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              sequence: msg.params.sequence,
              accepted: true,
              queueDepth: 0,
            },
          });
        } else if (msg.method === 'voice.transcript.end') {
          emit({
            jsonrpc: '2.0', id: msg.id,
            result: {
              content: 'voice response', channelId: 'discord-voice:123', model: 'voice-model', durationMs: 1,
              correlationId: msg.params.correlationId, streamId: msg.params.streamId, droppedChunks: 0,
              attachments: [{
                url: 'https://images.example.test/peer.png', contentType: 'image/png',
                name: 'peer.png', localPath: peerPath,
              }],
            },
          });
        }
      });
      try {
        await expect(server.requestAgentVoiceStream(makeVoiceMessage('peer attempt')))
          .rejects.toThrow(/outside its authenticated root/);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
        rmSync(peerWorkspace, { recursive: true, force: true });
      }
    });

    it('rejects a fallback handle-path attachment outside the routed Personal Workspace', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'psfn-voice-own-workspace-'));
      const peerWorkspace = mkdtempSync(join(tmpdir(), 'psfn-voice-peer-workspace-'));
      const peerPath = join(peerWorkspace, 'peer.png');
      writeFileSync(peerPath, 'peer-image');
      const options = createMinimalOptions();
      options.policyConfig.workspacePath = workspace;
      const { server } = await setupServerConnection(options, (msg, emit) => {
        if (!msg.id || typeof msg.method !== 'string') return;
        if (msg.method === 'voice.transcript.begin') {
          emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
        } else if (msg.method === 'voice.handleMessage') {
          emit({
            jsonrpc: '2.0', id: msg.id,
            result: {
              content: 'fallback response', channelId: 'discord-voice:123', model: 'voice-model', durationMs: 1,
              attachments: [{
                url: 'https://images.example.test/peer.png', contentType: 'image/png',
                name: 'peer.png', localPath: peerPath,
              }],
            },
          });
        }
      });
      try {
        await expect(server.requestAgentVoiceStream(makeVoiceMessage('fallback peer attempt')))
          .rejects.toThrow(/outside its authenticated root/);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
        rmSync(peerWorkspace, { recursive: true, force: true });
      }
    });

    it('falls back to voice.handleMessage when the agent predates the transcript rename (mmo9.8.6 skew)', async () => {
      // mmo9.8.6: the sender now emits voice.transcript.begin. A gateway/agent
      // that predates the rename answers method-not-found; the existing
      // method-not-found -> voice.handleMessage fallback must still carry the turn.
      const methods: string[] = [];
      const { server } = await setupServerConnection(createMinimalOptions(), (msg, emit) => {
        if (!msg.id || typeof msg.method !== 'string') return;
        methods.push(msg.method);
        if (msg.method === 'voice.transcript.begin') {
          emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
          return;
        }
        if (msg.method === 'voice.handleMessage') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: 'fallback voice response',
              channelId: 'discord-voice:123',
              model: 'voice-model',
              durationMs: 7,
            },
          });
        }
      });

      const result = await server.requestAgentVoiceStream(makeVoiceMessage('skew hello'));

      expect(result.content).toBe('fallback voice response');
      expect(methods[0]).toBe('voice.transcript.begin');
      expect(methods).toContain('voice.handleMessage');
    });

    it('marks Wyoming shard delegation ineligible by default-safe policy', async () => {
      let routedMessage: Record<string, unknown> | null = null;
      const { server } = await setupServerConnection(createMinimalOptions(), (msg, emit) => {
        if (!msg.id || typeof msg.method !== 'string') return;
        if (msg.method === 'voice.transcript.begin') {
          routedMessage = msg.params.message as Record<string, unknown>;
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              sequence: msg.params.sequence,
              accepted: true,
              queueDepth: 0,
            },
          });
          return;
        }
        if (msg.method === 'voice.transcript.chunk') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              sequence: msg.params.sequence,
              accepted: true,
              queueDepth: 0,
            },
          });
          return;
        }
        if (msg.method === 'voice.transcript.end') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: 'voice response',
              channelId: 'api:wyoming:ha-main:voice-pe-hallway',
              model: 'voice-model',
              durationMs: 321,
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              droppedChunks: msg.params.metadata?.droppedChunks ?? 0,
            },
          });
        }
      });

      await server.requestAgentVoiceStream(makeWyomingVoiceMessage('hello from hallway'));

      const gateway = (routedMessage?.routing as Record<string, unknown> | undefined)?.gateway as Record<string, unknown>;
      const routing = (routedMessage?.routing as Record<string, unknown> | undefined)?.wyoming as Record<string, unknown>;
      expect(gateway).toEqual({
        schemaVersion: 1,
        companionId: '11111111-1111-4111-8111-111111111111',
      });
      expect(routing).toMatchObject({
        connectionId: 'conn-hallway',
        siteId: 'ha-main',
        satelliteId: 'voice-pe-hallway',
      });
      expect(routing.shardDelegation).toEqual({
        eligible: false,
        reason: 'policy_disabled',
      });
      // mmo9.6.1: a transport-agnostic cancellation identity is minted onto the
      // streamed message routing so the agent turn is addressable by cancelTurn.
      const mintedCancellationId = (routedMessage?.routing as Record<string, unknown> | undefined)?.cancellationId;
      expect(typeof mintedCancellationId).toBe('string');
      expect(mintedCancellationId).toBeTruthy();
    });

    it('marks Wyoming shard delegation eligible when policy allowlists match', async () => {
      let routedMessage: Record<string, unknown> | null = null;
      const { server } = await setupServerConnection({
        ...createMinimalOptions(),
        wyomingShardRouting: {
          enabled: true,
          siteAllowlist: ['ha-main'],
          satelliteAllowlist: ['voice-pe-hallway'],
        },
      }, (msg, emit) => {
        if (!msg.id || typeof msg.method !== 'string') return;
        if (msg.method === 'voice.transcript.begin') {
          routedMessage = msg.params.message as Record<string, unknown>;
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              sequence: msg.params.sequence,
              accepted: true,
              queueDepth: 0,
            },
          });
          return;
        }
        if (msg.method === 'voice.transcript.chunk') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              sequence: msg.params.sequence,
              accepted: true,
              queueDepth: 0,
            },
          });
          return;
        }
        if (msg.method === 'voice.transcript.end') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: 'voice response',
              channelId: 'api:wyoming:ha-main:voice-pe-hallway',
              model: 'voice-model',
              durationMs: 321,
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              droppedChunks: msg.params.metadata?.droppedChunks ?? 0,
            },
          });
        }
      });

      await server.requestAgentVoiceStream(makeWyomingVoiceMessage('route to shard'));

      const gateway = (routedMessage?.routing as Record<string, unknown> | undefined)?.gateway as Record<string, unknown>;
      const routing = (routedMessage?.routing as Record<string, unknown> | undefined)?.wyoming as Record<string, unknown>;
      expect(gateway).toEqual({
        schemaVersion: 1,
        companionId: '11111111-1111-4111-8111-111111111111',
      });
      expect(routing.shardDelegation).toEqual({
        eligible: true,
        reason: 'eligible',
      });
    });

    it('sends cancel when stream fails mid-flight', async () => {
      const methods: string[] = [];
      const { server } = await setupServerConnection(createMinimalOptions(), (msg, emit) => {
        if (!msg.id || typeof msg.method !== 'string') return;
        methods.push(msg.method);
        if (msg.method === 'voice.transcript.begin') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              sequence: msg.params.sequence,
              accepted: true,
              queueDepth: 0,
            },
          });
          return;
        }
        if (msg.method === 'voice.transcript.chunk') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32003, message: 'chunk failed' },
          });
          return;
        }
        if (msg.method === 'voice.transcript.cancel') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              cancelled: true,
            },
          });
        }
      });

      await expect(
        server.requestAgentVoiceStream(makeVoiceMessage('fail me please'), { chunkSize: 4 }),
      ).rejects.toBeTruthy();
      expect(methods).toContain('voice.transcript.cancel');
    });

    it('applies drop_newest queue policy for chunk backpressure', async () => {
      const chunkPayloads: string[] = [];
      let endDroppedChunks = -1;
      const { server } = await setupServerConnection(createMinimalOptions(), (msg, emit) => {
        if (!msg.id || typeof msg.method !== 'string') return;
        if (msg.method === 'voice.transcript.begin') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              sequence: msg.params.sequence,
              accepted: true,
              queueDepth: 0,
            },
          });
          return;
        }
        if (msg.method === 'voice.transcript.chunk') {
          chunkPayloads.push(msg.params.text);
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              sequence: msg.params.sequence,
              accepted: true,
              queueDepth: 0,
            },
          });
          return;
        }
        if (msg.method === 'voice.transcript.end') {
          endDroppedChunks = msg.params.metadata?.droppedChunks ?? -1;
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: 'voice response',
              channelId: 'discord-voice:123',
              model: 'voice-model',
              durationMs: 321,
              correlationId: msg.params.correlationId,
              streamId: msg.params.streamId,
              droppedChunks: endDroppedChunks,
            },
          });
        }
      });

      await server.requestAgentVoiceStream(
        makeVoiceMessage('ABCDEFGHIJKL'),
        {
          chunkSize: 2,
          maxQueueSize: 1,
          overflowPolicy: 'drop_newest',
        },
      );

      expect(chunkPayloads.length).toBe(1);
      expect(endDroppedChunks).toBeGreaterThan(0);
    });
  });

  describe('connection lifecycle', () => {
    it('reports zero channel-message deliveries when no agents are connected', () => {
      const server = new GatewayServer(createMinimalOptions());

      expect(server.notifyChannelMessage(
        'discord',
        'discord.message',
        { message: { id: 'msg-no-agent', channelId: 'ch1' } },
      )).toBe(0);
    });

    it('reports zero channel-message deliveries when every connected agent is unhealthy', async () => {
      const { server, conn } = await setupServerConnection(createMinimalOptions());
      const statuses = (fromAny(server)).connectionStatuses as Map<GatewayRpcConnection, any>;
      const status = statuses.get(conn.conn);
      status.state = 'degraded';
      status.health = 'failed';
      status.stateReason = 'test_degraded';

      expect(server.notifyChannelMessage(
        'discord',
        'discord.message',
        { message: { id: 'msg-unhealthy', channelId: 'ch1' } },
      )).toBe(0);
      expect(conn.sent).not.toContainEqual(expect.objectContaining({ method: 'discord.message' }));
    });

    it('reports positive channel-message delivery after sending to a healthy ready agent', async () => {
      const { server, conn } = await setupServerConnection(createMinimalOptions());

      expect(server.notifyChannelMessage(
        'discord',
        'discord.message',
        { message: { id: 'msg-delivered', channelId: 'ch1' } },
      )).toBe(1);
      expect(conn.sent).toContainEqual(expect.objectContaining({
        method: 'discord.message',
        params: { message: { id: 'msg-delivered', channelId: 'ch1' } },
      }));
    });

    it('reports zero when a ready agent closes before accepting the notification frame', async () => {
      const { server, conn } = await setupServerConnection(createMinimalOptions());
      const send = vi.spyOn(conn.conn, 'send').mockReturnValue(false);

      expect(server.notifyChannelMessage(
        'discord',
        'discord.message',
        { message: { id: 'msg-close-race', channelId: 'ch1' } },
      )).toBe(0);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        method: 'discord.message',
        params: { message: { id: 'msg-close-race', channelId: 'ch1' } },
      }));
    });

    it('removes disconnected agents from rpcClients', async () => {
      const server = new GatewayServer(createMinimalOptions());

      let onConnectionCb: ((conn: GatewayRpcConnection) => void) | null = null;
      mockedCreateSocketServer.mockImplementation((_path, cb) => {
        onConnectionCb = cb;
        return fromAny({ close: vi.fn(), listen: vi.fn() });
      });

      server.start();

      const mockConn = createMockConnection();
      onConnectionCb!(mockConn.conn);

      // Agent is connected, requestAgent should not throw "No agent connected"
      // (it will time out, but not throw "No agent connected")
      const req = server.requestAgent('test', {}, 20).catch(e => e.message);
      await expect(req).resolves.toBe('Agent request timed out');

      // Simulate disconnect
      mockConn._emitClose();

      // Now requestAgent should throw "No agent connected"
      await expect(server.requestAgent('test', {})).rejects.toThrow('No agent connected');
    });

    it('fails closed when connected agents are present but none are ready', async () => {
      const server = new GatewayServer(createMinimalOptions());

      let onConnectionCb: ((conn: GatewayRpcConnection) => void) | null = null;
      mockedCreateSocketServer.mockImplementation((_path, cb) => {
        onConnectionCb = cb;
        return fromAny({ close: vi.fn(), listen: vi.fn() });
      });

      server.start();

      const mockConn = createMockConnection();
      onConnectionCb!(mockConn.conn);
      await new Promise(resolve => setTimeout(resolve, 10));

      const statuses = (fromAny(server)).connectionStatuses as Map<GatewayRpcConnection, any>;
      const status = statuses.get(mockConn.conn);
      expect(status).toBeDefined();
      status.state = 'degraded';
      status.health = 'failed';
      status.stateReason = 'test_degraded';

      await expect(server.requestAgent('test', {})).rejects.toThrow('No ready agent connected');
    });

    it('marks stale connections degraded and blocks routing until healthy', async () => {
      const server = new GatewayServer(createMinimalOptions());

      let onConnectionCb: ((conn: GatewayRpcConnection) => void) | null = null;
      mockedCreateSocketServer.mockImplementation((_path, cb) => {
        onConnectionCb = cb;
        return fromAny({ close: vi.fn(), listen: vi.fn() });
      });

      server.start();

      const mockConn = createMockConnection();
      onConnectionCb!(mockConn.conn);
      await new Promise(resolve => setTimeout(resolve, 10));

      const statuses = (fromAny(server)).connectionStatuses as Map<GatewayRpcConnection, any>;
      const status = statuses.get(mockConn.conn);
      expect(status).toBeDefined();
      status.lastHealthcheckAt = Date.now() - status.healthcheckStaleAfterMs - 5;

      await expect(server.requestAgent('test', {})).rejects.toThrow('No ready agent connected');
      expect(status.state).toBe('degraded');
      expect(status.health).toBe('stale');
      expect(status.stateReason).toBe('healthcheck_stale');
    });

    it('excludes identified session-integrity clients from agent routing and stale health', async () => {
      const server = new GatewayServer(createMinimalOptions());

      let onConnectionCb: ((conn: GatewayRpcConnection) => void) | null = null;
      mockedCreateSocketServer.mockImplementation((_path, cb) => {
        onConnectionCb = cb;
        return fromAny({ close: vi.fn(), listen: vi.fn() });
      });

      server.start();

      const failedInternalConn = createMockConnection();
      onConnectionCb!(failedInternalConn.conn);
      const missingProofResponse = await invokeRpc(failedInternalConn, 300, 'gateway.client.identify', {
        role: 'internal_session_integrity',
        companionId: '11111111-1111-4111-8111-111111111111',
      });
      expect(missingProofResponse.error).toMatchObject({
        code: GatewayErrors.COMPANION_AUTH_FAILED,
      });

      const internalConn = createMockConnection();
      onConnectionCb!(internalConn.conn);
      const identifyResponse = await invokeRpc(internalConn, 301, 'gateway.client.identify', {
        role: 'internal_session_integrity',
        companionId: '11111111-1111-4111-8111-111111111111',
        authToken: deriveCompanionAuthToken(
          '11111111-1111-4111-8111-111111111111',
          'internal_session_integrity',
          TEST_SESSION_HMAC_KEYRING,
        ),
      });
      expect(identifyResponse.result).toEqual({
        success: true,
        role: 'internal_session_integrity',
        companionId: '11111111-1111-4111-8111-111111111111',
      });

      const agentConn = createMockConnection();
      onConnectionCb!(agentConn.conn);
      await new Promise(resolve => setTimeout(resolve, 10));

      const agentSigning = await invokeRpc(agentConn, 302, 'session.hmac.sign', {});
      expect(agentSigning.error).toMatchObject({ code: GatewayErrors.CONNECTION_ROLE_DENIED });

      const statuses = (fromAny(server)).connectionStatuses as Map<GatewayRpcConnection, any>;
      const internalStatus = statuses.get(internalConn.conn);
      expect(internalStatus.role).toBe('internal_session_integrity');
      internalStatus.lastHealthcheckAt = Date.now() - internalStatus.healthcheckStaleAfterMs - 5;

      (fromAny(server)).refreshConnectionHealth();
      expect(internalStatus.state).toBe('ready');
      expect(internalStatus.health).toBe('healthy');

      server.notifyAll('discord.message', { message: { id: 'msg-1', channelId: 'ch1' } });
      expect(internalConn.sent).not.toContainEqual(expect.objectContaining({
        method: 'discord.message',
      }));
      expect(agentConn.sent).toContainEqual(expect.objectContaining({
        method: 'discord.message',
      }));

      const requestPromise = server.requestAgent('voice.handleMessage', {
        message: makeVoiceMessage('hello'),
      });
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(internalConn.sent).not.toContainEqual(expect.objectContaining({
        method: 'voice.handleMessage',
      }));
      const agentRequest = fromAny(agentConn.sent.find((message: any) => message.method === 'voice.handleMessage'));
      expect(agentRequest).toBeDefined();
      agentConn._emit({
        jsonrpc: '2.0',
        id: agentRequest.id,
        result: { content: 'ok', channelId: 'ch1', model: 'test', durationMs: 10 },
      });

      await expect(requestPromise).resolves.toEqual({
        content: 'ok',
        channelId: 'ch1',
        model: 'test',
        durationMs: 10,
      });
    });

    it('keeps long-running agent-originated RPC frames healthy while they are in flight', async () => {
      const options = createMinimalOptions();
      let resolveComplete!: (value: {
        content: string;
        model: string;
        inputTokens: number;
        outputTokens: number;
        stopReason: string;
      }) => void;
      const completePromise = new Promise<{
        content: string;
        model: string;
        inputTokens: number;
        outputTokens: number;
        stopReason: string;
      }>((resolve) => {
        resolveComplete = resolve;
      });
      options.llmProvider.complete = fromAny(vi.fn(() => completePromise));

      const server = new GatewayServer(options);

      let onConnectionCb: ((conn: GatewayRpcConnection) => void) | null = null;
      mockedCreateSocketServer.mockImplementation((_path, cb) => {
        onConnectionCb = cb;
        return fromAny({ close: vi.fn(), listen: vi.fn() });
      });

      server.start();

      const mockConn = createMockConnection();
      onConnectionCb!(mockConn.conn);
      await new Promise(resolve => setTimeout(resolve, 10));

      const statuses = (fromAny(server)).connectionStatuses as Map<GatewayRpcConnection, any>;
      const status = statuses.get(mockConn.conn);
      expect(status).toBeDefined();

      const fakeNow = Date.now();
      vi.useFakeTimers({ now: fakeNow });
      try {
        mockConn._emit({
          jsonrpc: '2.0',
          id: 123,
          method: 'llm.complete',
          params: {
            model: 'mock-model',
            provider: 'mock-provider',
            messages: [{ role: 'user', content: 'long call' }],
            systemPrompt: '',
            purpose: 'reasoning',
          },
        });
        await vi.advanceTimersByTimeAsync(0);

        expect(options.llmProvider.complete).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(status.healthcheckStaleAfterMs + 30_000);
        (fromAny(server)).refreshConnectionHealth();

        expect(status.state).toBe('ready');
        expect(status.health).toBe('healthy');
        expect(status.stateReason).toBe('rpc_message_received');

        resolveComplete({
          content: 'done',
          model: 'mock-model',
          inputTokens: 1,
          outputTokens: 1,
          stopReason: 'end',
        });
        await vi.advanceTimersByTimeAsync(0);

        expect(mockConn.sent).toContainEqual(expect.objectContaining({
          id: 123,
          result: expect.objectContaining({
            content: 'done',
            model: 'mock-model',
          }),
        }));
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails closed and audits malformed JSON-RPC frames', async () => {
      const auditAppend = vi.fn().mockResolvedValue(123);
      const auditComplete = vi.fn();
      const { server, conn } = await setupServerConnection({
        ...createMinimalOptions(),
        auditStore: createMockAuditStore({
          append: auditAppend,
          complete: auditComplete,
        }),
      });

      conn._emit({
        jsonrpc: '2.0',
        id: 77,
        method: 42,
      });
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(auditAppend).toHaveBeenCalledWith({
        method: 'gateway.ipc.frame.invalid',
        decision: 'DENY',
        params: expect.objectContaining({
          frameKind: 'jsonrpc',
        }),
      });
      expect(auditComplete).toHaveBeenCalledWith(
        123,
        expect.any(Number),
        expect.stringContaining('method'),
      );
      expect(conn.conn.destroyed).toBe(true);
      await expect(server.requestAgent('test', {})).rejects.toThrow('No agent connected');
    });

    it('fails closed and audits malformed NDJSON frames', async () => {
      const auditAppend = vi.fn().mockResolvedValue(222);
      const auditComplete = vi.fn();
      const { server, conn } = await setupServerConnection({
        ...createMinimalOptions(),
        auditStore: createMockAuditStore({
          append: auditAppend,
          complete: auditComplete,
        }),
      });

      conn._emitFrameError({
        message: 'Malformed NDJSON frame received',
        preview: '{"jsonrpc":"2.0","bad":',
      });
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(auditAppend).toHaveBeenCalledWith({
        method: 'gateway.ipc.frame.invalid',
        decision: 'DENY',
        params: expect.objectContaining({
          frameKind: 'ndjson',
        }),
      });
      expect(auditComplete).toHaveBeenCalledWith(
        222,
        expect.any(Number),
        'Malformed transport frame received',
      );
      expect(conn.conn.destroyed).toBe(true);
      await expect(server.requestAgent('test', {})).rejects.toThrow('No agent connected');
    });

    it('disconnects malformed peers while audit persistence remains pending', async () => {
      let settleAudit: ((auditId: number) => void) | undefined;
      const auditAppend = vi.fn(() => new Promise<number>((resolve) => {
        settleAudit = resolve;
      }));
      const auditComplete = vi.fn();
      const { server, conn } = await setupServerConnection({
        ...createMinimalOptions(),
        auditStore: createMockAuditStore({
          append: auditAppend,
          complete: auditComplete,
        }),
      });

      conn._emitFrameError({
        message: 'Malformed NDJSON frame received',
        preview: '{"jsonrpc":"2.0","bad":',
      });

      expect(auditAppend).toHaveBeenCalledOnce();
      expect(settleAudit).toEqual(expect.any(Function));
      expect(auditComplete).not.toHaveBeenCalled();
      expect(conn.conn.destroyed).toBe(true);
      await expect(server.requestAgent('test', {})).rejects.toThrow('No agent connected');
    });

    it('fails closed on malformed NDJSON frames when audit append rejects', async () => {
      const auditAppend = vi.fn().mockRejectedValue(new Error('audit append unavailable'));
      const { server, conn } = await setupServerConnection({
        ...createMinimalOptions(),
        auditStore: createMockAuditStore({
          append: auditAppend,
        }),
      });
      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandledRejection);

      try {
        conn._emitFrameError({
          message: 'Malformed NDJSON frame received',
          preview: '{"jsonrpc":"2.0","bad":',
        });
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(auditAppend).toHaveBeenCalledWith({
          method: 'gateway.ipc.frame.invalid',
          decision: 'DENY',
          params: expect.objectContaining({
            frameKind: 'ndjson',
          }),
        });
        expect(conn.conn.destroyed).toBe(true);
        await expect(server.requestAgent('test', {})).rejects.toThrow('No agent connected');
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
      }
    });

    it('fails closed on malformed JSON-RPC frames when audit completion rejects', async () => {
      const auditAppend = vi.fn().mockResolvedValue(333);
      const auditComplete = vi.fn().mockRejectedValue(new Error('audit completion unavailable'));
      const { server, conn } = await setupServerConnection({
        ...createMinimalOptions(),
        auditStore: createMockAuditStore({
          append: auditAppend,
          complete: auditComplete,
        }),
      });
      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandledRejection);

      try {
        conn._emit({
          jsonrpc: '2.0',
          id: 78,
          method: 42,
        });
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(auditAppend).toHaveBeenCalledWith({
          method: 'gateway.ipc.frame.invalid',
          decision: 'DENY',
          params: expect.objectContaining({
            frameKind: 'jsonrpc',
          }),
        });
        expect(auditComplete).toHaveBeenCalledWith(
          333,
          expect.any(Number),
          expect.stringContaining('method'),
        );
        expect(conn.conn.destroyed).toBe(true);
        await expect(server.requestAgent('test', {})).rejects.toThrow('No agent connected');
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
      }
    });
  });

  describe('notify.ntfy', () => {
    const fetchMock = vi.fn();

    beforeEach(() => {
      fetchMock.mockReset();
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('posts to ntfy and returns sent status', async () => {
      fetchMock.mockResolvedValue(
        new Response('', {
          status: 200,
          headers: { 'x-message-id': 'msg-123' },
        }),
      );
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        ntfy: {
          baseUrl: 'https://ntfy.local',
          defaultTopic: 'default-topic',
          token: 'test-token',
          timeoutMs: 1_000,
          debounceWindowMs: 60_000,
        },
      });

      const response = await invokeRpc(conn, 1, 'notify.ntfy', {
        message: 'Discord gateway offline',
        title: 'Incident',
        priority: 5,
        topic: 'urgent',
        sender: {
          kind: 'system',
          provenance: 'system.operator_alert.prompt_generation_failure',
        },
      });

      expect(response.result).toEqual({
        status: 'sent',
        topic: 'urgent',
        messageId: 'msg-123',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://ntfy.local/urgent',
        expect.objectContaining({
          method: 'POST',
          body: 'Discord gateway offline',
          headers: expect.objectContaining({
            Title: 'Incident',
            Priority: '5',
            Authorization: 'Bearer test-token',
          }),
        }),
      );
    });

    it('fans a backup alert through Telegram when ntfy is unavailable', async () => {
      fetchMock.mockRejectedValue(new Error('ntfy offline'));
      const telegramSend = vi.fn(async () => undefined);
      const options = createMinimalOptions();
      const healthCodes: string[] = [];
      options.eventBus.on('runtime.health.event', ({ event }) => { healthCodes.push(event.code); });
      const { conn } = await setupServerConnection({
        ...options,
        ntfy: {
          baseUrl: 'https://ntfy.local',
          defaultTopic: 'default-topic',
          timeoutMs: 1_000,
          debounceWindowMs: 0,
        },
        telegramDock: {
          id: 'telegram',
          outbound: {
            textChunkLimit: 4_096,
            sendText: telegramSend,
          },
        },
        operatorTelegramChatId: '-100123',
      });

      const response = await invokeRpc(conn, 2, 'notify.operator', {
        message: 'pg_dump exited 1',
        title: 'Backup failed',
        priority: 5,
        sender: {
          kind: 'system',
          provenance: 'system.operator_alert.backup_failure',
        },
      });

      expect(response.result).toEqual({
        deliveries: [
          { sink: 'ntfy', status: 'failed', error: 'ntfy offline' },
          { sink: 'telegram', status: 'sent', target: 'telegram:-100123' },
        ],
      });
      expect(telegramSend).toHaveBeenCalledWith(
        { channelId: 'telegram:-100123' },
        'Backup failed\n\npg\\_dump exited 1',
      );
      // The failed sink reaches the Garden's incident timeline (ik47b.6).
      expect(healthCodes).toEqual(['operator_alert_delivery_failed']);
    });

    it('delivers an operator alert through a designated Discord-only sink', async () => {
      const discordSend = vi.fn(async () => undefined);
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        operatorDiscordDock: {
          id: 'discord:operator-bot',
          outbound: {
            textChunkLimit: 2_000,
            sendText: discordSend,
          },
        },
        operatorDiscordChannelId: '222222222222222222',
      });

      const response = await invokeRpc(conn, 3, 'notify.operator', {
        message: 'A channel worker stopped',
        title: 'Channel alert',
        priority: 5,
        sender: {
          kind: 'system',
          provenance: 'system.operator_alert.channel_failure',
        },
      });

      expect(response.result).toEqual({
        deliveries: [{
          sink: 'discord',
          status: 'sent',
          target: 'discord:222222222222222222',
        }],
      });
      expect(discordSend).toHaveBeenCalledWith(
        { channelId: 'discord:222222222222222222' },
        '**Channel alert**\n\nA channel worker stopped',
      );
    });

    it('debounces duplicate alerts', async () => {
      fetchMock.mockResolvedValue(new Response('', { status: 200 }));
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        ntfy: {
          baseUrl: 'https://ntfy.local',
          defaultTopic: 'ops',
          timeoutMs: 1_000,
          debounceWindowMs: 60_000,
        },
      });

      const params = {
        message: 'Discord gateway offline',
        title: 'Incident',
        priority: 5,
        sender: {
          kind: 'companion',
          provenance: 'companion.notify.brief',
        },
      };
      const first = await invokeRpc(conn, 2, 'notify.ntfy', params);
      const second = await invokeRpc(conn, 3, 'notify.ntfy', params);

      expect(first.result.status).toBe('sent');
      expect(second.result).toEqual({
        status: 'debounced',
        topic: 'ops',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('returns provider error when ntfy responds non-2xx', async () => {
      fetchMock.mockResolvedValue(
        new Response('error', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
      );
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        ntfy: {
          baseUrl: 'https://ntfy.local',
          defaultTopic: 'ops',
          timeoutMs: 1_000,
          debounceWindowMs: 60_000,
        },
      });

      const response = await invokeRpc(conn, 4, 'notify.ntfy', {
        message: 'Discord gateway offline',
        sender: {
          kind: 'companion',
          provenance: 'companion.notify.brief',
        },
      });

      expect(response.error).toBeDefined();
      expect(response.error.code).toBe(-32003);
      expect(response.error.message).toContain('ntfy request failed: 500');
    });

    it('accepts unicode title text without header ByteString crashes', async () => {
      fetchMock.mockResolvedValue(new Response('', { status: 200 }));
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        ntfy: {
          baseUrl: 'https://ntfy.local',
          defaultTopic: 'ops',
          timeoutMs: 1_000,
          debounceWindowMs: 60_000,
        },
      });

      const response = await invokeRpc(conn, 5, 'notify.ntfy', {
        message: 'unicode title test',
        title: '😺 Alert',
        sender: {
          kind: 'system',
          provenance: 'system.operator_alert.prompt_generation_failure',
        },
      });

      expect(response.result).toEqual({
        status: 'sent',
        topic: 'ops',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const fetchArgs = fetchMock.mock.calls[0]?.[1] as { headers?: Record<string, string> };
      const encodedTitle = fetchArgs.headers?.Title;
      expect(typeof encodedTitle).toBe('string');
      expect(encodedTitle).toBeDefined();
      expect(encodedTitle).not.toContain('😺');
      expect(Buffer.from(encodedTitle!, 'latin1').toString('utf8')).toBe('😺 Alert');
    });

    it('does not debounce identical payloads across sender provenance boundaries', async () => {
      fetchMock.mockResolvedValue(new Response('', { status: 200 }));
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        ntfy: {
          baseUrl: 'https://ntfy.local',
          defaultTopic: 'ops',
          timeoutMs: 1_000,
          debounceWindowMs: 60_000,
        },
      });

      const first = await invokeRpc(conn, 6, 'notify.ntfy', {
        message: 'Shared message body',
        title: 'Incident',
        priority: 5,
        sender: {
          kind: 'companion',
          provenance: 'companion.notify.brief',
        },
      });
      const second = await invokeRpc(conn, 7, 'notify.ntfy', {
        message: 'Shared message body',
        title: 'Incident',
        priority: 5,
        sender: {
          kind: 'system',
          provenance: 'system.operator_alert.prompt_generation_failure',
        },
      });

      expect(first.result.status).toBe('sent');
      expect(second.result.status).toBe('sent');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('fails closed when sender metadata is malformed', async () => {
      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        ntfy: {
          baseUrl: 'https://ntfy.local',
          defaultTopic: 'ops',
          timeoutMs: 1_000,
          debounceWindowMs: 60_000,
        },
      });

      const response = await invokeRpc(conn, 8, 'notify.ntfy', {
        message: 'Discord gateway offline',
        sender: {
          kind: 'system',
          provenance: 'companion.notify.brief',
        },
      });

      expect(response.error).toBeDefined();
      expect(response.error.code).toBe(-32003);
      expect(response.error.message).toContain('notify sender provenance must start with "system."');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('runtime.health', () => {
    const fetchMock = vi.fn();

    beforeEach(() => {
      fetchMock.mockReset();
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('surfaces gateway, notification, ntfy, and vault health through runtime.health', async () => {
      const vaultOps = {
        write: vi.fn().mockRejectedValue(new Error('vault write failed')),
        read: vi.fn(),
        search: vi.fn(),
        daily: vi.fn(),
      };
      fetchMock.mockResolvedValue(
        new Response('error', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
      );
      const mcpHealth = vi.fn(() => ({
        activeSessions: 1,
        cachedStaticMetadataEntries: 1,
        sessions: [{
          companionId: '11111111-1111-4111-8111-111111111111',
          serverId: 'notes',
          hasLoadedTools: true,
        }],
        servers: [{
          serverId: 'notes',
          displayName: 'Private notes',
          trustLevel: 'primary',
          activeSession: true,
          hasLoadedTools: true,
          metadata: {
            disposition: 'passed',
            sha256: 'a'.repeat(64),
            screenedAt: 1_000,
            toolCount: 1,
          },
          tools: [{
            toolName: 'search_notes',
            effect: 'read',
            confirmation: 'never',
            maxOutboundSensitivity: 'confidential',
            classification: 'matched',
          }],
        }],
      }));

      const { conn } = await setupServerConnection({
        ...createMinimalOptions(),
        ntfy: {
          baseUrl: 'https://ntfy.local',
          defaultTopic: 'ops',
          timeoutMs: 1_000,
          debounceWindowMs: 60_000,
        },
        policyConfig: {
          workspacePath: '/workspace',
          vault: {
            enabled: true,
            allowActions: ['write', 'read'],
            ops: fromAny(vaultOps),
          },
        },
        mcpBroker: fromAny({
          health: mcpHealth,
          releaseCompanion: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        }),
      });

      const initial = await invokeRpc(conn, 600, 'runtime.health', {});
      expect(initial.result.operatorAlerting).toEqual({
        configuredSinks: ['ntfy'],
        status: 'configured',
        warning: null,
      });
      expect(initial.result.services).toEqual(expect.arrayContaining([
        expect.objectContaining({ serviceId: 'gateway', status: 'healthy' }),
        expect.objectContaining({ serviceId: 'approval_notifications', status: 'healthy' }),
        expect.objectContaining({ serviceId: 'ntfy', status: 'healthy' }),
        expect.objectContaining({
          serviceId: 'mcp',
          status: 'healthy',
          mcp: expect.objectContaining({
            activeSessions: 1,
            servers: [expect.objectContaining({
              serverId: 'notes',
              metadata: expect.objectContaining({ disposition: 'passed' }),
            })],
          }),
        }),
        expect.objectContaining({
          serviceId: 'vault',
          status: 'healthy',
          availableActions: ['write', 'read'],
        }),
      ]));
      expect(mcpHealth).toHaveBeenCalledWith({
        companionId: '11111111-1111-4111-8111-111111111111',
      });

      const notifyFailure = await invokeRpc(conn, 601, 'notify.ntfy', {
        message: 'operator alert',
        sender: {
          kind: 'system',
          provenance: 'system.operator_alert.prompt_generation_failure',
        },
      });
      expect(notifyFailure.error).toBeDefined();
      expect(notifyFailure.error.message).toContain('ntfy request failed: 500');

      const vaultFailure = await invokeRpc(conn, 602, 'vault.write', {
        name: 'Inbox',
        content: 'entry',
      });
      expect(vaultFailure.error).toBeDefined();
      expect(vaultFailure.error.message).toContain('vault write failed');

      const degraded = await invokeRpc(conn, 603, 'runtime.health', {});
      const servicesById = Object.fromEntries(
        degraded.result.services.map((service: any) => [service.serviceId, service]),
      ) as Record<string, any>;

      expect(servicesById.gateway).toMatchObject({
        serviceId: 'gateway',
        status: 'healthy',
      });
      expect(servicesById.ntfy).toMatchObject({
        serviceId: 'ntfy',
        status: 'degraded',
        lastFailure: expect.objectContaining({
          scope: 'notify.ntfy',
        }),
      });
      expect(servicesById.ntfy.lastFailure.message).toContain('ntfy request failed: 500');
      expect(servicesById.vault).toMatchObject({
        serviceId: 'vault',
        status: 'degraded',
        availableActions: ['write', 'read'],
        lastFailure: expect.objectContaining({
          scope: 'vault.write',
        }),
      });
      expect(servicesById.vault.lastFailure.message).toContain('vault write failed');
    });
  });
});
