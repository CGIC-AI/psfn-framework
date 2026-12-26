import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import http from 'node:http';
import net from 'node:net';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import WebSocket from 'ws';
import type { Pool } from 'pg';
import { EventBus } from '../../shared/event-bus.js';
import { AdminServer } from './server.js';
import { createInProcessGardenAdminContract } from './local-admin-contract.js';
import type { MemoryStorePort } from '../../faculties/memory/memory-store-port.js';
import type { PurrMemory } from '../../faculties/memory/types.js';
import { MemoryWriter } from '../../faculties/memory/writer.js';
import { PostgresEpisodicStore } from '../../faculties/memory/episodic/postgres-store.js';
import {
  type EpisodeCreateInput,
  type EpisodicStorePort,
} from '../../faculties/memory/episodic/store-port.js';
import type { SessionStore } from '../../persistence/sessions/store.js';
import { SessionManager } from '../../core/session/manager.js';
import { Scheduler } from '../../core/scheduler/scheduler.js';
import { ShardManager } from '../../faculties/shards/manager.js';
import { ShardFoldReviewController } from '../../faculties/shards/fold-review.js';
import { createArtifactReturnPort } from '../../faculties/shards/artifact-return-port.js';
import { resolveStagedShardMemoryOutputs } from '../../faculties/shards/output-review.js';
import { buildShardLineageEnvelope } from '../../faculties/shards/result-lineage.js';
import type { ContactStorePort } from '../../core/contacts/contact-store-port.js';
import { PromptLayerStore } from '../../core/identity/prompt-store.js';
import {
  COMPACTION_SUMMARY_PROMPT_KEY,
  EXTRACTION_PROMPT_KEY,
  RECENT_CONTACT_SHAPE_SYNTHESIS_PROMPT_KEY,
  getDefaultPromptText,
  PromptRegistryStore,
} from '../../core/identity/prompt-registry.js';
import { createPromptStatePort } from '../../core/identity/prompt-state-port.js';
import { CharacterCardVersionStore } from '../../core/identity/card-versioning.js';
import type { ConcernStorePort } from '../../core/intention/concern-store-port.js';
import type { SkillsRuntime } from '../../faculties/skills/runtime.js';
import { SkillVersionConflictError } from '../../faculties/skills/store.js';
import { createPostgresIntentionPortsFromPool } from '../../core/intention/postgres-adapters.js';
import { FakeEpisodicPool } from '../../test-support/fake-postgres-episodic-pool.js';
import { FakeIntentionPool } from '../../test-support/fake-postgres-intention-pool.js';
import { createTestPostgresContactStore } from '../../test-support/postgres-contact-store.js';
import { InMemoryMemoryStore } from '../../test-support/in-memory-memory-store.js';
import { openSessionStore } from '../../test-support/in-memory-turn-record-rows.js';
import { loadSettings } from '../../system/settings.js';
import { saveCapabilityTierConfig } from '../../system/config/capability-tier-config.js';
import { loadModelsConfig, saveModelsConfig } from '../../system/config/models-config.js';
import { loadSchedulerConfig, saveSchedulerConfig } from '../../system/config/scheduler-config.js';
import { COMPANION_SETTINGS_OVERLAY_FILE_NAME } from '../../system/config/settings-overlay.js';
import { loadSkillsConfig, saveSkillsConfig } from '../../system/config/skills-config.js';
import { saveTrustPolicyConfig } from '../../system/config/trust-policy-config.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { CharacterCardV2 } from '../../core/identity/types.js';
import type { LLMProviderPort } from '../../core/agent/contracts.js';
import type { EmbeddingProviderPort } from '../../shared/contracts/embedding-provider.js';
import type { ScheduledTask } from '../../core/scheduler/types.js';
import { createTurnId } from '../../core/turns/id.js';
import { registerStreamingSttProvider } from '../../primitives/voice/connectors/stt/index.js';
import { registerStreamingTtsProvider } from '../../primitives/voice/connectors/tts/index.js';
import { ReflectionJournalStore } from '../../persistence/journals/reflection-journal.js';
import { resolveConcernResolutionArcJournalPath } from '../../persistence/layout.js';

function request(
  port: number,
  method: string,
  path: string,
  body?: string | Buffer,
  headers?: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const requestHeaders: Record<string, string> = {
      ...(headers ?? {}),
    };
    if (typeof body === 'string' && body.length > 0) {
      const hasContentLength = Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-length');
      if (!hasContentLength) {
        requestHeaders['Content-Length'] = String(Buffer.byteLength(body));
      }
    }
    if (Buffer.isBuffer(body) && body.length > 0) {
      const hasContentLength = Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-length');
      if (!hasContentLength) {
        requestHeaders['Content-Length'] = String(body.length);
      }
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: requestHeaders,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => { data += chunk.toString(); });
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function requestBuffer(
  port: number,
  method: string,
  path: string,
  headers?: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => { chunks.push(Buffer.from(chunk)); });
        res.on('end', () => resolve({
          status: res.statusCode!,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function decodeJsonBody(response: {
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}): unknown {
  const encoding = response.headers['content-encoding'];
  if (encoding === 'br') {
    return JSON.parse(brotliDecompressSync(response.body).toString('utf8'));
  }
  if (encoding === 'gzip') {
    return JSON.parse(gunzipSync(response.body).toString('utf8'));
  }
  return JSON.parse(response.body.toString('utf8'));
}

function buildMultipartBody(
  boundary: string,
  parts: Array<{
    name: string;
    filename?: string;
    contentType?: string;
    content: string | Buffer;
  }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    let disposition = `Content-Disposition: form-data; name="${part.name}"`;
    if (part.filename) {
      disposition += `; filename="${part.filename}"`;
    }
    chunks.push(Buffer.from(`${disposition}\r\n`));
    if (part.contentType) {
      chunks.push(Buffer.from(`Content-Type: ${part.contentType}\r\n`));
    }
    chunks.push(Buffer.from('\r\n'));
    chunks.push(Buffer.isBuffer(part.content) ? part.content : Buffer.from(part.content));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function schemaMetadataCandidates(entry: Record<string, unknown>): Record<string, unknown>[] {
  const candidates = [entry];
  for (const key of ['schema', 'metadata', 'validation', 'ownership']) {
    const nested = entry[key];
    if (isObjectRecord(nested)) {
      candidates.push(nested);
    }
  }
  return candidates;
}

function entryNameMatches(entry: Record<string, unknown>, name: string): boolean {
  return ['id', 'name', 'key', 'slug', 'field'].some((key) => entry[key] === name);
}

function findNamedSchemaEntry(
  collection: unknown,
  name: string,
): Record<string, unknown> | undefined {
  if (Array.isArray(collection)) {
    return collection.find((entry): entry is Record<string, unknown> => (
      isObjectRecord(entry) && entryNameMatches(entry, name)
    ));
  }

  if (!isObjectRecord(collection)) return undefined;

  const direct = collection[name];
  if (isObjectRecord(direct)) {
    return direct;
  }

  return Object.entries(collection).find(([, entry]) => (
    isObjectRecord(entry) && entryNameMatches(entry, name)
  ))?.[1] as Record<string, unknown> | undefined;
}

function getSchemaRoot(payload: unknown): Record<string, unknown> {
  if (!isObjectRecord(payload)) {
    throw new Error('Expected settings schema payload to be an object');
  }
  return isObjectRecord(payload.schema)
    ? payload.schema
    : payload;
}

function getNamedSchemaEntry(
  root: Record<string, unknown>,
  collectionKeys: readonly string[],
  name: string,
): Record<string, unknown> {
  for (const collectionKey of collectionKeys) {
    const entry = findNamedSchemaEntry(root[collectionKey], name);
    if (entry) {
      return entry;
    }
  }

  throw new Error(`Expected schema entry for ${name}`);
}

function readStringMetadata(
  entry: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const candidate of schemaMetadataCandidates(entry)) {
    for (const key of keys) {
      const value = candidate[key];
      if (typeof value === 'string') {
        return value;
      }
    }
  }
  return undefined;
}

function readBooleanMetadata(
  entry: Record<string, unknown>,
  keys: readonly string[],
): boolean | undefined {
  for (const candidate of schemaMetadataCandidates(entry)) {
    for (const key of keys) {
      const value = candidate[key];
      if (typeof value === 'boolean') {
        return value;
      }
    }
  }
  return undefined;
}

function readNumberMetadata(
  entry: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const candidate of schemaMetadataCandidates(entry)) {
    for (const key of keys) {
      const value = candidate[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
      }
    }
  }
  return undefined;
}

function collectSchemaStrings(
  rawValue: unknown,
  values: string[],
  seen: Set<string>,
): void {
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      values.push(trimmed);
    }
    return;
  }

  if (Array.isArray(rawValue)) {
    rawValue.forEach((value) => collectSchemaStrings(value, values, seen));
    return;
  }

  if (!isObjectRecord(rawValue)) return;

  for (const key of ['id', 'value', 'name', 'file', 'path', 'ownerFile']) {
    if (typeof rawValue[key] === 'string') {
      collectSchemaStrings(rawValue[key], values, seen);
      return;
    }
  }

  for (const [key, value] of Object.entries(rawValue)) {
    if (isObjectRecord(value) || Array.isArray(value)) {
      collectSchemaStrings(key, values, seen);
    }
  }
}

function readOwnerFiles(entry: Record<string, unknown>): string[] {
  const values: string[] = [];
  const seen = new Set<string>();

  for (const candidate of schemaMetadataCandidates(entry)) {
    for (const key of ['owner', 'ownerFile', 'ownerPath', 'file', 'jsonFile', 'ownerFiles', 'owners']) {
      collectSchemaStrings(candidate[key], values, seen);
    }
  }

  return values.map((value) => value.split(/[\\/]/).at(-1) ?? value);
}

function readEnumLikeValues(entry: Record<string, unknown>): string[] {
  const values: string[] = [];
  const seen = new Set<string>();

  for (const candidate of schemaMetadataCandidates(entry)) {
    for (const key of ['enum', 'enumValues', 'values', 'options', 'allowedValues']) {
      collectSchemaStrings(candidate[key], values, seen);
    }
  }

  return values;
}

function isRawOnlySchemaSubsystem(entry: Record<string, unknown>): boolean {
  if (readBooleanMetadata(entry, ['rawOnly']) === true) {
    return true;
  }

  const mode = readStringMetadata(entry, ['exposure', 'mode', 'uiExposure', 'gardenExposure']);
  return mode === 'raw-only' || mode === 'raw_only';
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

function openWebSocket(
  port: number,
  path: string,
  headers?: Record<string, string>,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_request, response) => {
      reject(new Error(`Unexpected response status ${response.statusCode}`));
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
    let settled = false;
    const settle = (status: number): void => {
      if (settled) return;
      settled = true;
      ws.removeAllListeners();
      // Terminating a still-connecting socket emits its abort asynchronously.
      ws.on('error', () => undefined);
      ws.terminate();
      resolve(status);
    };
    ws.once('unexpected-response', (_request, response) => {
      settle(response.statusCode ?? 0);
    });
    ws.once('open', () => {
      settled = true;
      ws.close();
      reject(new Error('Expected websocket upgrade to fail'));
    });
    ws.once('error', (error) => {
      const message = error instanceof Error ? error.message : String(error);
      const match = message.match(/Unexpected server response:\s*(\d{3})/);
      if (match) {
        settle(Number(match[1]));
        return;
      }
      if (message.toLowerCase().includes('socket hang up')) {
        settle(401);
        return;
      }
      if (!settled) reject(error instanceof Error ? error : new Error(message));
    });
  });
}

const testConfig: SubstrateConfig = {
  primaryModel: 'test-model',
  primaryProvider: 'test',
  extractionModel: 'test-extract',
  extractionProvider: 'test',
  discordToken: '',
  discordBotId: '123',
  gatewayCompanionAuthToken: 'gateway-agent-secret',
  gatewaySessionIntegrityAuthToken: `v1.${'b'.repeat(64)}`,
  characterCardPath: '',
  dataDir: './data',
  databasePath: '',
  sessionHistoryBudgetPct: 6,
  memoryRetrievalBudgetPct: 2,
  sessionMessageLimit: 30,
  memoryRetrievalLimit: 15,
  extractionInterval: 5,
  primaryMaxTokens: 16384,
  extractionMaxTokens: 8192,
  maintenanceIntervalMs: 300_000,
  defaultContextWindow: 128_000,
  extractionThresholdPct: 30,
  compactionThresholdPct: 70,
  modelRoster: {
    chat: { model: 'test-model', provider: 'test', maxTokens: 16384, contextWindow: 128_000 },
  },
};

const TEST_COMPANION_ID = '11111111-1111-4111-8111-111111111111';

const testCard: CharacterCardV2 = {
  spec: 'chara_card_v2',
  spec_version: '2.0',
  data: {
    name: 'ApiTestBot',
    description: 'API test character',
    personality: 'Calm',
    scenario: '',
    first_mes: '',
    mes_example: '',
    system_prompt: '',
    post_history_instructions: '',
    tags: ['test'],
    creator: 'tester',
  },
};

const testEmbeddingService: EmbeddingProviderPort = {
  dims: 3,
  embed: async (text: string) => {
    const normalized = text.trim().toLowerCase();
    return new Float32Array([
      Math.min(1, Math.max(0.1, normalized.length / 50)),
      normalized.includes('memory') ? 0.9 : 0.2,
      normalized.includes('session') ? 0.8 : 0.3,
    ]);
  },
  embedBatch: async (texts: string[]) => Promise.all(texts.map(text => testEmbeddingService.embed(text))),
};

const GARDEN_TEST_SUBJECT_ID = 'primary-user';

function insertGardenTestMemory(
  store: InMemoryMemoryStore,
  memory: PurrMemory,
  embedding: Float32Array,
): void {
  store.insertMemory({
    ...memory,
    provenance: {
      ...(memory.provenance ?? {}),
      subjectContactId: GARDEN_TEST_SUBJECT_ID,
    },
  }, embedding);
}

