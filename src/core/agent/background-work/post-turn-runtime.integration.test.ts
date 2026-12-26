import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { GatewayLLMRequestCancellation } from '../../../boundary/gateway/llm-request-cancellation.js';
import { GatewayMcpInvocationAuthority } from '../../../boundary/gateway/mcp/invocation-authority.js';
import { registerLLMMethods } from '../../../boundary/gateway/methods/llm.js';
import type { GatewayMethodRuntime } from '../../../boundary/gateway/methods/types.js';
import { createGatewayRpcBoundary } from '../../../boundary/gateway/rpc-boundary.test-support.js';
import { MemoryExtractor } from '../../../faculties/memory/extraction.js';
import { resetLastExtractionCount } from '../../../faculties/memory/extraction/runtime-helpers.js';
import { createPostgresMemoryStoreFromPool } from '../../../faculties/memory/postgres-store.js';
import { createPostgresPool } from '../../../persistence/postgres.js';
import { PostgresBackgroundWorkStore } from '../../../persistence/postgres/background-work-store.js';
import { PostgresModelUsageStore } from '../../../persistence/postgres/model-usage-store.js';
import {
  PostgresTurnRecordEligibilityFence,
  TURN_RECORD_ELIGIBILITY_FENCE_POOL_LANE,
} from '../../../persistence/postgres/turn-record-eligibility-fence.js';
import { createDefaultPostgresSessionAdapters } from '../../../persistence/sessions/postgres-adapters.js';
import { SessionStore } from '../../../persistence/sessions/store.js';
import { LLMClient } from '../../../primitives/llm/client.js';
import { PiProviderRuntime } from '../../../primitives/llm/provider-runtime.js';
import type { TurnID, TurnRecord } from '../../../shared/contracts/runtime.js';
import { buildTurnRecordInternalStateSnapshotRef } from '../../../shared/contracts/turn-record-internal-state-ref.js';
import { EventBus } from '../../../shared/event-bus.js';
import { createCompanionId } from '../../../shared/routing/companion-id.js';
import { runWithChargeContext } from '../../../shared/telemetry/run-charge.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import {
  DEFAULT_BACKGROUND_WORK_TUNING,
  DEFAULT_BACKGROUND_WORK_WELFARE_CONFIG,
} from '../../../system/config/scheduler-config.js';
import { withoutNestedCheckouts } from '../../../test-support/nested-checkouts.js';
import {
  PGVECTOR_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import {
  scriptedEndpointRegistries,
  startScriptedOpenAIEndpoint,
  type ScriptedOpenAIEndpoint,
} from '../../../test-support/scripted-openai-endpoint.js';
import { createPostgresContactStore } from '../../contacts/postgres-adapter.js';
import { EmotionObserver } from '../../emotion/observer.js';
import { EmotionState, type VADVector } from '../../emotion/state.js';
import { createPostgresIntentionPorts } from '../../intention/postgres-adapters.js';
import { wireIntentionRuntimeStores } from '../../intention/runtime-wiring.js';
import { buildInternalStateSnapshotRef } from '../../self-model/state.js';
import { SessionManager } from '../../session/manager.js';
import { buildSessionMetadataWithTurn } from '../../session/turn-provenance.js';
import { createTurnId } from '../../turns/id.js';
import type { LLMProviderPort } from '../contracts.js';
import { EmotionSelfModelRuntime } from '../substrate-agent/emotion-self-model-runtime.js';
import { runIntentionPostTurnHooks, type IntentionPostTurnHook } from '../substrate-agent/post-turn-actions.js';
import { schedulePostTurnWork } from '../substrate-agent/turn-execution/post-turn-scheduling.js';
import { executePostTurnBackgroundWork } from './post-turn-runtime.js';
import { BackgroundWorkSupervisor } from './supervisor.js';
import type { BackgroundWorkKind, EnqueueBackgroundWorkInput } from './types.js';

/**
 * Post-turn background work from a completed turn to its job's terminal row and
 * what the job wrote. The production scheduler queues the work, the real
 * supervisor and executor run it from the Postgres job store, and its model
 * call crosses the agent/gateway RPC into the gateway's LLMClient with the real
 * budget and usage ledger. `startAgent` can be called again over the same
 * database and session files, which is all a restart leaves behind.
 */

const INTEGRATION_TIMEOUT_MS = 120_000;
const SCHEMA = 'companion_lumen';
const COMPANION_ID = createCompanionId('5f1d7a52-3c0b-4e86-9a47-2f6b8c9d0e13');
const SESSION_ID = 'api:garden-notes';
const API_KEY_ENV = 'PSFN_POST_TURN_RUNTIME_TEST_KEY';
const OUTPUT_CAP = 4_096;
/** Below the worst case of any call, so the budget refuses every one of them. */
const NO_BUDGET_USD = 0.000_001;
const { supervisor: SUPERVISOR_TUNING, postTurn: POST_TURN_TUNING } = DEFAULT_BACKGROUND_WORK_TUNING;
const CONTENT: VADVector = { valence: 0.4, arousal: 0.2, dominance: 0.2 };
/** Further from CONTENT than the narrative drift threshold, so it queues an appraisal. */
const SHAKEN: VADVector = { valence: -0.5, arousal: 0.6, dominance: -0.3 };
/** Some way back from SHAKEN: a restarted agent only takes it as its new reference. */
const MENDING: VADVector = { valence: 0.1, arousal: 0.1, dominance: 0 };

let harness: PostgresTestHarness | undefined;
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: PGVECTOR_POSTGRES_TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  await harness?.stop();
}, INTEGRATION_TIMEOUT_MS);

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  delete process.env[API_KEY_ENV];
});

