import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventBus } from '../../../shared/event-bus.js';
import { SessionManager } from '../../session/manager.js';
import { SessionStore } from '../../../persistence/sessions/store.js';
import { normalizeTurnRecord } from '../../../persistence/sessions/turn-records.js';
import { createTurnId } from '../../turns/id.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import { DEFAULT_BACKGROUND_WORK_TUNING } from '../../../system/config/scheduler-config.js';
import { TurnSupportRuntime } from './turn-support-runtime.js';
import { IntrospectionTurnSensitivityDecisions } from '../../../faculties/introspection/turn-sensitivity.js';
import type { BackgroundWorkSupervisor } from '../background-work/supervisor.js';
import { resolveSessionEntryReflectionTurnProvenance } from '../../session/reflection-turn-provenance.js';
import type { Attachment, SubstrateMessage } from '../../../shared/contracts/runtime.js';
import { SubstrateAgent } from '../substrate-agent.js';
import { UserContinuityStore } from '../../session/continuity.js';
import {
  accumulateDisclosureSource,
  beginDisclosureAccumulation,
} from '../../cogsec/disclosure/decision.js';
import { DISCLOSURE_CLASSIFIER_VERSION } from '../../cogsec/disclosure/generation-lineage.js';
import {
  hashHealthEventSubject,
  type HealthEvent,
} from '../../../shared/contracts/health-event.js';
import {
  custodySnapshotRefForTurn,
  type CustodySnapshot,
  type CustodySnapshotStorePort,
} from '../../cogsec/disclosure/custody-snapshot.js';

function flushAsyncWork(): Promise<void> {
  return Promise.resolve().then(() => undefined);
}

function makeConfig(overrides?: Partial<SubstrateConfig>): SubstrateConfig {
  return {
    primaryModel: 'test-model',
    primaryProvider: 'test',
    extractionModel: 'test-model',
    extractionProvider: 'test',
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir: './data',
    databasePath: '',
    sessionHistoryBudgetPct: 6,
    memoryRetrievalBudgetPct: 2,
    sessionMessageLimit: 50,
    memoryRetrievalLimit: 15,
    extractionInterval: 5,
    primaryMaxTokens: 16_384,
    extractionMaxTokens: 8_192,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    memoryBudgetPct: 20,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    compactionEmotionalSalienceThresholdPct: 75,
    modelRoster: {
      chat: { model: 'test-model', provider: 'test', maxTokens: 16_384, contextWindow: 1_000 },
    },
    ...overrides,
  };
}

