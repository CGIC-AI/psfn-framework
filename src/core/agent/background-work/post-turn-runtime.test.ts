import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';

import type { LLMProviderPort, MemoryExtractor } from '../contracts.js';
import { SessionManager } from '../../session/manager.js';
import {
  CapturedSessionReads,
  type CapturedSessionOwnerIdentity,
  type CapturedSessionReadOperations,
} from '../../session/manager/captured-session-owner.js';
import type { TurnRecord } from '../../../shared/contracts/runtime.js';
import { buildTurnRecordInternalStateSnapshotRef } from '../../../shared/contracts/turn-record-internal-state-ref.js';
import type { SourceTurnRecordEligibility } from '../../../persistence/sessions/store.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import type { SessionEntry } from '../../session/types.js';
import { buildSessionMetadataWithIcpCorrelation } from '../../session/icp-correlation-metadata.js';
import {
  CHANNEL as ICP_CHANNEL,
  SOURCE as ICP_SOURCE,
  correlation as icpCorrelation,
  recoveryResponse as icpRecoveryResponse,
} from '../../session/icp-recovery.test-fixtures.js';
import {
  buildSessionMetadataWithoutTurnRecord,
  buildSessionMetadataWithTurn,
} from '../../session/turn-provenance.js';
import { createTurnId } from '../../turns/id.js';
import {
  __test as extractionTestUtils,
  MemoryExtractor as RealMemoryExtractor,
} from '../../../faculties/memory/extraction.js';
import { createDefaultGroupMemorySettings } from '../../../system/config/group-memory-config.js';
import { openSessionStore } from '../../../test-support/in-memory-turn-record-rows.js';
import { ModelBudgetExceededError } from '../../../primitives/llm/model-budget.js';
import { ModelCallPreemptedError } from '../../../primitives/llm/model-call-gate.js';
import { getRequestContext } from '../../../primitives/llm/request-context.js';
import { clearDiagnosticLogRingBufferForTests, getRecentDiagnosticLogRecords } from '../../../shared/logger.js';
import {
  executePostTurnBackgroundWork,
  type PostTurnBackgroundRuntimeDependencies,
} from './post-turn-runtime.js';
import type { BackgroundWorkPostTurnTuning } from './config.js';
import {
  BackgroundWorkDeferredError,
  BackgroundWorkPermanentError,
  BackgroundWorkStaleError,
} from './supervisor.js';
import {
  fingerprintBackgroundWorkPayload,
  fingerprintBackgroundWorkTurnRecord,
  fingerprintEmotionAppraisalPersonalityProjection,
  type AutoCompactionBackgroundPayload,
  type ClaimedBackgroundWorkJob,
  type EmotionAppraisalBackgroundPayload,
  type MemoryExtractionBackgroundPayload,
} from './types.js';

const TURN_ID = '019d2326-d9e1-701d-bcee-250d2cbb0e4e';
const TEST_POST_TURN_TUNING: BackgroundWorkPostTurnTuning = {
  extractionDrainRequeueDelayMs: 1_000,
  foregroundPreemptionDeferDelayMs: 1_000,
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeTurnRecord(overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    schemaVersion: 1,
    turnId: TURN_ID,
    requestId: 'request-1',
    sessionId: 'logical-session-1',
    channelId: 'discord:source-channel',
    channelType: 'discord',
    startedAt: 90,
    completedAt: 100,
    status: 'completed',
    userMessage: { role: 'user', content: 'private source text', timestamp: 90 },
    assistantMessage: { role: 'assistant', content: 'private response text', timestamp: 100 },
    toolCalls: [],
    extractedMemoryIds: [],
    concernDeltaRefs: [],
    contactDeltaRefs: [],
    versionPointers: { model: 'test-model' },
    provenanceRefs: [],
    internalStateSnapshotRef: 'internal-state-v1:test-snapshot',
    ...overrides,
  };
}

function makeExecution(record: TurnRecord): {
  job: ClaimedBackgroundWorkJob;
  payload: MemoryExtractionBackgroundPayload;
  effects: {
    assertOwned: () => Promise<void>;
    run: (
      effectKey: string,
      operation: (assertOwned: () => Promise<void>) => Promise<readonly string[] | void>,
    ) => Promise<void>;
  };
  committedOutputRefs: string[];
  signal: AbortSignal;
} {
  const payload: MemoryExtractionBackgroundPayload = {
    schemaVersion: 1,
    kind: 'memory_extraction',
    source: {
      schemaVersion: 1,
      logicalSessionId: record.sessionId ?? record.channelId,
      channelId: record.channelId,
      turnId: record.turnId,
      requestId: record.requestId,
      turnRecordFingerprint: fingerprintBackgroundWorkTurnRecord(record),
      createdAtMs: record.completedAt,
      userSessionEntryId: 1,
      assistantSessionEntryId: 2,
    },
    canonicalContactId: 'contact-1',
    placeId: 'living-room',
  };
  const assertOwned = vi.fn(async () => undefined);
  const committedOutputRefs: string[] = [];
  return {
    payload,
    effects: {
      assertOwned,
      run: vi.fn(async (_effectKey, operation) => {
        const refs = await operation(assertOwned);
        committedOutputRefs.push(...(refs ?? []));
      }),
    },
    committedOutputRefs,
    signal: new AbortController().signal,
    job: {
      jobId: 'background-job-1',
      idempotencyKey: 'background-idempotency-1',
      logicalSessionId: payload.source.logicalSessionId,
      kind: payload.kind,
      payloadSchemaVersion: 1,
      payload,
      payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
      sourceTurnId: record.turnId,
      sourceRequestId: record.requestId,
      sourceChannelId: record.channelId,
      state: 'running',
      reasonCode: 'started',
      attemptCount: 0,
      maxAttempts: 3,
      createdAtMs: record.completedAt,
      availableAtMs: record.completedAt,
      updatedAtMs: record.completedAt,
      leaseOwner: 'worker-1',
      leaseExpiresAtMs: 1_000,
      revision: 2,
      deferCount: 0,
      welfareClaimed: false,
    },
  };
}

function makeEmotionExecution(
  record: TurnRecord,
  internalStateSnapshotRef = record.internalStateSnapshotRef!,
) {
  const base = makeExecution(record);
  const payload: EmotionAppraisalBackgroundPayload = {
    schemaVersion: 1,
    kind: 'emotion_appraisal',
    source: base.payload.source,
    emotionSessionId: record.sessionId!,
    internalStateSnapshotRef,
    appraisalState: {
      schemaVersion: 1,
      emotional: {
        vad: { valence: 0.2, arousal: 0.3, dominance: 0.4 },
        mood: { valence: 0.1, arousal: 0.2, dominance: 0.3 },
        discreteEmotions: { joy: 0.7 },
        confidence: 0.8,
        telemetry: { status: 'trusted', source: 'runtime_state', reasons: [], weight: 1 },
      },
      cognitive: { certaintyLevel: 0.6, topicEngagement: 0.7, processingQuality: 'fluent' },
      attention: {
        activeConcernCount: 2,
        salientEntityCount: 1,
        conversationTrajectory: 'deepening',
      },
      relational: { contactId: 'contact-1', trustLevel: 'regular', moodDrift: 0.1 },
    },
    driftDecision: {
      schemaVersion: 1,
      mode: 'drift_only',
      baselineVad: { valence: -0.3, arousal: 0.3, dominance: 0.4 },
      targetVad: { valence: 0.2, arousal: 0.3, dominance: 0.4 },
      vadDelta: 0.5,
      threshold: 0.35,
    },
    personalityOwnerRef: 'character-card',
    personalityProjectionHash: fingerprintEmotionAppraisalPersonalityProjection({
      personality: 'old queued personality',
    }),
  };
  return {
    payload,
    effects: base.effects,
    signal: base.signal,
    job: {
      ...base.job,
      kind: payload.kind,
      payload,
      payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
    },
  };
}

function makeAutoCompactionExecution(record: TurnRecord) {
  const base = makeExecution(record);
  const payload: AutoCompactionBackgroundPayload = {
    schemaVersion: 1,
    kind: 'auto_compaction',
    source: base.payload.source,
    systemPromptTokenCount: 12,
    memoriesTokenCount: 4,
    adaptiveProfile: {
      enabled: false,
      source: 'disabled',
      category: 'default',
      sessionHistoryBudgetPct: 6,
      memoryRetrievalBudgetPct: 2,
    },
    turnBudgetCharacteristics: {},
  };
  return {
    payload,
    effects: base.effects,
    signal: base.signal,
    job: {
      ...base.job,
      kind: payload.kind,
      payload,
      payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
    },
  };
}