/** What outlives an agent process: its database, its session files and the gateway. */
interface World {
  config: SubstrateConfig;
  databaseUrl: string;
  sessionsDir: string;
  pool: Pool;
  usage: PostgresModelUsageStore;
  endpoint: ScriptedOpenAIEndpoint;
  gateway: LLMProviderPort;
  /** Whom the turns are with. */
  contactId: string;
  /** What the agent process registers to run after each turn. */
  intentionHooks: IntentionPostTurnHook[];
  clock: { now: number };
  setDailyBudgetUsd(limit: number): void;
}

interface AgentProcess {
  store: PostgresBackgroundWorkStore;
  emotion: EmotionSelfModelRuntime;
  /** Complete one turn, felt as `mood`, through the production scheduler. */
  completeTurn(
    userText: string,
    mood?: VADVector,
  ): Promise<{ turnId: TurnID; jobIds: Partial<Record<BackgroundWorkKind, string>> }>;
  /** Run every job that is due at the current clock. */
  settle(): Promise<void>;
  /** Let time pass, and run what comes due by then. */
  elapse(ms: number): Promise<void>;
  stop(): Promise<void>;
}

async function createWorld(): Promise<World> {
  if (!harness) throw new Error('Postgres test harness did not start');
  process.env[API_KEY_ENV] = 'scripted-endpoint-key';
  const { databaseUrl } = await harness.createDatabase();
  const sessionsDir = mkdtempSync(join(tmpdir(), 'post-turn-runtime-'));
  const pool = createPostgresPool(databaseUrl, {
    applicationName: 'post-turn-runtime-gateway',
    allowExitOnIdle: true,
    max: 2,
  });
  const endpoint = await startScriptedOpenAIEndpoint();
  cleanups.push(() => rmSync(sessionsDir, { recursive: true, force: true }));
  cleanups.push(async () => await pool.end());
  cleanups.push(async () => await endpoint.close());

  const registries = scriptedEndpointRegistries({
    baseUrl: endpoint.baseUrl,
    apiKeyEnv: API_KEY_ENV,
    maxOutputTokens: OUTPUT_CAP,
    cost: { inputPer1MUsd: 1, outputPer1MUsd: 4, cacheReadPer1MUsd: 1, cacheWritePer1MUsd: 1 },
  });
  const budgetPolicy = { enabled: true, dailyUsdLimit: 100, monthlyUsdLimit: 1_000, currency: 'USD' as const };
  const config: SubstrateConfig = {
    primaryModel: 'scripted-model',
    primaryProvider: 'scripted-endpoint',
    extractionModel: 'scripted-model',
    extractionProvider: 'scripted-endpoint',
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir: sessionsDir,
    companionDataDir: sessionsDir,
    databasePath: '',
    extractionInterval: 1,
    primaryMaxTokens: OUTPUT_CAP,
    extractionMaxTokens: OUTPUT_CAP,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 200_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    companionId: COMPANION_ID,
    retryMaxAttempts: 0,
    retryBaseDelayMs: 0,
    providerRegistry: registries.providerRegistry,
    modelRegistry: { schemaVersion: 1, models: [registries.model], budgetPolicy },
    modelRoster: {
      chat: { provider: 'scripted-endpoint', model: 'scripted-model', contextWindow: 200_000, maxTokens: OUTPUT_CAP },
    },
  };
  const usage = new PostgresModelUsageStore(pool, { companionId: COMPANION_ID });
  const boundary = createGatewayRpcBoundary();
  cleanups.push(() => boundary.destroy());
  registerLLMMethods(fromAny<GatewayMethodRuntime, Partial<GatewayMethodRuntime>>({
    target: fromAny(boundary.server),
    llmProvider: new LLMClient(config, {
      runtime: new PiProviderRuntime(undefined, config),
      usageRecorder: usage,
      usageBudgetQuery: usage,
    }),
    embeddingService: fromAny({}),
    discordAdapter: fromAny({}),
    policyConfig: fromAny({ workspacePath: sessionsDir }),
    workspacePath: sessionsDir,
    sessionHmacKeyring: { activeVersion: 'v1', keys: { v1: 'test' } },
    notifyRequester: () => undefined,
    requesterCongested: () => false,
    mayFinish: async () => undefined,
    nextStreamRequestId: () => 'gw-stream',
    authenticatedCompanionId: () => undefined,
    llmRequestCancellation: new GatewayLLMRequestCancellation(),
    mcpInvocationAuthority: new GatewayMcpInvocationAuthority(),
    audited: (_method, handler) => handler,
  }));
  return {
    config,
    databaseUrl,
    sessionsDir,
    pool,
    usage,
    endpoint,
    gateway: boundary.client,
    contactId: 'contact-ines',
    intentionHooks: [],
    clock: { now: Date.now() },
    setDailyBudgetUsd: (limit) => { budgetPolicy.dailyUsdLimit = limit; },
  };
}