describe('TurnSupportRuntime role-envelope projections', () => {
  let dir: string;
  let store: SessionStore;
  let sessionManager: SessionManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'turn-support-runtime-'));
    store = new SessionStore(dir);
    sessionManager = new SessionManager(store, makeConfig({ dataDir: dir }));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('buildTurnRecord lifts promoted role-envelope refs from stored session previews', () => {
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: (text) => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    const channelId = 'api:runtime-role-envelope';
    const turnId = createTurnId();
    const requestId = 'runtime-role-envelope-turn';
    const timestamp = new Date('2026-03-17T14:00:00.000Z');

    const userSessionEntryId = sessionManager.recordUserMessage(
      channelId,
      'Please check in tomorrow if I disappear.',
      'user-1',
      'User',
      undefined,
      undefined,
      {
        turnId,
        requestId,
      },
    );
    const assistantSessionEntryId = sessionManager.recordAssistantMessage(
      channelId,
      'Queued a gentle follow-up reminder for tomorrow.',
      undefined,
      undefined,
      undefined,
      {
        turnId,
        requestId,
        roleEnvelopePreview: {
          schemaVersion: 1,
          envelopeId: 'env_runtime_projection_1',
          internalRole: 'outreach_candidate',
          summary: 'Queued a gentle follow-up reminder for tomorrow.',
          sourceStage: 'post_turn_appraisal',
          promotionTarget: 'turn_record_summary',
          promotedRef: 'turn_record_summary:env_runtime_projection_1',
        },
      },
    );

    const sessionReads = sessionManager.createCapturedSessionReads({
      logicalSessionId: channelId,
      sourceChannelId: channelId,
    });
    const record = sessionReads.run(() => runtime.buildTurnRecord({
      message: {
        id: requestId,
        channelId,
        channelType: 'api',
        authorId: 'user-1',
        authorName: 'User',
        content: 'Please check in tomorrow if I disappear.',
        timestamp,
      },
      turnSessionIdentity: {
        sourceChannelId: channelId,
        logicalSessionId: channelId,
      },
      turnId,
      requestId,
      startedAt: timestamp.getTime(),
      completedAt: timestamp.getTime() + 50,
      userSessionEntryId,
      assistantSessionEntryId,
      response: {
        content: 'Queued a gentle follow-up reminder for tomorrow.',
        channelId,
        metadata: {
          model: 'test-model',
          inputTokens: 42,
          outputTokens: 11,
          durationMs: 50,
        },
      },
      turnMessages: [],
      promptMode: 'default',
      promptText: 'System prompt',
      contextMessageCount: 2,
      memoryContextChars: 0,
      trustLevel: 'regular',
      speakerRole: 'user',
      retrievalProvenanceRefs: [],
    }, sessionReads));

    expect(record.roleEnvelopeRefs).toEqual(['turn_record_summary:env_runtime_projection_1']);
  });

  it('says in the stored record why the turn has no custody snapshot', () => {
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: (text) => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    const channelId = 'api:custody-absence';
    const turnSessionIdentity = { sourceChannelId: channelId, logicalSessionId: channelId };
    const sessionReads = sessionManager.createCapturedSessionReads(turnSessionIdentity);

    const record = sessionReads.run(() => runtime.buildTurnRecord({
      message: {
        id: 'custody-absence',
        channelId,
        channelType: 'api',
        authorId: 'user-1',
        authorName: 'User',
        content: 'Is the tram on time?',
        timestamp: new Date(1_800_000_000_000),
      },
      turnSessionIdentity,
      turnId: createTurnId(),
      requestId: 'custody-absence',
      startedAt: 1_800_000_000_000,
      completedAt: 1_800_000_000_050,
      userSessionEntryId: null,
      assistantSessionEntryId: null,
      model: 'test-model',
      turnMessages: [],
      promptMode: 'default',
      promptText: 'System prompt',
      trustLevel: 'regular',
      speakerRole: 'user',
      retrievalProvenanceRefs: [],
      custodySnapshotAbsence: 'write_failed',
    }, sessionReads));

    expect(normalizeTurnRecord(JSON.parse(JSON.stringify(record)), channelId).custodySnapshotAbsence)
      .toBe('write_failed');
  });

  it('records a redelivered message once and gives its turn the row of the interrupted attempt', () => {
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: text => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    const channelId = 'example-room';
    const message: SubstrateMessage = {
      id: 'message-1',
      channelId,
      channelType: 'discord',
      authorId: 'person-1',
      authorName: 'Example Person',
      content: 'Are you there?',
      timestamp: new Date('2026-03-02T00:00:00.000Z'),
    };
    const record = (delivered: SubstrateMessage) => runtime.recordUserMessage(
      delivered,
      { logicalSessionId: channelId, sourceChannelId: channelId },
      createTurnId(),
      delivered.id,
      'regular',
      undefined,
      undefined,
      'human',
    );
    const redelivered = { ...message, routing: { redelivered: true as const } };

    const interrupted = record(message);
    expect(interrupted).not.toBeNull();
    expect(record(redelivered)).toBe(interrupted);
    expect(sessionManager.getRecentSessionEntries(channelId, 10)).toHaveLength(1);

    // Interrupted before the first attempt recorded it: the redelivery does.
    expect(record({ ...redelivered, id: 'message-2' })).not.toBe(interrupted);
    expect(sessionManager.getRecentSessionEntries(channelId, 10)).toHaveLength(2);
  });

  it('keeps the names of the attachments of a reply with the recorded reply', () => {
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: text => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    const channelId = 'example-room';
    const record = (id: string, attachments: Attachment[]) => runtime.recordAssistantMessage(
      {
        id,
        channelId,
        channelType: 'discord',
        authorId: 'person-1',
        authorName: 'Example Person',
        content: 'Draw a cat.',
        timestamp: new Date('2026-03-02T00:00:00.000Z'),
      },
      { logicalSessionId: channelId, sourceChannelId: channelId },
      createTurnId(),
      id,
      `reply to ${id}`,
      'regular',
      undefined,
      undefined,
      undefined,
      undefined,
      attachments,
    );
    const find = (id: string) => SubstrateAgent.prototype.findRecordedReply.call(
      fromAny({ sessionManager }),
      channelId,
      id,
    );

    record('message-1', [{
      url: 'https://images.example.test/cat.png', contentType: 'image/png', name: 'cat.png',
    }]);
    record('message-2', []);
    expect(find('message-1')).toEqual({ content: 'reply to message-1', attachmentNames: ['cat.png'] });
    expect(find('message-2')).toEqual({ content: 'reply to message-2', attachmentNames: [] });
    expect(find('message-3')).toBeNull();
  });

  it('persists scheduler-authored reflection stage provenance on the durable continuity row', () => {
    sessionManager.continuityStore = new UserContinuityStore(join(dir, 'continuity'));
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: text => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    const channelId = 'internal:reflection:daily-review';
    const message: SubstrateMessage = {
      id: 'reflection-daily-review-request',
      channelId,
      channelType: 'terminal',
      authorId: 'scheduler',
      authorName: 'Daily Review',
      content: 'Reflect on the day.',
      timestamp: new Date('2026-07-16T00:00:00.000Z'),
      routing: {
        reflectionTurn: {
          schemaVersion: 1,
          stage: 'tool_grounding',
          templateId: 'daily-review',
          mode: 'deliberation',
        },
      },
    };

    runtime.recordAssistantMessage(
      message,
      { sourceChannelId: channelId, logicalSessionId: channelId },
      createTurnId(),
      message.id,
      'I found that Alice prefers blue. I like having that evidence available.',
      'trusted',
      'contact-primary',
    );

    expect(store.count(channelId)).toBe(0);
    const assistantEntry = sessionManager.continuityStore.getRecent('contact-primary', 1)[0];
    expect(assistantEntry.role).toBe('assistant');
    expect(resolveSessionEntryReflectionTurnProvenance(assistantEntry)).toEqual({
      schemaVersion: 1,
      stage: 'tool_grounding',
      templateId: 'daily-review',
      mode: 'deliberation',
    });
  });

  it('consumes only a companion-owned current-turn sensitivity decision into durable privacy provenance', () => {
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: (text) => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    const decisions = new IntrospectionTurnSensitivityDecisions();
    runtime.setIntrospectionTurnSensitivityDecisions(decisions);
    const turnId = createTurnId();
    const requestId = 'runtime-audit-sensitivity-turn';
    decisions.mark({ turnId, requestId, sensitivity: 'non_intimate' });
    const input = {
      message: {
        id: requestId,
        channelId: 'api:public-room',
        channelType: 'api' as const,
        authorId: 'user-1',
        authorName: 'User',
        content: 'Compare these public project plans.',
        timestamp: new Date('2026-07-13T14:00:00.000Z'),
        isDirectMessage: false,
        routing: { channelPrivacy: 'public' as const },
      },
      turnSessionIdentity: {
        sourceChannelId: 'api:public-room',
        logicalSessionId: 'api:public-room',
      },
      turnId,
      requestId,
      startedAt: 1_773_669_600_000,
      completedAt: 1_773_669_600_050,
      userSessionEntryId: null,
      assistantSessionEntryId: null,
      response: {
        content: 'I would compare cost and reversibility first.',
        channelId: 'api:public-room',
        metadata: {
          model: 'test-model',
          inputTokens: 10,
          outputTokens: 10,
          durationMs: 50,
        },
      },
      turnMessages: [],
      promptMode: 'default' as const,
      promptText: 'System prompt',
      contextMessageCount: 1,
      memoryContextChars: 0,
      trustLevel: 'regular' as const,
      speakerRole: 'user' as const,
      retrievalProvenanceRefs: [],
    };

    const sessionReads = sessionManager.createCapturedSessionReads(input.turnSessionIdentity);
    expect(sessionReads.run(
      () => runtime.buildTurnRecord(input, sessionReads),
    ).auditPrivacy).toMatchObject({
      contentMode: 'verbatim_public',
      contentSensitivity: 'non_intimate',
      contentSensitivityActor: { kind: 'companion', turnId, requestId },
    });
    expect(sessionReads.run(
      () => runtime.buildTurnRecord(input, sessionReads),
    ).auditPrivacy).toMatchObject({
      contentMode: 'emotional_signal_only',
      contentSensitivity: 'ambiguous',
    });
  });

  it('keeps a reset logical conversation separate from its physical channel', () => {
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: (text) => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    const sourceChannelId = 'discord:guild:reset-room';
    const reset = sessionManager.resetSourceChannelSession({
      sourceChannelId,
      actor: 'operator',
      reason: 'start a clean logical conversation',
      mode: 'fresh_split',
    });
    const correlation = runtime.buildTurnCorrelation({
      id: 'root-initiation-message',
      channelId: sourceChannelId,
      channelType: 'discord',
      authorId: 'user-1',
      authorName: 'User',
      content: 'new conversation',
      timestamp: new Date('2026-07-14T00:00:00.000Z'),
    }, 'chat', createTurnId(), 'root-initiation-message', reset.newLogicalSessionId);

    expect(correlation).toMatchObject({
      sessionId: reset.newLogicalSessionId,
      conversationId: reset.newLogicalSessionId,
      rootInitiationId: 'root-initiation-message',
      channelId: sourceChannelId,
    });
    expect(correlation.sessionId).not.toBe(correlation.channelId);
  });

  it('writes every turn transcript role and system note to the captured owner after a route reset', () => {
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: text => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    const sourceChannelId = 'discord:guild:captured-write-owner';
    const turnStartRoute = sessionManager.resetSourceChannelSession({
      sourceChannelId,
      actor: 'test',
      reason: 'establish turn-start owner',
      mode: 'fresh_split',
    });
    const turnSessionIdentity = {
      sourceChannelId,
      logicalSessionId: turnStartRoute.newLogicalSessionId,
    };
    const futureRoute = sessionManager.resetSourceChannelSession({
      sourceChannelId,
      actor: 'test',
      reason: 'move only future turns',
      mode: 'fresh_split',
    });
    const turnId = createTurnId();
    const message = {
      id: 'captured-write-owner-turn',
      channelId: sourceChannelId,
      channelType: 'discord' as const,
      authorId: 'user-1',
      authorName: 'User',
      content: 'Old-turn user row.',
      timestamp: new Date('2026-07-16T00:00:00.000Z'),
      isDirectMessage: false,
    };

    runtime.recordUserMessage(
      message,
      turnSessionIdentity,
      turnId,
      message.id,
      'regular',
      undefined,
      undefined,
      'human',
    );
    runtime.recordSystemMessage(
      { ...message, authorId: 'system:test', authorName: 'System' },
      turnSessionIdentity,
      turnId,
      message.id,
      'Old-turn system row.',
    );
    runtime.recordToolObservations(
      message,
      turnSessionIdentity,
      turnId,
      message.id,
      [{
        role: 'toolResult',
        toolCallId: 'captured-owner-tool',
        toolName: 'contact',
        content: [{ type: 'text', text: 'Old-turn tool row.' }],
        isError: false,
      }],
      'regular',
    );
    runtime.recordAssistantMessage(
      message,
      turnSessionIdentity,
      turnId,
      message.id,
      'Old-turn assistant row.',
      'regular',
    );
    sessionManager.appendSystemNote(
      turnSessionIdentity.logicalSessionId,
      'Old-turn internal note.',
      'test',
      turnSessionIdentity.sourceChannelId,
    );

    const capturedEntries = sessionManager.getRecentSessionEntries(
      turnSessionIdentity.logicalSessionId,
      10,
    );
    expect(capturedEntries.map(entry => entry.role)).toEqual([
      'user',
      'system',
      'tool',
      'assistant',
      'system',
    ]);
    expect(capturedEntries.every(entry => entry.originChannelId === sourceChannelId)).toBe(true);
    expect(sessionManager.getRecentSessionEntries(futureRoute.newLogicalSessionId, 10)).toEqual([]);
  });
});