describe('AdminServer JSON API routes', () => {
  let tempDir: string;
  let eventBus: EventBus;
  let memoryStore: InMemoryMemoryStore;
  let memoryStorePort: MemoryStorePort;
  let episodicStore: EpisodicStorePort;
  let sessionStore: SessionStore;
  let sessionManager: SessionManager;
  let scheduler: Scheduler;
  let shardManager: ShardManager;
  let foldReviewController: ShardFoldReviewController;
  let contactStore: ContactStorePort;
  let concernStore: ConcernStorePort;
  let promptStore: PromptLayerStore;
  let promptRegistry: PromptRegistryStore;
  let cardVersionStore: CharacterCardVersionStore;
  let server: AdminServer;
  let port: number;
  let refreshModelsSpy: ReturnType<typeof vi.fn>;
  let refreshCapabilitiesSpy: ReturnType<typeof vi.fn>;
  let invalidateSkillsSpy: ReturnType<typeof vi.fn>;
  let updateSkillSpy: ReturnType<typeof vi.fn>;
  const token = 'test-admin-token-6f82db13a507e9c4b1062ad9';
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'admin-api-test-'));
    refreshModelsSpy = vi.fn();
    refreshCapabilitiesSpy = vi.fn();
    invalidateSkillsSpy = vi.fn();
    updateSkillSpy = vi.fn();
    testConfig.runtimeHooks = {
      refreshModels: refreshModelsSpy,
      refreshCapabilities: refreshCapabilitiesSpy,
    };
    testConfig.capabilityTier = 'autonomous';
    testConfig.dataDir = tempDir;
    testConfig.characterCardPath = join(tempDir, 'character.json');
    writeFileSync(testConfig.characterCardPath, `${JSON.stringify(testCard, null, 2)}\n`, 'utf-8');
    // Owner files must pre-exist: services fail closed on missing owner
    // files rather than seeding them implicitly. Bootstrap from the repo's
    // seed templates exactly as a deployment would.
    writeFileSync(
      join(tempDir, 'settings.json'),
      `${JSON.stringify({ embeddingProvider: 'transformers', transformersModel: 'test-model', embeddingDims: 2, sessionHistoryBudgetPct: testConfig.sessionHistoryBudgetPct }, null, 2)}\n`,
      'utf-8',
    );
    for (const ownerFile of ['models', 'providers', 'scheduler', 'capability-tier', 'trust-policy', 'charge-policy', 'backup', 'skills']) {
      copyFileSync(
        join(process.cwd(), 'config', `${ownerFile}.seed.json`),
        join(tempDir, `${ownerFile}.json`),
      );
    }
    const sessionsDir = join(tempDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });

    eventBus = new EventBus();
    memoryStore = new InMemoryMemoryStore();
    memoryStorePort = memoryStore.asPort();
    episodicStore = new PostgresEpisodicStore(
      new FakeEpisodicPool() as unknown as Pool,
      { now: () => new Date('2026-06-29T12:00:00.000Z') },
    );
    sessionStore = openSessionStore(sessionsDir);
    sessionManager = new SessionManager(sessionStore, testConfig, eventBus);
    scheduler = new Scheduler(eventBus);
    ({ store: contactStore } = await createTestPostgresContactStore('primary-user'));
    concernStore = createPostgresIntentionPortsFromPool(
      new FakeIntentionPool() as unknown as Pool,
      { now: () => new Date('2026-06-29T12:00:00.000Z') },
    ).concernStore;
    promptStore = new PromptLayerStore(
      join(tempDir, 'prompt-layers.json'),
      join(tempDir, 'prompt-history.jsonl'),
    );
    promptStore.seedFromCharacterCard('Base prompt');
    writeFileSync(join(tempDir, 'prompt-registry.json'), JSON.stringify([
      {
        key: EXTRACTION_PROMPT_KEY,
        text: getDefaultPromptText(EXTRACTION_PROMPT_KEY),
        description: 'Memory extraction system prompt.',
        consumers: ['src/memory/extraction.ts'],
        version: 1,
        updatedAt: new Date().toISOString(),
        updatedBy: 'system',
        checksum: 'seed',
      },
      {
        key: COMPACTION_SUMMARY_PROMPT_KEY,
        text: getDefaultPromptText(COMPACTION_SUMMARY_PROMPT_KEY),
        description: 'Session compaction system prompt.',
        consumers: ['src/session/manager.ts'],
        version: 1,
        updatedAt: new Date().toISOString(),
        updatedBy: 'system',
        checksum: 'seed',
      },
      {
        key: RECENT_CONTACT_SHAPE_SYNTHESIS_PROMPT_KEY,
        text: getDefaultPromptText(RECENT_CONTACT_SHAPE_SYNTHESIS_PROMPT_KEY),
        description: 'Canonical Recent Contact Shape synthesis prompt.',
        consumers: ['src/memory/extraction.ts'],
        version: 1,
        updatedAt: new Date().toISOString(),
        updatedBy: 'system',
        checksum: 'seed',
      },
    ]), 'utf-8');
    promptRegistry = new PromptRegistryStore(
      join(tempDir, 'prompt-registry.json'),
      join(tempDir, 'prompt-registry-history.jsonl'),
    );
    cardVersionStore = new CharacterCardVersionStore(
      testConfig.characterCardPath,
      join(tempDir, 'character-card-history.jsonl'),
    );

    scheduler.register({
      id: 'test-task',
      name: 'Test Task',
      type: 'every',
      intervalMs: 60_000,
      handler: () => {},
      state: 'idle',
    });

    const mockLlmProvider = { stream: vi.fn(), complete: vi.fn() } as unknown as LLMProviderPort;
    foldReviewController = new ShardFoldReviewController(
      join(tempDir, 'state', 'shard-fold-reviews.json'),
      new MemoryWriter(memoryStorePort, testEmbeddingService),
    );
    shardManager = new ShardManager({
      snapshotParentCapabilityGrant: () => ({
        tier: 'custom',
        customTokens: ['shard.spawn'],
        grantedTokens: ['shard.spawn'],
      }),
      eventBus,
      llmProvider: mockLlmProvider,
      sessionStore,
      embeddingService: testEmbeddingService,
      memoryProvider: null,
      config: testConfig,
      parentSystemPrompt: '',
      foldReviewController,
    });
    const adaptiveToolsStateProvider = {
      getAdaptiveToolRuntimeState: () => ({
        generatedAt: 1_701_234_567_890,
        coreTools: ['tool_search', 'toolset'],
        extendedTools: ['repo_status', 'repo_diff', 'notify'],
        promotedToolsConfigured: ['repo_status', 'notify'],
        promotedToolsActive: ['repo_status', 'notify'],
        promotedToolsSkipped: [],
        activeTools: [
          { toolName: 'tool_search', source: 'core' },
          { toolName: 'toolset', source: 'core' },
          { toolName: 'repo_status', source: 'extended' },
          { toolName: 'notify', source: 'extended' },
          { toolName: 'repo_diff', source: 'extended' },
        ],
        lastSnapshot: null,
      }),
      getToolCatalogSnapshot: () => ({
        generatedAt: 1_701_234_567_890,
        tools: [
          {
            name: 'tool_search',
            description: 'Look up long-form documentation for the callable tool catalog.',
            scope: 'core',
          },
          {
            name: 'toolset',
            description: 'Inspect the callable catalog and manage presentation-order pins.',
            scope: 'core',
          },
          {
            name: 'repo_status',
            description: 'Show working tree status of the substrate repo.',
            scope: 'extended',
            wiringMeta: {
              requiredGatewayMethods: ['git.status'],
            },
          },
          {
            name: 'repo_diff',
            description: 'Show file diffs in the working tree.',
            scope: 'extended',
            wiringMeta: {
              requiredGatewayMethods: ['git.diff'],
            },
          },
          {
            name: 'notify',
            description: 'Unified notification surface for operator briefs, lightweight outbound sends, and approval escalation.',
            scope: 'extended',
            wiringMeta: {
              requiredServices: ['ntfy'],
              requiredGatewayMethods: ['discord.send', 'notify.ntfy'],
            },
          },
        ],
      }),
    };
    const toolHealthProvider = {
      getRuntimeServiceHealth: async () => ({
        checkedAt: 1_701_234_567_999,
        services: [
          {
            serviceId: 'gateway',
            status: 'healthy',
            detail: 'Gateway ready.',
            checkedAt: 1_701_234_567_999,
          },
          {
            serviceId: 'vault',
            status: 'not_applicable',
            detail: 'External Obsidian vault bridge is disabled in this runtime.',
            checkedAt: 1_701_234_567_999,
          },
          {
            serviceId: 'ntfy',
            status: 'degraded',
            detail: 'Gateway ntfy notifier is configured, but the last send failed: 503 Service Unavailable',
            checkedAt: 1_701_234_567_999,
            lastFailure: {
              message: '503 Service Unavailable',
              at: 1_701_234_567_995,
              scope: 'notify.ntfy',
            },
          },
        ],
      }),
      releaseMcp: async (serverId?: string) => ({
        released: true as const,
        ...(serverId ? { serverId } : {}),
      }),
    };

    port = await allocatePort();
    const services = createInProcessGardenAdminContract({
      env: {},
      memoryStore: memoryStorePort,
      legacyMemorySubjectAccessContext: {
        viewerContactId: GARDEN_TEST_SUBJECT_ID,
      },
      episodicStore,
      sessionStore,
      sessionManager,
      scheduler,
      shardManager,
      eventBus,
      characterCard: testCard,
      config: testConfig,
      embeddingService: testEmbeddingService,
      contactStore,
      concernStore,
      promptState: createPromptStatePort({
        layers: promptStore,
        registry: promptRegistry,
      }),
      cardVersionStore,
      adaptiveToolsStateProvider,
      toolHealthProvider,
      skillsRuntime: fromPartial<SkillsRuntime>({
        getSnapshot: () => null,
        listManaged: async () => ({ managed: [], skipped: [] }),
        createSkill: vi.fn(),
        updateSkill: updateSkillSpy,
        deleteSkill: vi.fn(),
        invalidate: invalidateSkillsSpy,
      }),
    });
    server = new AdminServer({
      port,
      token,
      allowInsecureWithoutToken: false,
      eventBus,
      config: testConfig,
      services,
    });

    await server.init();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    rmSync(tempDir, { recursive: true, force: true });
    testConfig.runtimeHooks = undefined;
    testConfig.capabilityTier = undefined;
  });

  it('enforces auth on JSON API routes', async () => {
    const unauthorized = await request(port, 'GET', '/api/admin/dashboard');
    expect(unauthorized.status).toBe(401);

    const authorized = await request(port, 'GET', '/api/admin/dashboard', undefined, authHeaders);
    expect(authorized.status).toBe(200);
    const payload = JSON.parse(authorized.body) as { stats: { memoryTotal: number } };
    expect(payload.stats.memoryTotal).toBeGreaterThanOrEqual(0);
  });

  it('reads and toggles only the authenticated Garden companion skills owner file', async () => {
    const companionBDir = join(tempDir, 'companion-b');
    mkdirSync(companionBDir, { recursive: true });
    const baseline = loadSkillsConfig(tempDir);
    saveSkillsConfig(tempDir, {
      ...baseline,
      disabledSkills: ['calendar'],
    });
    saveSkillsConfig(companionBDir, {
      ...baseline,
      disabledSkills: ['email'],
    });
    const companionBBefore = readFileSync(join(companionBDir, 'skills.json'), 'utf8');

    const unauthorized = await request(port, 'GET', '/api/admin/skills');
    expect(unauthorized.status).toBe(401);

    const listed = await request(port, 'GET', '/api/admin/skills', undefined, authHeaders);
    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body)).toMatchObject({
      snapshot: null,
      managed: [],
      disabledSkills: ['calendar'],
    });

    const toggled = await request(
      port,
      'POST',
      '/api/admin/skills/toggle',
      JSON.stringify({ name: 'calendar' }),
      authHeaders,
    );
    expect(toggled.status).toBe(200);
    expect(JSON.parse(toggled.body)).toEqual({
      ok: true,
      name: 'calendar',
      enabled: true,
    });
    expect(loadSkillsConfig(tempDir).disabledSkills).toEqual([]);
    expect(readFileSync(join(companionBDir, 'skills.json'), 'utf8')).toBe(companionBBefore);
    expect(invalidateSkillsSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses a managed skill save that omits the version it was built from', async () => {
    const response = await request(
      port,
      'PATCH',
      '/api/admin/skills',
      JSON.stringify({ name: 'gardening', content: '# revised\n' }),
      authHeaders,
    );

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toEqual({
      error: 'expectedVersion must be the positive integer version this edit was based on',
    });
    expect(updateSkillSpy).not.toHaveBeenCalled();
    expect(invalidateSkillsSpy).not.toHaveBeenCalled();
  });

  it('answers a lost managed skill compare-and-swap with a typed 409 reload hint', async () => {
    updateSkillSpy.mockImplementation(() => {
      throw new SkillVersionConflictError('gardening', 3, 5);
    });

    const response = await request(
      port,
      'PATCH',
      '/api/admin/skills',
      JSON.stringify({ name: 'gardening', content: '# revised\n', expectedVersion: 3 }),
      authHeaders,
    );

    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({
      error: expect.stringContaining('expected v3, found v5'),
      code: 'skill_version_conflict',
      skillName: 'gardening',
      expectedVersion: 3,
      currentVersion: 5,
      reloadRequired: true,
    });
    expect(updateSkillSpy).toHaveBeenCalledWith({
      name: 'gardening',
      content: '# revised\n',
      expectedVersion: 3,
    });
    // The refused write must not invalidate the snapshot cache: nothing changed.
    expect(invalidateSkillsSpy).not.toHaveBeenCalled();
  });

  it('threads the operator base version through an accepted managed skill save', async () => {
    updateSkillSpy.mockImplementation(() => ({
      name: 'gardening',
      description: 'Tend the beds',
      category: 'custom',
      version: 4,
      content: '# revised\n',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    }));

    const response = await request(
      port,
      'PATCH',
      '/api/admin/skills',
      JSON.stringify({
        name: 'gardening',
        content: '# revised\n',
        description: 'Tend the beds',
        expectedVersion: 3,
      }),
      authHeaders,
    );

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ ok: true, skill: { version: 4 } });
    expect(updateSkillSpy).toHaveBeenCalledWith({
      name: 'gardening',
      content: '# revised\n',
      description: 'Tend the beds',
      expectedVersion: 3,
    });
    expect(invalidateSkillsSpy).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the current companion skills owner file is missing or malformed', async () => {
    rmSync(join(tempDir, 'skills.json'));

    const missing = await request(port, 'GET', '/api/admin/skills', undefined, authHeaders);
    expect(missing.status).toBe(500);

    writeFileSync(join(tempDir, 'skills.json'), '{"enabled":"invalid"}\n', 'utf8');
    const malformed = await request(
      port,
      'POST',
      '/api/admin/skills/toggle',
      JSON.stringify({ name: 'calendar' }),
      authHeaders,
    );
    expect(malformed.status).toBe(400);
    expect(JSON.parse(malformed.body)).toEqual(expect.objectContaining({
      error: expect.stringContaining('Invalid skills config'),
    }));
    expect(invalidateSkillsSpy).not.toHaveBeenCalled();
  });

  it('exposes Garden concern management actions', async () => {
    const active = await concernStore.create({
      text: 'Inspect medication reminder pressure',
      priority: 'high',
      expiresAt: '2026-06-29T18:00:00.000Z',
    });
    await new ReflectionJournalStore(resolveConcernResolutionArcJournalPath(tempDir)).appendOnce(
      'concern-arc-generation-garden-1',
      {
        templateId: 'concern_arc',
        templateName: 'Concern Arc',
        prompt: 'PRIVATE PROMPT TEXT',
        reflection: 'PRIVATE REFLECTION TEXT',
        channelId: 'internal:concern-resolution',
        mode: 'agent',
        createdAt: '2026-06-29T11:00:00.000Z',
        substrateBoundary: 'concern-resolution-arc',
        substrateProvenanceRefs: [`concern:${active.id}`, 'decision:garden-1'],
        concernArc: {
          concernId: active.id,
          resolutionGenerationId: 'generation-garden-1',
          formationVAD: { valence: -0.2, arousal: 0.4, dominance: -0.1 },
          resolutionVAD: { valence: 0.3, arousal: 0.1, dominance: 0.2 },
          reliefDelta: { valence: 0.5, arousal: -0.3, dominance: 0.3 },
          source: 'decision',
        },
      },
    );
    await concernStore.create({
      text: 'Resolve stale hydration reminder',
      status: 'watching',
      createdAt: '2026-06-29T08:00:00.000Z',
      expiresAt: '2026-06-29T09:00:00.000Z',
    });

    const listed = await request(port, 'GET', '/api/admin/concerns?includeExpired=true', undefined, authHeaders);
    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body)).toMatchObject({
      concerns: [
        expect.objectContaining({ id: active.id, text: 'Inspect medication reminder pressure' }),
        expect.objectContaining({ text: 'Resolve stale hydration reminder' }),
      ],
    });

    const arcs = await request(
      port,
      'GET',
      `/api/admin/concerns/${encodeURIComponent(active.id)}/arcs?provenanceRef=${encodeURIComponent('decision:garden-1')}`,
      undefined,
      authHeaders,
    );
    expect(arcs.status).toBe(200);
    expect(arcs.body).not.toContain('PRIVATE PROMPT TEXT');
    expect(arcs.body).not.toContain('PRIVATE REFLECTION TEXT');
    expect(JSON.parse(arcs.body)).toEqual({
      arcs: [expect.objectContaining({
        arc: expect.objectContaining({
          concernId: active.id,
          resolutionGenerationId: 'generation-garden-1',
        }),
        provenanceRefs: [`concern:${active.id}`, 'decision:garden-1'],
      })],
    });

    const sweep = await request(
      port,
      'POST',
      '/api/admin/concerns/resolve-stale',
      JSON.stringify({
        asOf: '2026-06-29T12:00:00.000Z',
        evidenceRefs: [{ kind: 'operator', ref: 'garden:stale-sweep' }],
      }),
      authHeaders,
    );
    expect(sweep.status).toBe(200);
    expect(JSON.parse(sweep.body)).toMatchObject({
      ok: true,
      concerns: [expect.objectContaining({
        text: 'Resolve stale hydration reminder',
        status: 'resolved',
      })],
    });

    const suppress = await request(
      port,
      'POST',
      `/api/admin/concerns/${encodeURIComponent(active.id)}/suppress`,
      JSON.stringify({ outcome: 'Operator suppressed this thread.', evidenceRef: 'garden:manual-suppress' }),
      authHeaders,
    );
    expect(suppress.status).toBe(200);
    expect(JSON.parse(suppress.body)).toMatchObject({
      ok: true,
      concerns: [expect.objectContaining({
        id: active.id,
        status: 'suppressed',
        resolutionOutcome: 'Operator suppressed this thread.',
      })],
    });

    const promptFacing = await request(port, 'GET', '/api/admin/concerns', undefined, authHeaders);
    expect(promptFacing.status).toBe(200);
    expect(JSON.parse(promptFacing.body)).toEqual({ concerns: [] });
  });

  it('lists and fetches persisted shard fold reviews on the canonical admin shard routes', async () => {
    const shardId = 'shard-admin-review-1';
    const lineage = buildShardLineageEnvelope({
      kind: 'spawn',
      coreCompanionId: TEST_COMPANION_ID,
      shardId,
      shardChannelId: `shard:${shardId}`,
      sourceMessage: {
        id: shardId,
        channelId: `shard:${shardId}`,
        channelType: 'api',
        authorId: TEST_COMPANION_ID,
        authorName: 'ApiTestBot',
        timestamp: new Date(1_710_000_000_000),
      },
    });
    const stagedOutputs = resolveStagedShardMemoryOutputs(
      { channelId: 'api:admin-review', task: 'seed shard review', lineage },
      'memory_import_batch',
      'admin-import-call',
      {
        records: [{
          text: 'Partner is nervous about tomorrow.',
          type: 'emotional',
          tags: 'relationship,partner',
          sensitivity: 'intimate',
        }],
      },
    );
    const artifactReturn = createArtifactReturnPort().collectArtifactReturn({
      lineage,
      turnIndex: 1,
      turnMessageId: shardId,
      attachments: [{
        url: 'https://images.example.test/admin-review.png',
        contentType: 'image/png',
        name: 'admin-review.png',
      }],
    });
    await foldReviewController.recordPendingMemoryCandidates({
      shardId,
      channelId: 'api:admin-review',
      task: 'seed shard review',
      lineage,
      outputs: stagedOutputs,
    });
    await foldReviewController.recordArtifactReturn({
      shardId,
      channelId: 'api:admin-review',
      task: 'seed shard review',
      lineage,
      artifactReturn: artifactReturn!,
    });

    const listRes = await request(port, 'GET', '/api/admin/shards', undefined, authHeaders);
    expect(listRes.status).toBe(200);
    const listPayload = JSON.parse(listRes.body) as {
      reviews: Array<{
        shardId: string;
        reviewState: string;
        pendingMemoryCount: number;
        pendingArtifactCount: number;
        emotionalOrRelational: boolean;
      }>;
    };
    expect(listPayload.reviews).toEqual(expect.arrayContaining([
      expect.objectContaining({
        shardId,
        reviewState: 'pending',
        pendingMemoryCount: 1,
        pendingArtifactCount: 1,
        emotionalOrRelational: true,
      }),
    ]));

    const detailRes = await request(port, 'GET', `/api/admin/shards/${shardId}`, undefined, authHeaders);
    expect(detailRes.status).toBe(200);
    const detailPayload = JSON.parse(detailRes.body) as {
      shardId: string;
      memoryItems: unknown[];
      artifactItems: unknown[];
      validationPath: string;
    };
    expect(detailPayload.shardId).toBe(shardId);
    expect(detailPayload.validationPath).toBe(`/api/admin/shards/${shardId}`);
    expect(detailPayload.memoryItems).toHaveLength(1);
    expect(detailPayload.artifactItems).toHaveLength(1);
  });

  it('approves and denies shard fold reviews through the admin routes', async () => {
    const approveShardId = 'shard-admin-review-approve';
    const approveLineage = buildShardLineageEnvelope({
      kind: 'spawn',
      coreCompanionId: TEST_COMPANION_ID,
      shardId: approveShardId,
      shardChannelId: `shard:${approveShardId}`,
      sourceMessage: {
        id: approveShardId,
        channelId: `shard:${approveShardId}`,
        channelType: 'api',
        authorId: TEST_COMPANION_ID,
        authorName: 'ApiTestBot',
        timestamp: new Date(1_710_000_000_100),
      },
    });
    await foldReviewController.recordPendingMemoryCandidates({
      shardId: approveShardId,
      channelId: 'api:admin-review',
      task: 'approve shard review',
      lineage: approveLineage,
      outputs: resolveStagedShardMemoryOutputs(
        { channelId: 'api:admin-review', task: 'approve shard review', lineage: approveLineage },
        'memory_import_batch',
        'approve-import-call',
        {
          records: [{
            text: 'Remember the migration rollback steps.',
            type: 'procedural',
            tags: 'runbook',
          }],
        },
      ),
    });

    const approveRes = await request(
      port,
      'POST',
      `/api/admin/shards/${approveShardId}/review`,
      JSON.stringify({ decision: 'approve', actor: 'operator:test', note: 'approve import' }),
      authHeaders,
    );
    expect(approveRes.status).toBe(200);
    const approvePayload = JSON.parse(approveRes.body) as {
      ok: boolean;
      review?: {
        reviewState: string;
        memoryItems: Array<{ reviewState: string; promotedMemoryId?: string }>;
        lastReviewedBy?: string;
      };
    };
    expect(approvePayload.ok).toBe(true);
    expect(approvePayload.review).toMatchObject({
      reviewState: 'approved',
      lastReviewedBy: 'operator:test',
      memoryItems: [
        expect.objectContaining({
          reviewState: 'approved',
        }),
      ],
    });
    const promotedMemory = await memoryStore.listActiveMemories({ limit: 10 });
    expect(promotedMemory.some(memory => memory.text === 'Remember the migration rollback steps.')).toBe(true);

    const denyShardId = 'shard-admin-review-deny';
    const denyLineage = buildShardLineageEnvelope({
      kind: 'spawn',
      coreCompanionId: TEST_COMPANION_ID,
      shardId: denyShardId,
      shardChannelId: `shard:${denyShardId}`,
      sourceMessage: {
        id: denyShardId,
        channelId: `shard:${denyShardId}`,
        channelType: 'api',
        authorId: TEST_COMPANION_ID,
        authorName: 'ApiTestBot',
        timestamp: new Date(1_710_000_000_200),
      },
    });
    await foldReviewController.recordPendingMemoryCandidates({
      shardId: denyShardId,
      channelId: 'api:admin-review',
      task: 'deny shard review',
      lineage: denyLineage,
      outputs: resolveStagedShardMemoryOutputs(
        { channelId: 'api:admin-review', task: 'deny shard review', lineage: denyLineage },
        'memory_import_batch',
        'deny-import-call',
        {
          records: [{
            text: 'Do not promote this review candidate.',
            type: 'semantic',
          }],
        },
      ),
    });

    const denyRes = await request(
      port,
      'POST',
      `/api/admin/shards/${denyShardId}/review`,
      JSON.stringify({ decision: 'deny', actor: 'operator:test' }),
      authHeaders,
    );
    expect(denyRes.status).toBe(200);
    const denyPayload = JSON.parse(denyRes.body) as {
      ok: boolean;
      review?: {
        reviewState: string;
        memoryItems: Array<{ reviewState: string }>;
      };
    };
    expect(denyPayload.ok).toBe(true);
    expect(denyPayload.review).toMatchObject({
      reviewState: 'rejected',
      memoryItems: [
        expect.objectContaining({
          reviewState: 'rejected',
        }),
      ],
    });
    const allMemories = await memoryStore.listActiveMemories({ limit: 20 });
    expect(allMemories.some(memory => memory.text === 'Do not promote this review candidate.')).toBe(false);
  });

  it('returns no-store dashboard responses and visibly unavailable durable usage without Postgres', async () => {
    const res = await request(port, 'GET', '/api/admin/dashboard?costWindow=quarter', undefined, authHeaders);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const payload = JSON.parse(res.body) as {
      stats: {
        modelUsage: {
          selected: string;
          usage: unknown;
          freshness: {
            state: string;
            source: string;
            refreshedAtMs: number | null;
          };
        };
      };
    };
    expect(payload.stats.modelUsage).toMatchObject({
      selected: 'quarter',
      usage: null,
      freshness: {
        state: 'unavailable',
        source: 'postgres_model_usage',
        refreshedAtMs: null,
      },
    });
  });

  it('returns active-session context pressure and fails closed when active-session telemetry is missing', async () => {
    sessionManager.setActiveContextSession('discord:active-session');

    await eventBus.emit('agent.turn.usage', {
      message: {
        id: 'active-session-pressure',
        channelId: 'api:operator',
        channelType: 'api',
        authorId: 'operator',
        authorName: 'Operator',
        content: 'session pressure sample',
        timestamp: new Date(),
      },
      usage: {
        inputTokens: 120,
        outputTokens: 40,
        cacheReadTokens: 5,
        llmCalls: 1,
        toolCalls: 0,
        contextUtilization: 61.7,
        estimatedCostUsd: 0.001,
      },
    });

    let res = await request(port, 'GET', '/api/admin/dashboard', undefined, authHeaders);
    expect(res.status).toBe(200);
    let payload = JSON.parse(res.body) as {
      stats: {
        transientSessionTelemetry: {
          activeSessionContextPressure: {
            sessionId: string | null;
            utilizationPct: number;
            hasTelemetry: boolean;
          };
        };
      };
    };
    expect(payload.stats.transientSessionTelemetry.activeSessionContextPressure).toEqual({
      sessionId: 'discord:active-session',
      utilizationPct: 61.7,
      hasTelemetry: true,
    });

    sessionManager.setActiveContextSession('discord:no-telemetry');
    res = await request(port, 'GET', '/api/admin/dashboard', undefined, authHeaders);
    expect(res.status).toBe(200);
    payload = JSON.parse(res.body) as {
      stats: {
        transientSessionTelemetry: {
          activeSessionContextPressure: {
            sessionId: string | null;
            utilizationPct: number;
            hasTelemetry: boolean;
          };
        };
      };
    };
    expect(payload.stats.transientSessionTelemetry.activeSessionContextPressure).toEqual({
      sessionId: 'discord:no-telemetry',
      utilizationPct: 0,
      hasTelemetry: false,
    });
  });

  it('rejects invalid dashboard costWindow query values', async () => {
    const res = await request(port, 'GET', '/api/admin/dashboard?costWindow=all-time', undefined, authHeaders);
    expect(res.status).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
    const payload = JSON.parse(res.body) as { error: string };
    expect(payload.error).toBe(
      'Invalid costWindow query parameter. Expected today, week, month, or quarter.',
    );
  });

  it('includes cadence fields for recurring tasks in /api/admin/scheduler', async () => {
    scheduler.register({
      id: 'cadence-hourly',
      name: 'Cadence Hourly Task',
      type: 'every',
      intervalMs: 60_000,
      handler: () => {},
      state: 'idle',
      cadence: {
        kind: 'hourly',
        minute: 15,
        timezone: 'utc',
      },
    } as Parameters<Scheduler['register']>[0] & {
      cadence: { kind: 'hourly'; minute: number; timezone: string };
    });

    const res = await request(port, 'GET', '/api/admin/scheduler', undefined, authHeaders);
    expect(res.status).toBe(200);
    const payload = JSON.parse(res.body) as {
      tasks: Array<{
        id: string;
        type: string;
        cadence?: { kind: string; hour?: number; minute: number; timezone?: string };
      }>;
    };

    expect(payload.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'cadence-hourly',
        type: 'every',
        cadence: {
          kind: 'hourly',
          minute: 15,
          timezone: 'utc',
        },
      }),
    ]));
  });

  it('accepts cadence updates on PATCH /api/admin/scheduler/tasks/:taskId', async () => {
    const res = await request(
      port,
      'PATCH',
      '/api/admin/scheduler/tasks/test-task',
      JSON.stringify({
        cadence: {
          kind: 'daily',
          hour: 6,
          minute: 30,
          timezone: 'utc',
        },
      }),
      authHeaders,
    );

    expect(res.status).toBe(200);
    const payload = JSON.parse(res.body) as { ok: boolean; message: string };
    expect(payload.ok).toBe(true);
    expect(payload.message).toContain('updated');
  });

  it('round-trips recurring cadence on POST /api/admin/scheduler/tasks + GET /api/admin/scheduler', async () => {
    const createRes = await request(
      port,
      'POST',
      '/api/admin/scheduler/tasks',
      JSON.stringify({
        id: 'cadence-created-task',
        name: 'Cadence Created Task',
        type: 'every',
        intervalMs: 120_000,
        cadence: {
          kind: 'daily',
          hour: 9,
          minute: 5,
          timezone: 'utc',
        },
      }),
      authHeaders,
    );
    expect(createRes.status).toBe(201);
    const createPayload = JSON.parse(createRes.body) as { ok: boolean; message: string };
    expect(createPayload.ok).toBe(true);

    const getRes = await request(port, 'GET', '/api/admin/scheduler', undefined, authHeaders);
    expect(getRes.status).toBe(200);
    const getPayload = JSON.parse(getRes.body) as {
      tasks: Array<{
        id: string;
        type: string;
        cadence?: { kind: string; hour?: number; minute: number; timezone?: string };
      }>;
    };

    expect(getPayload.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'cadence-created-task',
        type: 'every',
        cadence: {
          kind: 'daily',
          hour: 9,
          minute: 5,
          timezone: 'utc',
        },
      }),
    ]));
  });

  it('rejects invalid cadence payloads on PATCH /api/admin/scheduler/tasks/:taskId', async () => {
    const invalidCadenceCases: Array<[cadence: Record<string, unknown>, errorFragment: string]> = [
      [{ kind: 'monthly', minute: 0 }, 'cadence.kind'],
      [{ kind: 'daily', hour: 24, minute: 0, timezone: 'utc' }, 'cadence.hour'],
      [{ kind: 'hourly', minute: 60, timezone: 'utc' }, 'cadence.minute'],
      [{ kind: 'daily', hour: 8, minute: 0, timezone: 'Not/AZone' }, 'cadence.timezone'],
    ];

    for (const [cadence, errorFragment] of invalidCadenceCases) {
      const res = await request(
        port,
        'PATCH',
        '/api/admin/scheduler/tasks/test-task',
        JSON.stringify({ cadence }),
        authHeaders,
      );

      expect(res.status).toBe(400);
      const payload = JSON.parse(res.body) as { ok: boolean; message: string };
      expect(payload.ok).toBe(false);
      expect(payload.message).toContain(errorFragment);
    }
  });

  it('rejects invalid cadence payloads on POST /api/admin/scheduler/tasks', async () => {
    const invalidCadenceCases: Array<[cadence: Record<string, unknown>, errorFragment: string]> = [
      [{ kind: 'monthly', minute: 0 }, 'cadence.kind'],
      [{ kind: 'daily', hour: 24, minute: 0, timezone: 'utc' }, 'cadence.hour'],
      [{ kind: 'hourly', minute: 60, timezone: 'utc' }, 'cadence.minute'],
      [{ kind: 'daily', hour: 8, minute: 0, timezone: 'Not/AZone' }, 'cadence.timezone'],
    ];

    for (const [index, [cadence, errorFragment]] of invalidCadenceCases.entries()) {
      const res = await request(
        port,
        'POST',
        '/api/admin/scheduler/tasks',
        JSON.stringify({
          id: `invalid-cadence-task-${index}`,
          name: `Invalid cadence task ${index}`,
          type: 'every',
          intervalMs: 60_000,
          cadence,
        }),
        authHeaders,
      );

      expect(res.status).toBe(400);
      const payload = JSON.parse(res.body) as { ok: boolean; message: string };
      expect(payload.ok).toBe(false);
      expect(payload.message).toContain(errorFragment);
    }
  });

  it('persists reflection cadence updates from task PATCH into reflection policy', async () => {
    scheduler.register({
      id: 'reflection:whisper',
      name: 'Whisper',
      type: 'every',
      intervalMs: 3_600_000,
      handler: () => {},
      state: 'idle',
      cadence: {
        kind: 'hourly',
        minute: 0,
        timezone: 'local',
      },
    } as Parameters<Scheduler['register']>[0]);

    const patchRes = await request(
      port,
      'PATCH',
      '/api/admin/scheduler/tasks/reflection%3Awhisper',
      JSON.stringify({
        intervalMs: 86_400_000,
        enabled: false,
        cadence: {
          kind: 'daily',
          hour: 7,
          minute: 15,
          timezone: 'utc',
        },
      }),
      authHeaders,
    );
    expect(patchRes.status).toBe(200);
    const patchPayload = JSON.parse(patchRes.body) as { ok: boolean; message: string };
    expect(patchPayload.ok).toBe(true);

    const task = scheduler.getTask('reflection:whisper') as (ScheduledTask & {
      cadence?: { kind: string; hour?: number; minute?: number; timezone?: string };
    }) | undefined;
    expect(task?.state).toBe('paused');
    expect(task?.intervalMs).toBe(86_400_000);
    expect(task?.cadence).toEqual({
      kind: 'daily',
      hour: 7,
      minute: 15,
      timezone: 'utc',
    });

    const getRes = await request(port, 'GET', '/api/admin/scheduler', undefined, authHeaders);
    expect(getRes.status).toBe(200);
    const getPayload = JSON.parse(getRes.body) as {
      reflections: Array<{
        id: string;
        enabled: boolean;
        intervalMs: number;
        cadence?: { kind: string; hour?: number; minute?: number; timezone?: string };
      }>;
    };
    const daily = getPayload.reflections.find(reflection => reflection.id === 'daily-review');
    expect(daily).toMatchObject({
      id: 'daily-review',
      enabled: false,
      intervalMs: 86_400_000,
      cadence: {
        kind: 'daily',
        hour: 7,
        minute: 15,
        timezone: 'utc',
      },
    });
  });

  it('fails closed when reflection task has no matching policy template', async () => {
    scheduler.register({
      id: 'reflection:missing-template',
      name: 'Missing Template',
      type: 'every',
      intervalMs: 60_000,
      handler: () => {},
      state: 'idle',
    });

    const res = await request(
      port,
      'PATCH',
      '/api/admin/scheduler/tasks/reflection%3Amissing-template',
      JSON.stringify({ intervalMs: 120_000 }),
      authHeaders,
    );

    expect(res.status).toBe(400);
    const payload = JSON.parse(res.body) as { ok: boolean; message: string };
    expect(payload.ok).toBe(false);
    expect(payload.message).toContain('Reflection template "missing-template" not found');

    const task = scheduler.getTask('reflection:missing-template');
    expect(task?.intervalMs).toBe(60_000);
  });

  it('returns adaptive tool runtime state and recent adaptive telemetry', async () => {
    await eventBus.emit('agent.toolcall.end', {
      channelId: 'api-session',
      contentIndex: 0,
      toolCallId: 'contact-1',
      toolName: 'contact',
      arguments: { action: 'lookup', contactId: 'private-contact-id' },
      turnId: 'turn-contact-1',
      requestId: 'request-contact-1',
    });
    await eventBus.emit('agent.tool.end', {
      channelId: 'api-session',
      toolCallId: 'contact-1',
      toolName: 'contact',
      outcome: 'success',
      isError: false,
      turnId: 'turn-contact-1',
      requestId: 'request-contact-1',
    });
    await eventBus.emit('agent.tool.end', {
      channelId: 'api-session',
      toolCallId: 'notify-1',
      toolName: 'notify',
      outcome: 'execution_failure',
      isError: true,
      errorMessage: 'notify: failure (503 Service Unavailable).',
    });
    await eventBus.emit('agent.tools.adaptive.decision', {
      turnId: 'turn-adaptive-1',
      requestId: 'turn-adaptive-1',
      channelId: 'api-session',
      callType: 'chat',
      purpose: 'agent.tools.adaptive.decision',
      timestamp: Date.now(),
      toolName: 'repo_diff',
      source: 'extended',
      decision: 'active',
      reason: 'turn_active_set',
      taskKind: null,
      intent: 'dev',
    });
    await eventBus.emit('agent.tools.adaptive.snapshot', {
      turnId: 'turn-adaptive-1',
      requestId: 'turn-adaptive-1',
      channelId: 'api-session',
      callType: 'chat',
      purpose: 'agent.tools.adaptive.snapshot',
      timestamp: Date.now(),
      taskKind: null,
      intent: 'dev',
      tools: [
        { toolName: 'tool_search', source: 'core' },
        { toolName: 'toolset', source: 'core' },
        { toolName: 'repo_status', source: 'extended' },
        { toolName: 'repo_diff', source: 'extended' },
        { toolName: 'notify', source: 'extended' },
      ],
      skipped: [
        {
          toolName: 'repo_apply_patch',
          source: 'extended',
          reason: 'capability_denied',
          missingTokens: ['git.write'],
        },
      ],
      counts: {
        core: 2,
        extended: 3,
        total: 5,
      },
    });

    const adaptiveRes = await request(port, 'GET', '/api/admin/tools/adaptive', undefined, authHeaders);
    expect(adaptiveRes.status).toBe(200);
    const adaptivePayload = JSON.parse(adaptiveRes.body) as {
      state: {
        coreTools: string[];
        activeTools: Array<{ toolName: string; source: string }>;
      } | null;
      catalog: {
        tools: Array<{ name: string; scope: string }>;
      } | null;
      serviceHealth: Array<{ serviceId: string; status: string; lastFailure?: { message: string } }>;
      inventory: Array<{
        key: string;
        title: string;
        accent: string;
        tools: Array<{ name: string; scope: string }>;
      }>;
      toolHealth: Array<{
        name: string;
        health: { status: string };
        contexts: {
          chat: { status: string };
          internalHeartbeat: { status: string };
        };
      }>;
      recentFailures: Array<{ toolName: string; message: string }>;
      recentInvocations: Array<{
        toolName: string;
        action?: string;
        status: string;
        channelId: string;
      }>;
      recentTelemetry: Array<{
        type: 'decision' | 'snapshot';
        payload: Record<string, unknown>;
      }>;
    };

    expect(adaptivePayload.state).not.toBeNull();
    expect(adaptivePayload.state?.coreTools).toEqual(expect.arrayContaining(['tool_search', 'toolset']));
    expect(adaptivePayload.state?.activeTools).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'tool_search', source: 'core' }),
      expect.objectContaining({ toolName: 'toolset', source: 'core' }),
      expect.objectContaining({ toolName: 'repo_status', source: 'extended' }),
      expect.objectContaining({ toolName: 'repo_diff', source: 'extended' }),
      expect.objectContaining({ toolName: 'notify', source: 'extended' }),
    ]));
    expect(adaptivePayload.catalog?.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'tool_search', scope: 'core' }),
      expect.objectContaining({ name: 'toolset', scope: 'core' }),
      expect.objectContaining({ name: 'notify', scope: 'extended' }),
    ]));
    expect(adaptivePayload.inventory).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: 'control_surface',
        title: 'Control Surface',
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'tool_search' }),
          expect.objectContaining({ name: 'toolset' }),
        ]),
      }),
      expect.objectContaining({
        key: 'managed_toolset',
        title: 'Managed Toolset',
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'repo_status' }),
          expect.objectContaining({ name: 'repo_diff' }),
          expect.objectContaining({ name: 'notify' }),
        ]),
      }),
    ]));
    expect(adaptivePayload.serviceHealth).toEqual(expect.arrayContaining([
      expect.objectContaining({ serviceId: 'gateway', status: 'healthy' }),
      expect.objectContaining({
        serviceId: 'ntfy',
        status: 'degraded',
        lastFailure: expect.objectContaining({ message: '503 Service Unavailable' }),
      }),
    ]));
    expect(adaptivePayload.toolHealth).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'notify',
        health: expect.objectContaining({ status: 'degraded' }),
        contexts: expect.objectContaining({
          chat: expect.objectContaining({ status: 'active' }),
          internalHeartbeat: expect.objectContaining({ status: 'active' }),
        }),
      }),
      expect.objectContaining({
        name: 'repo_status',
        health: expect.objectContaining({ status: 'healthy' }),
      }),
    ]));
    expect(adaptivePayload.recentFailures).toEqual(expect.arrayContaining([
      expect.objectContaining({
        toolName: 'notify',
        message: 'notify: failure (503 Service Unavailable).',
      }),
    ]));
    expect(adaptivePayload.recentInvocations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        toolName: 'contact',
        action: 'lookup',
        status: 'ok',
        channelId: 'api-session',
      }),
    ]));
    expect(JSON.stringify(adaptivePayload.recentInvocations)).not.toContain('private-contact-id');
    expect(adaptivePayload.recentTelemetry).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'decision',
        payload: expect.objectContaining({
          toolName: 'repo_diff',
          source: 'extended',
          decision: 'active',
        }),
      }),
      expect.objectContaining({
        type: 'snapshot',
        payload: expect.objectContaining({
          tools: expect.arrayContaining([
            expect.objectContaining({ toolName: 'repo_status', source: 'extended' }),
          ]),
          skipped: expect.arrayContaining([
            expect.objectContaining({ toolName: 'repo_apply_patch', reason: 'capability_denied' }),
          ]),
        }),
      }),
    ]));

    const releaseRes = await request(
      port,
      'POST',
      '/api/admin/tools/mcp/release',
      JSON.stringify({ serverId: 'notes' }),
      authHeaders,
    );
    expect(releaseRes.status).toBe(200);
    expect(JSON.parse(releaseRes.body)).toEqual({ released: true, serverId: 'notes' });
  });

  it('supports memory list filters and detail fetch path for modal', async () => {
    const semanticTimestamp = Date.UTC(2026, 0, 10, 12, 0, 0);
    const episodicTimestamp = Date.UTC(2026, 1, 22, 9, 30, 0);
    insertGardenTestMemory(memoryStore, {
      id: 'api-mem-1',
      text: 'API semantic memory one',
      type: 'semantic',
      importance: 0.7,
      confidence: 0.9,
      emotionalValence: 0.1,
      salience: 0.5,
      sourceRef: 'api:test:1',
      extractedAt: semanticTimestamp,
      lastAccessed: semanticTimestamp,
      accessCount: 0,
      tags: ['api'],
      sensitivity: 'personal',
    }, new Float32Array([0.1, 0.2, 0.3]));
    insertGardenTestMemory(memoryStore, {
      id: 'api-mem-2',
      text: 'API episodic memory two',
      type: 'episodic',
      importance: 0.6,
      confidence: 0.8,
      emotionalValence: 0,
      salience: 0.6,
      sourceRef: 'api:test:2',
      extractedAt: episodicTimestamp,
      lastAccessed: episodicTimestamp,
      accessCount: 0,
      tags: ['api'],
      sensitivity: 'confidential',
      consentFlags: { allowRecall: false },
    }, new Float32Array([0.2, 0.3, 0.4]));
    insertGardenTestMemory(memoryStore, {
      id: 'api-mem-cf',
      text: 'Context feedback for turn test-turn. Score=0.88 bucket=high.',
      type: 'procedural',
      importance: 0.3,
      confidence: 0.4,
      emotionalValence: 0,
      salience: 0.1,
      sourceRef: 'source:context_feedback|turn:test-turn|score:0.88|model:test-model',
      extractedAt: Date.UTC(2026, 1, 25, 10, 0, 0),
      lastAccessed: Date.UTC(2026, 1, 25, 10, 0, 0),
      accessCount: 0,
      tags: ['context_feedback', 'procedural_learning'],
      sensitivity: 'public',
    }, new Float32Array([0.3, 0.2, 0.1]));

    const listRes = await request(port, 'GET', '/api/admin/memory?limit=1&offset=1', undefined, authHeaders);
    expect(listRes.status).toBe(200);
    const listPayload = JSON.parse(listRes.body) as {
      memories: Array<{ id: string }>;
      privacySummary: {
        activeMemoryCount: number;
        matchingMemoryCount: number;
        pageMemoryCount: number;
        highSensitivityCount: number;
        consentGatedCount: number;
        sensitivityCounts: Record<string, number>;
      };
    };
    expect(listPayload.memories).toHaveLength(1);
    expect(listPayload.memories.some(memory => memory.id === 'api-mem-cf')).toBe(false);
    expect(listPayload.privacySummary).toMatchObject({
      activeMemoryCount: 2,
      matchingMemoryCount: 2,
      pageMemoryCount: 1,
      highSensitivityCount: 1,
      consentGatedCount: 1,
      sensitivityCounts: {
        personal: 1,
        confidential: 1,
      },
    });

    const filteredRes = await request(port, 'GET', '/api/admin/memory?type=semantic', undefined, authHeaders);
    expect(filteredRes.status).toBe(200);
    const filteredPayload = JSON.parse(filteredRes.body) as { memories: Array<{ type: string }> };
    expect(filteredPayload.memories.every(memory => memory.type === 'semantic')).toBe(true);

    const sensitivityRes = await request(port, 'GET', '/api/admin/memory?sensitivity=confidential', undefined, authHeaders);
    expect(sensitivityRes.status).toBe(200);
    const sensitivityPayload = JSON.parse(sensitivityRes.body) as { memories: Array<{ sensitivity: string }> };
    expect(sensitivityPayload.memories).toHaveLength(1);
    expect(sensitivityPayload.memories[0]?.sensitivity).toBe('confidential');

    const dateRangeRes = await request(
      port,
      'GET',
      '/api/admin/memory?startDate=2026-01-01&endDate=2026-01-31',
      undefined,
      authHeaders,
    );
    expect(dateRangeRes.status).toBe(200);
    const dateRangePayload = JSON.parse(dateRangeRes.body) as { memories: Array<{ id: string }> };
    expect(dateRangePayload.memories).toHaveLength(1);
    expect(dateRangePayload.memories[0]?.id).toBe('api-mem-1');

    const combinedFilterRes = await request(
      port,
      'GET',
      '/api/admin/memory?type=episodic&sensitivity=confidential&startDate=2026-02-01&endDate=2026-02-28',
      undefined,
      authHeaders,
    );
    expect(combinedFilterRes.status).toBe(200);
    const combinedFilterPayload = JSON.parse(combinedFilterRes.body) as { memories: Array<{ id: string }> };
    expect(combinedFilterPayload.memories).toHaveLength(1);
    expect(combinedFilterPayload.memories[0]?.id).toBe('api-mem-2');

    const detailRes = await request(port, 'GET', '/api/admin/memory/api-mem-1', undefined, authHeaders);
    expect(detailRes.status).toBe(200);
    const detailPayload = JSON.parse(detailRes.body) as { memory: { id: string } };
    expect(detailPayload.memory.id).toBe('api-mem-1');

    const searchRes = await request(port, 'GET', '/api/admin/memory/search?q=memory', undefined, authHeaders);
    expect(searchRes.status).toBe(200);
    const searchPayload = JSON.parse(searchRes.body) as {
      results: Array<{ id: string }>;
      privacySummary: { highSensitivityCount: number; consentGatedCount: number };
    };
    expect(searchPayload.results.length).toBeGreaterThan(0);
    expect(searchPayload.results.some(memory => memory.id === 'api-mem-cf')).toBe(false);
    expect(searchPayload.privacySummary.highSensitivityCount).toBe(1);
    expect(searchPayload.privacySummary.consentGatedCount).toBe(1);

    const deleteRes = await request(port, 'DELETE', '/api/admin/memory/api-mem-2', undefined, authHeaders);
    expect(deleteRes.status).toBe(200);
    expect(memoryStore.getById('api-mem-2')?.supersededBy).toMatch(/^admin-/);

    const missingDelete = await request(port, 'DELETE', '/api/admin/memory/missing-id', undefined, authHeaders);
    expect(missingDelete.status).toBe(404);

    const badType = await request(port, 'GET', '/api/admin/memory?type=not-a-type', undefined, authHeaders);
    expect(badType.status).toBe(400);

    const badSensitivity = await request(port, 'GET', '/api/admin/memory?sensitivity=top-secret', undefined, authHeaders);
    expect(badSensitivity.status).toBe(400);

    const badStartDate = await request(port, 'GET', '/api/admin/memory?startDate=2026-02-30', undefined, authHeaders);
    expect(badStartDate.status).toBe(400);

    const badRange = await request(
      port,
      'GET',
      '/api/admin/memory?startDate=2026-02-10&endDate=2026-02-01',
      undefined,
      authHeaders,
    );
    expect(badRange.status).toBe(400);
  });

  it('supports preference memory review filters and retention edits', async () => {
    const now = Date.UTC(2026, 2, 1, 10, 0, 0);
    insertGardenTestMemory(memoryStore, {
      id: 'pref-durable-color',
      text: "Morgan's favorite color is teal.",
      type: 'semantic',
      importance: 0.9,
      confidence: 0.95,
      emotionalValence: 0.1,
      salience: 0.9,
      sourceRef: 'api:preference:1',
      extractedAt: now,
      lastAccessed: now,
      accessCount: 0,
      tags: ['preference', 'favorite', 'preference:color', 'durable_preference'],
      retentionClass: 'durable',
      sensitivity: 'personal',
    }, new Float32Array([0.1, 0.3, 0.2]));
    insertGardenTestMemory(memoryStore, {
      id: 'pref-standard-style',
      text: 'Morgan likes matte stationery.',
      type: 'semantic',
      importance: 0.65,
      confidence: 0.85,
      emotionalValence: 0,
      salience: 0.65,
      sourceRef: 'api:preference:2',
      extractedAt: now + 1,
      lastAccessed: now + 1,
      accessCount: 0,
      tags: ['preference', 'preference:style'],
      retentionClass: 'standard',
      sensitivity: 'personal',
    }, new Float32Array([0.2, 0.4, 0.1]));
    insertGardenTestMemory(memoryStore, {
      id: 'durable-non-preference',
      text: 'Durable non-preference profile fact.',
      type: 'semantic',
      importance: 0.75,
      confidence: 0.9,
      emotionalValence: 0,
      salience: 0.75,
      sourceRef: 'api:profile:1',
      extractedAt: now + 2,
      lastAccessed: now + 2,
      accessCount: 0,
      tags: ['durable'],
      retentionClass: 'durable',
      sensitivity: 'personal',
    }, new Float32Array([0.3, 0.2, 0.4]));

    const preferenceRes = await request(port, 'GET', '/api/admin/memory?preference=true', undefined, authHeaders);
    expect(preferenceRes.status).toBe(200);
    const preferencePayload = JSON.parse(preferenceRes.body) as {
      memories: Array<{ id: string }>;
      privacySummary: {
        matchingMemoryCount: number;
        preferenceCount: number;
        durablePreferenceCount: number;
      };
    };
    expect(preferencePayload.memories.map(memory => memory.id)).toEqual(expect.arrayContaining([
      'pref-durable-color',
      'pref-standard-style',
    ]));
    expect(preferencePayload.memories.map(memory => memory.id)).not.toContain('durable-non-preference');
    expect(preferencePayload.privacySummary.matchingMemoryCount).toBe(2);
    expect(preferencePayload.privacySummary.preferenceCount).toBe(2);
    expect(preferencePayload.privacySummary.durablePreferenceCount).toBe(1);

    const durablePreferenceRes = await request(
      port,
      'GET',
      '/api/admin/memory?preference=true&retention=durable',
      undefined,
      authHeaders,
    );
    expect(durablePreferenceRes.status).toBe(200);
    const durablePreferencePayload = JSON.parse(durablePreferenceRes.body) as {
      memories: Array<{ id: string }>;
    };
    expect(durablePreferencePayload.memories.map(memory => memory.id)).toEqual(['pref-durable-color']);

    const markDurableRes = await request(
      port,
      'POST',
      '/api/admin/memory/bulk-update',
      JSON.stringify({
        ids: ['pref-standard-style'],
        fields: { retentionClass: 'durable' },
      }),
      authHeaders,
    );
    expect(markDurableRes.status).toBe(200);
    expect(memoryStore.getById('pref-standard-style')).toMatchObject({
      retentionClass: 'durable',
      tags: expect.arrayContaining(['durable', 'durable_preference']),
    });

    const markStandardRes = await request(
      port,
      'POST',
      '/api/admin/memory/bulk-update',
      JSON.stringify({
        ids: ['pref-durable-color'],
        fields: { retentionClass: 'standard' },
      }),
      authHeaders,
    );
    expect(markStandardRes.status).toBe(200);
    const standardMemory = memoryStore.getById('pref-durable-color');
    expect(standardMemory?.retentionClass).toBe('standard');
    expect(standardMemory?.tags).not.toContain('durable');
    expect(standardMemory?.tags).not.toContain('durable_preference');

    const invalidRetentionRes = await request(
      port,
      'GET',
      '/api/admin/memory?retention=forever',
      undefined,
      authHeaders,
    );
    expect(invalidRetentionRes.status).toBe(400);
  });

  it('exposes L0.1 episodic episodes, provenance, arcs, and threads', async () => {
    const baseEpisode = (overrides: Partial<EpisodeCreateInput> = {}): EpisodeCreateInput => ({
      title: 'Operator reviewed a woven thread',
      landmark: 'The operator inspected canonical episodic memory visibility and provenance.',
      startedAt: '2026-03-10T10:00:00.000Z',
      endedAt: '2026-03-10T10:08:00.000Z',
      threadId: 'thread-alpha',
      channelId: 'api:test',
      participantContactIds: ['contact-admin'],
      salience: { score: 0.73, novelty: 0.44, emotionalIntensity: 0.2 },
      affect: { valence: 0.1, arousal: 0.25, dominance: 0.5, labels: ['focused'] },
      themes: ['operator-visibility', 'episodic-memory'],
      spanRefs: [{
        spanId: 'span-alpha-1',
        threadId: 'thread-alpha',
        channelId: 'api:test',
        startedAt: '2026-03-10T10:00:00.000Z',
        endedAt: '2026-03-10T10:08:00.000Z',
      }],
      artifactRefs: [],
      provenanceRefs: [{ kind: 'l0_span', refId: 'span-alpha-1', note: 'Seeded by API route test' }],
      ...overrides,
    });

    await episodicStore.createCompanionAuthoredEpisode(baseEpisode({ id: 'episode-alpha-1' }));
    await episodicStore.createCompanionAuthoredEpisode(baseEpisode({
      id: 'episode-alpha-2',
      title: 'Operator followed a related arc',
      startedAt: '2026-03-11T11:00:00.000Z',
      endedAt: '2026-03-11T11:05:00.000Z',
      spanRefs: [{
        spanId: 'span-alpha-2',
        threadId: 'thread-alpha',
        channelId: 'api:test',
        startedAt: '2026-03-11T11:00:00.000Z',
        endedAt: '2026-03-11T11:05:00.000Z',
      }],
      provenanceRefs: [{ kind: 'l0_span', refId: 'span-alpha-2' }],
    }));
    await episodicStore.createCompanionAuthoredEpisode(baseEpisode({
      id: 'episode-beta-1',
      title: 'Unrelated thread remains filterable',
      threadId: 'thread-beta',
      startedAt: '2026-03-12T12:00:00.000Z',
      endedAt: '2026-03-12T12:05:00.000Z',
      spanRefs: [{
        spanId: 'span-beta-1',
        threadId: 'thread-beta',
        channelId: 'api:test',
      }],
      provenanceRefs: [{ kind: 'l0_span', refId: 'span-beta-1' }],
    }));
    await episodicStore.writeEpisodeArc({
      id: 'arc-alpha-1',
      sourceEpisodeId: 'episode-alpha-1',
      targetEpisodeId: 'episode-alpha-2',
      arcKind: 'continuation',
      salience: 0.82,
      confidence: 0.76,
      themes: ['operator-visibility'],
      spanRefs: [{ spanId: 'span-alpha-2' }],
      artifactRefs: [],
      provenanceRefs: [{ kind: 'l0_span', refId: 'span-alpha-2' }],
    });

    const listRes = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/episodes?threadId=thread-alpha',
      undefined,
      authHeaders,
    );
    expect(listRes.status).toBe(200);
    const listPayload = JSON.parse(listRes.body) as {
      episodes: Array<{ id: string; threadId: string }>;
      pagination: { total: number };
    };
    expect(listPayload.pagination.total).toBe(2);
    expect(listPayload.episodes.map(episode => episode.id)).toEqual(['episode-alpha-2', 'episode-alpha-1']);
    expect(listPayload.episodes.every(episode => episode.threadId === 'thread-alpha')).toBe(true);

    const detailRes = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/episodes/episode-alpha-1',
      undefined,
      authHeaders,
    );
    expect(detailRes.status).toBe(200);
    const detailPayload = JSON.parse(detailRes.body) as {
      episode: { id: string };
      spanRefs: Array<{ spanId: string }>;
      provenanceRefs: Array<{ kind: string; refId: string }>;
      relatedArcs: Array<{ direction: string; relatedEpisode: { id: string } | null }>;
      threadEpisodes: Array<{ id: string }>;
    };
    expect(detailPayload.episode.id).toBe('episode-alpha-1');
    expect(detailPayload.spanRefs[0]?.spanId).toBe('span-alpha-1');
    expect(detailPayload.provenanceRefs[0]).toMatchObject({ kind: 'l0_span', refId: 'span-alpha-1' });
    expect(detailPayload.relatedArcs[0]).toMatchObject({
      direction: 'outgoing',
      relatedEpisode: { id: 'episode-alpha-2' },
    });
    expect(detailPayload.threadEpisodes.map(episode => episode.id)).toEqual(['episode-alpha-1', 'episode-alpha-2']);

    const provenanceRes = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/episodes/episode-alpha-1/provenance',
      undefined,
      authHeaders,
    );
    expect(provenanceRes.status).toBe(200);
    const provenancePayload = JSON.parse(provenanceRes.body) as {
      episodeId: string;
      provenanceRefs: Array<{ refId: string }>;
    };
    expect(provenancePayload.episodeId).toBe('episode-alpha-1');
    expect(provenancePayload.provenanceRefs[0]?.refId).toBe('span-alpha-1');

    const arcsRes = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/episodes/episode-alpha-1/arcs?direction=outgoing&arcKind=continuation',
      undefined,
      authHeaders,
    );
    expect(arcsRes.status).toBe(200);
    const arcsPayload = JSON.parse(arcsRes.body) as {
      relatedArcs: Array<{ arc: { id: string; arcKind: string } }>;
    };
    expect(arcsPayload.relatedArcs).toHaveLength(1);
    expect(arcsPayload.relatedArcs[0]?.arc).toMatchObject({ id: 'arc-alpha-1', arcKind: 'continuation' });

    const threadsRes = await request(port, 'GET', '/api/admin/episodic-memory/threads', undefined, authHeaders);
    expect(threadsRes.status).toBe(200);
    const threadsPayload = JSON.parse(threadsRes.body) as {
      threads: Array<{ threadId: string; episodeCount: number; arcCount: number }>;
    };
    expect(threadsPayload.threads).toEqual(expect.arrayContaining([
      expect.objectContaining({ threadId: 'thread-alpha', episodeCount: 2, arcCount: 1 }),
      expect.objectContaining({ threadId: 'thread-beta', episodeCount: 1, arcCount: 0 }),
    ]));

    const threadDetailRes = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/threads/thread-alpha',
      undefined,
      authHeaders,
    );
    expect(threadDetailRes.status).toBe(200);
    const threadDetailPayload = JSON.parse(threadDetailRes.body) as {
      thread: { threadId: string; episodeCount: number; arcCount: number };
      episodes: Array<{ id: string }>;
      arcs: Array<{ id: string }>;
    };
    expect(threadDetailPayload.thread).toMatchObject({ threadId: 'thread-alpha', episodeCount: 2, arcCount: 1 });
    expect(threadDetailPayload.episodes.map(episode => episode.id)).toEqual(['episode-alpha-1', 'episode-alpha-2']);
    expect(threadDetailPayload.arcs.map(arc => arc.id)).toEqual(['arc-alpha-1']);

    const badArcKind = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/episodes/episode-alpha-1/arcs?arcKind=not-supported',
      undefined,
      authHeaders,
    );
    expect(badArcKind.status).toBe(400);

    const missingEpisode = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/episodes/missing-episode',
      undefined,
      authHeaders,
    );
    expect(missingEpisode.status).toBe(404);
  });

  it('exposes wedding cake subtopic visibility without collapsing the wider thread', async () => {
    const baseEpisode = (overrides: Partial<EpisodeCreateInput> = {}): EpisodeCreateInput => ({
      title: 'Wedding planning waypoint',
      landmark: 'A bounded wedding planning episode with raw references for operator drill-down.',
      startedAt: '2026-04-01T10:00:00.000Z',
      endedAt: '2026-04-01T10:20:00.000Z',
      threadId: 'thread-wedding',
      channelId: 'api:test',
      participantContactIds: ['contact-admin', 'contact-partner'],
      salience: { score: 0.82, novelty: 0.5, emotionalIntensity: 0.35 },
      affect: { valence: 0.25, arousal: 0.34, dominance: 0.5, labels: ['focused', 'positive'] },
      themes: ['wedding'],
      spanRefs: [{
        spanId: 'span-wedding-base',
        threadId: 'thread-wedding',
        channelId: 'api:test',
        startedAt: '2026-04-01T10:00:00.000Z',
        endedAt: '2026-04-01T10:20:00.000Z',
      }],
      artifactRefs: [],
      provenanceRefs: [{ kind: 'l0_span', refId: 'span-wedding-base' }],
      ...overrides,
    });

    await episodicStore.createCompanionAuthoredEpisode(baseEpisode({
      id: 'episode-wedding-venue',
      title: 'Wedding venue walkthrough',
      landmark: 'The venue walkthrough stayed separate from later cake and music decisions.',
      startedAt: '2026-04-01T10:00:00.000Z',
      endedAt: '2026-04-01T10:20:00.000Z',
      themes: ['wedding', 'venue'],
      spanRefs: [{ spanId: 'span-wedding-venue', threadId: 'thread-wedding', channelId: 'api:test' }],
      provenanceRefs: [{ kind: 'l0_span', refId: 'span-wedding-venue' }],
    }));
    await episodicStore.createCompanionAuthoredEpisode(baseEpisode({
      id: 'episode-wedding-cake',
      title: 'Wedding cake tasting shortlist',
      landmark: 'The cake tasting narrowed flavors and preserved the bakery shortlist.',
      startedAt: '2026-04-08T18:00:00.000Z',
      endedAt: '2026-04-08T18:30:00.000Z',
      themes: ['wedding', 'cake', 'bakery'],
      spanRefs: [{ spanId: 'span-wedding-cake', threadId: 'thread-wedding', channelId: 'api:test' }],
      artifactRefs: [{ artifactId: 'artifact-cake-shortlist', artifactType: 'note' }],
      provenanceRefs: [
        { kind: 'l0_span', refId: 'span-wedding-cake' },
        { kind: 'l0_artifact', refId: 'artifact-cake-shortlist' },
      ],
    }));
    await episodicStore.createCompanionAuthoredEpisode(baseEpisode({
      id: 'episode-wedding-bakery',
      title: 'Bakery deposit follow-up',
      landmark: 'The bakery follow-up captured deposit timing without replacing the cake tasting episode.',
      startedAt: '2026-04-22T18:00:00.000Z',
      endedAt: '2026-04-22T18:18:00.000Z',
      themes: ['wedding', 'cake', 'bakery'],
      spanRefs: [{ spanId: 'span-wedding-bakery', threadId: 'thread-wedding', channelId: 'api:test' }],
      artifactRefs: [{ artifactId: 'artifact-bakery-contract', artifactType: 'document' }],
      provenanceRefs: [
        { kind: 'l0_span', refId: 'span-wedding-bakery' },
        { kind: 'l0_artifact', refId: 'artifact-bakery-contract' },
      ],
    }));
    await episodicStore.createCompanionAuthoredEpisode(baseEpisode({
      id: 'episode-wedding-song',
      title: 'Our song first-dance idea',
      landmark: 'A music subtopic about using their anniversary song for the first dance.',
      startedAt: '2026-04-27T20:00:00.000Z',
      endedAt: '2026-04-27T20:12:00.000Z',
      themes: ['wedding', 'anniversary', 'our-song', 'music'],
      spanRefs: [{ spanId: 'span-wedding-song', threadId: 'thread-wedding', channelId: 'api:test' }],
      artifactRefs: [{ artifactId: 'artifact-song-list', artifactType: 'note' }],
      provenanceRefs: [
        { kind: 'l0_span', refId: 'span-wedding-song' },
        { kind: 'l0_artifact', refId: 'artifact-song-list' },
      ],
    }));
    await episodicStore.writeEpisodeArc({
      id: 'arc-wedding-venue-cake',
      sourceEpisodeId: 'episode-wedding-venue',
      targetEpisodeId: 'episode-wedding-cake',
      arcKind: 'same_theme',
      salience: 0.72,
      confidence: 0.68,
      themes: ['wedding'],
      spanRefs: [{ spanId: 'span-wedding-cake' }],
      artifactRefs: [{ artifactId: 'artifact-cake-shortlist', artifactType: 'note' }],
      provenanceRefs: [
        { kind: 'l0_span', refId: 'span-wedding-cake' },
        { kind: 'l0_artifact', refId: 'artifact-cake-shortlist' },
      ],
    });
    await episodicStore.writeEpisodeArc({
      id: 'arc-wedding-cake-bakery',
      sourceEpisodeId: 'episode-wedding-cake',
      targetEpisodeId: 'episode-wedding-bakery',
      arcKind: 'same_theme',
      salience: 0.91,
      confidence: 0.86,
      themes: ['cake', 'bakery'],
      spanRefs: [{ spanId: 'span-wedding-bakery' }],
      artifactRefs: [{ artifactId: 'artifact-bakery-contract', artifactType: 'document' }],
      provenanceRefs: [
        { kind: 'l0_span', refId: 'span-wedding-bakery' },
        { kind: 'l0_artifact', refId: 'artifact-bakery-contract' },
      ],
    });
    await episodicStore.writeEpisodeArc({
      id: 'arc-wedding-venue-song',
      sourceEpisodeId: 'episode-wedding-venue',
      targetEpisodeId: 'episode-wedding-song',
      arcKind: 'same_theme',
      salience: 0.74,
      confidence: 0.71,
      themes: ['music', 'our-song'],
      spanRefs: [{ spanId: 'span-wedding-song' }],
      artifactRefs: [{ artifactId: 'artifact-song-list', artifactType: 'note' }],
      provenanceRefs: [
        { kind: 'l0_span', refId: 'span-wedding-song' },
        { kind: 'l0_artifact', refId: 'artifact-song-list' },
      ],
    });

    const listRes = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/episodes?threadId=thread-wedding',
      undefined,
      authHeaders,
    );
    expect(listRes.status).toBe(200);
    const listPayload = JSON.parse(listRes.body) as {
      episodes: Array<{ id: string; title: string }>;
      pagination: { total: number };
    };
    expect(listPayload.pagination.total).toBe(4);
    expect(listPayload.episodes.map(episode => episode.id)).toEqual([
      'episode-wedding-song',
      'episode-wedding-bakery',
      'episode-wedding-cake',
      'episode-wedding-venue',
    ]);
    expect(listPayload.episodes.map(episode => episode.title)).not.toContain('Wedding aggregate memory');

    const cakeDetailRes = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/episodes/episode-wedding-cake',
      undefined,
      authHeaders,
    );
    expect(cakeDetailRes.status).toBe(200);
    const cakeDetailPayload = JSON.parse(cakeDetailRes.body) as {
      episode: { id: string };
      artifactRefs: Array<{ artifactId: string }>;
      relatedArcs: Array<{ arc: { id: string }; relatedEpisode: { id: string } | null }>;
      threadEpisodes: Array<{ id: string }>;
    };
    expect(cakeDetailPayload.episode.id).toBe('episode-wedding-cake');
    expect(cakeDetailPayload.artifactRefs.map(ref => ref.artifactId)).toEqual(['artifact-cake-shortlist']);
    expect(cakeDetailPayload.relatedArcs.map(view => view.arc.id)).toEqual(expect.arrayContaining([
      'arc-wedding-venue-cake',
      'arc-wedding-cake-bakery',
    ]));
    expect(cakeDetailPayload.relatedArcs.map(view => view.relatedEpisode?.id)).toEqual(expect.arrayContaining([
      'episode-wedding-venue',
      'episode-wedding-bakery',
    ]));
    expect(cakeDetailPayload.threadEpisodes.map(episode => episode.id)).toEqual([
      'episode-wedding-venue',
      'episode-wedding-cake',
      'episode-wedding-bakery',
      'episode-wedding-song',
    ]);

    const cakeArcsRes = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/episodes/episode-wedding-cake/arcs?arcKind=same_theme',
      undefined,
      authHeaders,
    );
    expect(cakeArcsRes.status).toBe(200);
    const cakeArcsPayload = JSON.parse(cakeArcsRes.body) as {
      relatedArcs: Array<{ arc: { id: string; themes: string[] } }>;
    };
    expect(cakeArcsPayload.relatedArcs.map(view => view.arc.id)).toEqual(expect.arrayContaining([
      'arc-wedding-venue-cake',
      'arc-wedding-cake-bakery',
    ]));
    expect(cakeArcsPayload.relatedArcs.find(view => view.arc.id === 'arc-wedding-cake-bakery')?.arc.themes)
      .toEqual(['cake', 'bakery']);

    const threadRes = await request(
      port,
      'GET',
      '/api/admin/episodic-memory/threads/thread-wedding',
      undefined,
      authHeaders,
    );
    expect(threadRes.status).toBe(200);
    const threadPayload = JSON.parse(threadRes.body) as {
      thread: { episodeCount: number; arcCount: number; topThemes: string[] };
      episodes: Array<{ id: string }>;
      arcs: Array<{ id: string }>;
    };
    expect(threadPayload.thread).toMatchObject({ episodeCount: 4, arcCount: 3 });
    expect(threadPayload.thread.topThemes).toEqual(expect.arrayContaining(['wedding', 'cake', 'bakery']));
    expect(threadPayload.episodes.map(episode => episode.id)).toEqual([
      'episode-wedding-venue',
      'episode-wedding-cake',
      'episode-wedding-bakery',
      'episode-wedding-song',
    ]);
    expect(threadPayload.arcs.map(arc => arc.id)).toEqual(expect.arrayContaining([
      'arc-wedding-venue-cake',
      'arc-wedding-cake-bakery',
      'arc-wedding-venue-song',
    ]));
  });

  it('supports memory bulk update/delete and link/unlink endpoints', async () => {
    const now = Date.now();
    insertGardenTestMemory(memoryStore, {
      id: 'bulk-mem-1',
      text: 'Bulk memory one',
      type: 'semantic',
      importance: 0.6,
      confidence: 0.8,
      emotionalValence: 0.1,
      salience: 0.6,
      sourceRef: 'api:bulk:1',
      extractedAt: now,
      lastAccessed: now,
      accessCount: 0,
      tags: ['bulk'],
      sensitivity: 'personal',
    }, new Float32Array([0.2, 0.1, 0.3]));
    insertGardenTestMemory(memoryStore, {
      id: 'bulk-mem-2',
      text: 'Bulk memory two',
      type: 'episodic',
      importance: 0.7,
      confidence: 0.75,
      emotionalValence: 0.2,
      salience: 0.65,
      sourceRef: 'api:bulk:2',
      extractedAt: now + 1,
      lastAccessed: now + 1,
      accessCount: 0,
      tags: ['bulk'],
      sensitivity: 'personal',
    }, new Float32Array([0.25, 0.15, 0.35]));
    insertGardenTestMemory(memoryStore, {
      id: 'bulk-mem-3',
      text: 'Bulk memory three',
      type: 'procedural',
      importance: 0.55,
      confidence: 0.72,
      emotionalValence: 0.05,
      salience: 0.52,
      sourceRef: 'api:bulk:3',
      extractedAt: now + 2,
      lastAccessed: now + 2,
      accessCount: 0,
      tags: ['bulk'],
      sensitivity: 'personal',
    }, new Float32Array([0.3, 0.2, 0.4]));

    const linkRes = await request(
      port,
      'POST',
      '/api/admin/memory/link',
      JSON.stringify({ id1: 'bulk-mem-2', id2: 'bulk-mem-1', linkType: 'supports' }),
      authHeaders,
    );
    expect(linkRes.status).toBe(201);
    const linkPayload = JSON.parse(linkRes.body) as {
      ok: boolean;
      link: { id1: string; id2: string; linkType: string };
    };
    expect(linkPayload.ok).toBe(true);
    expect([linkPayload.link.id1, linkPayload.link.id2].sort()).toEqual(['bulk-mem-1', 'bulk-mem-2']);
    expect(linkPayload.link.linkType).toBe('supports');

    const linksRes = await request(port, 'GET', '/api/admin/memory/bulk-mem-1/links', undefined, authHeaders);
    expect(linksRes.status).toBe(200);
    const linksPayload = JSON.parse(linksRes.body) as { links: Array<{ id1: string; id2: string; linkType: string }> };
    expect(linksPayload.links).toHaveLength(1);
    expect(linksPayload.links[0]?.linkType).toBe('supports');

    const bulkUpdateRes = await request(
      port,
      'POST',
      '/api/admin/memory/bulk-update',
      JSON.stringify({
        ids: ['bulk-mem-1', 'bulk-mem-2'],
        fields: { memoryType: 'emotional', sensitivity: 'confidential' },
      }),
      authHeaders,
    );
    expect(bulkUpdateRes.status).toBe(200);
    const bulkUpdatePayload = JSON.parse(bulkUpdateRes.body) as { ok: boolean; count: number };
    expect(bulkUpdatePayload.ok).toBe(true);
    expect(bulkUpdatePayload.count).toBe(2);
    expect(memoryStore.getById('bulk-mem-1')?.type).toBe('emotional');
    expect(memoryStore.getById('bulk-mem-1')?.sensitivity).toBe('confidential');
    expect(memoryStore.getById('bulk-mem-2')?.type).toBe('emotional');
    expect(memoryStore.getById('bulk-mem-2')?.sensitivity).toBe('confidential');

    const unlinkRes = await request(
      port,
      'DELETE',
      '/api/admin/memory/link',
      JSON.stringify({ id1: 'bulk-mem-1', id2: 'bulk-mem-2' }),
      authHeaders,
    );
    expect(unlinkRes.status).toBe(200);

    const linksAfterUnlinkRes = await request(port, 'GET', '/api/admin/memory/bulk-mem-1/links', undefined, authHeaders);
    expect(linksAfterUnlinkRes.status).toBe(200);
    const linksAfterUnlinkPayload = JSON.parse(linksAfterUnlinkRes.body) as { links: Array<{ id1: string; id2: string }> };
    expect(linksAfterUnlinkPayload.links).toHaveLength(0);

    const bulkDeleteRes = await request(
      port,
      'POST',
      '/api/admin/memory/bulk-delete',
      JSON.stringify({ ids: ['bulk-mem-2', 'bulk-mem-3'] }),
      authHeaders,
    );
    expect(bulkDeleteRes.status).toBe(200);
    const bulkDeletePayload = JSON.parse(bulkDeleteRes.body) as { ok: boolean; count: number };
    expect(bulkDeletePayload.ok).toBe(true);
    expect(bulkDeletePayload.count).toBe(2);
    expect(memoryStore.getById('bulk-mem-2')?.deletedAt).toBeDefined();
    expect(memoryStore.getById('bulk-mem-3')?.deletedAt).toBeDefined();
    expect(memoryStore.listActiveMemories({ limit: 10, offset: 0 }).map(memory => memory.id)).not.toContain('bulk-mem-2');
    expect(memoryStore.listActiveMemories({ limit: 10, offset: 0 }).map(memory => memory.id)).not.toContain('bulk-mem-3');
  });

  it('supports managed memory scope browsing, provenance inspection, and repair', async () => {
    const now = Date.now();
    insertGardenTestMemory(memoryStore, {
      id: 'scope-mem-1',
      text: 'Alpha scoped memory',
      type: 'semantic',
      importance: 0.7,
      confidence: 0.9,
      emotionalValence: 0,
      salience: 0.7,
      sourceRef: 'api:scope:1',
      extractedAt: now,
      lastAccessed: now,
      accessCount: 0,
      tags: ['scope'],
      scopeRef: { kind: 'project', id: 'alpha', label: 'Alpha Project' },
      scopeTags: ['scope:alpha'],
      provenanceRefs: ['turn:scope-alpha'],
      sensitivity: 'personal',
    }, new Float32Array([0.11, 0.12, 0.13]));
    insertGardenTestMemory(memoryStore, {
      id: 'scope-mem-2',
      text: 'North star scoped memory',
      type: 'reflection',
      importance: 0.65,
      confidence: 0.84,
      emotionalValence: 0.1,
      salience: 0.6,
      sourceRef: 'api:scope:2',
      extractedAt: now + 1,
      lastAccessed: now + 1,
      accessCount: 0,
      tags: ['scope'],
      scopeRef: { kind: 'north_star', id: 'steady-growth', label: 'Steady Growth' },
      scopeTags: ['north_star:steady-growth'],
      provenanceRefs: ['memory:scope-root'],
      sensitivity: 'personal',
    }, new Float32Array([0.21, 0.22, 0.23]));

    const scopeListRes = await request(
      port,
      'GET',
      '/api/admin/memory/scopes?kind=project',
      undefined,
      authHeaders,
    );
    expect(scopeListRes.status).toBe(200);
    const scopeListPayload = JSON.parse(scopeListRes.body) as {
      scopes: Array<{ kind: string; id: string; needsRepairCount: number; canonicalTag: string }>;
    };
    expect(scopeListPayload.scopes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'project',
        id: 'alpha',
        canonicalTag: 'project:alpha',
        needsRepairCount: 1,
      }),
    ]));

    const scopeDetailRes = await request(
      port,
      'GET',
      '/api/admin/memory/scopes/project:alpha/detail',
      undefined,
      authHeaders,
    );
    expect(scopeDetailRes.status).toBe(200);
    const scopeDetailPayload = JSON.parse(scopeDetailRes.body) as {
      scope: { canonicalTag: string; needsRepairCount: number };
      memories: Array<{
        memory: { id: string };
        evidence: Array<{ type: string; value: string }>;
        repair: { needsRepair: boolean; suggestedScopeTags: string[] };
      }>;
    };
    expect(scopeDetailPayload.scope.canonicalTag).toBe('project:alpha');
    expect(scopeDetailPayload.scope.needsRepairCount).toBe(1);
    expect(scopeDetailPayload.memories).toHaveLength(1);
    expect(scopeDetailPayload.memories[0]?.memory.id).toBe('scope-mem-1');
    expect(scopeDetailPayload.memories[0]?.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'scope_ref', value: 'project:alpha' }),
      expect.objectContaining({ type: 'provenance_ref', value: 'turn:scope-alpha' }),
    ]));
    expect(scopeDetailPayload.memories[0]?.repair.suggestedScopeTags).toContain('project:alpha');

    const detailBeforeRepairRes = await request(
      port,
      'GET',
      '/api/admin/memory/scope-mem-1',
      undefined,
      authHeaders,
    );
    expect(detailBeforeRepairRes.status).toBe(200);
    const detailBeforeRepair = JSON.parse(detailBeforeRepairRes.body) as {
      scopeRepair: { needsRepair: boolean; suggestedScopeTags: string[] };
      scopeAssignments: Array<{ canonicalTag: string }>;
    };
    expect(detailBeforeRepair.scopeRepair.needsRepair).toBe(true);
    expect(detailBeforeRepair.scopeAssignments).toEqual(expect.arrayContaining([
      expect.objectContaining({ canonicalTag: 'project:alpha' }),
    ]));

    const repairRes = await request(
      port,
      'POST',
      '/api/admin/memory/scope-update',
      JSON.stringify({ id: 'scope-mem-1', repair: true }),
      authHeaders,
    );
    expect(repairRes.status).toBe(200);
    const repairPayload = JSON.parse(repairRes.body) as {
      ok: boolean;
      memory: { scopeTags: string[]; scopeRef: { kind: string; id: string } };
      scopeRepair: { needsRepair: boolean };
    };
    expect(repairPayload.ok).toBe(true);
    expect(repairPayload.memory.scopeRef).toEqual({ kind: 'project', id: 'alpha', label: 'Alpha Project' });
    expect(repairPayload.memory.scopeTags).toEqual(expect.arrayContaining(['project:alpha', 'scope:alpha']));
    expect(repairPayload.scopeRepair.needsRepair).toBe(false);

    const manualUpdateRes = await request(
      port,
      'POST',
      '/api/admin/memory/scope-update',
      JSON.stringify({
        id: 'scope-mem-2',
        scopeRef: { kind: 'north_star', id: 'steady-growth', label: 'Steady Growth v2' },
        scopeTags: ['north_star:steady-growth', 'vision:steady'],
      }),
      authHeaders,
    );
    expect(manualUpdateRes.status).toBe(200);
    const manualUpdatePayload = JSON.parse(manualUpdateRes.body) as {
      ok: boolean;
      memory: { scopeRef?: { label?: string }; scopeTags?: string[] };
    };
    expect(manualUpdatePayload.ok).toBe(true);
    expect(manualUpdatePayload.memory.scopeRef?.label).toBe('Steady Growth v2');
    expect(manualUpdatePayload.memory.scopeTags).toEqual(['north_star:steady-growth', 'vision:steady']);

    const invalidScopeKindRes = await request(
      port,
      'GET',
      '/api/admin/memory/scopes?kind=conversation',
      undefined,
      authHeaders,
    );
    expect(invalidScopeKindRes.status).toBe(400);
  });

  it('fails closed for unknown client memory paths and keeps canonical /api/admin memory data', async () => {
    insertGardenTestMemory(memoryStore, {
      id: 'ui-memory-1',
      text: 'UI memory one',
      type: 'semantic',
      importance: 0.55,
      confidence: 0.8,
      emotionalValence: 0.12,
      salience: 0.62,
      sourceRef: 'api:ui:1',
      extractedAt: Date.now(),
      lastAccessed: Date.now(),
      accessCount: 0,
      tags: ['ui'],
      sensitivity: 'personal',
    }, new Float32Array([0.3, 0.1, 0.2]));

    const missingRes = await request(
      port,
      'GET',
      '/missing/memory',
      undefined,
      { Authorization: `Bearer ${token}` },
    );
    expect(missingRes.status).toBe(404);

    const apiRes = await request(
      port,
      'GET',
      '/api/admin/memory',
      undefined,
      { Authorization: `Bearer ${token}` },
    );
    expect(apiRes.status).toBe(200);
    const payload = JSON.parse(apiRes.body) as { memories: Array<{ id: string }> };
    expect(payload.memories.some(memory => memory.id === 'ui-memory-1')).toBe(true);
  });

  it('supports session list and messages endpoints', async () => {
    const turnId = createTurnId();
    sessionStore.append({
      channelId: 'api-session',
      role: 'user',
      content: 'hello',
      authorId: 'user-1',
      authorName: 'User',
      timestamp: Date.now(),
      channelVisibility: 'direct',
    });
    sessionStore.append({
      channelId: 'api-session',
      role: 'assistant',
      content: 'world',
      authorId: 'assistant',
      authorName: 'Companion',
      timestamp: Date.now() + 1,
      channelVisibility: 'direct',
    });
    void sessionManager.recordTurn({
      schemaVersion: 1,
      turnId,
      requestId: 'api-session-turn-1',
      channelId: 'api-session',
      channelType: 'api',
      startedAt: Date.now(),
      completedAt: Date.now() + 50,
      status: 'completed',
      userMessage: {
        role: 'user',
        content: 'hello',
        timestamp: Date.now(),
        sourceMessageId: 'api-session-msg-1',
        authorId: 'user-1',
        authorName: 'User',
      },
      assistantMessage: {
        role: 'assistant',
        content: 'world',
        timestamp: Date.now() + 1,
        sourceMessageId: 'api-session-msg-1',
      },
      toolCalls: [],
      contextManifestRef: 'session:api-session|messages:2|memory_chars:12',
      internalStateSnapshotRef: 'trust:regular|contact:none|prompt:prompt-v1|memory:memory-v1|session:session-v1|self:self-v1',
      extractedMemoryIds: [],
      concernDeltaRefs: [],
      contactDeltaRefs: [],
      versionPointers: {
        model: 'test-model',
        promptMode: 'default',
        promptHash: 'prompt-hash',
        promptStack: 'prompt-v1',
        memoryState: 'memory-v1',
        sessionState: 'session-v1',
      },
      provenanceRefs: [`turn:${turnId}`],
    });

    await eventBus.emit('agent.turn.snapshot', {
      turnId,
      requestId: 'api-session-turn-1',
      channelId: 'api-session',
      callType: 'chat',
      purpose: 'agent.turn.snapshot',
      snapshot: {
        turnId,
        requestId: 'api-session-turn-1',
        channelId: 'api-session',
        capturedAt: Date.now() + 2,
        trustLevel: 'regular',
        prompt: {
          staticPrefixTemplate: 'Static prefix',
          dynamicSuffixTemplate: 'Dynamic suffix',
          staticHash: 'static-hash',
          versionPointer: 'prompt-v1',
        },
        promptContext: {
          renderedStaticPrefix: 'Rendered static prefix',
          renderedDynamicSuffix: 'Rendered dynamic suffix',
          runtimeContext: 'Runtime context',
          memoryContextBlock: 'Memory block',
          scratchpadContext: 'Scratchpad block',
          assembledPrompt: 'Rendered static prefix\n\nRendered dynamic suffix',
          finalSystemPrompt: 'Final system prompt',
          currentTurnInput: 'hello',
          messages: [
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'world' },
          ],
          providerObservability: {
            routeKind: 'configured_litellm_proxy',
            requestedProvider: 'openrouter',
            requestedModel: 'openrouter/test-model',
            backendProvider: 'litellm',
            backendModel: 'openrouter/test-model',
            backendApi: 'openai-responses',
            backendBaseUrl: 'http://127.0.0.1:4000',
            systemRole: {
              transport: 'openai_developer',
              supportsSystemRole: true,
              supportsDeveloperRole: true,
              usesOutOfBandSystemPrompt: false,
            },
            providerWireMessages: [
              { role: 'developer', source: 'system_prompt', content: 'Final system prompt' },
              { role: 'user', source: 'message', content: 'hello' },
              { role: 'assistant', source: 'message', content: 'world' },
            ],
          },
          response: {
            content: 'world',
            reasoning: 'The response is straightforward.',
            model: 'openrouter/test-model',
            stopReason: 'stop',
            toolCallCount: 0,
          },
        },
        toolContext: {
          activeTools: [
            {
              name: 'contact_lookup',
              description: 'Look up a contact.',
              inputSchema: {
                type: 'object',
                properties: {
                  query: { type: 'string' },
                },
                required: ['query'],
              },
            },
          ],
          adaptiveSnapshot: {
            timestamp: Date.now() + 3,
            turnId,
            requestId: 'api-session-turn-1',
            channelId: 'api-session',
            callType: 'chat',
            purpose: 'agent.tools.adaptive.snapshot',
            tools: [{ toolName: 'contact_lookup', source: 'core' }],
            skipped: [{ toolName: 'notify', source: 'extended', reason: 'capability_denied' }],
            counts: {
              core: 1,
              extended: 0,
              total: 1,
            },
            taskKind: null,
            intent: 'chat',
          },
        },
        sessionContext: {
          channelId: 'api-session',
          recentEntries: [],
          compactionSummaryTexts: ['summary-1'],
          focusKnowledgeTexts: ['focus-1'],
          continuityEntries: [],
          compactionPromptText: 'Compaction prompt snapshot',
          versionPointer: 'session-v1',
        },
        memory: {
          channelId: 'api-session',
          contactEmotionalMemories: [
            {
              id: 'mem-1',
              text: 'Observed memory',
              type: 'semantic',
              importance: 0.7,
              confidence: 0.8,
              emotionalValence: 0.1,
              salience: 0.9,
              embedding: new Float32Array([0.1, 0.2, 0.3]),
              sourceRef: 'source:api-session',
              extractedAt: Date.now(),
              lastAccessed: Date.now(),
              accessCount: 2,
              tags: ['api'],
              sensitivity: 'personal',
            },
          ],
          semanticCandidates: [
            {
              id: 'mem-2',
              text: 'Allowed candidate',
              type: 'semantic',
              importance: 0.8,
              confidence: 0.8,
              emotionalValence: 0.05,
              salience: 0.7,
              embedding: new Float32Array([0.3, 0.4, 0.5]),
              sourceRef: 'source:api-session',
              extractedAt: Date.now(),
              lastAccessed: Date.now(),
              accessCount: 1,
              tags: ['api'],
              sensitivity: 'public',
              similarity: 0.88,
            },
            {
              id: 'mem-3',
              text: 'Withheld candidate should not leak',
              type: 'semantic',
              importance: 0.9,
              confidence: 0.9,
              emotionalValence: 0.2,
              salience: 0.8,
              embedding: new Float32Array([0.6, 0.7, 0.8]),
              sourceRef: 'source:api-session',
              extractedAt: Date.now(),
              lastAccessed: Date.now(),
              accessCount: 1,
              tags: ['private_boundary'],
              sensitivity: 'personal',
              similarity: 0.92,
            },
          ],
          lexicalCandidates: [],
          proactiveCandidates: [
            {
              id: 'mem-4',
              text: 'Withheld proactive recall should not leak',
              type: 'semantic',
              importance: 0.7,
              confidence: 0.75,
              emotionalValence: 0.0,
              salience: 0.6,
              embedding: new Float32Array([0.9, 0.1, 0.2]),
              sourceRef: 'source:api-session',
              extractedAt: Date.now(),
              lastAccessed: Date.now(),
              accessCount: 1,
              tags: [],
              sensitivity: 'confidential',
            },
          ],
          withheldSummary: {
            totalCount: 2,
            reasonCounts: {
              'boundary.withhold': 1,
              'trust.ceiling_exceeded': 1,
            },
          },
          withheldCandidateIds: ['mem-3', 'mem-4'],
          versionPointer: 'memory-v1',
        },
      },
    });
    await eventBus.emit('agent.turn.stage', {
      turnId,
      requestId: 'api-session-turn-1',
      channelId: 'api-session',
      callType: 'chat',
      purpose: 'agent.turn.stage.memory',
      stage: 'memory',
      elapsedMs: 25,
      memoryChars: 128,
      proactiveRecallIncluded: true,
    });
    await eventBus.emit('memory.retrieval', {
      turnId,
      requestId: 'api-session-turn-1',
      channelId: 'api-session',
      callType: 'chat',
      purpose: 'memory.retrieval',
      count: 1,
      reason: 'ok',
      retrievalSource: 'embedding',
      candidateCount: 3,
      returnedCount: 1,
      retrievalLimit: 5,
      withheldCount: 2,
      withheldReasonCounts: {
        'boundary.withhold': 1,
        'trust.ceiling_exceeded': 1,
      },
      provenanceRefs: ['memory:mem-1'],
    });

    const sessionsRes = await request(port, 'GET', '/api/admin/sessions', undefined, authHeaders);
    expect(sessionsRes.status).toBe(200);
    const sessionsPayload = JSON.parse(sessionsRes.body) as {
      channels: Array<{ channelId: string; lastActivityAt?: number }>;
    };
    const listed = sessionsPayload.channels.find(channel => channel.channelId === 'api-session');
    expect(listed).toBeDefined();
    expect(typeof listed?.lastActivityAt).toBe('number');

    const messagesRes = await request(port, 'GET', '/api/admin/sessions/api-session', undefined, authHeaders);
    expect(messagesRes.status).toBe(200);
    const messagesPayload = JSON.parse(messagesRes.body) as {
      messages: Array<{ content: string }>;
      turns: Array<{
        record: { turnId: string; versionPointers: { memoryState?: string } };
        stages: Array<{ stage: string; data: { memoryChars?: number } }>;
        retrievals: Array<{
          count: number;
          retrievalSource?: string;
          data: { candidateCount?: number; withheldCount?: number; withheldReasonCounts?: Record<string, number> };
        }>;
        snapshot: {
          promptContext?: {
            finalSystemPrompt?: string;
            currentTurnInput?: string;
            messages?: Array<{ role: string; content: string }>;
            providerObservability?: {
              routeKind?: string;
              providerWireMessages?: Array<{ role?: string; source?: string; content?: string }>;
            };
            response?: {
              content?: string;
              reasoning?: string;
              model?: string;
              stopReason?: string;
            };
          };
          toolContext?: {
            activeTools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
            adaptiveSnapshot?: {
              skipped?: Array<{ toolName?: string; reason?: string }>;
            };
          };
          memory?: {
            versionPointer: string;
            contactEmotionalMemories: Array<Record<string, unknown>>;
            semanticCandidates: Array<Record<string, unknown>>;
            proactiveCandidates: Array<Record<string, unknown>>;
            withheldSummary?: { totalCount?: number; reasonCounts?: Record<string, number> };
          };
          sessionContext?: { compactionPromptText?: string };
        } | null;
        promptLoom?: {
          historicalSnapshot: {
            label: string;
            removedPromptLayerIds: string[];
          };
          providerPayload: {
            finalSystemPrompt: string | null;
            providerMessages: Array<{ role: string; source: string; content: string }>;
            activeTools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
          };
          providerResult: {
            renderedChatOutput: string | null;
          };
          memoryCapture: {
            input: {
              currentTurnInput: string | null;
              renderedChatOutput: string | null;
            };
            output: {
              extractedMemoryIds: string[];
            };
          };
        };
      }>;
    };
    expect(messagesPayload.messages.map(message => message.content)).toContain('hello');
    expect(messagesPayload.messages.map(message => message.content)).toContain('world');
    expect(messagesPayload.turns).toHaveLength(1);
    expect(messagesPayload.turns[0]?.record.turnId).toBe(turnId);
    expect(messagesPayload.turns[0]?.record.versionPointers.memoryState).toBe('memory-v1');
    expect(messagesPayload.turns[0]?.stages[0]).toMatchObject({
      stage: 'memory',
      data: {
        memoryChars: 128,
      },
    });
    expect(messagesPayload.turns[0]?.retrievals[0]).toMatchObject({
      count: 1,
      retrievalSource: 'embedding',
      data: {
        candidateCount: 3,
        withheldCount: 2,
        withheldReasonCounts: {
          'boundary.withhold': 1,
          'trust.ceiling_exceeded': 1,
        },
      },
    });
    expect(messagesPayload.turns[0]?.snapshot?.memory?.versionPointer).toBe('memory-v1');
    expect(messagesPayload.turns[0]?.snapshot?.promptContext?.finalSystemPrompt).toBe('Final system prompt');
    expect(messagesPayload.turns[0]?.snapshot?.promptContext?.currentTurnInput).toBe('hello');
    expect(messagesPayload.turns[0]?.snapshot?.promptContext?.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' },
    ]);
    expect(messagesPayload.turns[0]?.snapshot?.promptContext?.providerObservability).toMatchObject({
      routeKind: 'configured_litellm_proxy',
      providerWireMessages: [
        { role: 'developer', source: 'system_prompt', content: 'Final system prompt' },
        { role: 'user', source: 'message', content: 'hello' },
        { role: 'assistant', source: 'message', content: 'world' },
      ],
    });
    expect(messagesPayload.turns[0]?.snapshot?.promptContext?.response).toMatchObject({
      content: 'world',
      reasoning: 'The response is straightforward.',
      model: 'openrouter/test-model',
      stopReason: 'stop',
    });
    expect(messagesPayload.turns[0]?.snapshot?.toolContext?.activeTools).toEqual([
      expect.objectContaining({
        name: 'contact_lookup',
      }),
    ]);
    expect(messagesPayload.turns[0]?.snapshot?.toolContext?.adaptiveSnapshot?.skipped).toEqual([
      expect.objectContaining({
        toolName: 'notify',
        reason: 'capability_denied',
      }),
    ]);
    expect(messagesPayload.turns[0]?.promptLoom?.providerPayload).toEqual({
      finalSystemPrompt: 'Final system prompt',
      providerMessages: [
        { role: 'developer', source: 'system_prompt', content: 'Final system prompt' },
        { role: 'user', source: 'message', content: 'hello' },
        { role: 'assistant', source: 'message', content: 'world' },
      ],
      activeTools: [
        {
          name: 'contact_lookup',
          description: 'Look up a contact.',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
            },
            required: ['query'],
          },
        },
      ],
    });
    expect(messagesPayload.turns[0]?.promptLoom?.historicalSnapshot.label).toBe(
      'Persisted turn snapshot; not current prompt generator state.',
    );
    expect(messagesPayload.turns[0]?.promptLoom?.memoryCapture).toMatchObject({
      input: {
        currentTurnInput: 'hello',
        renderedChatOutput: 'world',
      },
      output: {
        extractedMemoryIds: [],
      },
    });
    expect(messagesPayload.turns[0]?.snapshot?.sessionContext?.compactionPromptText).toBe('Compaction prompt snapshot');
    expect(messagesPayload.turns[0]?.snapshot?.memory?.contactEmotionalMemories[0]).not.toHaveProperty('embedding');
    expect(messagesPayload.turns[0]?.snapshot?.memory?.semanticCandidates).toHaveLength(1);
    expect(messagesPayload.turns[0]?.snapshot?.memory?.semanticCandidates[0]?.text).toBe('Allowed candidate');
    expect(messagesPayload.turns[0]?.snapshot?.memory?.semanticCandidates[0]?.text).not.toContain('Withheld candidate');
    expect(messagesPayload.turns[0]?.snapshot?.memory?.proactiveCandidates).toHaveLength(0);
    expect(messagesPayload.turns[0]?.snapshot?.memory?.withheldSummary).toMatchObject({
      totalCount: 2,
      reasonCounts: {
        'boundary.withhold': 1,
        'trust.ceiling_exceeded': 1,
      },
    });
  });

  it('paginates and compresses admin session message payloads', async () => {
    const channelId = 'api-page-session';
    for (let index = 1; index <= 125; index += 1) {
      sessionStore.append({
        channelId,
        role: index % 2 === 0 ? 'assistant' : 'user',
        content: `Message ${index} ${'payload '.repeat(20)}`,
        authorId: `author-${index % 3}`,
        authorName: `Author ${index % 3}`,
        timestamp: 1_700_000_000_000 + index,
        channelVisibility: 'direct',
      });
    }

    const firstRes = await request(
      port,
      'GET',
      `/api/admin/sessions/${encodeURIComponent(channelId)}?limit=100`,
      undefined,
      authHeaders,
    );
    expect(firstRes.status).toBe(200);
    const firstPayload = JSON.parse(firstRes.body) as {
      messages: Array<{ id: number; content: string }>;
      pagination: {
        limit: number;
        beforeId: number | null;
        nextBeforeId: number | null;
        hasMoreOlder: boolean;
        totalMessages: number;
        returnedMessages: number;
      };
    };
    expect(firstPayload.messages).toHaveLength(100);
    expect(firstPayload.messages[0]?.content).toContain('Message 26');
    expect(firstPayload.messages[99]?.content).toContain('Message 125');
    expect(firstPayload.pagination).toMatchObject({
      limit: 100,
      beforeId: null,
      nextBeforeId: firstPayload.messages[0]?.id,
      hasMoreOlder: true,
      totalMessages: 125,
      returnedMessages: 100,
    });

    const olderRes = await request(
      port,
      'GET',
      `/api/admin/sessions/${encodeURIComponent(channelId)}?limit=100&beforeId=${firstPayload.pagination.nextBeforeId}`,
      undefined,
      authHeaders,
    );
    expect(olderRes.status).toBe(200);
    const olderPayload = JSON.parse(olderRes.body) as {
      messages: Array<{ content: string }>;
      pagination: { hasMoreOlder: boolean; returnedMessages: number; nextBeforeId: number | null };
    };
    expect(olderPayload.messages).toHaveLength(25);
    expect(olderPayload.messages[0]?.content).toContain('Message 1');
    expect(olderPayload.messages[24]?.content).toContain('Message 25');
    expect(olderPayload.pagination).toMatchObject({
      hasMoreOlder: false,
      returnedMessages: 25,
      nextBeforeId: null,
    });

    const invalidRes = await request(
      port,
      'GET',
      `/api/admin/sessions/${encodeURIComponent(channelId)}?limit=10000`,
      undefined,
      authHeaders,
    );
    expect(invalidRes.status).toBe(400);

    const compressedRes = await requestBuffer(
      port,
      'GET',
      `/api/admin/sessions/${encodeURIComponent(channelId)}?limit=100`,
      {
        ...authHeaders,
        'Accept-Encoding': 'br, gzip',
      },
    );
    expect(compressedRes.status).toBe(200);
    expect(['br', 'gzip']).toContain(compressedRes.headers['content-encoding']);
    expect(compressedRes.headers.vary).toContain('Accept-Encoding');
    const compressedPayload = decodeJsonBody(compressedRes) as {
      messages: Array<{ content: string }>;
    };
    expect(compressedPayload.messages).toHaveLength(100);
    expect(compressedPayload.messages[0]?.content).toContain('Message 26');

    const gzipOnlyRes = await requestBuffer(
      port,
      'GET',
      `/api/admin/sessions/${encodeURIComponent(channelId)}?limit=100`,
      {
        ...authHeaders,
        'Accept-Encoding': 'br;q=0, gzip',
      },
    );
    expect(gzipOnlyRes.status).toBe(200);
    expect(gzipOnlyRes.headers['content-encoding']).toBe('gzip');
  });

  it('supports contact list/detail/update endpoints', async () => {
    const contact = await contactStore.upsert({
      displayName: 'Api Contact',
      trustLevel: 'public',
      relationshipType: 'friend',
      notes: 'before',
    });
    const mentioned = await contactStore.upsert({
      displayName: 'Mentioned Friend',
      relationshipType: 'friend',
    });
    await contactStore.linkChannelIdentity(contact.id, 'discord', 'api-contact-user', {
      privacyLevel: 'invite_only',
    });
    await contactStore.recordChannelActivity(contact.id, 'discord', '1313001762793197678');
    const contactEntity = await contactStore.getSocialGraphEntityByContactId(contact.id);
    const mentionedEntity = await contactStore.getSocialGraphEntityByContactId(mentioned.id);
    if (!contactEntity || !mentionedEntity) {
      throw new Error('Postgres contact fixture did not create social graph entities');
    }
    await contactStore.upsertSocialRelationshipEdge({
      sourceEntityId: contactEntity.id,
      targetEntityId: mentionedEntity.id,
      relationshipType: 'friend',
      directional: false,
      sensitivity: 'personal',
      provenanceRefs: ['memory:api-mention'],
      evidenceMemoryIds: ['mem-api-mention-1'],
      confidence: 0.88,
    });

    const listRes = await request(port, 'GET', '/api/admin/contacts', undefined, authHeaders);
    expect(listRes.status, listRes.body).toBe(200);
    expect(listRes.headers['cache-control']).toBe('no-store');
    const listPayload = JSON.parse(listRes.body) as {
      contacts: Array<{ id: string }>;
      relationshipScoreMap: Record<string, unknown>;
      socialGraphMap: Record<string, {
        edgeCount: number;
        mentionOnlyNeighborCount: number;
        connections: Array<{
          relationshipType: string;
          evidenceMemoryIds: string[];
          neighbor: { contactId?: string; mentionOnly: boolean };
        }>;
      }>;
    };
    expect(listPayload.contacts.some(entry => entry.id === contact.id)).toBe(true);
    expect(listPayload.relationshipScoreMap).toEqual(expect.objectContaining({
      [contact.id]: expect.objectContaining({
        resolvedTier: 'public',
        nextTier: 'regular',
        progressToNextTier: 0.5,
      }),
      [mentioned.id]: expect.objectContaining({
        resolvedTier: 'regular',
        nextTier: 'trusted',
      }),
    }));
    expect(listPayload.socialGraphMap[contact.id]).toMatchObject({
      edgeCount: 1,
      mentionOnlyNeighborCount: 1,
      connections: [
        expect.objectContaining({
          relationshipType: 'friend',
          evidenceMemoryIds: ['mem-api-mention-1'],
          neighbor: expect.objectContaining({
            contactId: mentioned.id,
            mentionOnly: true,
          }),
        }),
      ],
    });

    const detailRes = await request(port, 'GET', `/api/admin/contacts/${contact.id}`, undefined, authHeaders);
    expect(detailRes.status).toBe(200);
    expect(detailRes.headers['cache-control']).toBe('no-store');
    const detailPayload = JSON.parse(detailRes.body) as { contact: { id: string } };
    expect(detailPayload.contact.id).toBe(contact.id);

    const putRes = await request(
      port,
      'PUT',
      `/api/admin/contacts/${contact.id}`,
      JSON.stringify({
        nickname: 'Api Nick',
        trustLevel: 'trusted',
        notes: 'after put',
        channelPrivacy: [{
          channel: 'discord',
          userId: 'api-contact-user',
          privacyLevel: 'private',
        }],
      }),
      authHeaders,
    );
    expect(putRes.status, putRes.body).toBe(200);
    expect((await contactStore.getById(contact.id))?.trustLevel).toBe('trusted');
    expect((await contactStore.getById(contact.id))?.nickname).toBe('Api Nick');
    expect((await contactStore.getById(contact.id))?.notes).toBe('after put');
    expect((await contactStore.getById(contact.id))?.channels?.find(channel => channel.channel === 'discord')?.privacyLevel).toBe('private');
    expect((await contactStore.getById(contact.id))?.conversationChannels?.find(channel => channel.channelId === '1313001762793197678')?.privacyLevel)
      .toBeUndefined();

    const directChannelRes = await request(
      port,
      'PUT',
      `/api/admin/contacts/${contact.id}`,
      JSON.stringify({
        channelPrivacy: [{
          channel: 'discord',
          channelId: '1313001762793197678',
          // E3.3: retired 'broadcast' privacy vocabulary is rejected; the
          // provenance-only per-contact field takes ChannelPrivacy values.
          privacyLevel: 'public',
        }],
      }),
      authHeaders,
    );
    expect(directChannelRes.status).toBe(200);
    expect(await contactStore.getConversationChannelPrivacy(contact.id, 'discord', '1313001762793197678')).toBe('public');

    const patchRes = await request(
      port,
      'PATCH',
      `/api/admin/contacts/${contact.id}`,
      JSON.stringify({ notes: 'after patch' }),
      authHeaders,
    );
    expect(patchRes.status).toBe(200);
    expect((await contactStore.getById(contact.id))?.notes).toBe('after patch');

    const auditRes = await request(
      port,
      'GET',
      `/api/admin/contacts?contactId=${encodeURIComponent(contact.id)}&field=channel_privacy&limit=10`,
      undefined,
      authHeaders,
    );
    expect(auditRes.status).toBe(200);
    const auditPayload = JSON.parse(auditRes.body) as {
      mutationAudits: Array<{ field: string; actor: string; newValue?: string }>;
    };
    expect(auditPayload.mutationAudits.some(entry => (
      entry.field === 'channel_privacy'
      && entry.actor === 'admin:api'
      && entry.newValue?.includes('"privacyLevel":"public"')
    ))).toBe(true);

    const badPatch = await request(
      port,
      'PATCH',
      `/api/admin/contacts/${contact.id}`,
      JSON.stringify({ trustLevel: 'bad-level' }),
      authHeaders,
    );
    expect(badPatch.status).toBe(400);

    const missingDetail = await request(port, 'GET', '/api/admin/contacts/missing-id', undefined, authHeaders);
    expect(missingDetail.status).toBe(404);
  });

  it('supports settings, identity, and prompts endpoints', async () => {
    const settingsRes = await request(port, 'GET', '/api/admin/settings', undefined, authHeaders);
    expect(settingsRes.status).toBe(200);
    const settingsPayload = JSON.parse(settingsRes.body) as {
      config: {
        sessionHistoryBudgetPct: number;
        sessionRestartBehavior: string;
        primaryModel?: string;
        backgroundMaintenanceIntervalMs?: number;
        capabilityTier?: string;
      };
      editors: {
        models: {
          modelCatalog: Record<string, { model?: string }>;
        };
        scheduler: {
          backgroundMaintenance: {
            intervalMs: number;
            sharedWorldWikiCaretaker: {
              batchSize: number;
            };
          };
        };
        capabilities: {
          tier: string;
        };
      };
    };
    expect(settingsPayload.config.sessionHistoryBudgetPct).toBe(testConfig.sessionHistoryBudgetPct);
    expect(settingsPayload.config.sessionRestartBehavior).toBe('reuse_latest_session');
    expect(settingsPayload.config.primaryModel).toBeUndefined();
    expect(settingsPayload.config.backgroundMaintenanceIntervalMs).toBeUndefined();
    expect(settingsPayload.config.capabilityTier).toBeUndefined();
    const persistedModels = JSON.parse(readFileSync(join(tempDir, 'models.json'), 'utf8')) as {
      schemaVersion: number;
      models: Array<{ id: string; identity?: { model?: string } }>;
    };
    expect(persistedModels.schemaVersion).toBe(1);
    const persistedPrimaryModel = persistedModels.models.find((entry) => entry.id === 'primary')?.identity?.model;
    expect(typeof persistedPrimaryModel).toBe('string');
    expect(settingsPayload.editors.models.modelCatalog.primary.model).toBe(persistedPrimaryModel);
    expect(settingsPayload.editors.scheduler.backgroundMaintenance.intervalMs).toBe(
      loadSchedulerConfig(tempDir).backgroundMaintenance.intervalMs,
    );
    expect(settingsPayload.editors.scheduler.backgroundMaintenance.sharedWorldWikiCaretaker)
      .toEqual({ batchSize: 25 });
    expect(settingsPayload.editors.capabilities.tier).toBe(testConfig.capabilityTier);

    const settingsPatchRes = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      JSON.stringify({ sessionHistoryBudgetPct: 9, sessionRestartBehavior: 'new_session' }),
      authHeaders,
    );
    expect(settingsPatchRes.status).toBe(200);
    expect(refreshModelsSpy).toHaveBeenCalledTimes(0);
    expect(refreshCapabilitiesSpy).toHaveBeenCalledTimes(0);
    const settingsAfterPatchRes = await request(port, 'GET', '/api/admin/settings', undefined, authHeaders);
    expect(settingsAfterPatchRes.status).toBe(200);
    const settingsAfterPatch = JSON.parse(settingsAfterPatchRes.body) as {
      config: {
        sessionHistoryBudgetPct: number;
        sessionRestartBehavior: string;
        primaryModel?: string;
      };
    };
    expect(settingsAfterPatch.config.sessionHistoryBudgetPct).toBe(9);
    expect(settingsAfterPatch.config.sessionRestartBehavior).toBe('new_session');
    expect(settingsAfterPatch.config.primaryModel).toBeUndefined();

    const ownerPatchRes = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      JSON.stringify({
        primaryModel: 'z-ai/glm-5',
        modelCatalog: {
          primary: {
            model: 'z-ai/glm-5',
            provider: 'openrouter',
          },
        },
        backgroundMaintenanceIntervalMs: 240000,
        capabilityTier: 'custom',
        customTokens: ['identity.read', 'git.read'],
      }),
      authHeaders,
    );
    expect(ownerPatchRes.status).toBe(400);
    const ownerPatchPayload = JSON.parse(ownerPatchRes.body) as {
      ok: boolean;
      message: string;
      validationErrors?: Array<{ field: string; message: string; code?: string }>;
    };
    expect(ownerPatchPayload.ok).toBe(false);
    expect(ownerPatchPayload.message).toContain('primaryModel is owned by models.json');
    expect(ownerPatchPayload.message).toContain('backgroundMaintenanceIntervalMs is owned by scheduler.json');
    expect(ownerPatchPayload.message).toContain('capabilityTier is owned by capability-tier.json');
    expect(ownerPatchPayload.validationErrors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field: 'primaryModel',
        message: 'primaryModel is owned by models.json; edit that canonical config instead',
        code: 'wrong_owner',
      }),
      expect.objectContaining({
        field: 'modelCatalog',
        message: 'modelCatalog is owned by models.json; edit that canonical config instead',
        code: 'wrong_owner',
      }),
      expect.objectContaining({
        field: 'backgroundMaintenanceIntervalMs',
        message: 'backgroundMaintenanceIntervalMs is owned by scheduler.json; edit that canonical config instead',
        code: 'wrong_owner',
      }),
      expect.objectContaining({
        field: 'capabilityTier',
        message: 'capabilityTier is owned by capability-tier.json; edit that canonical config instead',
        code: 'wrong_owner',
      }),
      expect.objectContaining({
        field: 'customTokens',
        message: 'customTokens is owned by capability-tier.json; edit that canonical config instead',
        code: 'wrong_owner',
      }),
    ]));
    expect(refreshModelsSpy).toHaveBeenCalledTimes(0);
    expect(refreshCapabilitiesSpy).toHaveBeenCalledTimes(0);
    expect(loadSettings(tempDir).sessionHistoryBudgetPct).toBe(9);

    const identityRes = await request(port, 'GET', '/api/admin/identity', undefined, authHeaders);
    expect(identityRes.status).toBe(200);
    const identityPayload = JSON.parse(identityRes.body) as {
      card: { data: { name: string } };
      config: Record<string, unknown>;
    };
    expect(identityPayload.card.data.name).toBe('ApiTestBot');
    expect(identityPayload.config.gatewayCompanionAuthToken).toBeUndefined();
    expect(identityPayload.config.gatewaySessionIntegrityAuthToken).toBeUndefined();

    const appearancePatchRes = await request(
      port,
      'PATCH',
      '/api/admin/identity/fields',
      JSON.stringify({ field: 'extensions.visual_description', value: 'golden eyes and ivy hair' }),
      authHeaders,
    );
    expect(appearancePatchRes.status).toBe(200);

    const greetingsPatchRes = await request(
      port,
      'PATCH',
      '/api/admin/identity/fields',
      JSON.stringify({
        field: 'alternate_greetings',
        value: JSON.stringify(['hello v', 'hi in moonlight']),
      }),
      authHeaders,
    );
    expect(greetingsPatchRes.status).toBe(200);

    const identityAfterPatchRes = await request(port, 'GET', '/api/admin/identity', undefined, authHeaders);
    expect(identityAfterPatchRes.status).toBe(200);
    const identityAfterPatch = JSON.parse(identityAfterPatchRes.body) as {
      card: {
        data: {
          extensions?: Record<string, unknown>;
          alternate_greetings?: string[];
        };
      };
    };
    expect(identityAfterPatch.card.data.extensions?.visual_description).toBe('golden eyes and ivy hair');
    expect(identityAfterPatch.card.data.alternate_greetings).toEqual(['hello v', 'hi in moonlight']);

    const identityImportRes = await request(
      port,
      'POST',
      '/api/admin/identity/import',
      JSON.stringify({ path: join(tempDir, 'missing-card.json') }),
      authHeaders,
    );
    expect(identityImportRes.status).toBe(400);

    const promptsRes = await request(port, 'GET', '/api/admin/prompts', undefined, authHeaders);
    expect(promptsRes.status).toBe(200);
    const promptsPayload = JSON.parse(promptsRes.body) as { layers: Array<{ id: string }> };
    expect(promptsPayload.layers.length).toBeGreaterThan(0);

    const foundationLayerId = promptsPayload.layers[0].id;
    const foundationPatchRes = await request(
      port,
      'PATCH',
      `/api/admin/prompts/${foundationLayerId}`,
      JSON.stringify({ content: 'Updated API prompt content' }),
      authHeaders,
    );
    expect(foundationPatchRes.status).toBe(200);

    const editableLayer = promptStore.create({
      type: 'base',
      name: 'API Editable Base Layer',
      identifier: 'alternate-base',
      role: 'system',
      promptOrder: 1,
      content: 'Original API prompt content',
      updatedBy: 'admin',
    });
    const layerId = editableLayer.id;
    const promptDetailRes = await request(port, 'GET', `/api/admin/prompts/${layerId}`, undefined, authHeaders);
    expect(promptDetailRes.status).toBe(200);

    const promptPatchRes = await request(
      port,
      'PATCH',
      `/api/admin/prompts/${layerId}`,
      JSON.stringify({ content: 'Updated API prompt content' }),
      authHeaders,
    );
    expect(promptPatchRes.status).toBe(200);
    expect(promptStore.getById(layerId)?.content).toContain('Updated API prompt content');

    const promptDiffRes = await request(
      port,
      'GET',
      `/api/admin/prompts/${layerId}/diff`,
      undefined,
      authHeaders,
    );
    expect(promptDiffRes.status).toBe(200);
    const promptDiffPayload = JSON.parse(promptDiffRes.body) as { oldContent: string; newContent: string };
    expect(promptDiffPayload.oldContent.length).toBeGreaterThan(0);
    expect(promptDiffPayload.oldContent).not.toContain('Updated API prompt content');
    expect(promptDiffPayload.newContent).toContain('Updated API prompt content');

    const priorityOnlyPatchRes = await request(
      port,
      'PATCH',
      `/api/admin/prompts/${layerId}`,
      JSON.stringify({ priority: 7 }),
      authHeaders,
    );
    expect(priorityOnlyPatchRes.status).toBe(200);
    expect(promptStore.getById(layerId)?.priority).toBe(7);
    expect(promptStore.getById(layerId)?.content).toContain('Updated API prompt content');

    const postPriorityDiffRes = await request(
      port,
      'GET',
      `/api/admin/prompts/${layerId}/diff`,
      undefined,
      authHeaders,
    );
    expect(postPriorityDiffRes.status).toBe(200);
    const postPriorityDiffPayload = JSON.parse(postPriorityDiffRes.body) as { oldContent: string; newContent: string };
    expect(postPriorityDiffPayload.oldContent).toContain('Updated API prompt content');
    expect(postPriorityDiffPayload.newContent).toContain('Updated API prompt content');

    const promptsBeforeReorderRes = await request(port, 'GET', '/api/admin/prompts', undefined, authHeaders);
    expect(promptsBeforeReorderRes.status).toBe(200);
    const promptsBeforeReorderPayload = JSON.parse(promptsBeforeReorderRes.body) as {
      runtimeBlocks: Array<{ id: string; placement: string; reorderable: boolean }>;
    };
    const reorderedRuntimeBlockIds = promptsBeforeReorderPayload.runtimeBlocks
      .filter(block => block.placement === 'system_prompt' && block.reorderable)
      .map(block => block.id);
    const [movedRuntimeBlockId] = reorderedRuntimeBlockIds.splice(reorderedRuntimeBlockIds.length - 1, 1);
    if (movedRuntimeBlockId) reorderedRuntimeBlockIds.unshift(movedRuntimeBlockId);

    const reorderRes = await request(
      port,
      'POST',
      '/api/admin/prompts/reorder',
      JSON.stringify({ runtimeBlockIds: reorderedRuntimeBlockIds }),
      authHeaders,
    );
    expect(reorderRes.status).toBe(200);

    const promptsAfterReorderRes = await request(port, 'GET', '/api/admin/prompts', undefined, authHeaders);
    expect(promptsAfterReorderRes.status).toBe(200);
    const promptsAfterReorderPayload = JSON.parse(promptsAfterReorderRes.body) as {
      runtimeBlocks: Array<{ id: string; placement: string; reorderable: boolean }>;
    };
    const runtimeOrderIds = promptsAfterReorderPayload.runtimeBlocks
      .filter(block => block.placement === 'system_prompt' && block.reorderable)
      .map(block => block.id);
    expect(runtimeOrderIds[0]).toBe(movedRuntimeBlockId);
    expect(promptStore.getById(layerId)?.content).toContain('Updated API prompt content');

    const missingPrompt = await request(port, 'GET', '/api/admin/prompts/missing-layer', undefined, authHeaders);
    expect(missingPrompt.status).toBe(404);
  });

  it('supports constitution snapshot and mutable-layer round-trip with immutable fail-closed edits', async () => {
    promptStore.create({
      type: 'operator',
      name: 'Constitution Operator A',
      content: 'constitution-operator-a',
      updatedBy: 'admin',
    });
    promptStore.create({
      type: 'operator',
      name: 'Constitution Operator B',
      content: 'constitution-operator-b',
      updatedBy: 'admin',
    });

    const snapshotRes = await request(port, 'GET', '/api/admin/prompts/constitution', undefined, authHeaders);
    expect(snapshotRes.status).toBe(200);
    const snapshotPayload = JSON.parse(snapshotRes.body) as {
      immutableBlocks: Array<{ id: string; editable: boolean }>;
      mutableLayers: Array<{
        id: string;
        content: string;
        enabled: boolean;
        identifier?: string;
        role?: string;
        promptOrder?: number;
      }>;
      preview: { text: string };
    };
    expect(snapshotPayload.immutableBlocks).toHaveLength(4);
    expect(snapshotPayload.immutableBlocks.every(block => block.editable === false)).toBe(true);
    expect(snapshotPayload.preview.text).toContain('<constitution>');
    expect(snapshotPayload.preview.text).not.toContain('[Immutable Human-Safety Amendments]');
    expect(snapshotPayload.preview.text).not.toContain('You are {{char}}.');
    expect(snapshotPayload.mutableLayers).toEqual([]);

    const saveRes = await request(
      port,
      'PUT',
      '/api/admin/prompts/constitution',
      JSON.stringify({ mutableLayers: [] }),
      authHeaders,
    );
    expect(saveRes.status).toBe(200);
    const savePayload = JSON.parse(saveRes.body) as {
      ok: boolean;
      message?: string;
      snapshot?: { preview: { text: string }; mutableLayers: unknown[] };
    };
    expect(savePayload.ok).toBe(true);
    expect(savePayload.message).toContain('No mutable constitution layers');
    expect(savePayload.snapshot?.mutableLayers).toEqual([]);

    const immutableAttemptRes = await request(
      port,
      'PUT',
      '/api/admin/prompts/constitution',
      JSON.stringify({ mutableLayers: [{ id: 'constitution:immutable:1', content: 'forbidden immutable edit' }] }),
      authHeaders,
    );
    expect(immutableAttemptRes.status).toBe(400);
    expect(JSON.parse(immutableAttemptRes.body)).toEqual({
      error: 'Immutable constitution layers are read-only and cannot be edited',
    });
  });

  it('supports Character Foundation snapshot save through Prompt Soil', async () => {
    const snapshotRes = await request(port, 'GET', '/api/admin/prompts/foundation', undefined, authHeaders);
    expect(snapshotRes.status).toBe(200);
    const snapshotPayload = JSON.parse(snapshotRes.body) as {
      layerId: string;
      sections: Array<{ id: string; content: string; enabled: boolean }>;
      preview: { text: string };
    };
    expect(snapshotPayload.sections.some(section => section.id === 'identity' && section.enabled)).toBe(true);
    expect(snapshotPayload.sections.some(section => section.id === 'mes_example' && !section.enabled)).toBe(true);

    const saveRes = await request(
      port,
      'PUT',
      '/api/admin/prompts/foundation',
      JSON.stringify({
        sections: snapshotPayload.sections.map(section => (
          section.id === 'description'
            ? { ...section, enabled: false }
            : section.id === 'identity'
              ? { ...section, content: 'You are {{char}}, shaped by prompt soil.' }
              : section
        )),
      }),
      authHeaders,
    );
    expect(saveRes.status).toBe(200);
    const foundationLayer = promptStore.getById(snapshotPayload.layerId);
    expect(foundationLayer?.content).toContain('shaped by prompt soil');
    expect(foundationLayer?.content).not.toContain('<description>');
  });

  it('supports North Star snapshot save and enforces the three-item cap', async () => {
    const snapshotRes = await request(port, 'GET', '/api/admin/prompts/north-star', undefined, authHeaders);
    expect(snapshotRes.status).toBe(200);
    const snapshotPayload = JSON.parse(snapshotRes.body) as {
      items: Array<{ id: string }>;
      limit: number;
      preview: { text: string };
    };
    expect(snapshotPayload.items).toHaveLength(0);
    expect(snapshotPayload.limit).toBe(3);
    expect(snapshotPayload.preview.text).toBe('');

    const saveRes = await request(
      port,
      'PUT',
      '/api/admin/prompts/north-star',
      JSON.stringify({
        items: [
          {
            title: 'Shared care',
            content: 'Protect the relationship and the human over the long horizon.',
            scope: 'shared',
            enabled: true,
          },
          {
            title: 'Companion work',
            content: 'Advance companion-owned projects between conversations.',
            scope: 'companion',
            enabled: true,
          },
        ],
      }),
      authHeaders,
    );
    expect(saveRes.status).toBe(200);
    const savePayload = JSON.parse(saveRes.body) as {
      ok: boolean;
      snapshot?: {
        items: Array<{ title: string }>;
        preview: { text: string };
      };
    };
    expect(savePayload.ok).toBe(true);
    expect(savePayload.snapshot?.items.map(item => item.title)).toEqual(['Shared care', 'Companion work']);
    expect(savePayload.snapshot?.preview.text).toContain('[North Star]');
    expect(savePayload.snapshot?.preview.text).toContain('Companion work');

    const overflowRes = await request(
      port,
      'PUT',
      '/api/admin/prompts/north-star',
      JSON.stringify({
        items: [
          { title: 'Goal 1', content: 'One', scope: 'shared', enabled: true },
          { title: 'Goal 2', content: 'Two', scope: 'shared', enabled: true },
          { title: 'Goal 3', content: 'Three', scope: 'companion', enabled: true },
          { title: 'Goal 4', content: 'Four', scope: 'companion', enabled: true },
        ],
      }),
      authHeaders,
    );
    expect(overflowRes.status).toBe(400);
    expect(JSON.parse(overflowRes.body)).toEqual({
      error: 'North Star is limited to 3 items',
    });
  });

  it('supports onboarding setup actions for keep starter and identity edits', async () => {
    const current = cardVersionStore.getCurrent().card;
    cardVersionStore.update({
      ...current,
      data: {
        ...current.data,
        creator: 'system',
        tags: ['bootstrap'],
        name: 'Companion',
        personality: 'Starter personality',
      },
    }, 'test:seed', 'Seed onboarding starter state');

    const keepStarterRes = await request(
      port,
      'POST',
      '/api/admin/identity/onboarding',
      JSON.stringify({ action: 'keep_starter' }),
      authHeaders,
    );
    expect(keepStarterRes.status).toBe(200);
    const keepStarterPayload = JSON.parse(keepStarterRes.body) as {
      ok: boolean;
      action?: string;
      onboardingRequired: boolean;
    };
    expect(keepStarterPayload.ok).toBe(true);
    expect(keepStarterPayload.action).toBe('keep_starter');
    expect(keepStarterPayload.onboardingRequired).toBe(false);
    const afterKeepStarter = await request(port, 'GET', '/api/admin/identity', undefined, authHeaders);
    expect(afterKeepStarter.status).toBe(200);
    expect((JSON.parse(afterKeepStarter.body) as { card: { data: { tags?: string[] } } }).card.data.tags ?? [])
      .not.toContain('bootstrap');

    const reset = cardVersionStore.getCurrent().card;
    cardVersionStore.update({
      ...reset,
      data: {
        ...reset.data,
        creator: 'system',
        tags: ['bootstrap'],
        name: 'Companion',
        personality: 'Starter personality',
      },
    }, 'test:seed', 'Reset onboarding starter state');

    const editRes = await request(
      port,
      'POST',
      '/api/admin/identity/onboarding',
      JSON.stringify({
        action: 'edit_identity',
        fields: {
          name: 'Canopy Guide',
          personality: 'Grounded and practical.',
          description: 'Garden onboarding identity',
        },
      }),
      authHeaders,
    );
    expect(editRes.status).toBe(200);
    const editPayload = JSON.parse(editRes.body) as {
      ok: boolean;
      action?: string;
      onboardingRequired: boolean;
      updatedFields?: string[];
    };
    expect(editPayload.ok).toBe(true);
    expect(editPayload.action).toBe('edit_identity');
    expect(editPayload.onboardingRequired).toBe(false);
    expect(editPayload.updatedFields).toEqual(expect.arrayContaining(['name', 'personality', 'description']));
    const identityAfterEditRes = await request(port, 'GET', '/api/admin/identity', undefined, authHeaders);
    expect(identityAfterEditRes.status).toBe(200);
    const identityAfterEdit = JSON.parse(identityAfterEditRes.body) as {
      card: {
        data: {
          name: string;
          personality: string;
          description: string;
          tags?: string[];
        };
      };
    };
    expect(identityAfterEdit.card.data.name).toBe('Canopy Guide');
    expect(identityAfterEdit.card.data.personality).toBe('Grounded and practical.');
    expect(identityAfterEdit.card.data.description).toBe('Garden onboarding identity');
    expect(identityAfterEdit.card.data.tags ?? []).not.toContain('bootstrap');
  });

  it('fails closed on invalid onboarding setup payloads', async () => {
    const current = cardVersionStore.getCurrent().card;
    cardVersionStore.update({
      ...current,
      data: {
        ...current.data,
        creator: 'system',
        tags: ['bootstrap'],
      },
    }, 'test:seed', 'Seed onboarding starter state for validation test');

    const invalidFieldRes = await request(
      port,
      'POST',
      '/api/admin/identity/onboarding',
      JSON.stringify({
        action: 'edit_identity',
        fields: {
          tags: 'bootstrap',
        },
      }),
      authHeaders,
    );
    expect(invalidFieldRes.status).toBe(400);
    const invalidFieldPayload = JSON.parse(invalidFieldRes.body) as { error: string; onboardingRequired?: boolean };
    expect(invalidFieldPayload.error).toContain('Unsupported onboarding identity field');
    expect(invalidFieldPayload.onboardingRequired).toBe(true);

    const extraFieldRes = await request(
      port,
      'POST',
      '/api/admin/identity/onboarding',
      JSON.stringify({
        action: 'keep_starter',
        reason: 'extra-key-not-allowed',
      }),
      authHeaders,
    );
    expect(extraFieldRes.status).toBe(400);
    const extraFieldPayload = JSON.parse(extraFieldRes.body) as { error: string };
    expect(extraFieldPayload.error).toContain('keep_starter does not accept additional fields');
  });

  it('round-trips runtime settings PATCH/GET without drifting subsystem-owned editors', async () => {
    const beforeRes = await request(port, 'GET', '/api/admin/settings', undefined, authHeaders);
    expect(beforeRes.status).toBe(200);
    const beforePayload = JSON.parse(beforeRes.body) as {
      config: Record<string, unknown>;
      editors: Record<string, unknown>;
    };

    const patch = {
      sessionHistoryBudgetPct: 9,
      memoryRetrievalBudgetPct: 4,
      sessionRestartBehavior: 'new_session',
      extractionInterval: 6,
      extractionThresholdPct: 34,
      compactionThresholdPct: 76,
      compactionEmotionalSalienceThresholdPct: 83,
      retryMaxAttempts: 4,
      retryBaseDelayMs: 2500,
      openRouterProviderOrder: ['parasail', 'openai'],
      importProcessingRouteMode: 'local_endpoint',
      importProcessingStrictPolicy: true,
      importProcessingLocalEndpointUrl: 'http://127.0.0.1:4000/v1',
      importProcessingLocalModel: 'llama.cpp/local',
      compositionalPolicy: {
        enabled: true,
        allowedTiers: ['autonomous'],
        allowedChannelTypes: ['api', 'discord'],
        allowedPurposes: ['retrieval', 'analysis_workbench'],
      },
      webFetchAllowHttp: true,
      webFetchDomainAllowlist: ['example.com', 'internal.local'],
      webFetchAllowInternalNetwork: true,
      webFetchTlsCaCertPaths: ['/tmp/root-ca.pem'],
      ttsProvider: 'echo',
      voiceId: 'voice-123',
      echoTtsUrl: 'http://127.0.0.1:8001/v1/audio/speech',
      echoTtsVoice: 'allison',
      echoTtsPreset: 'wide',
      sttProvider: 'deepgram',
      deepgramModel: 'nova-3',
      discordTriggerWords: 'pixie, hello companion',
      discordTriggerReactions: '👆, 🔥',
      discordTriggerListenWindowMs: 180000,
      telegramEnabled: true,
      telegramAuthorizedUsers: '123, 456',
      obsidianVaultName: 'companion',
      obsidianCliPath: '/usr/local/bin/obsidian',
      obsidianTimeoutMs: 12000,
      moaEnabled: true,
      moaReferenceModels: ['openai/gpt-4.1-mini', 'moonshotai/kimi-k2.5'],
      moaAggregatorModel: 'openai/gpt-4.1-mini',
      moaMaxRounds: 3,
      moaMaxTokensPerRound: 2048,
      moaTimeoutMs: 30000,
    };

    const patchRes = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      JSON.stringify(patch),
      authHeaders,
    );
    expect(patchRes.status).toBe(200);

    const afterRes = await request(port, 'GET', '/api/admin/settings', undefined, authHeaders);
    expect(afterRes.status).toBe(200);
    const afterPayload = JSON.parse(afterRes.body) as {
      config: Record<string, unknown>;
      editors: Record<string, unknown>;
    };

    expect(afterPayload.config).toEqual(expect.objectContaining(patch));
    expect(afterPayload.config.primaryModel).toBeUndefined();
    expect(afterPayload.config.backgroundMaintenanceIntervalMs).toBeUndefined();
    expect(afterPayload.config.capabilityTier).toBeUndefined();
    expect(afterPayload.editors).toEqual(beforePayload.editors);

    const {
      moaReferenceModels,
      moaAggregatorModel,
      ...globalPatch
    } = patch;
    const persistedSettings = JSON.parse(readFileSync(join(tempDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect(persistedSettings).toEqual(expect.objectContaining(globalPatch));
    expect(persistedSettings.moaReferenceModels).toBeUndefined();
    expect(persistedSettings.moaAggregatorModel).toBeUndefined();
    expect(persistedSettings.primaryModel).toBeUndefined();
    expect(persistedSettings.backgroundMaintenanceIntervalMs).toBeUndefined();
    expect(persistedSettings.capabilityTier).toBeUndefined();
    expect(JSON.parse(
      readFileSync(join(tempDir, COMPANION_SETTINGS_OVERLAY_FILE_NAME), 'utf8'),
    )).toEqual({
      moaReferenceModels,
      moaAggregatorModel,
    });
  });

  it('keeps /api/admin/settings PATCH reachable through the canonical JSON handler', async () => {
    const malformedPatch = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      '{',
      authHeaders,
    );

    expect(malformedPatch.status).toBe(400);
    expect(JSON.parse(malformedPatch.body)).toEqual({
      error: 'Invalid JSON payload',
    });
  });

  it('rejects removed runtime settings over the canonical JSON handler', async () => {
    const res = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      JSON.stringify({
        memoryBudgetPct: 24,
        defaultContextWindow: 196000,
        sessionMessageLimit: 44,
        memoryRetrievalLimit: 12,
        discordEnabled: true,
        discordHeartbeatChannel: '1234567890',
      }),
      authHeaders,
    );

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual(expect.objectContaining({
      ok: false,
      validationErrors: expect.arrayContaining([
        expect.objectContaining({ field: 'memoryBudgetPct', code: 'removed_field' }),
        expect.objectContaining({ field: 'defaultContextWindow', code: 'removed_field' }),
        expect.objectContaining({ field: 'sessionMessageLimit', code: 'removed_field' }),
        expect.objectContaining({ field: 'memoryRetrievalLimit', code: 'removed_field' }),
        expect.objectContaining({ field: 'discordEnabled', code: 'removed_field' }),
        expect.objectContaining({ field: 'discordHeartbeatChannel', code: 'removed_field' }),
      ]),
    }));
  });

  it('returns field-level validation details for invalid settings payloads', async () => {
    const res = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      JSON.stringify({
        sessionHistoryBudgetPct: 0,
        importProcessingRouteMode: 'local_endpoint',
        importProcessingLocalEndpointUrl: '',
        importProcessingLocalModel: '',
        compositionalPolicy: {
          enabled: true,
          allowedTiers: [],
          allowedChannelTypes: [],
          allowedPurposes: [],
        },
      }),
      authHeaders,
    );

    expect(res.status).toBe(400);
    const payload = JSON.parse(res.body) as {
      ok: boolean;
      message: string;
      validationErrors?: Array<{ field: string; message: string; code?: string }>;
    };
    expect(payload.ok).toBe(false);
    expect(payload.message).toContain('sessionHistoryBudgetPct must be 1-80');
    expect(payload.validationErrors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field: 'sessionHistoryBudgetPct',
        message: 'sessionHistoryBudgetPct must be 1-80',
      }),
      expect.objectContaining({
        field: 'importProcessingLocalEndpointUrl',
        message: 'importProcessingLocalEndpointUrl is required when importProcessingRouteMode=local_endpoint',
      }),
      expect.objectContaining({
        field: 'importProcessingLocalModel',
        message: 'importProcessingLocalModel is required when importProcessingRouteMode=local_endpoint',
      }),
      expect.objectContaining({
        field: 'compositionalPolicy.allowedTiers',
        message: 'compositionalPolicy.allowedTiers must list at least one value when compositionalPolicy.enabled=true',
      }),
      expect.objectContaining({
        field: 'compositionalPolicy.allowedChannelTypes',
        message: 'compositionalPolicy.allowedChannelTypes must list at least one value when compositionalPolicy.enabled=true',
      }),
      expect.objectContaining({
        field: 'compositionalPolicy.allowedPurposes',
        message: 'compositionalPolicy.allowedPurposes must list at least one value when compositionalPolicy.enabled=true',
      }),
    ]));
  });

  it('rejects model-owned settings fields on the generic admin settings route', async () => {
    const res = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      JSON.stringify({
        modelCatalog: {
          primary: {
            model: 'z-ai/glm-5',
            provider: 'openrouter',
            routing: {
              providerOrder: 'parasail',
            },
          },
        },
      }),
      authHeaders,
    );

    expect(res.status).toBe(400);
    const payload = JSON.parse(res.body) as {
      ok: boolean;
      message: string;
      validationErrors?: Array<{ field: string; message: string; code?: string }>;
    };
    expect(payload.ok).toBe(false);
    expect(payload.message).toContain('modelCatalog is owned by models.json');
    expect(payload.validationErrors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field: 'modelCatalog',
        message: 'modelCatalog is owned by models.json; edit that canonical config instead',
        code: 'wrong_owner',
      }),
    ]));
  });

  it('returns schema metadata for subsystem ownership and schema-driven settings editors', async () => {
    const restoreSttProvider = registerStreamingSttProvider('schema-plugin-stt', {
      createConnector: vi.fn(() => {
        throw new Error('not used in schema metadata');
      }),
      metadata: {
        isConfigured: () => false,
      },
    });
    const restoreTtsProvider = registerStreamingTtsProvider('schema-plugin-tts', {
      createConnector: vi.fn(() => {
        throw new Error('not used in schema metadata');
      }),
      metadata: {
        isConfigured: () => false,
      },
    });

    try {
      const res = await request(
        port,
        'GET',
        '/api/admin/settings/schema',
        undefined,
        authHeaders,
      );

      expect(res.status).toBe(200);
      const schemaRoot = getSchemaRoot(JSON.parse(res.body));

      const runtimeSubsystem = getNamedSchemaEntry(schemaRoot, ['subsystems', 'subsystemSchemas'], 'runtime');
      const modelsSubsystem = getNamedSchemaEntry(schemaRoot, ['subsystems', 'subsystemSchemas'], 'models');
      const schedulerSubsystem = getNamedSchemaEntry(schemaRoot, ['subsystems', 'subsystemSchemas'], 'scheduler');
      const capabilitiesSubsystem = getNamedSchemaEntry(schemaRoot, ['subsystems', 'subsystemSchemas'], 'capabilities');
      const skillsSubsystem = getNamedSchemaEntry(schemaRoot, ['subsystems', 'subsystemSchemas'], 'skills');
      const trustPolicySubsystem = getNamedSchemaEntry(schemaRoot, ['subsystems', 'subsystemSchemas'], 'trustPolicy');

      expect(readOwnerFiles(runtimeSubsystem)).toContain('settings.json');
      expect(readOwnerFiles(modelsSubsystem)).toContain('models.json');
      expect(readOwnerFiles(schedulerSubsystem)).toContain('scheduler.json');
      expect(readOwnerFiles(capabilitiesSubsystem)).toContain('capability-tier.json');
      expect(isRawOnlySchemaSubsystem(skillsSubsystem)).toBe(true);
      expect(isRawOnlySchemaSubsystem(trustPolicySubsystem)).toBe(true);

      const sessionHistoryBudgetPctField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'sessionHistoryBudgetPct');
      const primaryModelField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'primaryModel');
      const modelCatalogField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'modelCatalog');
      const modelRoleAssignmentsField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'modelRoleAssignments');
      const modelRosterField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'modelRoster');
      const backgroundMaintenanceIntervalMsField = getNamedSchemaEntry(
        schemaRoot,
        ['fields', 'fieldSchemas'],
        'backgroundMaintenanceIntervalMs',
      );
      const episodeSynthesisDaytimeSlotsField = getNamedSchemaEntry(
        schemaRoot,
        ['fields', 'fieldSchemas'],
        'episodeSynthesisDaytimeSlots',
      );
      const episodeSynthesisTimezoneField = getNamedSchemaEntry(
        schemaRoot,
        ['fields', 'fieldSchemas'],
        'episodeSynthesisTimezone',
      );
      const episodeSynthesisTurnThresholdField = getNamedSchemaEntry(
        schemaRoot,
        ['fields', 'fieldSchemas'],
        'episodeSynthesisTurnThreshold',
      );
      const capabilityTierField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'capabilityTier');
      const compositionalPolicyField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'compositionalPolicy');
      const sttProviderField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'sttProvider');
      const ttsProviderField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'ttsProvider');
      const textEmotionModelField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'textEmotionModel');
      const textEmotionCacheDirField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'textEmotionCacheDir');
      const textEmotionDtypeField = getNamedSchemaEntry(schemaRoot, ['fields', 'fieldSchemas'], 'textEmotionDtype');

      expect(['number', 'integer']).toContain(
        readStringMetadata(sessionHistoryBudgetPctField, ['type', 'kind', 'valueType', 'inputType']),
      );
      expect(readNumberMetadata(sessionHistoryBudgetPctField, ['min', 'minimum'])).toBe(1);
      expect(readNumberMetadata(sessionHistoryBudgetPctField, ['max', 'maximum'])).toBe(80);

      expect(readOwnerFiles(primaryModelField)).toContain('models.json');
      expect(readOwnerFiles(modelCatalogField)).toContain('models.json');
      expect(readOwnerFiles(modelRoleAssignmentsField)).toContain('models.json');
      expect(readOwnerFiles(modelRosterField)).toContain('models.json');
      expect(readStringMetadata(modelCatalogField, ['type', 'kind', 'valueType', 'inputType'])).toBe('object');
      expect(readStringMetadata(modelRoleAssignmentsField, ['type', 'kind', 'valueType', 'inputType'])).toBe('object');
      expect(readStringMetadata(modelRosterField, ['type', 'kind', 'valueType', 'inputType'])).toBe('object');
      expect(readOwnerFiles(backgroundMaintenanceIntervalMsField)).toContain('scheduler.json');
      expect(readOwnerFiles(episodeSynthesisDaytimeSlotsField)).toContain('scheduler.json');
      expect(readStringMetadata(
        episodeSynthesisDaytimeSlotsField,
        ['type', 'kind', 'valueType', 'inputType'],
      )).toBe('string_array');
      expect(readOwnerFiles(episodeSynthesisTimezoneField)).toContain('scheduler.json');
      expect(readEnumLikeValues(episodeSynthesisTimezoneField)).toEqual(['local', 'utc']);
      expect(readOwnerFiles(episodeSynthesisTurnThresholdField)).toContain('scheduler.json');
      expect(readNumberMetadata(episodeSynthesisTurnThresholdField, ['min', 'minimum'])).toBe(1);
      expect(readOwnerFiles(capabilityTierField)).toContain('capability-tier.json');
      expect(readOwnerFiles(compositionalPolicyField)).toContain('settings.json');
      expect(readStringMetadata(compositionalPolicyField, ['type', 'kind', 'valueType', 'inputType'])).toBe('object');
      expect(readOwnerFiles(textEmotionModelField)).toContain('settings.json');
      expect(readOwnerFiles(textEmotionCacheDirField)).toContain('settings.json');
      expect(readOwnerFiles(textEmotionDtypeField)).toContain('settings.json');
      expect(readStringMetadata(textEmotionModelField, ['type', 'kind', 'valueType', 'inputType'])).toBe('string');
      expect(readStringMetadata(textEmotionCacheDirField, ['type', 'kind', 'valueType', 'inputType'])).toBe('string');
      expect(readStringMetadata(textEmotionDtypeField, ['type', 'kind', 'valueType', 'inputType'])).toBe('enum');
      expect(readEnumLikeValues(textEmotionDtypeField)).toEqual(expect.arrayContaining([
        'auto',
        'fp32',
        'q8',
      ]));

      expect(readEnumLikeValues(sttProviderField)).toEqual(expect.arrayContaining([
        'disabled',
        'deepgram',
        'schema-plugin-stt',
      ]));
      expect(readEnumLikeValues(ttsProviderField)).toEqual(expect.arrayContaining([
        'disabled',
        'echo',
        'elevenlabs',
        'schema-plugin-tts',
      ]));
    } finally {
      restoreSttProvider();
      restoreTtsProvider();
    }
  });

  it('round-trips runtime settings and subsystem owner files through the canonical admin settings payload', async () => {
    const runtimePatch = {
      sessionHistoryBudgetPct: 9,
      sessionRestartBehavior: 'new_session',
      openRouterProviderOrder: ['parasail', 'openai'],
      compositionalPolicy: {
        enabled: true,
        allowedTiers: ['autonomous'],
        allowedChannelTypes: ['api'],
        allowedPurposes: ['retrieval'],
      },
      webFetchDomainAllowlist: ['example.com', 'internal.local'],
      promotedExtendedTools: ['memory.search', 'contacts.lookup'],
      chatApiBaseUrl: 'https://admin.example.test/api',
      uiThemeId: 'generic-light',
      ttsProvider: 'disabled',
      sttProvider: 'disabled',
      textEmotionModel: 'SamLowe/roberta-base-go_emotions-onnx',
      textEmotionCacheDir: '/tmp/admin-text-emotion-cache',
      textEmotionDtype: 'q8',
      moaEnabled: true,
      moaReferenceModels: ['openai/gpt-4.1-mini', 'moonshotai/kimi-k2.5'],
      moaAggregatorModel: 'openai/gpt-4.1-mini',
      moaMaxRounds: 3,
      moaMaxTokensPerRound: 2048,
      moaTimeoutMs: 30000,
    } as const;

    const runtimePatchRes = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      JSON.stringify(runtimePatch),
      authHeaders,
    );
    expect(runtimePatchRes.status).toBe(200);

    const expectedModels = saveModelsConfig(tempDir, {
      schemaVersion: 1,
      models: [
        {
          id: 'primary',
          rank: 100,
          identity: {
            provider: 'openrouter',
            model: 'openai/gpt-4.1-mini',
            source: { type: 'openrouter' },
          },
          purposes: [
            { purpose: 'chat', primary: true },
            { purpose: 'summary', primary: true },
            { purpose: 'reasoning', primary: true },
            { purpose: 'longContext', primary: true },
            { purpose: 'vision', primary: true },
            { purpose: 'moa', primary: true },
          ],
          capabilities: { maxOutputTokens: 4096, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 4096 },
        },
        {
          id: 'extraction',
          rank: 80,
          identity: {
            provider: 'openrouter',
            model: 'deepseek/deepseek-v3.2',
            source: { type: 'openrouter' },
          },
          purposes: [
            { purpose: 'background', primary: true },
            { purpose: 'extraction', primary: true },
            { purpose: 'import_processing', primary: true },
          ],
          capabilities: { maxOutputTokens: 2048, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 2048 },
        },
      ],
    }, {
      defaultContextWindow: testConfig.defaultContextWindow,
    });
    const schedulerBaseline = loadSchedulerConfig(tempDir);
    const expectedScheduler = saveSchedulerConfig(tempDir, {
      tickIntervalMs: 1500,
      heartbeatIntervalMs: 9000,
      backgroundMaintenance: {
        intervalMs: 12000,
        sharedWorldWikiCaretaker: {
          batchSize: 25,
        },
        doingMirrorLetters: {
          batchSize: 25,
          maxDeliveryFailures: 5,
        },
        ambientPresence: {
          minIdleMinutes: 180,
          minNoteIntervalMinutes: 360,
        },
        concernGrooming: {
          maxActiveConcerns: 7,
        },
      },
      healthDetectors: schedulerBaseline.healthDetectors,
      humanEscalation: schedulerBaseline.humanEscalation,
      fleetStagger: schedulerBaseline.fleetStagger,
      backgroundWork: schedulerBaseline.backgroundWork,
      episodicProcessing: {
        enabled: true,
        startLocalTime: '00:00',
        endLocalTime: '09:00',
        timeZone: 'local',
        inactivityThresholdMinutes: 60,
      },
      nearTurnMemory: {
        direct: { cadenceTurns: 3 },
        group: { minIntervalMinutes: 15, minNewEntries: 8 },
      },
      episodeSynthesis: {
        daytimeSlots: ['09:00', '12:00', '15:00', '18:00'],
        timezone: 'local',
        turnThreshold: 24,
        minRelevantTurns: 10,
        transcriptMessageLimit: 96,
        maxEpisodesPerRun: 6,
        gapSplitMinutes: 45,
        maxEntriesPerEpisode: 14,
        minConversationalEntries: 2,
        minSingleEntryChars: 120,
      },
      sleepConsolidation: {
        reviewWindowDays: 60,
        refinementWindowHours: 36,
        adjacencyGapMinutes: 45,
        maxRefinementsPerRun: 8,
        maxConsolidationsPerRun: 6,
      },
      arcFormation: {
        passIntervalDays: 6,
        reviewWindowDays: 30,
        minConfidence: 0.5,
        maxArcsPerRun: 12,
        maxEpisodesPerRun: 60,
      },
      intentionFollowUp: schedulerBaseline.intentionFollowUp,
      icpAutonomy: schedulerBaseline.icpAutonomy,
    });
    const expectedSkills = saveSkillsConfig(tempDir, {
      enabled: true,
      directories: ['skills'],
      extraDirectories: ['history/skills'],
      maxLoadedSkills: 16,
      maxSkillChars: 12000,
      disabledSkills: ['git-ops'],
    });
    const expectedTrustPolicy = saveTrustPolicyConfig(tempDir, {
      trustCeiling: {
        primary: ['public', 'personal', 'intimate', 'confidential'],
        trusted: ['public', 'personal'],
        regular: ['public', 'personal'],
        public: ['public'],
      },
      visibilityAllowed: {
        private: ['public', 'personal', 'intimate', 'confidential'],
        invite_only: ['public', 'personal'],
        public: ['public'],
      },
      channelClassification: {
        privatePrefixes: ['custom:'],
        broadcastPrefixes: ['social:'],
        defaultVisibility: 'public',
        visibilityOverrides: {
          exact: {
            // E3.3: broadcast overrides are the explicit envelope pair.
            'custom:exact-room': { privacy: 'public', broadcast: true },
          },
          prefix: {
            'custom:': 'private',
          },
        },
      },
    });
    const expectedCapabilities = saveCapabilityTierConfig(tempDir, {
      tier: 'custom',
      customTokens: ['identity.read', 'git.read'],
    });

    const res = await request(
      port,
      'GET',
      '/api/admin/settings',
      undefined,
      authHeaders,
    );

    expect(res.status).toBe(200);
    const payload = JSON.parse(res.body) as {
      config: Record<string, unknown>;
      editors: {
        models: unknown;
        scheduler: unknown;
        skills: unknown;
        trustPolicy: unknown;
        capabilities: unknown;
      };
    };

    expect(payload.config).toEqual(expect.objectContaining(runtimePatch));
    expect(payload.editors.models).toEqual(expectedModels);
    expect(payload.editors.scheduler).toEqual(expectedScheduler);
    expect(payload.editors.skills).toEqual(expectedSkills);
    expect(payload.editors.trustPolicy).toEqual(expectedTrustPolicy);
    expect(payload.editors.capabilities).toEqual(expectedCapabilities);
    const {
      moaReferenceModels,
      moaAggregatorModel,
      ...globalRuntimePatch
    } = runtimePatch;
    expect(loadSettings(tempDir)).toEqual(expect.objectContaining(globalRuntimePatch));
    expect(loadSettings(tempDir).moaReferenceModels).toBeUndefined();
    expect(loadSettings(tempDir).moaAggregatorModel).toBeUndefined();
    expect(JSON.parse(
      readFileSync(join(tempDir, COMPANION_SETTINGS_OVERLAY_FILE_NAME), 'utf8'),
    )).toEqual({
      moaReferenceModels,
      moaAggregatorModel,
    });
    expect(refreshModelsSpy).toHaveBeenCalledTimes(0);
    expect(refreshCapabilitiesSpy).toHaveBeenCalledTimes(0);
  });

  it('round-trips model-control runtime fields via /api/admin/settings with persistence and reload coverage', async () => {
    const beforeModels = loadModelsConfig(tempDir, {
      defaultContextWindow: testConfig.defaultContextWindow,
    });
    const beforeModelsFile = readFileSync(join(tempDir, 'models.json'), 'utf8');
    const runtimeModelControls = {
      analysisWorkbenchMaxTokens: 64000,
      analysisWorkbenchMaxWallTimeMs: 120000,
      analysisWorkbenchMaxSubQueries: 8,
      openRouterProviderOrder: ['parasail', 'openai'],
      uiThemeId: 'generic-dark',
    };

    const patchRes = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      JSON.stringify(runtimeModelControls),
      authHeaders,
    );
    expect(patchRes.status).toBe(200);
    expect(refreshModelsSpy).toHaveBeenCalledTimes(0);
    expect(refreshCapabilitiesSpy).toHaveBeenCalledTimes(0);

    const getRes = await request(port, 'GET', '/api/admin/settings', undefined, authHeaders);
    expect(getRes.status).toBe(200);
    const payload = JSON.parse(getRes.body) as {
      config: Record<string, unknown>;
      editors: {
        models: ReturnType<typeof loadModelsConfig>;
      };
    };
    expect(payload.config).toEqual(expect.objectContaining(runtimeModelControls));
    expect(payload.config.primaryModel).toBeUndefined();

    const reloadedModels = loadModelsConfig(tempDir, {
      defaultContextWindow: testConfig.defaultContextWindow,
    });
    expect(payload.editors.models).toEqual(beforeModels);
    expect(reloadedModels).toEqual(beforeModels);
    expect(readFileSync(join(tempDir, 'models.json'), 'utf8')).toBe(beforeModelsFile);

    const persistedSettings = loadSettings(tempDir);
    expect(persistedSettings).toEqual(expect.objectContaining(runtimeModelControls));
  });

  it('returns field-level validation errors for malformed and out-of-range model-control payloads', async () => {
    const modelsBefore = loadModelsConfig(tempDir, {
      defaultContextWindow: testConfig.defaultContextWindow,
    });
    const settingsBefore = loadSettings(tempDir);

    const res = await request(
      port,
      'PATCH',
      '/api/admin/settings',
      JSON.stringify({
        analysisWorkbenchMaxTokens: 999,
        analysisWorkbenchMaxWallTimeMs: 1000,
        analysisWorkbenchMaxSubQueries: 0,
        modelCatalog: {
          primary: {
            routing: {
              providerOrder: ['openrouter', 99],
            },
          },
        },
      }),
      authHeaders,
    );

    expect(res.status).toBe(400);
    const payload = JSON.parse(res.body) as {
      ok: boolean;
      message: string;
      validationErrors?: Array<{ field: string; message: string; code?: string }>;
    };
    expect(payload.ok).toBe(false);
    expect(payload.validationErrors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field: 'analysisWorkbenchMaxTokens',
        message: 'analysisWorkbenchMaxTokens must be 1000-1000000',
        code: 'out_of_range',
      }),
      expect.objectContaining({
        field: 'analysisWorkbenchMaxWallTimeMs',
        message: 'analysisWorkbenchMaxWallTimeMs must be 5000-600000',
        code: 'out_of_range',
      }),
      expect.objectContaining({
        field: 'analysisWorkbenchMaxSubQueries',
        message: 'analysisWorkbenchMaxSubQueries must be 1-100',
        code: 'out_of_range',
      }),
      expect.objectContaining({
        field: 'modelCatalog',
        message: 'modelCatalog is owned by models.json; edit that canonical config instead',
        code: 'wrong_owner',
      }),
      expect.objectContaining({
        field: 'modelCatalog.primary.routing.providerOrder',
        message: 'modelCatalog.primary.routing.providerOrder must be an array of strings',
        code: 'invalid_type',
      }),
    ]));
    expect(payload.message).toContain('modelCatalog is owned by models.json');

    const modelsAfter = loadModelsConfig(tempDir, {
      defaultContextWindow: testConfig.defaultContextWindow,
    });
    expect(modelsAfter).toEqual(modelsBefore);
    expect(loadSettings(tempDir).analysisWorkbenchMaxTokens).toBe(settingsBefore.analysisWorkbenchMaxTokens);
    expect(loadSettings(tempDir).analysisWorkbenchMaxWallTimeMs).toBe(settingsBefore.analysisWorkbenchMaxWallTimeMs);
    expect(loadSettings(tempDir).analysisWorkbenchMaxSubQueries).toBe(settingsBefore.analysisWorkbenchMaxSubQueries);
    expect(refreshModelsSpy).toHaveBeenCalledTimes(0);
    expect(refreshCapabilitiesSpy).toHaveBeenCalledTimes(0);
  });

  it('accepts registered STT provider ids through admin settings patch', async () => {
    const restoreProvider = registerStreamingSttProvider('plugin-test', {
      createConnector: vi.fn(() => {
        throw new Error('not used in admin settings validation');
      }),
      metadata: {
        isConfigured: (config) => Boolean(config.pluginSttToken),
      },
    });

    try {
      const res = await request(
        port,
        'PATCH',
        '/api/admin/settings',
        JSON.stringify({
          sttProvider: 'plugin-test',
        }),
        authHeaders,
      );

      expect(res.status).toBe(200);
      expect(loadSettings(tempDir).sttProvider).toBe('plugin-test');
      expect((testConfig as SubstrateConfig & { sttProvider?: string }).sttProvider).toBe('plugin-test');
    } finally {
      restoreProvider();
    }
  });

  it('lists registered STT/TTS provider ids in admin settings payload for registry-backed Garden suggestions', async () => {
    const restoreSttProvider = registerStreamingSttProvider('plugin-stt', {
      createConnector: vi.fn(() => {
        throw new Error('not used in admin settings payload');
      }),
      metadata: {
        isConfigured: (config) => Boolean(config.pluginSttToken),
        eligibility: { requiredTokens: ['external.web'] },
      },
    });
    const restoreTtsProvider = registerStreamingTtsProvider('plugin-tts', {
      createConnector: vi.fn(() => {
        throw new Error('not used in admin settings payload');
      }),
      metadata: {
        isConfigured: (config) => Boolean(config.pluginTtsToken),
        eligibility: { requiredTokens: ['external.web'] },
      },
    });

    try {
      (testConfig as SubstrateConfig & { pluginSttToken?: string; pluginTtsToken?: string }).pluginSttToken = 'stt-token';
      (testConfig as SubstrateConfig & { pluginSttToken?: string; pluginTtsToken?: string }).pluginTtsToken = 'tts-token';

      const res = await request(
        port,
        'GET',
        '/api/admin/settings',
        undefined,
        authHeaders,
      );

      expect(res.status).toBe(200);
      const payload = JSON.parse(res.body) as {
        voiceProviders?: {
          stt?: Array<{ id: string; configured: boolean; requiredTokens: string[] }>;
          tts?: Array<{ id: string; configured: boolean; requiredTokens: string[] }>;
        };
      };
      expect(payload.voiceProviders?.stt).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'plugin-stt',
          configured: true,
          requiredTokens: ['external.web'],
        }),
      ]));
      expect(payload.voiceProviders?.tts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'plugin-tts',
          configured: true,
          requiredTokens: ['external.web'],
        }),
      ]));
    } finally {
      delete (testConfig as SubstrateConfig & { pluginSttToken?: string; pluginTtsToken?: string }).pluginSttToken;
      delete (testConfig as SubstrateConfig & { pluginSttToken?: string; pluginTtsToken?: string }).pluginTtsToken;
      restoreSttProvider();
      restoreTtsProvider();
    }
  });

  it('accepts registered TTS provider ids through admin settings patch', async () => {
    const restoreProvider = registerStreamingTtsProvider('plugin-test', {
      createConnector: vi.fn(() => {
        throw new Error('not used in admin settings validation');
      }),
      metadata: {
        isConfigured: (config) => Boolean(config.pluginTtsToken),
      },
    });

    try {
      const res = await request(
        port,
        'PATCH',
        '/api/admin/settings',
        JSON.stringify({
          ttsProvider: 'plugin-test',
        }),
        authHeaders,
      );

      expect(res.status).toBe(200);
      expect(loadSettings(tempDir).ttsProvider).toBe('plugin-test');
      expect((testConfig as SubstrateConfig & { ttsProvider?: string }).ttsProvider).toBe('plugin-test');
    } finally {
      restoreProvider();
    }
  });

  it('imports uploaded identity cards authoritatively and refreshes Character Foundation prompt', async () => {
    const setAppearance = await request(
      port,
      'PATCH',
      '/api/admin/identity/fields',
      JSON.stringify({ field: 'extensions.visual_description', value: 'old visual description' }),
      authHeaders,
    );
    expect(setAppearance.status).toBe(200);

    const setGreetings = await request(
      port,
      'PATCH',
      '/api/admin/identity/fields',
      JSON.stringify({ field: 'alternate_greetings', value: JSON.stringify(['old greeting']) }),
      authHeaders,
    );
    expect(setGreetings.status).toBe(200);

    const setCreatorNotes = await request(
      port,
      'PATCH',
      '/api/admin/identity/fields',
      JSON.stringify({ field: 'creator_notes', value: 'legacy notes to clear' }),
      authHeaders,
    );
    expect(setCreatorNotes.status).toBe(200);

    const uploadedCard = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Imported Identity',
        description: 'Fresh description',
        personality: 'New personality baseline',
        scenario: '',
        first_mes: '',
        mes_example: '',
        system_prompt: '',
        post_history_instructions: '',
        tags: ['imported'],
        creator: 'importer',
      },
    };

    const boundary = '----ApiIdentityUploadBoundary';
    const multipartBody = buildMultipartBody(boundary, [
      {
        name: 'file',
        filename: 'imported-card.json',
        contentType: 'application/json',
        content: JSON.stringify(uploadedCard),
      },
    ]);

    const uploadRes = await request(
      port,
      'POST',
      '/api/admin/identity/upload',
      multipartBody,
      {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
    );
    expect(uploadRes.status).toBe(201);

    const uploadPayload = JSON.parse(uploadRes.body) as { ok: boolean; message: string; containerFormat?: string };
    expect(uploadPayload.ok).toBe(true);
    expect(uploadPayload.containerFormat).toBe('json');

    const identityRes = await request(port, 'GET', '/api/admin/identity', undefined, authHeaders);
    expect(identityRes.status).toBe(200);
    const identityPayload = JSON.parse(identityRes.body) as {
      card: {
        data: {
          name: string;
          personality: string;
          creator_notes?: string;
          alternate_greetings?: string[];
          extensions?: Record<string, unknown>;
        };
      };
    };

    expect(identityPayload.card.data.name).toBe('Imported Identity');
    expect(identityPayload.card.data.personality).toBe('New personality baseline');
    expect(identityPayload.card.data.creator_notes).toBeUndefined();
    expect(identityPayload.card.data.alternate_greetings).toBeUndefined();
    expect(identityPayload.card.data.extensions?.visual_description).toBeUndefined();

    const foundationLayers = promptStore.getAll().filter(
      layer => layer.type === 'base' && layer.name.startsWith('Character Foundation ·'),
    );
    expect(foundationLayers.length).toBeGreaterThan(0);
    const combinedFoundation = foundationLayers
      .filter(layer => layer.enabled)
      .sort((left, right) => (left.promptOrder ?? 0) - (right.promptOrder ?? 0))
      .map(layer => layer.content)
      .join('\n\n');
    expect(combinedFoundation).toContain('You are {{char}}.');
    expect(combinedFoundation).toContain('{{description}}');
    expect(combinedFoundation).toContain('{{personality}}');
    expect(combinedFoundation).not.toContain('Imported Identity');
  });

  it('sanitizes identity upload responses for hostile filenames and card names', async () => {
    const hostileFilename = '<img src=x onerror=alert(1)>.txt';
    const badBoundary = '----ApiIdentityUploadBoundaryHostileFilename';
    const badExtensionBody = buildMultipartBody(badBoundary, [
      {
        name: 'file',
        filename: hostileFilename,
        contentType: 'application/json',
        content: '{}',
      },
    ]);

    const badExtensionRes = await request(
      port,
      'POST',
      '/api/admin/identity/upload',
      badExtensionBody,
      {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/form-data; boundary=${badBoundary}`,
      },
    );
    expect(badExtensionRes.status).toBe(400);
    const badExtensionPayload = JSON.parse(badExtensionRes.body) as { error?: string };
    expect(badExtensionPayload.error).toContain('.json, .png, or .charx');
    expect(badExtensionPayload.error).not.toContain('<img');
    expect(badExtensionPayload.error).not.toContain('onerror');

    const hostileCard = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '<script>alert(1)</script>',
        description: 'Safe description',
        personality: 'Safe personality',
        scenario: '',
        first_mes: '',
        mes_example: '',
        system_prompt: '',
        post_history_instructions: '',
        tags: ['safe'],
        creator: 'tester',
      },
    };

    const hostileNameBoundary = '----ApiIdentityUploadBoundaryHostileCardName';
    const hostileNameBody = buildMultipartBody(hostileNameBoundary, [
      {
        name: 'file',
        filename: 'hostile-card.json',
        contentType: 'application/json',
        content: JSON.stringify(hostileCard),
      },
    ]);

    const hostileNameRes = await request(
      port,
      'POST',
      '/api/admin/identity/upload',
      hostileNameBody,
      {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/form-data; boundary=${hostileNameBoundary}`,
      },
    );
    expect(hostileNameRes.status).toBe(201);
    const hostileNamePayload = JSON.parse(hostileNameRes.body) as { message?: string };
    expect(hostileNamePayload.message).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(hostileNamePayload.message).not.toContain('<script>');
  });

  it('supports /api/admin/identity mutation routes without legacy audit page dependencies', async () => {
    const fieldPatchRes = await request(
      port,
      'PATCH',
      '/api/admin/identity/fields',
      JSON.stringify({ field: 'name', value: 'ApiRouteAuditBot' }),
      authHeaders,
    );
    expect(fieldPatchRes.status).toBe(200);

    const rollbackRes = await request(
      port,
      'POST',
      '/api/admin/identity/rollback',
      JSON.stringify({ version: 1 }),
      authHeaders,
    );
    expect(rollbackRes.status).toBe(200);

    const importDeniedRes = await request(
      port,
      'POST',
      '/api/admin/identity/import',
      JSON.stringify({ path: join(tempDir, 'missing-audit-import-card.json') }),
      authHeaders,
    );
    expect(importDeniedRes.status).toBe(400);

    const uploadDeniedRes = await request(
      port,
      'POST',
      '/api/admin/identity/upload',
      JSON.stringify({ not: 'multipart' }),
      authHeaders,
    );
    expect(uploadDeniedRes.status).toBeGreaterThanOrEqual(400);

    expect(uploadDeniedRes.status).toBeLessThan(500);
  });

  it('streams telemetry over websocket and enforces websocket auth', async () => {
    // Browser upgrade security runs first: without a bearer token or an
    // Origin-bound session the upgrade is refused before any route handling.
    const unauthorizedStatus = await openWebSocketExpectStatus(port, '/api/admin/events');
    expect(unauthorizedStatus).toBe(403);

    const ws = await openWebSocket(port, '/api/admin/events', {
      Authorization: `Bearer ${token}`,
    });

    const message = await new Promise<{ type: string; timestamp: number }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for telemetry event')), 2000);
      ws.once('message', (raw: WebSocket.RawData) => {
        clearTimeout(timeout);
        try {
          const text = typeof raw === 'string'
            ? raw
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString()
              : raw instanceof ArrayBuffer
                ? Buffer.from(raw).toString()
                : raw.toString();
          resolve(JSON.parse(text) as { type: string; timestamp: number });
        } catch (error) {
          reject(error);
        }
      });
      setTimeout(() => {
        eventBus.emit('message.sent', {
          response: {
            channelId: 'api-session',
            content: 'telemetry test',
            metadata: {
              model: 'test-model',
              durationMs: 1,
              inputTokens: 1,
              outputTokens: 1,
              cacheReadTokens: 0,
              llmCalls: 1,
              toolCalls: 0,
              contextUtilization: 0.1,
            },
          },
        }).catch(reject);
      }, 25);
    });

    expect(message.type).toBe('message.sent');
    expect(typeof message.timestamp).toBe('number');
    ws.close();
  });
});