/** One agent process, wired the way SubstrateAgent wires its background lane. */
async function startAgent(
  world: World,
  createExtractor?: (sessionManager: SessionManager, sessionStore: SessionStore) => MemoryExtractor,
): Promise<AgentProcess> {
  // Which messages were extracted is remembered in the process and nowhere else.
  resetLastExtractionCount();
  const { config, clock } = world;
  const store = await PostgresBackgroundWorkStore.connect(world.databaseUrl, { schema: SCHEMA });
  const fencePool = createPostgresPool(world.databaseUrl, {
    schema: SCHEMA,
    lane: TURN_RECORD_ELIGIBILITY_FENCE_POOL_LANE,
    max: 4,
  });
  const sessionPool = createPostgresPool(world.databaseUrl, { schema: SCHEMA, max: 4 });
  const { transcriptProjection, turnRecordStore, exactSessionProjection } = await createDefaultPostgresSessionAdapters(
    world.databaseUrl,
    { schema: SCHEMA, sessionsDir: world.sessionsDir, pool: sessionPool },
  );
  const sessionStore = new SessionStore(world.sessionsDir, {
    transcriptProjection,
    turnRecordStore,
    turnRecordEligibilityFence: new PostgresTurnRecordEligibilityFence(fencePool, SCHEMA),
  });
  const sessionManager = new SessionManager(sessionStore, config);
  const eventBus = new EventBus();
  const emotion = new EmotionSelfModelRuntime({
    sessionManager,
    llmProvider: world.gateway,
    companionId: COMPANION_ID,
    // Turns state their mood, so the classifier is never asked.
    emotionRuntime: {
      state: new EmotionState(),
      observer: new EmotionObserver({ textClassifier: { classify: async () => [] } }),
    },
    getActiveConcernProvider: () => null,
    getPendingFollowUpProvider: () => null,
    getContactStore: () => null,
    getSelfModelRuntimeRequired: () => false,
    logger: { debug: () => undefined },
  });
  const extractor = createExtractor?.(sessionManager, sessionStore) ?? null;
  const supervisor = new BackgroundWorkSupervisor({
    ...SUPERVISOR_TUNING,
    welfare: DEFAULT_BACKGROUND_WORK_WELFARE_CONFIG,
    store,
    eventBus,
    now: () => clock.now,
    onTerminalFailure: ({ payload }) => {
      if (payload.kind !== 'emotion_appraisal') return;
      emotion.releaseNarrativeEmotionAppraisal({
        sessionChannelId: payload.emotionSessionId,
        turnId: payload.source.turnId,
      });
    },
    executor: input => executePostTurnBackgroundWork(input, {
      sessionManager,
      llmProvider: world.gateway,
      getMemoryExtractor: () => extractor,
      runIntentionPostTurnHooks: async (context, options) => await runIntentionPostTurnHooks({
        hooks: world.intentionHooks,
        context,
        options,
        logger: { warn: () => undefined },
      }),
      emotionRuntime: emotion,
      getEmotionTemplateVariables: () => ({}),
      tuning: POST_TURN_TUNING,
    }),
  });

  const completeTurn: AgentProcess['completeTurn'] = async (userText, mood = CONTENT) => {
    const turnId = createTurnId();
    const requestId = `request-${turnId}`;
    const replyText = 'I am here with you.';
    const startedAt = clock.now;
    clock.now += 1;
    const completedAt = clock.now;
    const append = (role: 'user' | 'assistant', content: string, timestamp: number) => sessionStore.append({
      channelId: SESSION_ID,
      role,
      content,
      authorId: role === 'user' ? 'user-ines' : 'companion',
      authorName: role === 'user' ? 'Ines' : 'Lumen',
      timestamp,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId,
        requestId,
        role,
        actorKind: role === 'user' ? 'human' : 'machine_intelligence',
      }),
    });
    const sessionReads = sessionManager.createCapturedSessionReads({
      logicalSessionId: SESSION_ID,
      sourceChannelId: SESSION_ID,
    });
    const message = {
      id: `message-${turnId}`,
      channelId: SESSION_ID,
      channelType: 'api' as const,
      authorId: 'user-ines',
      authorName: 'Ines',
      content: userText,
      timestamp: new Date(startedAt),
    };
    const userSessionEntryId = append('user', userText, startedAt);
    const internalState = await sessionReads.run(async () => await emotion.computeInternalStateForTurn({
      message,
      responseText: replyText,
      trustLevel: 'regular',
      canonicalContactKey: world.contactId,
      emotionSnapshot: { vad: mood, mood, discrete: {}, confidence: 0.9 },
      toolCallCount: 0,
      sessionChannelId: SESSION_ID,
      capturedSessionReads: sessionReads,
    }));
    const assistantSessionEntryId = append('assistant', replyText, completedAt);
    const internalStateSnapshotRef = buildInternalStateSnapshotRef(internalState);
    const turnRecord: TurnRecord = {
      schemaVersion: 1,
      turnId,
      requestId,
      sessionId: SESSION_ID,
      channelId: SESSION_ID,
      channelType: 'api',
      startedAt,
      completedAt,
      status: 'completed',
      userMessage: { role: 'user', content: userText, timestamp: startedAt, authorId: 'user-ines', authorName: 'Ines' },
      assistantMessage: { role: 'assistant', content: replyText, timestamp: completedAt },
      toolCalls: [],
      extractedMemoryIds: [],
      concernDeltaRefs: [],
      contactDeltaRefs: [],
      internalStateSnapshotRef: buildTurnRecordInternalStateSnapshotRef({
        trust: 'regular',
        contact: world.contactId,
        self: internalStateSnapshotRef,
      }),
      versionPointers: { model: 'scripted-model' },
      provenanceRefs: [],
    };
    const queued: EnqueueBackgroundWorkInput[] = [];
    const schedule = async () => await schedulePostTurnWork(fromAny({
      runtime: {
        sessionManager,
        memoryExtractor: extractor,
        config,
        eventBus,
        inferPostTurnActions: async () => [],
        getCurrentTurnDisclosureLineage: () => undefined,
        buildTurnRecord: () => turnRecord,
        backgroundWorkMaxAttempts: POST_TURN_TUNING.maxAttempts,
        emotionSelfModelRuntime: emotion,
        enqueuePostTurnBackgroundWork: async (inputs: readonly EnqueueBackgroundWorkInput[]) => {
          queued.push(...inputs);
          await supervisor.enqueue(inputs);
        },
        costTelemetry: { recordTurnUsage: async () => undefined },
        withCorrelationPurpose: (correlation: unknown) => correlation,
      },
      sessionReads,
      message,
      turnSessionIdentity: { logicalSessionId: SESSION_ID, sourceChannelId: SESSION_ID },
      response: {
        content: replyText,
        channelId: SESSION_ID,
        metadata: { model: 'scripted-model', inputTokens: 10, outputTokens: 5, durationMs: 1, turnId, requestId },
      },
      turnMessages: [],
      turnId,
      requestId,
      startTime: startedAt,
      completedAt,
      firstTokenAt: null,
      turnUsage: { inputTokens: 10, outputTokens: 5 },
      context: { messages: [], manifest: {} },
      taskKind: undefined,
      turnCorrelationBase: { turnId, requestId },
      userSessionEntryId,
      assistantSessionEntryId,
      promptMode: 'default',
      fullPrompt: 'test prompt',
      memoryContextBlock: '',
      trustLevel: 'regular',
      speakerRole: 'user',
      canonicalContactKey: world.contactId,
      continuitySubjectKey: 'user-ines',
      turnSnapshot: {},
      internalStateSnapshotRef,
      internalState,
      templateVariables: {},
      emotionSessionId: SESSION_ID,
      channelMeta: { isDirectMessage: true, privacyLevel: 'private' },
      conversationScope: {},
      turnBudgetCharacteristics: { messageText: userText },
      observability: {
        emitObservedTurnStage: () => undefined,
        getObservedTurnStages: () => [],
        getObservedTurnRetrievals: () => [],
        getObservedTurnSnapshot: () => undefined,
        getRetrievalProvenanceRefs: () => [],
      },
    }));
    // A turn schedules from inside its own session and charge scopes. The work
    // it queues outlives them and must not run in them.
    await runWithChargeContext(
      { chargePolicy: fromAny({}), lane: 'interactive' },
      async () => await sessionReads.run(schedule),
    );
    return { turnId, jobIds: Object.fromEntries(queued.map(job => [job.kind, job.jobId])) };
  };

  // A settled job requests a claim pass of its own, so the lane only rests once
  // a whole pass has changed nothing. Until then a pass may still be running,
  // and it would claim with whatever time the test sets next.
  const settle = async (): Promise<void> => {
    let previous = '';
    for (;;) {
      await supervisor.waitForIdle();
      await supervisor.tick();
      const { rows } = await fencePool.query<{ running: number; revisions: number }>(`
        SELECT
          COUNT(*) FILTER (WHERE state = 'running')::int AS running,
          COALESCE(SUM(revision), 0)::int AS revisions
        FROM agent_background_work_jobs
      `);
      const current = JSON.stringify(rows[0]);
      if (rows[0]?.running === 0 && current === previous) return;
      previous = current;
    }
  };

  const elapse = async (ms: number): Promise<void> => {
    // A clock that jumps under a running job would expire its lease.
    await settle();
    clock.now += ms;
    await settle();
  };

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await supervisor.stop();
    await store.close();
    await exactSessionProjection.flushPendingWrites();
    await sessionPool.end();
    await fencePool.end();
  };
  cleanups.push(stop);
  return { store, emotion, completeTurn, settle, elapse, stop };
}