function makeDependencies(input: {
  record: TurnRecord | null;
  maybeExtract?: ReturnType<typeof vi.fn>;
  runIntentionPostTurnHooks?: ReturnType<typeof vi.fn>;
  beforeSourceEligibilityFence?: () => void;
  recentEntries?: SessionEntry[];
  liveRecentEntries?: SessionEntry[];
  boundedSnapshotLimit?: number;
  tuning?: BackgroundWorkPostTurnTuning;
}) {
  const lookupSourceRecordedTurnEligibility = vi.fn(async (): Promise<SourceTurnRecordEligibility> => (
    input.record
      ? { kind: 'eligible' as const, record: input.record }
      : { kind: 'missing' as const }
  ));
  const maybeExtract = input.maybeExtract ?? vi.fn(async () => undefined);
  const triggerEmotionAppraisal = vi.fn(async () => undefined);
  const runIntentionPostTurnHooks = input.runIntentionPostTurnHooks
    ?? vi.fn(async () => undefined);
  const withSourceRecordedTurnEligibilityFence = vi.fn(async (
    _sourceChannelId: string,
    _logicalSessionId: string,
    _turnId: string,
    operation: () => Promise<unknown>,
  ) => {
    input.beforeSourceEligibilityFence?.();
    return operation();
  });
  const getRecentMessagesAtOrBefore = vi.fn(() => input.recentEntries ?? []);
  const withStableRecordedTurnEligibilitySnapshot = vi.fn(async (
    _logicalSessionId: string,
    _requiredTurnIds: readonly string[],
    readSnapshot: () => SessionEntry[],
    operation: (entries: readonly SessionEntry[]) => Promise<unknown>,
  ) => operation(readSnapshot()));
  const captureAutoCompactionRecentEntries = vi.fn(() => input.recentEntries ?? []);
  const scheduleAutoCompactionBetweenTurns = vi.fn(async () => undefined);
  const getMessageCount = vi.fn(() => (input.liveRecentEntries ?? input.recentEntries ?? []).length);
  const getRecentMessages = vi.fn(() => input.liveRecentEntries ?? input.recentEntries ?? []);
  const capturedSessionScopeManager = {};
  const createCapturedSessionReads = vi.fn((
    owner: CapturedSessionOwnerIdentity,
  ): CapturedSessionReads => new CapturedSessionReads(
    capturedSessionScopeManager,
    owner,
    {
      buildContext: () => {
        throw new Error('Unexpected buildContext call');
      },
      captureTurnSessionContext: () => {
        throw new Error('Unexpected captureTurnSessionContext call');
      },
      getRecentMessages: () => getRecentMessages(),
    getRecentMessagesAtOrBefore: (maxEntryId: number, limit: number, ...options) => (
      getRecentMessagesAtOrBefore(owner.logicalSessionId, maxEntryId, limit, ...options)
    ),
      getRoleEnvelopeRefsForEntries: () => [],
    captureAutoCompactionRecentEntries: (
      params: Omit<Parameters<SessionManager['captureAutoCompactionRecentEntries']>[0], 'channelId'>,
    ) => captureAutoCompactionRecentEntries({
      ...params,
      channelId: owner.logicalSessionId,
    }),
    scheduleAutoCompactionBetweenTurns: (
      params: Omit<Parameters<SessionManager['scheduleAutoCompactionBetweenTurns']>[0], 'channelId'>,
    ) => scheduleAutoCompactionBetweenTurns({
      ...params,
      channelId: owner.logicalSessionId,
    }),
      hasPendingAutoCompaction: () => false,
      getActiveFocusMemoryScopeQuery: () => null,
      getRecentConversationSpeakers: () => [],
      getPrivateRelationshipActivity: () => null,
      getLatestMessageAt: () => 0,
      getRoutedSessionId: () => owner.sourceChannelId,
      resolveOwnConversation: async () => undefined,
      recheckOwnConversation: () => undefined,
      resolveConversationScope: () => {
        throw new Error('Unexpected resolveConversationScope call');
      },
      reconcileSessionChannelFromDisk: async () => null,
    } satisfies CapturedSessionReadOperations,
    () => {
      throw new Error('Unexpected foreign-session read');
    },
  ));
  const backgroundSessionManager = {
    createCapturedSessionReads,
    lookupSourceRecordedTurnEligibility,
    withSourceRecordedTurnEligibilityFence,
    withStableRecordedTurnEligibilitySnapshot,
  } satisfies PostTurnBackgroundRuntimeDependencies['sessionManager'];
  return {
    dependencies: {
      sessionManager: backgroundSessionManager,
      llmProvider: {} as LLMProviderPort,
      getMemoryExtractor: () => ({
        maybeExtract,
        getBoundedExtractionSnapshotLimit: () => input.boundedSnapshotLimit ?? 10,
      } as unknown as MemoryExtractor),
      runIntentionPostTurnHooks,
      emotionRuntime: { triggerEmotionAppraisal },
      getEmotionTemplateVariables: () => ({ personality: 'current canonical personality' }),
      tuning: input.tuning ?? TEST_POST_TURN_TUNING,
    },
    lookupSourceRecordedTurnEligibility,
    withSourceRecordedTurnEligibilityFence,
    getRecentMessagesAtOrBefore,
    withStableRecordedTurnEligibilitySnapshot,
    captureAutoCompactionRecentEntries,
    scheduleAutoCompactionBetweenTurns,
    getMessageCount,
    getRecentMessages,
    maybeExtract,
    runIntentionPostTurnHooks,
    triggerEmotionAppraisal,
  };
}