describe('TurnSupportRuntime durable background work delegation', () => {
  it('delegates enqueue and foreground lifecycle to the per-session supervisor', async () => {
    const lease = {
      id: 'lease-1',
      logicalSessionId: 'session-a',
      ready: Promise.resolve(),
      signal: new AbortController().signal,
    };
    const enqueue = vi.fn(async () => undefined);
    const beginForeground = vi.fn(() => lease);
    const endForeground = vi.fn();
    const supervisor = { enqueue, beginForeground, endForeground } as unknown as BackgroundWorkSupervisor;
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager: {} as SessionManager,
      backgroundWorkSupervisor: supervisor,
      backgroundWorkMaxAttempts: DEFAULT_BACKGROUND_WORK_TUNING.postTurn.maxAttempts,
      hashPromptText: (text) => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });

    await runtime.enqueuePostTurnBackgroundWork([]);
    const foregroundLease = runtime.beginForegroundBackgroundWork('session-a');
    await runtime.endForegroundBackgroundWork(foregroundLease);

    expect(enqueue).toHaveBeenCalledWith([]);
    expect(beginForeground).toHaveBeenCalledWith('session-a');
    expect(endForeground).toHaveBeenCalledWith(lease);
  });

  it('fails closed when durable enqueue is not configured', async () => {
    const runtime = new TurnSupportRuntime({
      eventBus: new EventBus(),
      sessionManager: {} as SessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: (text) => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    await expect(runtime.enqueuePostTurnBackgroundWork([])).rejects.toThrow(
      'Durable background work supervisor is not configured',
    );
  });
});