/** The person the turns are with, on record, and what an agent process learns from each turn. */
async function createMemories(world: World) {
  await world.pool.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  const pool = createPostgresPool(world.databaseUrl, { schema: SCHEMA, max: 4, allowExitOnIdle: true });
  cleanups.push(async () => await pool.end());
  const contacts = await createPostgresContactStore(world.databaseUrl, undefined, { pool });
  const memories = await createPostgresMemoryStoreFromPool(pool, 8);
  const intention = await createPostgresIntentionPorts(world.databaseUrl, { pool });
  wireIntentionRuntimeStores(fromAny({
    registerIntentionPostTurnHook: (hook: IntentionPostTurnHook) => { world.intentionHooks.push(hook); },
  }), intention, intention);
  const { id: contactId } = await contacts.upsert({ displayName: 'Ines', relationshipType: 'friend' });
  world.contactId = contactId;
  // Different texts point in different directions, so no fact counts as a repeat of another.
  const embed = (text: string) => (
    Float32Array.from(createHash('sha256').update(text).digest().subarray(0, 8), byte => byte - 127.5)
  );
  const createExtractor = (sessionManager: SessionManager, sessionStore: SessionStore) => new MemoryExtractor(
    world.gateway,
    sessionManager,
    memories,
    { dims: 8, embed: async text => embed(text), embedBatch: async texts => texts.map(embed) },
    new EventBus(),
    world.config,
    null,
    sessionStore,
    contacts,
  );
  return { memories, contactId, createExtractor };
}