describe('executePostTurnBackgroundWork', () => {
  it('runs a native scratch source-only intention hook without creating a journal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scratch-intention-source-'));
    try {
      const channelId = 'internal:reflection:daily';
      const store = openSessionStore(join(root, 'sessions'), {
        turnRecordEligibilityFence: {
          withTurnRecordEligibilityFence: async (_key, operation) => operation(),
          withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
        },
      });
      const sessionManager = new SessionManager(store, fromPartial({ dataDir: root, companionDataDir: root }));
      const record = makeTurnRecord({ channelId, sessionId: channelId, channelType: 'terminal' });
      await sessionManager.recordTurn(record);
      const base = makeExecution(record);
      const { userSessionEntryId: _user, assistantSessionEntryId: _assistant, ...source } = base.payload.source;
      const payload = { schemaVersion: 1, kind: 'intention_post_turn_hooks', source } as const;
      const runIntentionPostTurnHooks = vi.fn(async () => {});
      const dependencies = makeDependencies({ record, runIntentionPostTurnHooks }).dependencies;
      await executePostTurnBackgroundWork({
        ...base, payload,
        job: { ...base.job, kind: payload.kind, payload, payloadFingerprint: fingerprintBackgroundWorkPayload(payload) },
      }, { ...dependencies, sessionManager });
      expect(runIntentionPostTurnHooks).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ turnId: record.turnId, response: expect.objectContaining({ content: record.assistantMessage?.content }) }),
        expect.objectContaining({ propagateFailures: true }),
      );
      expect(readdirSync(join(root, 'sessions')).filter(name => name.endsWith('.jsonl'))).toEqual([]);
      expect(await sessionManager.lookupSourceRecordedTurnEligibility(channelId, channelId, record.turnId))
        .toEqual({ kind: 'ineligible' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['persistent', 'foreign-owner', 'failed-turn', 'record-entry-ref', 'payload-entry-ref', 'duplicate', 'revoked', 'missing-journal', 'fingerprint'] as const)(
    'rejects invalid native source-only intention authority: %s', async scenario => {
      const root = mkdtempSync(join(tmpdir(), 'scratch-intention-negative-'));
      try {
        const channelId = scenario === 'persistent' ? 'api:example' : 'internal:reflection:daily';
        const store = openSessionStore(join(root, 'sessions'), {
          turnRecordEligibilityFence: {
            withTurnRecordEligibilityFence: async (_key, operation) => operation(),
            withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
          },
        });
        let sessionManager = new SessionManager(store, fromPartial({ dataDir: root, companionDataDir: root }));
        const record = makeTurnRecord({
          channelId, sessionId: scenario === 'foreign-owner' ? 'internal:reflection:weekly' : channelId,
          channelType: 'terminal', status: scenario === 'failed-turn' ? 'failed' : 'completed',
        });
        if (scenario === 'record-entry-ref') record.userMessage.sessionEntryId = 1;
        await sessionManager.recordTurn(record);
        if (scenario === 'duplicate') await sessionManager.recordTurn(record);
        if (scenario === 'revoked' || scenario === 'missing-journal') {
          await store.redactTurn(channelId, record.turnId, { reason: 'Test revocation' });
        }
        if (scenario === 'missing-journal') {
          for (const name of readdirSync(join(root, 'sessions')).filter(name => name.endsWith('.jsonl'))) {
            rmSync(join(root, 'sessions', name));
          }
          // Two cold starts must retain the same durable missing-owner evidence.
          openSessionStore(join(root, 'sessions'));
          sessionManager = new SessionManager(openSessionStore(join(root, 'sessions'), {
            turnRecordEligibilityFence: {
              withTurnRecordEligibilityFence: async (_key, operation) => operation(),
              withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
            },
          }), fromPartial({ dataDir: root, companionDataDir: root }));
        }
        const base = makeExecution(record);
        const { userSessionEntryId: _user, assistantSessionEntryId: _assistant, ...source } = base.payload.source;
        const payload = {
          schemaVersion: 1, kind: 'intention_post_turn_hooks',
          source: scenario === 'payload-entry-ref' ? base.payload.source
            : scenario === 'fingerprint' ? { ...source, turnRecordFingerprint: '0'.repeat(64) } : source,
        } as const;
        const runIntentionPostTurnHooks = vi.fn(async () => {});
        const dependencies = makeDependencies({ record, runIntentionPostTurnHooks }).dependencies;
        await expect(executePostTurnBackgroundWork({
          ...base, payload,
          job: { ...base.job, kind: payload.kind, payload, payloadFingerprint: fingerprintBackgroundWorkPayload(payload) },
        }, { ...dependencies, sessionManager })).rejects.toMatchObject({
          reasonCode: scenario === 'fingerprint' ? 'source_mismatch' : 'source_missing',
        });
        expect(runIntentionPostTurnHooks).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('projects actual durable extraction targets as canonical typed refs', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const recentEntries: SessionEntry[] = [{
      id: 2,
      channelId: record.sessionId!,
      role: 'assistant',
      content: record.assistantMessage!.content,
      timestamp: record.completedAt,
    }];
    const fixture = makeDependencies({
      record,
      recentEntries,
      maybeExtract: vi.fn(async () => ({
        memoryIds: ['memory-1'],
        concernIds: ['concern-1'],
        contactIds: ['contact-1'],
      })),
    });

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(execution.committedOutputRefs).toEqual([
      'loom-output:v1:memory:bWVtb3J5LTE',
      'loom-output:v1:concern:Y29uY2Vybi0x',
      'loom-output:v1:contact:Y29udGFjdC0x',
    ]);
  });

  it('runs memory extraction from the exact rechecked cross-turn snapshot', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const olderTurnId = '019d2326-d9e1-701d-bcee-250d2cbb0e4f';
    const recentEntries: SessionEntry[] = [
      {
        id: 1,
        channelId: record.sessionId!,
        role: 'user',
        content: 'older turn content',
        timestamp: 80,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: olderTurnId,
          requestId: 'request-older',
          role: 'user',
          actorKind: 'human',
        }),
      },
      {
        id: 2,
        channelId: record.sessionId!,
        role: 'assistant',
        content: record.assistantMessage!.content,
        timestamp: record.completedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'assistant',
          actorKind: 'machine_intelligence',
        }),
      },
    ];
    const fixture = makeDependencies({ record, recentEntries });

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(fixture.getRecentMessagesAtOrBefore).toHaveBeenCalledWith(
      record.sessionId,
      2,
      10,
      { withBodyMovements: true },
    );
    expect(fixture.withStableRecordedTurnEligibilitySnapshot).toHaveBeenCalledWith(
      record.sessionId,
      [record.turnId],
      expect.any(Function),
      expect.any(Function),
      execution.signal,
    );
    expect(fixture.maybeExtract).toHaveBeenCalledWith(
      record.sessionId,
      'contact-1',
      record.turnId,
      'living-room',
      undefined,
      expect.any(Function),
      recentEntries,
      expect.any(Function),
      {
        preemptionProtected: false,
        automataOwnerRunId: record.requestId,
        automataOwnerBinding: expect.objectContaining({
          automatonClass: 'memory.extraction',
          workerId: `background-work:${execution.job.jobId}`,
          taskId: record.sessionId,
        }),
      },
    );
  });

  it('binds extraction-issued provider work to its originating logical session', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const recentEntries: SessionEntry[] = [{
      id: 2,
      channelId: record.sessionId!,
      role: 'assistant',
      content: record.assistantMessage!.content,
      timestamp: record.completedAt,
    }];
    const observedContexts: Array<ReturnType<typeof getRequestContext>> = [];
    const fixture = makeDependencies({
      record,
      recentEntries,
      maybeExtract: vi.fn(async () => {
        observedContexts.push(getRequestContext());
        return undefined;
      }),
    });

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(observedContexts).toEqual([expect.objectContaining({
      sessionId: record.sessionId,
      channelId: record.channelId,
      channelType: record.channelType,
      turnId: record.turnId,
      requestId: record.requestId,
      callType: 'background',
      originType: 'background',
      originStage: 'extraction',
      runtimeLaneClass: 'maintenance_reflection',
      workloadType: 'background_work',
      workloadId: `extraction:${record.turnId}`,
    })]);
  });

  it('keeps the real compaction drain on its captured API owner across an active-context switch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-post-turn-owner-race-'));
    const capturedOwner = 'api:captured-background-owner';
    const futureOwner = 'api:future-background-owner';
    const sourceChannelId = 'api:physical-background-source';
    const fenceEntered = deferred();
    const releaseFence = deferred();
    const store = openSessionStore(join(root, 'sessions'), {
      turnRecordEligibilityFence: {
        withTurnRecordEligibilityFence: async (_key, operation) => operation(),
        withTurnRecordEligibilityFences: async (_keys, operation) => {
          fenceEntered.resolve();
          await releaseFence.promise;
          return operation();
        },
      },
    });
    const config = {
      dataDir: root,
      companionDataDir: root,
      sessionMessageLimit: 30,
      memoryRetrievalLimit: 15,
      extractionInterval: 5,
      maintenanceIntervalMs: 300_000,
      defaultContextWindow: 4_096,
      extractionThresholdPct: 30,
      compactionThresholdPct: 1,
      sessionHistoryBudgetPct: 1,
      modelRoster: {
        chat: {
          provider: 'test',
          model: 'test',
          contextWindow: 4_096,
          maxTokens: 128,
          contextBudget: { sessionHistoryMinTokens: 1 },
        },
      },
    } as SubstrateConfig;
    const sessionManager = new SessionManager(store, config);
    const completedAt = Date.now();
    const record = makeTurnRecord({
      sessionId: capturedOwner,
      channelId: sourceChannelId,
      channelType: 'api',
      startedAt: completedAt - 10,
      completedAt,
      userMessage: {
        role: 'user',
        content: 'captured source input',
        timestamp: completedAt - 10,
      },
      assistantMessage: {
        role: 'assistant',
        content: 'captured source output',
        timestamp: completedAt,
      },
    });

    try {
      let capturedUserEntryId: number | null = null;
      let capturedAssistantEntryId: number | null = null;
      for (let index = 0; index < 3; index += 1) {
        const turnContext = {
          sourceChannelId,
          turnId: record.turnId,
          requestId: record.requestId,
        };
        capturedUserEntryId = sessionManager.recordUserMessage(
          capturedOwner,
          `captured user ${index} ${'A'.repeat(200)}`,
          'user-a',
          'User',
          true,
          undefined,
          turnContext,
        );
        capturedAssistantEntryId = sessionManager.recordAssistantMessage(
          capturedOwner,
          `captured assistant ${index} ${'B'.repeat(200)}`,
          undefined,
          true,
          undefined,
          turnContext,
        );
        sessionManager.recordUserMessage(
          futureOwner,
          `future user ${index} ${'C'.repeat(200)}`,
          'user-b',
          'User',
        );
        sessionManager.recordAssistantMessage(
          futureOwner,
          `future assistant ${index} ${'D'.repeat(200)}`,
        );
      }
      expect(capturedUserEntryId).not.toBeNull();
      expect(capturedAssistantEntryId).not.toBeNull();
      await sessionManager.recordTurn(record);

      const execution = makeAutoCompactionExecution(record);
      execution.payload.source.userSessionEntryId = capturedUserEntryId!;
      execution.payload.source.assistantSessionEntryId = capturedAssistantEntryId!;
      execution.job.payloadFingerprint = fingerprintBackgroundWorkPayload(execution.payload);
      const complete = vi.fn<LLMProviderPort['complete']>().mockResolvedValue({
        content: 'Captured owner summary.',
        model: 'test',
        inputTokens: 1,
        outputTokens: 1,
        toolCalls: [],
        stopReason: 'end_turn',
      });
      const dependencies = {
        sessionManager,
        llmProvider: { stream: vi.fn(), complete } as unknown as LLMProviderPort,
        getMemoryExtractor: () => null,
        runIntentionPostTurnHooks: vi.fn(async () => undefined),
        emotionRuntime: { triggerEmotionAppraisal: vi.fn(async () => undefined) },
        getEmotionTemplateVariables: () => ({}),
        tuning: TEST_POST_TURN_TUNING,
      };

      sessionManager.setActiveContextSession(capturedOwner);
      const drain = executePostTurnBackgroundWork(execution, dependencies);
      await fenceEntered.promise;
      sessionManager.setActiveContextSession(futureOwner);
      releaseFence.resolve();
      await expect(drain).resolves.toBeUndefined();

      expect(complete).toHaveBeenCalledTimes(1);
      expect(complete.mock.calls[0]?.[2]?.correlation).toMatchObject({
        turnId: record.turnId,
        callType: 'summary',
        originStage: 'session.compaction.summary',
      });
      expect(store.getCompactionSummaries(capturedOwner)).toHaveLength(1);
      expect(store.getCompactionSummaries(futureOwner)).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sizes the bounded memory snapshot to the configured interval so intervals above ten are reachable', async () => {
    // Regression for psfn-framework-u5bv.10: the handler requested a fixed ten
    // entries, so a configured interval of 11-50 could never accumulate enough
    // uncovered entries in one bounded snapshot to interval-fire — every receipt
    // completed as a durable no-op. The window must now follow the interval.
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const recentEntries: SessionEntry[] = [{
      id: 2,
      channelId: record.sessionId!,
      role: 'assistant',
      content: record.assistantMessage!.content,
      timestamp: record.completedAt,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: record.turnId,
        requestId: record.requestId,
        role: 'assistant',
        actorKind: 'machine_intelligence',
      }),
    }];
    const fixture = makeDependencies({ record, recentEntries, boundedSnapshotLimit: 25 });

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(fixture.getRecentMessagesAtOrBefore).toHaveBeenCalledWith(
      record.sessionId,
      2,
      25,
      { withBodyMovements: true },
    );
    expect(fixture.getRecentMessagesAtOrBefore).not.toHaveBeenCalledWith(
      record.sessionId,
      2,
      10,
    );
    expect(fixture.maybeExtract).toHaveBeenCalledOnce();
  });

  it('runs the real extraction orchestrator from the bounded post-turn snapshot only', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    delete execution.payload.canonicalContactId;
    execution.job.payloadFingerprint = fingerprintBackgroundWorkPayload(execution.payload);
    const sourceEntries: SessionEntry[] = [
      {
        id: 1,
        channelId: record.sessionId!,
        role: 'user',
        content: 'Authoritative source turn B contains the bounded private detail.',
        authorName: 'Partner',
        timestamp: record.startedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'user',
          actorKind: 'human',
        }),
      },
      {
        id: 2,
        channelId: record.sessionId!,
        role: 'assistant',
        content: 'Authoritative source turn B response.',
        timestamp: record.completedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'assistant',
          actorKind: 'machine_intelligence',
        }),
      },
    ];
    const liveRecentEntries: SessionEntry[] = [
      {
        id: 10,
        channelId: record.sessionId!,
        role: 'user',
        content: 'Unfenced live turn A must not enter the prompt.',
        timestamp: 80,
      },
      {
        id: 12,
        channelId: record.sessionId!,
        role: 'assistant',
        content: 'Unfenced newer live turn C must not enter the prompt.',
        timestamp: 120,
      },
    ];
    const fixture = makeDependencies({ record, recentEntries: sourceEntries, liveRecentEntries });
    const complete = vi.fn().mockResolvedValue({ content: '<response></response>' });
    const extractor = new RealMemoryExtractor(
      { complete } as unknown as LLMProviderPort,
      fixture.dependencies.sessionManager,
      {
        getMemoriesByChannel: vi.fn().mockResolvedValue([]),
      } as ConstructorParameters<typeof RealMemoryExtractor>[2],
      {
        embed: vi.fn().mockResolvedValue(new Float32Array(8)),
        embedBatch: vi.fn(),
        dims: 8,
      } as ConstructorParameters<typeof RealMemoryExtractor>[3],
      {
        emit: vi.fn().mockResolvedValue(undefined),
      } as ConstructorParameters<typeof RealMemoryExtractor>[4],
      {
        extractionInterval: 1,
        minImportance: 0,
        minConfidence: 0,
        minNovelty: 0,
        telemetryEnabled: true,
      },
    );
    fixture.dependencies.getMemoryExtractor = () => extractor;

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(fixture.getRecentMessages).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
    const prompt = complete.mock.calls[0]?.[0].systemPrompt;
    expect(prompt).toContain('Authoritative source turn B contains the bounded private detail.');
    expect(prompt).toContain('Authoritative source turn B response.');
    expect(prompt).not.toContain('Unfenced live turn A must not enter the prompt.');
    expect(prompt).not.toContain('Unfenced newer live turn C must not enter the prompt.');
  });

  it('consults the extraction pre-gate on the durable post-turn interval path (rrgt2)', async () => {
    // Interval coverage is process-wide per channel; start from a clean slate.
    extractionTestUtils.resetLastExtractionCount();
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    delete execution.payload.canonicalContactId;
    execution.job.payloadFingerprint = fingerprintBackgroundWorkPayload(execution.payload);
    const sourceEntries: SessionEntry[] = [
      {
        id: 1,
        channelId: record.sessionId!,
        role: 'user',
        content: 'hey, how is it going?',
        authorName: 'Partner',
        timestamp: record.startedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'user',
          actorKind: 'human',
        }),
      },
      {
        id: 2,
        channelId: record.sessionId!,
        role: 'assistant',
        content: 'all good, thanks!',
        timestamp: record.completedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'assistant',
          actorKind: 'machine_intelligence',
        }),
      },
    ];
    const fixture = makeDependencies({ record, recentEntries: sourceEntries });
    const complete = vi.fn().mockResolvedValue({ content: '<response></response>' });
    const decide = vi.fn(async () => ({
      ok: true as const,
      answers: { nothing_to_do: { type: 'noul' as const, pYes: 0.97 } },
      backend: 'jev' as const,
      probabilitySource: 'jev' as const,
      latencyMs: 12,
    }));
    const extractor = new RealMemoryExtractor(
      { complete } as unknown as LLMProviderPort,
      fixture.dependencies.sessionManager,
      {
        getMemoriesByChannel: vi.fn().mockResolvedValue([]),
      } as ConstructorParameters<typeof RealMemoryExtractor>[2],
      {
        embed: vi.fn().mockResolvedValue(new Float32Array(8)),
        embedBatch: vi.fn(),
        dims: 8,
      } as ConstructorParameters<typeof RealMemoryExtractor>[3],
      {
        emit: vi.fn().mockResolvedValue(undefined),
      } as ConstructorParameters<typeof RealMemoryExtractor>[4],
      { extractionInterval: 2 },
      null,
      null,
      null,
      {
        decisions: {
          decide,
          siteSettings: () => ({ enabled: true, threshold: 0.9 }),
        },
      },
    );
    fixture.dependencies.getMemoryExtractor = () => extractor;

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(decide).toHaveBeenCalledOnce();
    expect(decide.mock.calls[0]?.[0]).toMatchObject({
      siteId: 'memory.extraction_pregate',
      state: { messages: [
        { role: 'user', text: 'hey, how is it going?' },
        { role: 'assistant', text: 'all good, thanks!' },
      ] },
      workSpec: { purpose: 'decision' },
    });
    expect(complete).not.toHaveBeenCalled();
  });

  it('does not complete durable B from an unrelated in-flight group extraction', async () => {
    const record = makeTurnRecord({
      sessionId: 'logical-session-coalesced-b',
      channelId: 'discord:coalesced-b',
    });
    const execution = makeExecution(record);
    delete execution.payload.canonicalContactId;
    execution.job.payloadFingerprint = fingerprintBackgroundWorkPayload(execution.payload);
    const sourceEntries: SessionEntry[] = [
      {
        id: 1,
        channelId: record.sessionId!,
        role: 'user',
        content: 'Exact fenced turn B contains a durable private preference.',
        authorName: 'Partner',
        timestamp: record.startedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'user',
          actorKind: 'human',
        }),
      },
      {
        id: 2,
        channelId: record.sessionId!,
        role: 'assistant',
        content: 'Exact fenced turn B response.',
        timestamp: record.completedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'assistant',
          actorKind: 'machine_intelligence',
        }),
      },
    ];
    const fixture = makeDependencies({ record, recentEntries: sourceEntries });
    const groupStarted = deferred();
    const releaseGroup = deferred();
    const boundedBStarted = deferred();
    const releaseBoundedB = deferred();
    let completionCall = 0;
    const complete = vi.fn(async (_context: Parameters<LLMProviderPort['complete']>[0]) => {
      completionCall += 1;
      if (completionCall === 1) {
        groupStarted.resolve();
        await releaseGroup.promise;
      } else {
        boundedBStarted.resolve();
        await releaseBoundedB.promise;
      }
      return { content: '<response></response>' };
    });
    const extractor = new RealMemoryExtractor(
      { complete } as unknown as LLMProviderPort,
      fixture.dependencies.sessionManager,
      {
        getMemoriesByChannel: vi.fn().mockResolvedValue([]),
      } as ConstructorParameters<typeof RealMemoryExtractor>[2],
      {
        embed: vi.fn().mockResolvedValue(new Float32Array(8)),
        embedBatch: vi.fn(),
        dims: 8,
      } as ConstructorParameters<typeof RealMemoryExtractor>[3],
      {
        emit: vi.fn().mockResolvedValue(undefined),
      } as ConstructorParameters<typeof RealMemoryExtractor>[4],
      {
        extractionInterval: 1,
        minImportance: 0,
        minConfidence: 0,
        minNovelty: 0,
        telemetryEnabled: true,
      },
    );
    fixture.dependencies.getMemoryExtractor = () => extractor;

    const groupPromise = extractor.extractObservedGroupRange({
      channelId: record.sessionId!,
      triggerReason: 'observed_count',
      recoveredEntries: [
        {
          id: 101,
          channelId: record.sessionId!,
          role: 'user',
          content: 'Unrelated group range discusses a substantial travel plan.',
          authorName: 'Group member',
          timestamp: 10,
        },
        {
          id: 102,
          channelId: record.sessionId!,
          role: 'assistant',
          content: 'Unrelated group range response.',
          timestamp: 11,
        },
      ],
      groupWriteCaps: createDefaultGroupMemorySettings().writeCaps,
    });
    await groupStarted.promise;

    let postTurnCompleted = false;
    const postTurnPromise = executePostTurnBackgroundWork(
      execution,
      fixture.dependencies,
    ).finally(() => { postTurnCompleted = true; });
    await vi.waitFor(() => {
      expect(execution.effects.run).toHaveBeenCalledOnce();
    });

    releaseGroup.resolve();
    const afterGroup = await Promise.race([
      boundedBStarted.promise.then(() => 'bounded_b_started' as const),
      postTurnPromise.then(() => 'post_turn_completed' as const),
    ]);
    expect(afterGroup).toBe('bounded_b_started');
    expect(postTurnCompleted).toBe(false);
    expect(complete).toHaveBeenCalledTimes(2);
    const boundedPrompt = complete.mock.calls[1]?.[0].systemPrompt as string;
    expect(boundedPrompt).toContain('Exact fenced turn B contains a durable private preference.');
    expect(boundedPrompt).not.toContain('Unrelated group range discusses a substantial travel plan.');

    releaseBoundedB.resolve();
    await expect(postTurnPromise).resolves.toBeUndefined();
    await expect(groupPromise).resolves.toBe(true);
  });

  it('defers durable B as retryable when the extractor drains before its queued run starts', async () => {
    const record = makeTurnRecord({
      sessionId: 'logical-session-drained-b',
      channelId: 'discord:drained-b',
    });
    const execution = makeExecution(record);
    delete execution.payload.canonicalContactId;
    execution.job.payloadFingerprint = fingerprintBackgroundWorkPayload(execution.payload);
    const sourceEntries: SessionEntry[] = [
      {
        id: 1,
        channelId: record.sessionId!,
        role: 'user',
        content: 'Exact fenced turn B contains a durable private preference.',
        authorName: 'Partner',
        timestamp: record.startedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'user',
          actorKind: 'human',
        }),
      },
      {
        id: 2,
        channelId: record.sessionId!,
        role: 'assistant',
        content: 'Exact fenced turn B response.',
        timestamp: record.completedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'assistant',
          actorKind: 'machine_intelligence',
        }),
      },
    ];
    const fixture = makeDependencies({
      record,
      recentEntries: sourceEntries,
      tuning: {
        ...TEST_POST_TURN_TUNING,
        extractionDrainRequeueDelayMs: 1_234,
      },
    });
    const groupStarted = deferred();
    const releaseGroup = deferred();
    const complete = vi.fn(async () => {
      groupStarted.resolve();
      await releaseGroup.promise;
      return { content: '<response></response>' };
    });
    const extractor = new RealMemoryExtractor(
      { complete } as unknown as LLMProviderPort,
      fixture.dependencies.sessionManager,
      {
        getMemoriesByChannel: vi.fn().mockResolvedValue([]),
      } as ConstructorParameters<typeof RealMemoryExtractor>[2],
      {
        embed: vi.fn().mockResolvedValue(new Float32Array(8)),
        embedBatch: vi.fn(),
        dims: 8,
      } as ConstructorParameters<typeof RealMemoryExtractor>[3],
      {
        emit: vi.fn().mockResolvedValue(undefined),
      } as ConstructorParameters<typeof RealMemoryExtractor>[4],
      {
        extractionInterval: 1,
        minImportance: 0,
        minConfidence: 0,
        minNovelty: 0,
        telemetryEnabled: true,
      },
    );
    fixture.dependencies.getMemoryExtractor = () => extractor;

    // An unrelated extraction on the same session holds in-flight, so durable B
    // queues behind it (serialize scheduling).
    const groupPromise = extractor.extractObservedGroupRange({
      channelId: record.sessionId!,
      triggerReason: 'observed_count',
      recoveredEntries: [
        {
          id: 101,
          channelId: record.sessionId!,
          role: 'user',
          content: 'Unrelated group range discusses a substantial travel plan.',
          authorName: 'Group member',
          timestamp: 10,
        },
        {
          id: 102,
          channelId: record.sessionId!,
          role: 'assistant',
          content: 'Unrelated group range response.',
          timestamp: 11,
        },
      ],
      groupWriteCaps: createDefaultGroupMemorySettings().writeCaps,
    });
    await groupStarted.promise;

    const postTurnPromise = executePostTurnBackgroundWork(execution, fixture.dependencies);
    await vi.waitFor(() => {
      expect(execution.effects.run).toHaveBeenCalledOnce();
    });

    // Graceful shutdown flips acceptance before B's chained run starts.
    const stopping = extractor.stop({ timeoutMs: 5_000 });
    releaseGroup.resolve();

    // B fails closed: the post-turn seam translates the drain requeue into a
    // retryable defer so the job (and its effect receipt) survive for a later
    // run rather than completing as covered.
    await expect(postTurnPromise).rejects.toEqual(
      expect.objectContaining<Partial<BackgroundWorkDeferredError>>({
        name: 'BackgroundWorkDeferredError',
        reasonCode: 'handler_failed',
        delayMs: 1_234,
      }),
    );
    // B never ran its own extraction LLM (threw before the boundary crossing).
    expect(complete).toHaveBeenCalledOnce();

    // The drain dropped the group range, so its caller must not mark it covered.
    await expect(groupPromise).resolves.toBe(false);
    await expect(stopping).resolves.toBe(true);
  });

  it('rehydrates an exact physical-source/logical-session turn without copying content into the job', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const recentEntries: SessionEntry[] = [{
      id: 2,
      channelId: record.sessionId!,
      role: 'assistant',
      content: record.assistantMessage!.content,
      timestamp: record.completedAt,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: record.turnId,
        requestId: record.requestId,
        role: 'assistant',
        actorKind: 'machine_intelligence',
      }),
    }];
    const fixture = makeDependencies({ record, recentEntries });

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(fixture.lookupSourceRecordedTurnEligibility).toHaveBeenCalledWith(
      record.channelId,
      record.sessionId,
      record.turnId,
      undefined,
    );
    expect(fixture.maybeExtract).toHaveBeenCalledWith(
      record.sessionId,
      'contact-1',
      record.turnId,
      'living-room',
      undefined,
      expect.any(Function),
      recentEntries,
      expect.any(Function),
      {
        preemptionProtected: false,
        automataOwnerRunId: record.requestId,
        automataOwnerBinding: expect.objectContaining({
          automatonClass: 'memory.extraction',
          workerId: `background-work:${execution.job.jobId}`,
          taskId: record.sessionId,
        }),
      },
    );
    expect(JSON.stringify(execution.payload)).not.toContain(record.userMessage.content);
    expect(JSON.stringify(execution.payload)).not.toContain(record.assistantMessage?.content);
  });

  it('defers an authoritative empty memory snapshot before entering the effect sink', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const fixture = makeDependencies({ record, recentEntries: [] });

    await expect(executePostTurnBackgroundWork(execution, fixture.dependencies))
      .rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkDeferredError>>({
        name: 'BackgroundWorkDeferredError',
        reasonCode: 'source_not_ready',
      }));

    expect(execution.effects.run).not.toHaveBeenCalled();
    expect(fixture.maybeExtract).not.toHaveBeenCalled();
  });

  it('defers a reduced memory snapshot that is missing the source boundary entry', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const fixture = makeDependencies({
      record,
      recentEntries: [{
        id: 1,
        channelId: record.sessionId!,
        role: 'user',
        content: 'An older entry survived, but the source boundary did not.',
        timestamp: record.startedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: '019d2326-d9e1-701d-bcee-250d2cbb0e4f',
          requestId: 'request-older',
          role: 'user',
          actorKind: 'human',
        }),
      }],
    });

    await expect(executePostTurnBackgroundWork(execution, fixture.dependencies))
      .rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkDeferredError>>({
        name: 'BackgroundWorkDeferredError',
        reasonCode: 'source_not_ready',
      }));

    expect(execution.effects.run).not.toHaveBeenCalled();
    expect(fixture.maybeExtract).not.toHaveBeenCalled();
  });

  it('preserves source_not_ready when a validation snapshot changes concurrently', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const fixture = makeDependencies({ record });
    const changed = new Error('eligibility changed during the bounded read');
    changed.name = 'TurnRecordEligibilitySnapshotChangedError';
    fixture.withStableRecordedTurnEligibilitySnapshot.mockRejectedValueOnce(changed);

    await expect(executePostTurnBackgroundWork(execution, fixture.dependencies))
      .rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkDeferredError>>({
        name: 'BackgroundWorkDeferredError',
        reasonCode: 'source_not_ready',
        terminalReasonCode: undefined,
      }));

    expect(execution.effects.run).not.toHaveBeenCalled();
  });

  it('classifies a missing canonical record as retryable with a truthful terminal reason', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const fixture = makeDependencies({ record: null });

    await expect(executePostTurnBackgroundWork(execution, fixture.dependencies))
      .rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkDeferredError>>({
        name: 'BackgroundWorkDeferredError',
        reasonCode: 'source_not_ready',
        terminalReasonCode: 'source_missing',
      }));
  });

  it('leaves missing-source budgeting to the supervisor but permanently fails mismatches', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const missing = makeDependencies({ record: null });
    await expect(executePostTurnBackgroundWork(execution, missing.dependencies))
      .rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkDeferredError>>({
        name: 'BackgroundWorkDeferredError',
        reasonCode: 'source_not_ready',
        terminalReasonCode: 'source_missing',
      }));

    const mismatch = makeDependencies({
      record: makeTurnRecord({ assistantMessage: {
        role: 'assistant',
        content: 'tampered response',
        timestamp: 100,
      } }),
    });
    await expect(executePostTurnBackgroundWork(execution, mismatch.dependencies))
      .rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkPermanentError>>({
        name: 'BackgroundWorkPermanentError',
      reasonCode: 'source_mismatch',
    }));
  });

  it('runs emotion appraisal from a hash-bound aggregate projection', async () => {
    const selfSnapshotRef = 'internal-state-v1:test-snapshot';
    const record = makeTurnRecord({
      internalStateSnapshotRef: [
        'trust:regular',
        'contact:contact-1',
        'prompt:prompt-v1',
        'memory:memory-v1',
        'session:session-v1',
        `self:${selfSnapshotRef}`,
      ].join('|'),
    });
    const execution = makeEmotionExecution(record, selfSnapshotRef);
    const { payload } = execution;
    const appraisalEntry: SessionEntry = {
      id: 2,
      channelId: record.sessionId!,
      role: 'assistant',
      content: record.assistantMessage!.content,
      timestamp: record.completedAt,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: record.turnId,
        requestId: record.requestId,
        role: 'assistant',
        actorKind: 'machine_intelligence',
      }),
    };
    const recentEntries: SessionEntry[] = [{
      id: 1,
      channelId: record.sessionId!,
      role: 'system',
      content: '[Intention Appraisal] internal artifact',
      timestamp: 99,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: '019d2326-d9e1-701d-bcee-250d2cbb0e50',
        requestId: 'request-artifact',
        role: 'system',
        actorKind: 'system',
      }),
    }, appraisalEntry];
    const fixture = makeDependencies({ record, recentEntries });

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(fixture.triggerEmotionAppraisal).toHaveBeenCalledWith(expect.objectContaining({
      sessionChannelId: record.sessionId,
      turnId: record.turnId,
      appraisalState: payload.appraisalState,
      templateVariables: { personality: 'current canonical personality' },
      recentEntries: [appraisalEntry],
    }));
    expect(fixture.withStableRecordedTurnEligibilitySnapshot).toHaveBeenCalledWith(
      record.sessionId,
      [record.turnId],
      expect.any(Function),
      expect.any(Function),
      execution.signal,
    );
    expect(fixture.triggerEmotionAppraisal.mock.calls[0]?.[0]).not.toHaveProperty('internalState');

    // A decision the runtime no longer accepts must not end as a completed appraisal.
    fixture.triggerEmotionAppraisal.mockResolvedValueOnce({ appraised: false, turnsSinceLast: 1, delta: 0.5 });
    await expect(executePostTurnBackgroundWork(execution, fixture.dependencies))
      .rejects.toEqual(new BackgroundWorkStaleError('superseded'));

    const mismatchedPayload = {
      ...payload,
      internalStateSnapshotRef: 'internal-state-v1:wrong',
    } satisfies EmotionAppraisalBackgroundPayload;
    await expect(executePostTurnBackgroundWork({
      payload: mismatchedPayload,
      effects: execution.effects,
      signal: execution.signal,
      job: {
        ...execution.job,
        payload: mismatchedPayload,
        payloadFingerprint: fingerprintBackgroundWorkPayload(mismatchedPayload),
      },
    }, fixture.dependencies)).rejects.toEqual(
      expect.objectContaining<Partial<BackgroundWorkPermanentError>>({
        name: 'BackgroundWorkPermanentError',
        reasonCode: 'source_mismatch',
      }),
    );
  });

  it('records the social-desire felt signal on the always-enqueued intention job', async () => {
    const selfSnapshotRef = 'internal-state-v1:felt-signal';
    const record = makeTurnRecord({
      internalStateSnapshotRef: [
        'trust:regular',
        'contact:contact-1',
        'prompt:prompt-v1',
        'memory:memory-v1',
        'session:session-v1',
        `self:${selfSnapshotRef}`,
      ].join('|'),
    });
    const appraisalState = makeEmotionExecution(record, selfSnapshotRef).payload.appraisalState;
    const base = makeExecution(record);
    const payload = {
      schemaVersion: 1,
      kind: 'intention_post_turn_hooks',
      source: base.payload.source,
      appraisalState,
    } as const;
    const execution = {
      payload,
      effects: base.effects,
      signal: base.signal,
      job: {
        ...base.job,
        kind: payload.kind,
        payload,
        payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
      },
    };
    const callOrder: string[] = [];
    const fixture = makeDependencies({
      record,
      runIntentionPostTurnHooks: vi.fn(async () => {
        callOrder.push('intention-hooks');
      }),
    });
    const feltSignalRecord = vi.fn(async () => {
      callOrder.push('felt-signal');
      return null;
    });

    await executePostTurnBackgroundWork(execution, {
      ...fixture.dependencies,
      socialDesireFeltSignals: { record: feltSignalRecord },
    });

    // The deterministic accumulation write runs before intention effects, with
    // the exact per-turn state and completion instant. Narrative appraisal can
    // remain entirely absent on stable turns without starving this pressure.
    expect(feltSignalRecord).toHaveBeenCalledTimes(1);
    expect(feltSignalRecord).toHaveBeenCalledWith(appraisalState, {
      sourceRef: `emotion_appraisal:${execution.payload.source.channelId}:${execution.payload.source.turnId}`,
      nowMs: execution.payload.source.createdAtMs,
    });
    expect(callOrder).toEqual(['felt-signal', 'intention-hooks']);
  });

  it('runs auto-compaction from the exact bounded source-turn snapshot', async () => {
    const record = makeTurnRecord();
    const execution = makeAutoCompactionExecution(record);
    const recentEntries: SessionEntry[] = [{
      id: 2,
      channelId: record.sessionId!,
      role: 'assistant',
      content: record.assistantMessage!.content,
      timestamp: record.completedAt,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: record.turnId,
        requestId: record.requestId,
        role: 'assistant',
        actorKind: 'machine_intelligence',
      }),
    }];
    const fixture = makeDependencies({ record, recentEntries });

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(fixture.captureAutoCompactionRecentEntries).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: record.sessionId,
        maxSessionEntryId: 2,
      }),
    );
    expect(fixture.withStableRecordedTurnEligibilitySnapshot).toHaveBeenCalledWith(
      record.sessionId,
      [record.turnId],
      expect.any(Function),
      expect.any(Function),
      execution.signal,
    );
    expect(fixture.scheduleAutoCompactionBetweenTurns).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: record.sessionId,
        capturedRecentEntries: recentEntries,
      }),
    );
  });

  it('gives a message that never had a turn to the compaction only', async () => {
    const selfSnapshotRef = 'internal-state-v1:test-snapshot';
    const record = makeTurnRecord({
      internalStateSnapshotRef: buildTurnRecordInternalStateSnapshotRef({
        trust: 'regular', self: selfSnapshotRef,
      }),
    });
    const ofTurn: SessionEntry = {
      id: 2,
      channelId: record.sessionId!,
      role: 'assistant',
      content: record.assistantMessage!.content,
      timestamp: record.completedAt,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: record.turnId,
        requestId: record.requestId,
        role: 'assistant',
        actorKind: 'machine_intelligence',
      }),
    };
    const withoutTurn: SessionEntry = {
      id: 1,
      channelId: record.sessionId!,
      role: 'assistant',
      content: 'sent on her own',
      timestamp: 10,
      metadata: buildSessionMetadataWithoutTurnRecord(undefined),
    };
    const fixture = makeDependencies({ record, recentEntries: [withoutTurn, ofTurn] });

    await executePostTurnBackgroundWork(makeExecution(record), fixture.dependencies);
    await executePostTurnBackgroundWork(makeEmotionExecution(record, selfSnapshotRef), fixture.dependencies);
    await executePostTurnBackgroundWork(makeAutoCompactionExecution(record), fixture.dependencies);

    expect(fixture.maybeExtract.mock.calls[0]?.at(-3)).toEqual([ofTurn]);
    expect(fixture.triggerEmotionAppraisal).toHaveBeenCalledWith(
      expect.objectContaining({ recentEntries: [ofTurn] }),
    );
    expect(fixture.scheduleAutoCompactionBetweenTurns).toHaveBeenCalledWith(
      expect.objectContaining({ capturedRecentEntries: [withoutTurn, ofTurn] }),
    );
  });

  it('defers empty emotion and compaction snapshots before entering their effect sinks', async () => {
    const record = makeTurnRecord();

    const emotionExecution = makeEmotionExecution(record);
    const emotionFixture = makeDependencies({ record, recentEntries: [] });
    await expect(executePostTurnBackgroundWork(
      emotionExecution,
      emotionFixture.dependencies,
    )).rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkDeferredError>>({
      name: 'BackgroundWorkDeferredError',
      reasonCode: 'source_not_ready',
    }));
    expect(emotionExecution.effects.run).not.toHaveBeenCalled();
    expect(emotionFixture.triggerEmotionAppraisal).not.toHaveBeenCalled();

    const compactionExecution = makeAutoCompactionExecution(record);
    const compactionFixture = makeDependencies({ record, recentEntries: [] });
    await expect(executePostTurnBackgroundWork(
      compactionExecution,
      compactionFixture.dependencies,
    )).rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkDeferredError>>({
      name: 'BackgroundWorkDeferredError',
      reasonCode: 'source_not_ready',
    }));
    expect(compactionExecution.effects.run).not.toHaveBeenCalled();
    expect(compactionFixture.scheduleAutoCompactionBetweenTurns).not.toHaveBeenCalled();
  });

  it('checks the source tombstone/uniqueness gate before reading raw turn content', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const fixture = makeDependencies({ record });
    fixture.lookupSourceRecordedTurnEligibility.mockResolvedValue({ kind: 'ineligible' });

    await expect(executePostTurnBackgroundWork(execution, fixture.dependencies))
      .rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkPermanentError>>({
        name: 'BackgroundWorkPermanentError',
        reasonCode: 'source_missing',
      }));

    expect(fixture.lookupSourceRecordedTurnEligibility).toHaveBeenCalledOnce();
    expect(fixture.maybeExtract).not.toHaveBeenCalled();
  });

  it('does not let a source revoked after rehydration reach an intention effect', async () => {
    const record = makeTurnRecord();
    const base = makeExecution(record);
    const payload = {
      schemaVersion: 1,
      kind: 'intention_post_turn_hooks',
      source: base.payload.source,
    } as const;
    const execution = {
      payload,
      effects: base.effects,
      signal: base.signal,
      job: {
        ...base.job,
        kind: payload.kind,
        payload,
        payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
      },
    };
    const persistedResponses: string[] = [];
    const fixture = makeDependencies({
      record,
      runIntentionPostTurnHooks: vi.fn(async (context) => {
        persistedResponses.push(context.response.content);
      }),
      beforeSourceEligibilityFence: () => {
        fixture.lookupSourceRecordedTurnEligibility.mockResolvedValue({ kind: 'ineligible' });
      },
    });

    await expect(executePostTurnBackgroundWork(execution, fixture.dependencies))
      .rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkPermanentError>>({
        name: 'BackgroundWorkPermanentError',
        reasonCode: 'source_missing',
      }));

    expect(persistedResponses).toEqual([]);
    expect(fixture.runIntentionPostTurnHooks).not.toHaveBeenCalled();
    expect(fixture.withSourceRecordedTurnEligibilityFence).toHaveBeenCalledWith(
      record.channelId,
      record.sessionId,
      record.turnId,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(fixture.withStableRecordedTurnEligibilitySnapshot).not.toHaveBeenCalled();
    expect(fixture.getRecentMessagesAtOrBefore).not.toHaveBeenCalled();
  });

  it('passes distinct ownership and durable-boundary functions to intention hooks', async () => {
    const record = makeTurnRecord();
    const base = makeExecution(record);
    const payload = {
      schemaVersion: 1,
      kind: 'intention_post_turn_hooks',
      source: base.payload.source,
    } as const;
    const execution = {
      payload,
      effects: base.effects,
      signal: base.signal,
      job: {
        ...base.job,
        kind: payload.kind,
        payload,
        payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
      },
    };
    const fixture = makeDependencies({ record });

    await executePostTurnBackgroundWork(execution, fixture.dependencies);

    expect(fixture.runIntentionPostTurnHooks).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: record.turnId }),
      {
        propagateFailures: true,
        assertOwned: base.effects.assertOwned,
        runEffect: base.effects.run,
      },
    );
  });

  it('filters failed ICP while retaining observed shared-room context in bounded memory, emotion, and compaction effects', async () => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-post-turn-icp-projection-'));
    const store = openSessionStore(join(root, 'sessions'), {
      turnRecordEligibilityFence: {
        withTurnRecordEligibilityFence: async (_key, operation) => operation(),
        withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
      },
    });
    const config = {
      dataDir: root,
      companionDataDir: root,
      sessionMessageLimit: 30,
      memoryRetrievalLimit: 15,
      extractionInterval: 5,
      maintenanceIntervalMs: 300_000,
      defaultContextWindow: 4_096,
      extractionThresholdPct: 30,
      compactionThresholdPct: 1,
      sessionHistoryBudgetPct: 1,
      modelRoster: {
        chat: {
          provider: 'test',
          model: 'test',
          contextWindow: 4_096,
          maxTokens: 128,
          contextBudget: { sessionHistoryMinTokens: 1 },
        },
      },
    } as SubstrateConfig;
    const sessionManager = new SessionManager(store, config);
    const failedContent = 'FAILED ICP A PRIVATE OUTPUT MUST NEVER ENTER A DURABLE EFFECT';
    const unboundContent = 'PRE-TURN-RECORD L0 HISTORY MUST NOT REJECT NEW BACKGROUND WORK';
    const observedContent = 'AMBIENT SHARED-ROOM MESSAGE MUST NOT REQUIRE A LOCAL TURN RECORD';
    const safeOlderContext = [
      `successful B safe older context 0 ${'O'.repeat(160)}`,
      `successful B safe older context 1 ${'O'.repeat(160)}`,
    ];
    const successfulContext = Array.from(
      { length: 4 },
      (_, index) => `successful B bounded context ${index} ${'C'.repeat(160)}`,
    );
    const successfulInput = `successful B input ${'U'.repeat(640)}`;
    const successfulOutput = `successful B output ${'A'.repeat(640)}`;
    const successfulSelfSnapshotRef = 'internal-state-v1:successful-b';
    const failedRecord = makeTurnRecord({
      turnId: icpCorrelation.turnId,
      requestId: ICP_SOURCE,
      sessionId: ICP_CHANNEL,
      channelId: ICP_CHANNEL,
      completedAt: 80,
      assistantMessage: { role: 'assistant', content: failedContent, timestamp: 80 },
    });
    const successfulRecord = makeTurnRecord({
      sessionId: ICP_CHANNEL,
      channelId: ICP_CHANNEL,
      requestId: 'request-successful-b',
      userMessage: { role: 'user', content: successfulInput, timestamp: 90 },
      assistantMessage: { role: 'assistant', content: successfulOutput, timestamp: 100 },
      internalStateSnapshotRef: [
        'trust:regular',
        'contact:contact-peer',
        'prompt:none',
        'memory:none',
        'session:none',
        `self:${successfulSelfSnapshotRef}`,
      ].join('|'),
    });

    try {
      sessionManager.appendContextSystemNote(
        ICP_CHANNEL,
        unboundContent,
        'pre-turn-record-context-note',
      );
      sessionManager.recordUserMessage(
        ICP_CHANNEL,
        observedContent,
        'ambient-room-participant',
        'Ambient participant',
        false,
        undefined,
        {
          turnId: '019d2326-d9e1-701d-bcee-250d2cbb0e51',
          requestId: 'observed-shared-room-message',
          metadata: JSON.stringify({
            type: 'observed_message',
            source: 'discord',
            responseMode: 'observe',
          }),
        },
      );
      for (const content of safeOlderContext) {
        sessionManager.recordUserMessage(
          ICP_CHANNEL,
          content,
          'human-b',
          'Human B',
          true,
          undefined,
          {
            turnId: successfulRecord.turnId,
            requestId: successfulRecord.requestId,
          },
        );
      }
      const failedEntryId = sessionManager.recordAssistantMessage(
        ICP_CHANNEL,
        failedContent,
        'contact-peer',
        true,
        'contact-peer',
        {
          turnId: failedRecord.turnId,
          requestId: ICP_SOURCE,
          sourceMessageId: ICP_SOURCE,
          metadata: buildSessionMetadataWithIcpCorrelation(
            undefined,
            icpCorrelation,
            { deliveryStatus: 'pending', recoveryResponse: icpRecoveryResponse },
          ),
        },
      );
      expect(failedEntryId).not.toBeNull();
      sessionManager.recordIcpDeliveryObservation({
        channelId: ICP_CHANNEL,
        sourceMessageId: ICP_SOURCE,
        status: 'failed',
        error: 'peer unavailable',
        recoveryResponse: icpRecoveryResponse,
      });
      for (const content of successfulContext) {
        sessionManager.recordUserMessage(
          ICP_CHANNEL,
          content,
          'human-b',
          'Human B',
          true,
          undefined,
          {
            turnId: successfulRecord.turnId,
            requestId: successfulRecord.requestId,
          },
        );
      }
      const userEntryId = sessionManager.recordUserMessage(
        ICP_CHANNEL,
        successfulInput,
        'human-b',
        'Human B',
        true,
        undefined,
        {
          turnId: successfulRecord.turnId,
          requestId: successfulRecord.requestId,
        },
      );
      const assistantEntryId = sessionManager.recordAssistantMessage(
        ICP_CHANNEL,
        successfulOutput,
        undefined,
        true,
        undefined,
        {
          turnId: successfulRecord.turnId,
          requestId: successfulRecord.requestId,
        },
      );
      expect(userEntryId).not.toBeNull();
      expect(assistantEntryId).not.toBeNull();
      await sessionManager.recordTurn(failedRecord);
      await sessionManager.recordTurn(successfulRecord);

      const base = makeExecution(successfulRecord);
      const source = {
        ...base.payload.source,
        logicalSessionId: ICP_CHANNEL,
        channelId: ICP_CHANNEL,
        requestId: successfulRecord.requestId,
        turnRecordFingerprint: fingerprintBackgroundWorkTurnRecord(successfulRecord),
        userSessionEntryId: userEntryId!,
        assistantSessionEntryId: assistantEntryId!,
      };
      const memoryPayload: MemoryExtractionBackgroundPayload = {
        ...base.payload,
        source,
      };
      const effects = base.effects;
      const makeJob = (
        payload: MemoryExtractionBackgroundPayload
          | EmotionAppraisalBackgroundPayload
          | AutoCompactionBackgroundPayload,
      ): ClaimedBackgroundWorkJob => ({
        ...base.job,
        jobId: `job-${payload.kind}`,
        idempotencyKey: `idempotency-${payload.kind}`,
        logicalSessionId: ICP_CHANNEL,
        kind: payload.kind,
        payload,
        payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
        sourceRequestId: successfulRecord.requestId,
        sourceChannelId: ICP_CHANNEL,
      });
      const maybeExtract = vi.fn(async () => undefined);
      const triggerEmotionAppraisal = vi.fn(async () => undefined);
      const complete = vi.fn<LLMProviderPort['complete']>().mockImplementation(async (context) => ({
        content: JSON.stringify(context),
        model: 'test',
        inputTokens: 1,
        outputTokens: 1,
        toolCalls: [],
        stopReason: 'end_turn',
      }));
      const dependencies = {
        sessionManager,
        llmProvider: { stream: vi.fn(), complete } as LLMProviderPort,
        getMemoryExtractor: () => ({
          maybeExtract,
          getBoundedExtractionSnapshotLimit: () => 10,
        } as unknown as MemoryExtractor),
        runIntentionPostTurnHooks: vi.fn(async () => undefined),
        emotionRuntime: { triggerEmotionAppraisal },
        getEmotionTemplateVariables: () => ({ personality: 'canonical personality' }),
        tuning: TEST_POST_TURN_TUNING,
      };

      await executePostTurnBackgroundWork({
        payload: memoryPayload,
        effects,
        signal: base.signal,
        job: makeJob(memoryPayload),
      }, dependencies);
      // maybeExtract receives, after recentEntries: a non-crossing pre-write
      // fence and (mmo9.7.4) a trailing welfare options object, so the bounded
      // snapshot is the third-to-last argument.
      const memoryEntries = maybeExtract.mock.calls[0]?.at(-3);
      if (!Array.isArray(memoryEntries)) {
        throw new Error('Memory extraction did not receive a bounded session snapshot');
      }

      const emotionPayload: EmotionAppraisalBackgroundPayload = {
        schemaVersion: 1,
        kind: 'emotion_appraisal',
        source,
        emotionSessionId: ICP_CHANNEL,
        internalStateSnapshotRef: successfulSelfSnapshotRef,
        appraisalState: {
          schemaVersion: 1,
          emotional: {
            vad: { valence: 0.2, arousal: 0.3, dominance: 0.4 },
            mood: { valence: 0.1, arousal: 0.2, dominance: 0.3 },
            discreteEmotions: { joy: 0.7 },
            confidence: 0.8,
            telemetry: { status: 'trusted', source: 'runtime_state', reasons: [], weight: 1 },
          },
          cognitive: { certaintyLevel: 0.6, topicEngagement: 0.7, processingQuality: 'fluent' },
          attention: {
            activeConcernCount: 0,
            salientEntityCount: 0,
            conversationTrajectory: 'stable',
          },
          relational: { contactId: 'contact-peer', trustLevel: 'regular', moodDrift: 0 },
        },
        driftDecision: {
          schemaVersion: 1,
          mode: 'drift_only',
          baselineVad: { valence: -0.3, arousal: 0.3, dominance: 0.4 },
          targetVad: { valence: 0.2, arousal: 0.3, dominance: 0.4 },
          vadDelta: 0.5,
          threshold: 0.35,
        },
        personalityOwnerRef: 'character-card',
        personalityProjectionHash: fingerprintEmotionAppraisalPersonalityProjection({
          personality: 'queued personality',
        }),
      };
      await executePostTurnBackgroundWork({
        payload: emotionPayload,
        effects,
        signal: base.signal,
        job: makeJob(emotionPayload),
      }, dependencies);
      const emotionEntries = triggerEmotionAppraisal.mock.calls[0]?.[0].recentEntries;

      const compactionPayload: AutoCompactionBackgroundPayload = {
        schemaVersion: 1,
        kind: 'auto_compaction',
        source,
        systemPromptTokenCount: 0,
        memoriesTokenCount: 0,
        adaptiveProfile: {
          enabled: false,
          source: 'disabled',
          category: 'default',
          sessionHistoryBudgetPct: 1,
          memoryRetrievalBudgetPct: 2,
        },
        turnBudgetCharacteristics: {},
      };
      await executePostTurnBackgroundWork({
        payload: compactionPayload,
        effects,
        signal: base.signal,
        job: makeJob(compactionPayload),
      }, dependencies);

      for (const entries of [memoryEntries, emotionEntries]) {
        expect(entries.map(entry => entry.content)).toEqual([
          observedContent,
          ...safeOlderContext,
          ...successfulContext,
          successfulInput,
          successfulOutput,
        ]);
        expect(JSON.stringify(entries)).not.toContain(failedContent);
        expect(JSON.stringify(entries)).not.toContain(unboundContent);
        expect(JSON.stringify(entries)).toContain(observedContent);
      }
      expect(complete).toHaveBeenCalled();
      expect(JSON.stringify(complete.mock.calls)).not.toContain(failedContent);
      expect(JSON.stringify(complete.mock.calls)).not.toContain(unboundContent);
      expect(JSON.stringify(complete.mock.calls)).toContain(observedContent);
      const summaries = store.getCompactionSummaries(ICP_CHANNEL);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.summary).toContain('successful B');
      expect(summaries[0]?.summary).not.toContain(failedContent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: 'a model-call preemption',
      cause: new ModelCallPreemptedError(
        'registered_model::local_endpoint',
        'background_continuation',
        'foreground_chat',
      ),
      deferral: { reasonCode: 'foreground_active', delayMs: 2_345 },
    },
    {
      name: 'a model-budget refusal',
      cause: new ModelBudgetExceededError(fromPartial({
        reason: 'daily_budget_exceeded',
        provider: 'test-provider',
        model: 'test-model',
      })),
      deferral: { reasonCode: 'model_budget_refused', delayMs: undefined },
    },
  ])('finds $name in a wrapped error cause chain', async ({ cause, deferral }) => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const recentEntries: SessionEntry[] = [
      {
        id: 2,
        channelId: record.sessionId!,
        role: 'assistant',
        content: record.assistantMessage!.content,
        timestamp: record.completedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'assistant',
          actorKind: 'machine_intelligence',
        }),
      },
    ];
    const maybeExtract = vi.fn(async () => {
      throw new Error('Extraction orchestration failed', { cause });
    });
    const { dependencies } = makeDependencies({
      record,
      recentEntries,
      maybeExtract,
      tuning: {
        ...TEST_POST_TURN_TUNING,
        foregroundPreemptionDeferDelayMs: 2_345,
      },
    });

    const error = await executePostTurnBackgroundWork(execution, dependencies)
      .then(() => null)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(BackgroundWorkDeferredError);
    expect(error).toMatchObject(deferral);
  });

  it('requeues and completes a real extraction after its model call is preempted', async () => {
    const record = makeTurnRecord({
      sessionId: 'logical-session-preempted-extraction',
      channelId: 'discord:preempted-extraction',
    });
    const execution = makeExecution(record);
    const recentEntries: SessionEntry[] = [
      {
        id: 1,
        channelId: record.sessionId!,
        role: 'user',
        content: 'I moved to Seattle for a new job and I feel relieved.',
        authorName: 'Partner',
        timestamp: record.startedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'user',
          actorKind: 'human',
        }),
      },
      {
        id: 2,
        channelId: record.sessionId!,
        role: 'assistant',
        content: record.assistantMessage!.content,
        timestamp: record.completedAt,
        metadata: buildSessionMetadataWithTurn(undefined, {
          turnId: record.turnId,
          requestId: record.requestId,
          role: 'assistant',
          actorKind: 'machine_intelligence',
        }),
      },
    ];
    // The extraction LLM call is aborted by the gate for a higher-priority
    // foreground acquire. Because the call is pre-commitEffectBoundary, the
    // handler must defer (no attempt consumed), never fail/retry.
    const preempted = new ModelCallPreemptedError(
      'registered_model::local_endpoint',
      'background_continuation',
      'foreground_chat',
    );
    const complete = vi.fn()
      .mockRejectedValueOnce(preempted)
      .mockResolvedValueOnce({ content: '<response></response>' });
    const { dependencies } = makeDependencies({
      record,
      recentEntries,
      tuning: {
        ...TEST_POST_TURN_TUNING,
        foregroundPreemptionDeferDelayMs: 2_345,
      },
    });
    const extractor = new RealMemoryExtractor(
      { complete } as unknown as LLMProviderPort,
      dependencies.sessionManager,
      {
        getMemoriesByChannel: vi.fn().mockResolvedValue([]),
      } as ConstructorParameters<typeof RealMemoryExtractor>[2],
      {
        embed: vi.fn().mockResolvedValue(new Float32Array(8)),
        embedBatch: vi.fn(),
        dims: 8,
      } as ConstructorParameters<typeof RealMemoryExtractor>[3],
      {
        emit: vi.fn().mockResolvedValue(undefined),
      } as ConstructorParameters<typeof RealMemoryExtractor>[4],
      {
        extractionInterval: 1,
        minImportance: 0,
        minConfidence: 0,
        minNovelty: 0,
        telemetryEnabled: true,
      },
    );
    dependencies.getMemoryExtractor = () => extractor;

    clearDiagnosticLogRingBufferForTests();
    const error = await executePostTurnBackgroundWork(execution, dependencies)
      .then(() => null)
      .catch((thrown: unknown) => thrown);

    expect(complete).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(BackgroundWorkDeferredError);
    if (!(error instanceof BackgroundWorkDeferredError)) {
      throw new Error('Expected foreground preemption to defer background work');
    }
    expect(error.reasonCode).toBe('foreground_active');
    expect(error.delayMs).toBe(2_345);
    // Yielding to a person's turn is the rule here, not a fault to report.
    expect(getRecentDiagnosticLogRecords().filter(entry => entry.level === 'error')).toEqual([]);

    await expect(executePostTurnBackgroundWork(execution, dependencies)).resolves.toBeUndefined();
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('maps a fence timeout to a bounded handler_failed retry without crossing an effect boundary', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const fixture = makeDependencies({ record });
    const timedOut = new Error('TurnRecord eligibility fence acquire timed out after 30000ms');
    timedOut.name = 'TurnRecordEligibilityFenceTimeoutError';
    fixture.withStableRecordedTurnEligibilitySnapshot.mockRejectedValueOnce(timedOut);

    await expect(executePostTurnBackgroundWork(execution, fixture.dependencies))
      .rejects.toEqual(expect.objectContaining<Partial<BackgroundWorkDeferredError>>({
        name: 'BackgroundWorkDeferredError',
        reasonCode: 'handler_failed',
        terminalReasonCode: 'handler_failed',
      }));

    expect(execution.effects.run).not.toHaveBeenCalled();
    expect(fixture.maybeExtract).not.toHaveBeenCalled();
  });

  it('hands the claim signal to the source fence so a lost lease unwinds the wait', async () => {
    const record = makeTurnRecord();
    const execution = makeExecution(record);
    const payload = {
      schemaVersion: 1,
      kind: 'intention_post_turn_hooks',
      source: execution.payload.source,
    } as const;
    const fixture = makeDependencies({ record });

    await executePostTurnBackgroundWork({
      payload,
      effects: execution.effects,
      signal: execution.signal,
      job: {
        ...execution.job,
        kind: payload.kind,
        payload,
        payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
      },
    }, fixture.dependencies);

    expect(fixture.withSourceRecordedTurnEligibilityFence).toHaveBeenCalledWith(
      record.channelId,
      record.sessionId,
      record.turnId,
      expect.any(Function),
      execution.signal,
    );
  });

  it('completes memory_extraction and auto_compaction when an earlier turn left an orphaned user entry without a TurnRecord', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bgw-orphaned-context-'));
    try {
      const channelId = 'api:orphaned-bgw';
      const store = openSessionStore(join(root, 'sessions'), {
        turnRecordEligibilityFence: {
          withTurnRecordEligibilityFence: async (_key, operation) => operation(),
          withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
        },
      });
      const sessionManager = new SessionManager(store, fromPartial({
        dataDir: root,
        companionDataDir: root,
        defaultContextWindow: 16_000,
        sessionMessageLimit: 30,
        compactionThresholdPct: 70,
        modelRoster: {
          chat: { provider: 'test', model: 'test', contextWindow: 16_000, maxTokens: 2_048 },
        },
      }));
      const orphanedTurnId = createTurnId();
      const orphanedEntryId = sessionManager.recordUserMessage(
        channelId,
        'uncompleted turn input before process crash',
        'user-a',
        'UserA',
        true,
        undefined,
        {
          turnId: orphanedTurnId,
          requestId: 'request-orphaned',
          sourceMessageId: 'msg-orphaned',
        },
      );
      expect(orphanedEntryId).not.toBeNull();

      const validTurnId = createTurnId();
      const userEntryId = sessionManager.recordUserMessage(
        channelId,
        'completed follow-up user input',
        'user-a',
        'UserA',
        true,
        undefined,
        {
          turnId: validTurnId,
          requestId: 'request-valid',
          sourceMessageId: 'msg-valid',
        },
      )!;
      const assistantEntryId = sessionManager.recordAssistantMessage(
        channelId,
        'completed follow-up assistant reply',
        undefined,
        true,
        undefined,
        {
          turnId: validTurnId,
          requestId: 'request-valid',
          sourceMessageId: 'msg-valid',
        },
      )!;
      const record = makeTurnRecord({
        turnId: validTurnId,
        requestId: 'request-valid',
        channelId,
        sessionId: channelId,
        userMessage: {
          role: 'user',
          content: 'completed follow-up user input',
          timestamp: 100,
          sessionEntryId: userEntryId,
          sourceMessageId: 'msg-valid',
        },
        assistantMessage: {
          role: 'assistant',
          content: 'completed follow-up assistant reply',
          timestamp: 200,
          sessionEntryId: assistantEntryId,
        },
      });
      await sessionManager.recordTurn(record);

      const extractedSnapshots: SessionEntry[][] = [];
      const maybeExtract = vi.fn(async (
        _channelId: string,
        _contactId: string | undefined,
        _turnId: string | undefined,
        _placeId: string | undefined,
        _icpCorrelation: unknown,
        _assertOwned: unknown,
        recentEntries: SessionEntry[],
      ) => {
        extractedSnapshots.push(recentEntries);
        return { memoryIds: [], concernIds: [], contactIds: [] };
      });
      const base = makeExecution(record);
      const source = {
        ...base.payload.source,
        userSessionEntryId: userEntryId,
        assistantSessionEntryId: assistantEntryId,
      };
      const extractionPayload: MemoryExtractionBackgroundPayload = {
        ...base.payload,
        source,
      };
      const fixture = makeDependencies({ record, maybeExtract });
      await executePostTurnBackgroundWork({
        ...base,
        payload: extractionPayload,
        job: {
          ...base.job,
          payload: extractionPayload,
          payloadFingerprint: fingerprintBackgroundWorkPayload(extractionPayload),
        },
      }, {
        ...fixture.dependencies,
        sessionManager,
      });

      expect(maybeExtract).toHaveBeenCalledOnce();
      expect(extractedSnapshots[0]?.map(entry => entry.id)).toEqual([userEntryId, assistantEntryId]);
      expect(extractedSnapshots[0]?.some(entry => entry.id === orphanedEntryId)).toBe(false);

      const compactionPayload: AutoCompactionBackgroundPayload = {
        schemaVersion: 1,
        kind: 'auto_compaction',
        source,
        systemPromptTokenCount: 100,
        memoriesTokenCount: 50,
      };
      await executePostTurnBackgroundWork({
        payload: compactionPayload,
        effects: base.effects,
        signal: base.signal,
        job: {
          ...base.job,
          kind: compactionPayload.kind,
          payload: compactionPayload,
          payloadFingerprint: fingerprintBackgroundWorkPayload(compactionPayload),
        },
      }, {
        ...fixture.dependencies,
        sessionManager,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('completes auto_compaction on a long session with >512 historical turns and an internal lane row in the tail', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bgw-long-compaction-'));
    try {
      const channelId = 'api:long-compaction';
      const store = openSessionStore(join(root, 'sessions'), {
        turnRecordEligibilityFence: {
          withTurnRecordEligibilityFence: async (_key, operation) => operation(),
          withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
        },
      });
      const sessionManager = new SessionManager(store, fromPartial({
        dataDir: root,
        companionDataDir: root,
        defaultContextWindow: 16_000,
        sessionMessageLimit: 30,
        compactionThresholdPct: 70,
        modelRoster: {
          chat: { provider: 'test', model: 'test', contextWindow: 16_000, maxTokens: 2_048 },
        },
      }));

      // Seed 520 historical turns (above MAX_TURN_RECORD_ELIGIBILITY_SNAPSHOT_FENCES = 512)
      // plus an internal non-conversational row near the tail.
      let lastUserEntryId = 0;
      let lastAssistantEntryId = 0;
      let lastTurnId = createTurnId();
      for (let index = 0; index < 520; index += 1) {
        if (index === 515) {
          sessionManager.appendSystemNote(channelId, 'internal runtime bookkeeping note');
        }
        const turnId = createTurnId();
        const requestId = `request-long-${index}`;
        const userText = `Historical turn ${index} user payload ` + 'context '.repeat(25);
        const assistantText = `Historical turn ${index} assistant payload ` + 'summary '.repeat(25);
        lastUserEntryId = sessionManager.recordUserMessage(
          channelId,
          userText,
          'user-a',
          'UserA',
          true,
          undefined,
          { turnId, requestId, sourceMessageId: requestId },
        )!;
        lastAssistantEntryId = sessionManager.recordAssistantMessage(
          channelId,
          assistantText,
          undefined,
          true,
          undefined,
          { turnId, requestId, sourceMessageId: requestId },
        )!;
        lastTurnId = turnId;
        if (index >= 500) {
          const rec = makeTurnRecord({
            turnId,
            requestId,
            channelId,
            sessionId: channelId,
            userMessage: {
              role: 'user',
              content: userText,
              timestamp: 100 + index,
              sessionEntryId: lastUserEntryId,
              sourceMessageId: requestId,
            },
            assistantMessage: {
              role: 'assistant',
              content: assistantText,
              timestamp: 200 + index,
              sessionEntryId: lastAssistantEntryId,
            },
          });
          await sessionManager.recordTurn(rec);
        }
      }

      const record = (await sessionManager.findRecordedTurn(channelId, lastTurnId))!;
      expect(record.turnId).toBe(lastTurnId);
      const base = makeExecution(record);
      const compactionPayload: AutoCompactionBackgroundPayload = {
        schemaVersion: 1,
        kind: 'auto_compaction',
        source: {
          ...base.payload.source,
          userSessionEntryId: lastUserEntryId,
          assistantSessionEntryId: lastAssistantEntryId,
        },
        systemPromptTokenCount: 100,
        memoriesTokenCount: 50,
      };
      const fixture = makeDependencies({ record });
      await executePostTurnBackgroundWork({
        payload: compactionPayload,
        effects: base.effects,
        signal: base.signal,
        job: {
          ...base.job,
          kind: compactionPayload.kind,
          payload: compactionPayload,
          payloadFingerprint: fingerprintBackgroundWorkPayload(compactionPayload),
        },
      }, {
        ...fixture.dependencies,
        sessionManager,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Every observed line is a turn of its own, and a snapshot may fence only 512 of them.
  it.each([
    { contextWindow: 200_000, linesPerReply: 300, words: 25 },
    { contextWindow: 1_000_000, linesPerReply: 700, words: 150 },
  ])('keeps compacting a room with $linesPerReply observed lines per reply at $contextWindow tokens', async ({
    contextWindow, linesPerReply, words,
  }) => {
    const root = mkdtempSync(join(tmpdir(), 'bgw-busy-room-'));
    try {
      const channelId = 'api:busy-room';
      const store = openSessionStore(join(root, 'sessions'), {
        turnRecordEligibilityFence: {
          withTurnRecordEligibilityFence: async (_key, operation) => operation(),
          withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
        },
      });
      const sessionManager = new SessionManager(store, fromPartial({
        dataDir: root,
        companionDataDir: root,
        defaultContextWindow: contextWindow,
        sessionHistoryBudgetPct: 6,
        compactionThresholdPct: 70,
        modelRoster: {
          chat: { provider: 'test', model: 'test', contextWindow, maxTokens: 4_096 },
        },
      }));
      const llmProvider = fromPartial<LLMProviderPort>({
        complete: async () => ({ content: 'Summary' }),
      });

      for (let reply = 1; reply <= 3; reply += 1) {
        for (let line = 0; line < linesPerReply; line += 1) {
          const requestId = `observed-${reply}-${line}`;
          sessionManager.recordUserMessage(
            channelId, 'garden '.repeat(words), 'guest', 'Guest', false, undefined,
            {
              turnId: createTurnId(),
              requestId,
              metadata: JSON.stringify({ type: 'observed_message', responseMode: 'observe' }),
            },
          );
        }
        const record = makeTurnRecord({
          turnId: createTurnId(), requestId: `request-${reply}`, channelId, sessionId: channelId,
        });
        const turn = { turnId: record.turnId, requestId: record.requestId };
        const userSessionEntryId = sessionManager.recordUserMessage(
          channelId, record.userMessage.content, 'user-a', 'UserA', false, undefined, turn,
        )!;
        const assistantSessionEntryId = sessionManager.recordAssistantMessage(
          channelId, record.assistantMessage!.content, undefined, false, undefined, turn,
        )!;
        await sessionManager.recordTurn(record);

        const execution = makeAutoCompactionExecution(record);
        await executePostTurnBackgroundWork({
          ...execution,
          payload: {
            ...execution.payload,
            source: { ...execution.payload.source, userSessionEntryId, assistantSessionEntryId },
          },
        }, { ...makeDependencies({ record }).dependencies, sessionManager, llmProvider });
      }

      expect(store.getCompactionSummaries(channelId).length).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