describe('TurnSupportRuntime intentional no-reply decisions', () => {
  it('records, emits, and consumes a turn-scoped no-reply audit decision', async () => {
    const eventBus = new EventBus();
    const telemetry: Array<Record<string, unknown>> = [];
    eventBus.on('agent.no_reply.intentional', (event) => {
      telemetry.push(event);
    });
    const runtime = new TurnSupportRuntime({
      eventBus,
      sessionManager: {} as SessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: (text) => `hash:${text.length}`,
      resolveContextWindow: () => 1_000,
    });
    const turnId = createTurnId();
    runtime.setActiveTurnContext(
      {
        turnId,
        requestId: 'request-no-reply',
        channelId: 'api:no-reply',
        callType: 'chat',
        purpose: 'agent.turn',
      },
      null,
      null,
      {
        sourceChannelId: 'api:no-reply',
        logicalSessionId: 'session:no-reply',
      },
    );

    const decision = runtime.recordIntentionalNoReplyDecision({
      source: 'response_control_tool',
      toolCallId: 'tool-call-1',
      reason: 'user is resting',
    });
    await flushAsyncWork();

    expect(decision).toMatchObject({
      schemaVersion: 1,
      disposition: 'intentional_no_reply',
      source: 'response_control_tool',
      auditId: `no-reply:${turnId}:tool-call-1`,
      turnId,
      requestId: 'request-no-reply',
      channelId: 'api:no-reply',
      toolCallId: 'tool-call-1',
      reason: 'user is resting',
    });
    expect(telemetry).toContainEqual(expect.objectContaining({
      auditId: `no-reply:${turnId}:tool-call-1`,
      turnId,
      requestId: 'request-no-reply',
      channelId: 'api:no-reply',
      purpose: 'agent.no_reply.intentional',
    }));
    expect(runtime.consumeIntentionalNoReplyDecision(turnId)).toEqual(decision);
    expect(runtime.consumeIntentionalNoReplyDecision(turnId)).toBeNull();
  });
});