/** Every booked model call, with what it was for and whose turn caused it. */
async function bookedCalls(world: World): Promise<unknown[]> {
  await world.usage.finishOpenBookings();
  return (await world.pool.query(`
    SELECT turn_id, session_id, origin_stage, charge_lane, status
    FROM model_usage_events ORDER BY recorded_at_ms
  `)).rows;
}

describe('work a turn queues', () => {
  it('runs at once and on its own, not as part of that turn', async () => {
    const world = await createWorld();
    const agent = await startAgent(world);
    await agent.completeTurn('We planted the beans today.', CONTENT);
    await agent.settle();

    const { turnId, jobIds } = await agent.completeTurn('The storm wrecked the greenhouse.', SHAKEN);

    // The turn itself requested the claim pass, and nothing else runs one here.
    await vi.waitFor(async () => {
      expect(await agent.store.get(jobIds.emotion_appraisal!)).toMatchObject({ state: 'succeeded', attemptCount: 0 });
    }, { timeout: 10_000 });
    expect(await bookedCalls(world)).toEqual([expect.objectContaining({
      turn_id: turnId,
      charge_lane: 'background',
    })]);
  }, INTEGRATION_TIMEOUT_MS);
});

describe('emotion appraisal after a turn (qph02)', () => {
  it('keeps an appraisal the budget refused, across restarts and later turns, until the budget admits it', async () => {
    const world = await createWorld();
    const first = await startAgent(world);
    await first.completeTurn('We planted the beans today.', CONTENT);
    await first.settle();

    world.setDailyBudgetUsd(NO_BUDGET_USD);
    const { turnId, jobIds } = await first.completeTurn('The storm wrecked the greenhouse.', SHAKEN);
    const feltAt = world.clock.now;
    const jobId = jobIds.emotion_appraisal!;
    await first.settle();
    const refused = { state: 'deferred', reasonCode: 'model_budget_refused', attemptCount: 0 };
    expect(await first.store.get(jobId)).toMatchObject(refused);

    // Refused for longer than the attempt budget would have lasted.
    const second = (await first.stop(), await startAgent(world));
    for (let probe = 0; probe <= POST_TURN_TUNING.maxAttempts; probe += 1) {
      await second.elapse(SUPERVISOR_TUNING.retryMaxDelayMs);
      expect(await second.store.get(jobId)).toMatchObject(refused);
    }
    expect(world.endpoint.requests).toBe(0);
    expect(await bookedCalls(world)).toEqual([]);

    const third = (await second.stop(), await startAgent(world));
    await third.completeTurn('We patched the roof together.', MENDING);
    await third.settle();
    world.setDailyBudgetUsd(100);
    await third.elapse(SUPERVISOR_TUNING.retryMaxDelayMs);

    expect(await third.store.get(jobId)).toMatchObject({ state: 'succeeded', reasonCode: 'completed', attemptCount: 0 });
    expect(await bookedCalls(world)).toEqual([{
      turn_id: turnId,
      session_id: SESSION_ID,
      origin_stage: 'emotion.appraisal',
      charge_lane: 'background',
      status: 'success',
    }]);
    expect(third.emotion.getEmotionAppraisalChain(SESSION_ID)).toEqual([
      expect.objectContaining({ turnId, trigger: 'vad_shift', summary: 'done', timestamp: feltAt }),
    ]);
  }, INTEGRATION_TIMEOUT_MS);

  it('asks a closed budget once per interval, even for a job foreground work kept displacing', async () => {
    const world = await createWorld();
    const agent = await startAgent(world);
    await agent.completeTurn('We planted the beans today.', CONTENT);
    world.setDailyBudgetUsd(NO_BUDGET_USD);
    const { jobIds } = await agent.completeTurn('The storm wrecked the greenhouse.', SHAKEN);
    const jobId = jobIds.emotion_appraisal!;
    await agent.settle();

    // Displaced often enough that welfare admission would ignore its backoff.
    for (let turn = 0; turn < DEFAULT_BACKGROUND_WORK_WELFARE_CONFIG.deferThreshold; turn += 1) {
      world.clock.now += SUPERVISOR_TUNING.retryMaxDelayMs;
      const claim = await agent.store.claimNext({
        leaseOwner: 'displaced',
        nowMs: world.clock.now,
        leaseDurationMs: SUPERVISOR_TUNING.leaseDurationMs,
        excludedLogicalSessionIds: [],
      });
      await agent.store.defer({
        jobId,
        leaseOwner: 'displaced',
        expectedRevision: claim!.revision,
        reasonCode: 'foreground_active',
        availableAtMs: world.clock.now + 1,
        nowMs: world.clock.now,
      });
    }
    const displaced = await agent.store.get(jobId);
    world.clock.now += 1;
    for (let pass = 0; pass < 5; pass += 1) await agent.settle();

    // One claim and one deferral, however many passes ran.
    expect(await agent.store.get(jobId)).toMatchObject({
      state: 'deferred',
      reasonCode: 'model_budget_refused',
      revision: displaced!.revision + 2,
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('gives up on a budget no window reopens, and lets the next mood shift queue its own appraisal', async () => {
    const world = await createWorld();
    const agent = await startAgent(world);
    await agent.completeTurn('We planted the beans today.', CONTENT);
    world.setDailyBudgetUsd(NO_BUDGET_USD);
    const { jobIds } = await agent.completeTurn('The storm wrecked the greenhouse.', SHAKEN);
    await agent.settle();
    expect((await agent.completeTurn('It is still raining.', SHAKEN)).jobIds.emotion_appraisal).toBeUndefined();

    // Past this calendar month and the whole one that follows it.
    await agent.elapse(62 * 24 * 60 * 60_000);

    expect(await agent.store.get(jobIds.emotion_appraisal!)).toMatchObject({
      state: 'failed',
      reasonCode: 'model_budget_refused',
      attemptCount: 0,
    });
    expect((await agent.completeTurn('The roof is gone.', SHAKEN)).jobIds.emotion_appraisal).toBeDefined();
  }, INTEGRATION_TIMEOUT_MS);

  it('appraises the newest mood shift when the budget opens, not the first one it refused', async () => {
    const world = await createWorld();
    const agent = await startAgent(world);
    await agent.completeTurn('We planted the beans today.', CONTENT);
    world.setDailyBudgetUsd(NO_BUDGET_USD);
    const first = await agent.completeTurn('The storm wrecked the greenhouse.', SHAKEN);
    await agent.settle();
    const latest = await agent.completeTurn('The beans survived!', { valence: 0.9, arousal: 0.4, dominance: 0.4 });
    await agent.settle();
    world.setDailyBudgetUsd(100);
    await agent.elapse(SUPERVISOR_TUNING.retryMaxDelayMs);

    expect(await agent.store.get(first.jobIds.emotion_appraisal!)).toMatchObject({
      state: 'stale_discarded',
      reasonCode: 'superseded',
    });
    expect(latest.jobIds.emotion_appraisal).toBeDefined();
    expect(await agent.store.get(latest.jobIds.emotion_appraisal!)).toMatchObject({ state: 'succeeded' });
    expect(await bookedCalls(world)).toEqual([expect.objectContaining({ turn_id: latest.turnId })]);
  }, INTEGRATION_TIMEOUT_MS);

  it('tells the way back too when that turn ends while the first shift is still being written down', async () => {
    const world = await createWorld();
    const agent = await startAgent(world);
    await agent.completeTurn('We planted the beans today.', CONTENT);
    await agent.settle();

    let write!: (summary: string) => void;
    const written = new Promise<string>(resolve => { write = resolve; });
    world.endpoint.enqueue('complete', { reply: () => written });
    const asked = world.endpoint.nextArrival();
    const shaken = await agent.completeTurn('The storm wrecked the greenhouse.', SHAKEN);
    await asked;
    const relieved = await agent.completeTurn('The insurance pays for all of it.', CONTENT);
    write('The greenhouse is gone.');
    await agent.settle();

    expect(agent.emotion.getEmotionAppraisalChain(SESSION_ID)).toEqual([
      expect.objectContaining({ turnId: shaken.turnId, vad: SHAKEN, summary: 'The greenhouse is gone.' }),
      expect.objectContaining({ turnId: relieved.turnId, vad: CONTENT }),
    ]);
  }, INTEGRATION_TIMEOUT_MS);

  it('ends an appraisal a newer mood shift replaced as superseded, not as completed', async () => {
    const world = await createWorld();
    const first = await startAgent(world);
    await first.completeTurn('We planted the beans today.', CONTENT);
    world.setDailyBudgetUsd(NO_BUDGET_USD);
    const replaced = await first.completeTurn('The storm wrecked the greenhouse.', SHAKEN);
    await first.settle();

    const second = (await first.stop(), await startAgent(world));
    await second.completeTurn('We patched the roof together.', MENDING);
    const current = await second.completeTurn('The beans survived!', { valence: 0.8, arousal: 0.5, dominance: 0.3 });
    await second.settle();
    world.setDailyBudgetUsd(100);
    await second.elapse(SUPERVISOR_TUNING.retryMaxDelayMs);

    expect(await second.store.get(replaced.jobIds.emotion_appraisal!)).toMatchObject({
      state: 'stale_discarded',
      reasonCode: 'superseded',
    });
    expect(await second.store.get(current.jobIds.emotion_appraisal!)).toMatchObject({ state: 'succeeded' });
    expect(await bookedCalls(world)).toEqual([expect.objectContaining({ turn_id: current.turnId })]);
  }, INTEGRATION_TIMEOUT_MS);
});

describe('memory extraction after a turn (dnm8e)', () => {
  it('stores what the user said as a fact about the user when every message triggers an extraction', async () => {
    const world = await createWorld();
    expect(world.config.extractionInterval).toBe(1);
    const { memories, contactId, createExtractor } = await createMemories(world);
    const agent = await startAgent(world, createExtractor);

    // The model can only report what its prompt shows it, and names no subject.
    const statement = 'I moved to Lisbon for a new job last month.';
    world.endpoint.enqueue('complete', {
      reply: prompt => (prompt.includes(statement)
        ? '<response><fact><text>Ines moved to Lisbon for a new job.</text><type>semantic</type>'
          + '<importance>0.9</importance><confidence>0.95</confidence></fact></response>'
        : '<response></response>'),
    });
    const { turnId, jobIds } = await agent.completeTurn(statement);
    await agent.settle();

    expect(await agent.store.get(jobIds.memory_extraction!)).toMatchObject({
      state: 'succeeded',
      reasonCode: 'completed',
    });
    const stored = await memories.getAllActiveMemories(10);
    expect(stored).toEqual([expect.objectContaining({
      text: 'Ines moved to Lisbon for a new job.',
      contactId,
      sourceType: 'turn',
      provenance: expect.objectContaining({
        turnId,
        sourceSpeakerName: 'Ines',
        sourceContactId: contactId,
        subjectContactId: contactId,
      }),
    })]);
    expect(await memories.getMemorySubjectClassification(stored[0]!.id)).toMatchObject({
      status: 'current',
      subjectClass: 'single_contact',
      subjectContactIds: [contactId],
    });
  }, INTEGRATION_TIMEOUT_MS);
});

describe('a turn that comes and goes beside the jobs of the last one', () => {
  const STATEMENTS = ['We planted the beans today.', 'The storm wrecked the greenhouse.', 'New glass is on its way.'];
  type ModelJob = 'emotion_appraisal' | 'memory_extraction';

  /** Two turns, and the model has not answered the `held` job of the second one yet. */
  async function startWithHeldJob(held: ModelJob) {
    const world = await createWorld();
    const { memories, createExtractor } = await createMemories(world);
    const agent = await startAgent(world, createExtractor);
    const answered = Promise.withResolvers<void>();
    // The model reports the newest statement it is shown.
    const reply = async (prompt: string): Promise<string> => {
      const kind: ModelJob = prompt.includes('chain-of-emotion appraisal') ? 'emotion_appraisal' : 'memory_extraction';
      const shown = STATEMENTS.filter(statement => prompt.includes(statement));
      if (kind === held && shown.at(-1) === STATEMENTS[1]) await answered.promise;
      const newest = String(shown.at(-1));
      return kind === 'emotion_appraisal'
        ? newest
        : `<response><fact><text>${newest}</text><type>semantic</type>`
          + '<importance>0.9</importance><confidence>0.95</confidence></fact></response>';
    };
    for (let call = 0; call < 10; call += 1) world.endpoint.enqueue('complete', { reply });

    const first = await agent.completeTurn(STATEMENTS[0]!, CONTENT);
    await agent.settle();
    const second = await agent.completeTurn(STATEMENTS[1]!, SHAKEN);
    const heldJob = async () => (await world.pool.query(
      `SELECT state, attempt_count FROM ${SCHEMA}.agent_background_work_jobs WHERE job_id = $1`,
      [second.jobIds[held]],
    )).rows[0];
    await vi.waitFor(async () => {
      expect(await heldJob()).toEqual({ state: 'running', attempt_count: 0 });
    }, { timeout: 10_000 });

    /** Every job ran to its end once and worked on its own turn. */
    const expectEachTurnServedOnce = async (turns: ReadonlyArray<{ turnId: TurnID }>) => {
      const { rows } = await world.pool.query(`
        SELECT source_turn_id, kind, state, attempt_count FROM ${SCHEMA}.agent_background_work_jobs
        WHERE kind <> 'auto_compaction' ORDER BY created_at_ms, kind
      `);
      const done = { state: 'succeeded', attempt_count: 0 };
      expect(rows).toEqual(turns.flatMap(({ turnId }) => [
        ...(turnId === second.turnId ? [{ source_turn_id: turnId, kind: 'emotion_appraisal', ...done }] : []),
        { source_turn_id: turnId, kind: 'intention_post_turn_hooks', ...done },
        { source_turn_id: turnId, kind: 'memory_extraction', ...done },
      ]));
      const { rows: answers } = await world.pool.query(
        `SELECT source_message_id FROM ${SCHEMA}.behavioral_pattern_events ORDER BY created_at`,
      );
      expect(answers).toEqual(turns.map(({ turnId }) => ({ source_message_id: `request-${turnId}` })));
      const facts = (await memories.getAllActiveMemories(10))
        .map(({ text, provenance }) => ({ text, turnId: provenance?.turnId }));
      expect(facts).toHaveLength(turns.length);
      expect(facts).toEqual(expect.arrayContaining(
        turns.map(({ turnId }, index) => ({ text: STATEMENTS[index], turnId })),
      ));
    };
    return { world, agent, createExtractor, answered, first, second, heldJob, expectEachTurnServedOnce };
  }

  it.each(['emotion_appraisal', 'memory_extraction'] as const)(
    'leaves every job done once and for its own turn when that happens during the %s',
    async (held) => {
      const { agent, answered, first, second, heldJob, expectEachTurnServedOnce } = await startWithHeldJob(held);

      const third = await agent.completeTurn(STATEMENTS[2]!, SHAKEN);
      expect(await heldJob()).toEqual({ state: 'running', attempt_count: 0 });
      answered.resolve();
      await agent.settle();

      await expectEachTurnServedOnce([first, second, third]);
      expect(agent.emotion.getEmotionAppraisalChain(SESSION_ID)).toEqual([
        expect.objectContaining({ turnId: second.turnId, summary: STATEMENTS[1] }),
      ]);
    },
    INTEGRATION_TIMEOUT_MS,
  );

  it('asks for one connection at a time, so that no number of jobs can hold up a turn', async () => {
    await withoutNestedCheckouts(async () => {
      const { agent, answered, first, second, expectEachTurnServedOnce } = await startWithHeldJob('memory_extraction');
      const third = await agent.completeTurn(STATEMENTS[2]!, SHAKEN);
      answered.resolve();
      await agent.settle();
      await agent.stop();
      await expectEachTurnServedOnce([first, second, third]);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('puts the running job back when the process stops, and the next process ends it once', async () => {
    const rig = await startWithHeldJob('memory_extraction');
    const third = await rig.agent.completeTurn(STATEMENTS[2]!, SHAKEN);

    const stopped = rig.agent.stop();
    await vi.waitFor(async () => {
      expect(await rig.heldJob()).toEqual({ state: 'queued', attempt_count: 0 });
    }, { timeout: 10_000 });
    // The answer still reaches the process that is stopping, but the job is no longer its own.
    rig.answered.resolve();
    await stopped;
    const restarted = await startAgent(rig.world, rig.createExtractor);
    await restarted.settle();

    await rig.expectEachTurnServedOnce([rig.first, rig.second, third]);
  }, INTEGRATION_TIMEOUT_MS);
});