describe('TurnSupportRuntime custody snapshots (psfn-framework-ccgdz.1)', () => {
  const TURN_ID = createTurnId({ requestId: 'request-custody', channelId: 'api:custody' });
  const REQUEST_ID = 'request-custody';

  function lineageFor(refs: readonly string[]) {
    let lineage = beginDisclosureAccumulation({
      generationContextRef: custodySnapshotRefForTurn(TURN_ID),
      classifierVersion: DISCLOSURE_CLASSIFIER_VERSION,
      classifiedAt: new Date(1_800_000_000_000).toISOString(),
    });
    for (const ref of refs) {
      lineage = accumulateDisclosureSource(lineage, {
        ref,
        sensitivity: 'personal',
        permittedDestinations: [],
        classified: true,
      });
    }
    return lineage;
  }

  /** Collects the content-free health envelopes this seam publishes. */
  function healthEvents() {
    const eventBus = new EventBus();
    const emitted: HealthEvent[] = [];
    eventBus.on('runtime.health.event', async (payload) => { emitted.push(payload.event); });
    return {
      eventBus,
      // The emitter is fire-and-forget, so let its microtasks land first.
      settled: async (): Promise<HealthEvent[]> => {
        await new Promise(resolve => setTimeout(resolve, 0));
        return emitted;
      },
    };
  }

  function makeRuntime(store?: CustodySnapshotStorePort, eventBus = new EventBus()) {
    return new TurnSupportRuntime({
      eventBus,
      sessionManager: {} as unknown as SessionManager,
      backgroundWorkSupervisor: null,
      hashPromptText: text => `hash:${text.length}`,
      resolveContextWindow: () => 4_096,
      ...(store ? { custodySnapshotStore: store } : {}),
    });
  }

  it('writes the folded lineage and returns the lineage key as the record ref', async () => {
    const recorded: CustodySnapshot[] = [];
    const runtime = makeRuntime({
      record: async (snapshot) => { recorded.push(snapshot); return 'recorded'; },
      getByGenerationContextRef: async () => null,
      recordContextManifest: async () => 'recorded',
      getContextManifestByGenerationContextRef: async () => null,
      close: async () => undefined,
    });

    const ref = await runtime.recordTurnCustodySnapshot({
      lineage: lineageFor(['memory:mem-1']),
      turnId: TURN_ID,
      requestId: REQUEST_ID,
    });

    expect(ref).toEqual({ ref: `turn:${TURN_ID}` });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ turnId: TURN_ID, sourceCount: 1 });
  });

  it('keeps the stored fold and names the divergence rather than claiming its ref', async () => {
    const events = healthEvents();
    const runtime = makeRuntime({
      record: async () => 'diverged',
      getByGenerationContextRef: async () => null,
      recordContextManifest: async () => 'recorded',
      getContextManifestByGenerationContextRef: async () => null,
      close: async () => undefined,
    }, events.eventBus);

    // The FIRST snapshot stands, so this turn may not point at it as proof.
    await expect(runtime.recordTurnCustodySnapshot({
      lineage: lineageFor(['memory:mem-1']),
      turnId: TURN_ID,
      requestId: REQUEST_ID,
    })).resolves.toEqual({ absenceReason: 'diverged' });
    await expect(events.settled()).resolves.toMatchObject([{
      code: 'custody_snapshot_write_failed',
      severity: 'degraded',
      provenance: { component: 'persistence', process: 'agent' },
    }]);
  });

  it('names a failed custody write and raises it on the health plane', async () => {
    const events = healthEvents();
    const runtime = makeRuntime({
      record: async () => { throw new Error('custody store unavailable'); },
      getByGenerationContextRef: async () => null,
      recordContextManifest: async () => 'recorded',
      getContextManifestByGenerationContextRef: async () => null,
      close: async () => undefined,
    }, events.eventBus);

    // The turn does not fail; the loss becomes an operator-visible observation.
    await expect(runtime.recordTurnCustodySnapshot({
      lineage: lineageFor(['memory:mem-1']),
      turnId: TURN_ID,
      requestId: REQUEST_ID,
    })).resolves.toEqual({ absenceReason: 'write_failed' });
    const emitted = await events.settled();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ code: 'custody_snapshot_write_failed' });
    // Content-free: the subject is the failure MODE, never the turn, so a store
    // that is down accumulates into one episode instead of one per turn.
    expect(JSON.stringify(emitted[0])).not.toContain(TURN_ID);
    expect(emitted[0]?.provenance.subjectHash)
      .toBe(hashHealthEventSubject('custody_snapshot:write_failed'));
  });

  it('records nothing, claims nothing, and pages nobody when no store is wired', async () => {
    const events = healthEvents();
    await expect(makeRuntime(undefined, events.eventBus).recordTurnCustodySnapshot({
      lineage: lineageFor([]),
      turnId: TURN_ID,
      requestId: REQUEST_ID,
    })).resolves.toEqual({ absenceReason: 'no_custody_store' });
    // An unwired deployment is not a fault, so it never reaches the health plane.
    await expect(events.settled()).resolves.toEqual([]);
  });
});
