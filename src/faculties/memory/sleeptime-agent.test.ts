import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect, vi } from 'vitest';
import { SessionStore } from '../../persistence/sessions/store.js';
import type { InferredPostTurnAction, SubstrateMessage, AgentResponse } from '../../shared/contracts/runtime.js';
import { EventBus } from '../../shared/event-bus.js';
import {
  RUNTIME_FALLBACK_NOTICE_SIGNATURE,
  RUNTIME_FALLBACK_NOTICE_TEMPLATES,
} from '../../shared/runtime-fallback-provenance.js';
import { Scheduler } from '../../core/scheduler/scheduler.js';
import { wirePostTurnActionRuntime } from '../../app/startup/composition/post-turn-actions.js';
import { CoreMemoryStore } from '../core-memory/store.js';
import { coreMemoryChannelScope } from '../core-memory/store.js';
import type { EpisodicProcessingRestWindowConfig } from '../../system/config/scheduler-config.js';
import {
  SleeptimeMemoryAgent,
  SLEEPTIME_MEMORY_ACTION_KIND,
  type SleeptimeMemoryAgentOptions,
} from './sleeptime-agent.js';
import { collectDisclosureMemorySources } from './retrieval/active-context-refresh.js';
import type { ScoredMemory } from './retrieval/types.js';
import type { PurrMemory, MemoryProvenance } from './types.js';
import {
  resetRuntimeChannelClassificationEpochs,
  setRuntimeChannelClassificationEpochs,
} from '../../system/trust/runtime-classification-epochs.js';
import { DEMOTION_EPOCH_NOTICE_VERSION } from '../../system/trust/context-envelope.js';
import { destinationEpochEligible } from '../../core/cogsec/disclosure/decision.js';
import { createTestPostgresIntentionPorts } from '../../test-support/postgres-intention-ports.js';
import { embodyEntry } from '../../test-support/embody-entry.js';
import type { DisclosureDestinationConstraint } from '../../core/cogsec/disclosure/contracts.js';
import type {
  ClaimedConversationalActivityWorkItem,
  ConversationalActivityWorkItem,
  ConversationalActivityWorksetPort,
} from '../../core/session/conversational-activity-workset.js';
import { classifyMemorySubject } from './subject-classification.js';
import {
  clearDiagnosticLogRingBufferForTests,
  getRecentDiagnosticLogRecords,
} from '../../shared/logger.js';

/** A session indexed under one journal chain (d5e0p.8). */
function singleJournalSession(sessionId: string): { channelId: string; sessionIds: string[] } {
  return { channelId: sessionId, sessionIds: [sessionId] };
}


/** start == end means the window covers the whole day. */
function alwaysOpenRestWindow(): EpisodicProcessingRestWindowConfig {
  return {
    enabled: true,
    startLocalTime: '00:00',
    endLocalTime: '00:00',
    timeZone: 'UTC',
    inactivityThresholdMinutes: 60,
  };
}

function nightRestWindow(): EpisodicProcessingRestWindowConfig {
  return {
    enabled: true,
    startLocalTime: '00:00',
    endLocalTime: '09:00',
    timeZone: 'UTC',
    inactivityThresholdMinutes: 60,
  };
}

function makeMessage(channelId = 'terminal:test'): SubstrateMessage {
  return {
    id: 'msg-1',
    channelId,
    channelType: 'terminal',
    authorId: 'user-1',
    authorName: 'User',
    content: 'hello',
    timestamp: new Date(),
  };
}

function makeResponse(channelId = 'terminal:test'): AgentResponse {
  return {
    content: 'ok',
    channelId,
    metadata: {
      model: 'mock-model',
      inputTokens: 1,
      outputTokens: 1,
      durationMs: 1,
    },
  };
}

function makeSleeptimeAction(overrides: Partial<InferredPostTurnAction> = {}): InferredPostTurnAction {
  return {
    id: 'sleeptime-action-1',
    kind: SLEEPTIME_MEMORY_ACTION_KIND,
    payload: { sessionId: 'terminal:test' },
    dedupeKey: `${SLEEPTIME_MEMORY_ACTION_KIND}:terminal:test`,
    channelId: 'terminal:test',
    sourceMessageId: 'msg-1',
    inferredAt: Date.now(),
    ...overrides,
  };
}

function makeReviewAgent(content: string) {
  return { handleMessage: vi.fn(async () => ({ content })) };
}

function makeConversationalWorkset(
  logicalSessionId = 'terminal:test',
  occurredAtMs = 1,
  revision = Number.MAX_SAFE_INTEGER,
  activityKind?: ConversationalActivityWorkItem['activityKind'],
): ConversationalActivityWorksetPort {
  const item: ConversationalActivityWorkItem = {
    purpose: 'sleeptime_consolidation',
    logicalSessionId,
    revision,
    activityKind: activityKind ?? (logicalSessionId.startsWith('free-time:')
      ? 'experiential_free_time'
      : 'direct_message'),
    occurredAtMs,
    checkpointRevision: 0,
    completedStages: [],
  };
  let complete = false;
  return {
    enumerate: vi.fn(async () => complete ? [] : [{ ...item, completedStages: [...item.completedStages] }]),
    claim: vi.fn(async input => {
      if (item.claimantId || input.revision !== item.revision) return null;
      item.claimantId = input.claimantId;
      item.claimedAtMs = 1;
      return { ...item, completedStages: [...item.completedStages] } as ClaimedConversationalActivityWorkItem;
    }),
    resumeClaim: vi.fn(async input => item.claimantId === input.claimantId
      ? { ...item, completedStages: [...item.completedStages] } as ClaimedConversationalActivityWorkItem
      : null),
    checkpointStage: vi.fn(async input => {
      item.completedStages.push(input.stage);
    }),
    recordFailure: vi.fn(async input => {
      item.lastFailure = { stage: input.stage, message: input.message, failedAtMs: 2 };
    }),
    checkpoint: vi.fn(async () => {
      complete = true;
    }),
  };
}

/**
 * Wrap a captured producer provenance in a synthetic retrieved memory so the real
 * disclosure collector resolves its source-channel epoch (ca980). `extractedAt`
 * is deliberately set post-demotion to mirror deferred extraction; the collector
 * must ignore it and anchor to `provenance.sourceConversationAt`.
 */
function synthMemory(provenance: MemoryProvenance, extractedAt: number): ScoredMemory {
  const memory: PurrMemory = {
    id: 'mem-synth',
    text: 'synthetic',
    type: 'semantic',
    importance: 0.6,
    confidence: 0.8,
    emotionalValence: 0,
    salience: 0.6,
    sourceRef: 'source:test',
    extractedAt,
    lastAccessed: extractedAt,
    accessCount: 0,
    tags: [],
    sensitivity: 'public',
    provenance,
  };
  return { memory } as unknown as ScoredMemory;
}

function makeEpisodeReader(episodes: unknown[] = []) {
  return { searchByTime: vi.fn(() => episodes as never) };
}

function deferredIdleGate(): {
  reached: Promise<void>;
  release: () => void;
  wait: () => Promise<void>;
} {
  let markReached = () => {};
  let release = () => {};
  const reached = new Promise<void>(resolve => {
    markReached = resolve;
  });
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  return {
    reached,
    release,
    wait: async () => {
      markReached();
      await released;
    },
  };
}

describe('SleeptimeMemoryAgent', () => {
  function makeCoreMemoryStore() {
    return {
      getSnapshot: vi.fn().mockReturnValue({
        version: 1,
        updatedAt: '2026-03-01T00:00:00.000Z',
        blocks: {
          persona: { label: 'persona', content: '', maxChars: 2400 },
          human: { label: 'human', content: '', maxChars: 2400, trustLevel: 'trusted' },
          goals: { label: 'goals', content: '', maxChars: 1600 },
        },
      }),
      rethink: vi.fn(),
    };
  }

  function makeAgentOptions(overrides: Partial<SleeptimeMemoryAgentOptions> = {}): SleeptimeMemoryAgentOptions {
    return {
      agent: makeReviewAgent('{}'),
      episodicStore: makeEpisodeReader(),
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([]),
      },
      conversationalActivityWorkset: makeConversationalWorkset(),
      coreMemoryStore: makeCoreMemoryStore(),
      resolvedConcernStore: { listRecentlyResolvedConcerns: vi.fn().mockResolvedValue([]) },
      memoryWriter: { write: vi.fn() },
      sleepConsolidator: { run: vi.fn().mockResolvedValue({ reviewedEpisodes: 0 }) },
      arcWeaver: { run: vi.fn().mockResolvedValue({ ran: false }) },
      dreamMeaningPass: { run: vi.fn().mockResolvedValue({ ran: false }) },
      sleeptimeWikiPass: { run: vi.fn().mockResolvedValue({ ran: false }) },
      restWindow: alwaysOpenRestWindow(),
      ...overrides,
    };
  }

  it('fails closed at construction without a rest-window config', () => {
    const options = makeAgentOptions();
    delete (options as Partial<SleeptimeMemoryAgentOptions>).restWindow;
    expect(() => new SleeptimeMemoryAgent(options)).toThrow(
      /requires a rest-window config.*must not run from turn cadence/s,
    );
  });

  it('fails closed at construction when an ordered sleeptime pass is missing', () => {
    const options = makeAgentOptions();
    delete (options as Partial<SleeptimeMemoryAgentOptions>).dreamMeaningPass;
    expect(() => new SleeptimeMemoryAgent(options)).toThrow(
      /requires every ordered pass.*dreamMeaningPass/s,
    );
  });

  it('exposes no turn-cadence inference surface (heavy passes unreachable from turns)', () => {
    const agent = new SleeptimeMemoryAgent(makeAgentOptions());
    const surface = agent as unknown as Record<string, unknown>;
    expect(surface.inferPostTurnAction).toBeUndefined();
    expect(surface.inferPostTurnActions).toBeUndefined();
    expect(typeof surface.inferIdlePostTurnActions).toBe('function');
  });

  it('performs zero LLM or heavy-pass calls when the durable workset has no changes', async () => {
    const reviewAgent = makeReviewAgent('{}');
    const sleepConsolidator = { run: vi.fn() };
    const arcWeaver = { run: vi.fn() };
    const dreamMeaningPass = { run: vi.fn() };
    const sleeptimeWikiPass = { run: vi.fn() };
    const emptyWorkset = {
      ...makeConversationalWorkset(),
      enumerate: vi.fn(async () => []),
    };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      conversationalActivityWorkset: emptyWorkset,
      sleepConsolidator,
      arcWeaver,
      dreamMeaningPass,
      sleeptimeWikiPass,
    }));

    await expect(agent.execute(makeSleeptimeAction())).resolves.toEqual({
      outcome: 'complete',
      completedSessions: 0,
      remainingSessions: 0,
    });
    expect(reviewAgent.handleMessage).not.toHaveBeenCalled();
    expect(sleepConsolidator.run).not.toHaveBeenCalled();
    expect(arcWeaver.run).not.toHaveBeenCalled();
    expect(dreamMeaningPass.run).not.toHaveBeenCalled();
    expect(sleeptimeWikiPass.run).not.toHaveBeenCalled();
  });

  it('infers one companion sleeptime action for quiet changed sessions', async () => {
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([]),
      listRecentSessions: vi.fn().mockReturnValue([
        {
          channelId: 'terminal:alpha',
          channelType: 'terminal',
          messageCount: 10,
          lastActivityAt: Date.parse('2026-03-16T01:00:00.000Z'),
          lastRole: 'user',
        },
      ]),
    };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      sessionManager,
      conversationalActivityWorkset: makeConversationalWorkset(
        'terminal:alpha',
        Date.parse('2026-03-16T01:00:00.000Z'),
      ),
      restWindow: nightRestWindow(),
    }));

    const actions = await agent.inferIdlePostTurnActions({
      nowMs: Date.parse('2026-03-16T03:30:00.000Z'),
    });

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: SLEEPTIME_MEMORY_ACTION_KIND,
      dedupeKey: `${SLEEPTIME_MEMORY_ACTION_KIND}:companion`,
      payload: {
        trigger: 'idle_rest_window',
        lastUserActivityAtMs: Date.parse('2026-03-16T01:00:00.000Z'),
      },
    });
  });

  it('does not infer sleeptime actions for testing sessions', async () => {
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([]),
      listRecentSessions: vi.fn().mockReturnValue([
        {
          channelId: 'terminal:testing:rest-window-probe',
          channelType: 'terminal',
          messageCount: 10,
          lastActivityAt: Date.parse('2026-03-16T01:00:00.000Z'),
          lastRole: 'user',
        },
      ]),
    };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      sessionManager,
      conversationalActivityWorkset: makeConversationalWorkset(
        'terminal:testing:rest-window-probe',
        Date.parse('2026-03-16T01:00:00.000Z'),
      ),
      restWindow: nightRestWindow(),
    }));

    await expect(agent.inferIdlePostTurnActions({
      nowMs: Date.parse('2026-03-16T03:30:00.000Z'),
    })).resolves.toEqual([]);
  });

  it('skips queued testing-session work before transcript, durable memory, orientation, wiki, dream, or arc activity', async () => {
    const reviewAgent = makeReviewAgent('{}');
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([{
        id: 1,
        channelId: 'terminal:testing:queued-rest-window-probe',
        role: 'user' as const,
        content: 'This fixture must never become durable memory.',
        timestamp: Date.now(),
      }]),
    };
    const coreMemoryStore = makeCoreMemoryStore();
    const memoryWriter = { write: vi.fn() };
    const sleepConsolidator = { run: vi.fn() };
    const arcWeaver = { run: vi.fn() };
    const dreamMeaningPass = { run: vi.fn() };
    const sleeptimeWikiPass = { run: vi.fn() };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      sessionManager,
      coreMemoryStore,
      memoryWriter,
      sleepConsolidator,
      arcWeaver,
      dreamMeaningPass,
      sleeptimeWikiPass,
      conversationalActivityWorkset: makeConversationalWorkset(
        'terminal:testing:queued-rest-window-probe',
      ),
    }));

    await agent.execute(makeSleeptimeAction({
      channelId: 'terminal:testing:queued-rest-window-probe',
      payload: { sessionId: 'terminal:testing:queued-rest-window-probe' },
    }));

    expect(sessionManager.getRecentMessagesAtOrBefore).not.toHaveBeenCalled();
    expect(sleepConsolidator.run).not.toHaveBeenCalled();
    expect(arcWeaver.run).not.toHaveBeenCalled();
    expect(dreamMeaningPass.run).not.toHaveBeenCalled();
    expect(sleeptimeWikiPass.run).not.toHaveBeenCalled();
    expect(reviewAgent.handleMessage).not.toHaveBeenCalled();
    expect(coreMemoryStore.getSnapshot).not.toHaveBeenCalled();
    expect(coreMemoryStore.rethink).not.toHaveBeenCalled();
    expect(memoryWriter.write).not.toHaveBeenCalled();
  });

  it('ignores recent ineligible work without gating or retry-blocking a quiet valid session', async () => {
    const quietAtMs = Date.parse('2026-03-16T01:00:00.000Z');
    const nowMs = Date.parse('2026-03-16T03:30:00.000Z');
    const testingId = 'terminal:testing:recent-probe';
    const validId = 'terminal:valid';
    const items: ConversationalActivityWorkItem[] = [
      {
        purpose: 'sleeptime_consolidation',
        logicalSessionId: testingId,
        revision: 1,
        activityKind: 'direct_message',
        occurredAtMs: nowMs,
        checkpointRevision: 0,
        completedStages: [],
      },
      {
        purpose: 'sleeptime_consolidation',
        logicalSessionId: validId,
        revision: 1,
        activityKind: 'direct_message',
        occurredAtMs: quietAtMs,
        checkpointRevision: 0,
        completedStages: [],
      },
    ];
    const completed = new Set<string>();
    const workset: ConversationalActivityWorksetPort = {
      enumerate: vi.fn(async () => items.filter(item => !completed.has(item.logicalSessionId))),
      claim: vi.fn(async input => ({
        ...items.find(item => item.logicalSessionId === input.logicalSessionId)!,
        claimantId: input.claimantId,
        claimedAtMs: nowMs,
      })),
      resumeClaim: vi.fn(async () => null),
      checkpointStage: vi.fn(async () => undefined),
      recordFailure: vi.fn(async () => undefined),
      checkpoint: vi.fn(async input => {
        completed.add(input.logicalSessionId);
      }),
    };
    const sleepConsolidator = { run: vi.fn() };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: makeReviewAgent(JSON.stringify({
        orient: {
          persona: 'This quiet valid session should still drain.',
          human: 'This quiet valid session should still drain.',
          goals: 'This quiet valid session should still drain.',
        },
        memory_writes: [],
      })),
      now: () => nowMs,
      restWindow: nightRestWindow(),
      conversationalActivityWorkset: workset,
      sessionManager: {
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([{
          id: 1,
          channelId: validId,
          role: 'user',
          content: 'This quiet valid session should still drain.',
          timestamp: quietAtMs,
        }]),
      },
      sleepConsolidator,
    }));

    await expect(agent.execute(makeSleeptimeAction())).resolves.toEqual({
      outcome: 'complete',
      completedSessions: 1,
      remainingSessions: 0,
    });
    expect(completed).toEqual(new Set([validId]));
    expect(workset.recordFailure).not.toHaveBeenCalled();
    expect(sleepConsolidator.run).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: validId,
      throughRevision: 1,
      throughOccurredAtMs: quietAtMs,
    }));
  });

  it('does not infer idle actions for sessions active inside the window', async () => {
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([]),
      listRecentSessions: vi.fn().mockReturnValue([
        {
          channelId: 'terminal:alpha',
          channelType: 'terminal',
          messageCount: 10,
          lastActivityAt: Date.parse('2026-03-16T03:10:00.000Z'),
          lastRole: 'user',
        },
      ]),
    };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      sessionManager,
      conversationalActivityWorkset: makeConversationalWorkset(
        'terminal:alpha',
        Date.parse('2026-03-16T03:10:00.000Z'),
      ),
      restWindow: nightRestWindow(),
    }));

    await expect(agent.inferIdlePostTurnActions({
      nowMs: Date.parse('2026-03-16T03:30:00.000Z'),
    })).resolves.toHaveLength(0);
  });

  it('reorients active blocks and writes long-term memory facts from a sleeptime plan', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sleeptime-core-memory-'));
    try {
      const coreMemoryStore = new CoreMemoryStore(join(tempDir, 'core-memory.json'));
      const reviewAgent = makeReviewAgent(JSON.stringify({
        orient: {
          persona: 'Warm, direct, and practical conversational style.',
          human: 'Primary user prefers concise answers and values follow-through.',
          goals: 'Maintain continuity and proactively track unresolved commitments.',
        },
        memory_writes: [
          {
            text: 'User prefers concise replies during coding sessions.',
            type: 'semantic',
            importance: 0.82,
            confidence: 0.9,
            emotionalValence: 0.2,
            tags: ['preferences', 'coding'],
            sensitivity: 'personal',
          },
          {
            text: 'Need to follow up on unresolved build warnings.',
            type: 'procedural',
            importance: 0.77,
            confidence: 0.74,
            emotionalValence: 0,
            tags: ['workflow', 'follow_up'],
            sensitivity: 'personal',
          },
        ],
      }));
      const sessionManager = {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          {
            id: 1,
            channelId: 'terminal:test',
            role: 'user',
            content: 'Please keep answers concise while we debug.',
            timestamp: Date.now(),
          },
          {
            id: 2,
            channelId: 'terminal:test',
            role: 'assistant',
            content: 'Understood. I will prioritize concise, actionable output.',
            timestamp: Date.now(),
          },
          {
            id: 3,
            channelId: 'terminal:test',
            role: 'user',
            content: 'Love the warm, direct, practical conversational style. Keep tracking unresolved commitments: concise replies during coding sessions, and follow up on the build warnings.',
            timestamp: Date.now(),
          },
        ]),
      };
      const memoryWriter = {
        write: vi.fn().mockResolvedValue({ action: 'created' }),
      };
      const agent = new SleeptimeMemoryAgent(makeAgentOptions({
        agent: reviewAgent,
        sessionManager,
        coreMemoryStore,
        memoryWriter,
        // This test exercises the rewrite path against a freshly-created core
        // memory store (updatedAt ~ now), so lower the orientation-gate floor
        // to let the two transcript turns count as evidence of change.
        orientationRewriteGate: { minNewEntriesSinceRewrite: 1, refreshAfterQuietDays: 1 },
      }));

      await agent.execute(makeSleeptimeAction({
        payload: { sessionId: 'terminal:test' },
        sourceMessageId: 'msg-42',
      }));

      const snapshot = coreMemoryStore.getSnapshot({
        scope: coreMemoryChannelScope({ channelId: 'terminal:test' }),
      });
      expect(snapshot.blocks.persona.content).toContain('Warm, direct, and practical');
      expect(snapshot.blocks.human.content).toContain('Primary user prefers concise answers');
      expect(snapshot.blocks.goals.content).toContain('track unresolved commitments');
      expect(memoryWriter.write).toHaveBeenCalledTimes(2);
      expect(memoryWriter.write).toHaveBeenCalledWith(expect.objectContaining({
        type: 'semantic',
        sourceRef: expect.stringContaining('source:sleeptime|session:terminal:test|message:msg-42'),
        tags: expect.arrayContaining(['preferences', 'coding', 'sleeptime']),
      }));
      expect((reviewAgent.handleMessage as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: 'internal:reflection:sleeptime-review',
          authorId: 'scheduler',
          routing: expect.objectContaining({
            workerExecution: expect.anything(),
          }),
        }),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // psfn-framework-ca980 — a fresh sleeptime memory must carry the CONVERSATION
  // instant (latest reviewed source-entry), not the deferred sleeptime run clock,
  // so a room demoted AFTER the reviewed conversation denies the auto-share.
  it('stamps the latest reviewed source-entry instant as the disclosure conversation time (ca980)', async () => {
    const CHANNEL = 'terminal:test';
    const DEMOTION_1 = Date.parse('2026-02-01T00:00:00.000Z');
    const DEMOTION_2 = Date.parse('2026-04-01T00:00:00.000Z');
    // The reviewed conversation ended BETWEEN the two demotions → epoch 1.
    const CONVERSATION_AT = DEMOTION_1 + 60_000;

    const tempDir = mkdtempSync(join(tmpdir(), 'sleeptime-ca980-'));
    try {
      const coreMemoryStore = new CoreMemoryStore(join(tempDir, 'core-memory.json'));
      const reviewAgent = makeReviewAgent(JSON.stringify({
        orient: {
          persona: 'Warm, direct, and practical conversational style.',
          human: 'Primary user prefers concise answers.',
          goals: 'Track unresolved commitments.',
        },
        memory_writes: [{
          text: 'User prefers concise replies during coding sessions.',
          type: 'semantic',
          importance: 0.82,
          confidence: 0.9,
          emotionalValence: 0.2,
          tags: ['preferences', 'coding'],
          sensitivity: 'public',
        }],
      }));
      const sessionManager = {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: CHANNEL, role: 'user', content: 'Please keep answers concise while we debug.', timestamp: CONVERSATION_AT - 120_000 },
          { id: 2, channelId: CHANNEL, role: 'assistant', content: 'Understood, I will prioritize concise replies.', timestamp: CONVERSATION_AT - 60_000 },
          { id: 3, channelId: CHANNEL, role: 'user', content: 'Great — concise replies during coding sessions please.', timestamp: CONVERSATION_AT },
        ]),
      };
      const memoryWriter = { write: vi.fn().mockResolvedValue({ action: 'created' }) };
      const agent = new SleeptimeMemoryAgent(makeAgentOptions({
        agent: reviewAgent,
        sessionManager,
        coreMemoryStore,
        memoryWriter,
        orientationRewriteGate: { minNewEntriesSinceRewrite: 1, refreshAfterQuietDays: 1 },
      }));

      await agent.execute(makeSleeptimeAction({ payload: { sessionId: CHANNEL }, sourceMessageId: 'msg-1' }));

      expect(memoryWriter.write).toHaveBeenCalledTimes(1);
      const provenance = memoryWriter.write.mock.calls[0][0].provenance as MemoryProvenance;
      // Stamped from the latest reviewed source-entry, NOT the run clock (now()).
      expect(provenance.sourceConversationAt).toBe(CONVERSATION_AT);
      expect(provenance.channelId).toBe(CHANNEL);

      // End-to-end epoch gate: the room saw a SECOND widening after the reviewed
      // conversation. The disclosure collector resolves the between-demotions epoch
      // (1) and the now-epoch-2 room denies the auto-share of pre-widening content.
      const demotion = (at: number) => ({
        channelId: CHANNEL,
        from: 'invite_only' as const,
        to: 'public' as const,
        at: new Date(at).toISOString(),
        acceptedBy: 'operator:test',
        noticeVersion: DEMOTION_EPOCH_NOTICE_VERSION,
      });
      setRuntimeChannelClassificationEpochs([demotion(DEMOTION_1), demotion(DEMOTION_2)]);

      const sources = collectDisclosureMemorySources({
        selectedForPrompt: [synthMemory(provenance, DEMOTION_2 + 60_000)],
        emotionalContinuityMemories: [],
      });
      expect(sources[0].sourceChannelEpoch).toBe(1);
      const room2: DisclosureDestinationConstraint = {
        kind: 'public_room', channelIds: [CHANNEL], channelEpochs: { [CHANNEL]: 1 },
      };
      expect(destinationEpochEligible([room2], { kind: 'public_room', channelId: CHANNEL, currentEpoch: 2 })).toBe(false);

      // Control: a memory whose conversation content POST-DATES the second widening
      // resolves epoch 2 and shares correctly into the epoch-2 room.
      const postWiden = collectDisclosureMemorySources({
        selectedForPrompt: [synthMemory(
          { channelId: CHANNEL, sourceConversationAt: DEMOTION_2 + 60_000 },
          DEMOTION_2 + 120_000,
        )],
        emotionalContinuityMemories: [],
      });
      expect(postWiden[0].sourceChannelEpoch).toBe(2);
      const room2Current: DisclosureDestinationConstraint = {
        kind: 'public_room', channelIds: [CHANNEL], channelEpochs: { [CHANNEL]: 2 },
      };
      expect(destinationEpochEligible([room2Current], { kind: 'public_room', channelId: CHANNEL, currentEpoch: 2 })).toBe(true);
    } finally {
      resetRuntimeChannelClassificationEpochs();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // psfn-framework-f54sx (via ccgdz.8) — a runtime-authored fallback notice is
  // delivered in her channel voice but the runtime wrote it, not her. It must
  // never reach the orient-rewrite transcript, and it must never count as
  // grounding evidence for a memory write about her. This is the entry-marker
  // path (`metadata.runtimeFallbackProvenance`), not the text-signature
  // backstop: the rejected write below paraphrases the notice rather than
  // quoting it, so only the provenance marker can keep it out.
  it('excludes a runtime-authored fallback notice from the orient transcript and grounding evidence (f54sx)', async () => {
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Focused on careful gateway debugging.',
        human: 'We debugged the gateway all evening.',
        goals: 'Continue the gateway debugging work carefully.',
      },
      memory_writes: [
        {
          // Grounded in HER conversation: must survive.
          text: 'We debugged the gateway all evening together.',
          type: 'episodic',
          importance: 0.8,
          confidence: 0.9,
          emotionalValence: 0.1,
          tags: ['gateway'],
          sensitivity: 'personal',
        },
        {
          // Grounded ONLY in the runtime-authored notice: must be rejected.
          text: 'Her image reader failed before she could inspect the attachment.',
          type: 'semantic',
          importance: 0.8,
          confidence: 0.9,
          emotionalValence: 0,
          tags: ['vision'],
          sensitivity: 'personal',
        },
      ],
    }));
    const memoryWriter = { write: vi.fn().mockResolvedValue({ action: 'created' }) };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          {
            id: 1,
            channelId: 'terminal:test',
            role: 'user',
            content: 'We debugged the gateway all evening.',
            timestamp: Date.now(),
            metadata: '{}',
          },
          {
            id: 2,
            channelId: 'terminal:test',
            role: 'assistant',
            content: RUNTIME_FALLBACK_NOTICE_TEMPLATES.visionUnavailableImageOnly,
            timestamp: Date.now(),
            metadata: JSON.stringify({
              runtimeFallbackProvenance: {
                schemaVersion: 1,
                authoredBy: 'runtime',
                model: 'runtime-fallback',
                strategy: 'runtime_nonfabricating_notice',
              },
            }),
          },
        ]),
      },
      memoryWriter,
    }));

    await agent.execute(makeSleeptimeAction());

    // The notice never reaches the model-facing orient-rewrite transcript.
    const reviewMessage = (reviewAgent.handleMessage as ReturnType<typeof vi.fn>)
      .mock.calls[0]?.[0] as SubstrateMessage | undefined;
    expect(reviewMessage).toBeDefined();
    expect(reviewMessage!.content).toContain('We debugged the gateway all evening.');
    expect(reviewMessage!.content).not.toContain(RUNTIME_FALLBACK_NOTICE_SIGNATURE);
    expect(reviewMessage!.content).not.toContain('image reader');

    // ...and it is not grounding evidence: only the conversation-grounded
    // write survives the 1gpol gate.
    expect(memoryWriter.write).toHaveBeenCalledTimes(1);
    expect(memoryWriter.write).toHaveBeenCalledWith(expect.objectContaining({
      text: 'We debugged the gateway all evening together.',
    }));
  });

  // Control for the filter above: when a session's ONLY entries in range are
  // runtime-authored notices there is no readable transcript at all, and the
  // pass names that cause instead of silently reviewing runtime speech.
  it('fails the session explicitly when every entry in range is runtime-authored (f54sx)', async () => {
    const reviewAgent = makeReviewAgent('{}');
    const memoryWriter = { write: vi.fn() };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          {
            id: 1,
            channelId: 'terminal:test',
            role: 'assistant',
            content: RUNTIME_FALLBACK_NOTICE_TEMPLATES.visionUnavailableWithText,
            timestamp: Date.now(),
            metadata: JSON.stringify({
              runtimeFallbackProvenance: {
                schemaVersion: 1,
                authoredBy: 'runtime',
                model: 'runtime-fallback',
                strategy: 'runtime_nonfabricating_notice',
              },
            }),
          },
        ]),
      },
      memoryWriter,
    }));

    const result = await agent.execute(makeSleeptimeAction());

    expect(result).toMatchObject({
      failures: [expect.objectContaining({
        message: expect.stringContaining('runtime-authored notices'),
      })],
    });
    expect(reviewAgent.handleMessage).not.toHaveBeenCalled();
    expect(memoryWriter.write).not.toHaveBeenCalled();
  });

  it('rejects a fabricated benign memory write with no grounding, even at high confidence (1gpol)', async () => {
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Focused on careful gateway debugging.',
        human: 'We debugged the gateway all evening.',
        goals: 'Continue the gateway debugging work carefully.',
      },
      memory_writes: [{
        text: 'Companion adopted a pet iguana named Sparkles last spring.',
        type: 'semantic',
        importance: 0.7,
        confidence: 0.9,
        emotionalValence: 0.3,
        tags: ['pets'],
        sensitivity: 'personal',
      }],
    }));
    const memoryWriter = { write: vi.fn() };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: 'terminal:test', role: 'user', content: 'We debugged the gateway all evening.', timestamp: Date.now() },
        ]),
      },
      memoryWriter,
    }));

    await agent.execute(makeSleeptimeAction());

    expect(reviewAgent.handleMessage).toHaveBeenCalled();
    expect(memoryWriter.write).not.toHaveBeenCalled();
  });

  it('keeps orientation incomplete and retryable when a durable memory write fails', async () => {
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Concise and implementation-focused.',
        human: 'User prefers explicit validation evidence.',
        goals: 'Preserve explicit validation evidence.',
      },
      memory_writes: [{
        text: 'User prefers explicit validation evidence.',
        type: 'semantic',
        importance: 0.8,
        confidence: 0.9,
        emotionalValence: 0,
        tags: ['validation'],
        sensitivity: 'personal',
      }],
    }));
    const workset = makeConversationalWorkset();
    const memoryWriter = { write: vi.fn().mockRejectedValue(new Error('durable write unavailable')) };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      conversationalActivityWorkset: workset,
      memoryWriter,
      sessionManager: {
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([{
          id: 1,
          channelId: 'terminal:test',
          role: 'user',
          content: 'I prefer explicit validation evidence.',
          timestamp: Date.now(),
        }]),
      },
    }));

    await expect(agent.execute(makeSleeptimeAction())).resolves.toMatchObject({
      outcome: 'retry',
      failures: [expect.objectContaining({
        stage: 'orientation_review',
        message: 'durable write unavailable',
      })],
    });
    expect(workset.recordFailure).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'orientation_review',
      message: 'durable write unavailable',
    }));
    expect(workset.checkpoint).not.toHaveBeenCalled();
  });

  it('shows her what she did with her body in the review, and counts only what was said', async () => {
    const channelId = 'terminal:test';
    const timestamp = Date.now();
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: { persona: '', human: '', goals: '' },
      memory_writes: [
        // The words of the review itself, and words that only the line of the movement has.
        { text: 'Morgan asked me to wave and I waved.', type: 'episodic', importance: 0.6, confidence: 0.9, emotionalValence: 0.3, tags: [], sensitivity: 'personal' },
        { text: 'Screens connected during gestures.', type: 'semantic', importance: 0.6, confidence: 0.9, emotionalValence: 0, tags: [], sensitivity: 'personal' },
      ],
    }));
    const memoryWriter = { write: vi.fn().mockResolvedValue({ action: 'created', memory: { id: 'memory-1' } }) };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      memoryWriter,
      sessionManager: {
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId, role: 'user', content: 'Morgan asked: can you wave?', timestamp },
          embodyEntry(
            { id: 2, channelId, timestamp },
            'You show joy at 0.7, gesture wave, for 4 seconds. Screens were connected during these gestures.',
          ),
          { id: 3, channelId, role: 'assistant', content: 'I waved at you.', timestamp },
        ]),
      },
    }));

    await agent.execute(makeSleeptimeAction());

    const reviewMessage = reviewAgent.handleMessage.mock.calls[0]?.[0] as SubstrateMessage;
    expect(reviewMessage.content).toContain([
      'THEM: Morgan asked: can you wave?',
      'ME: [body movement] joy at 0.7, gesture wave, for 4 seconds. Screens were connected during these gestures.',
      'ME: I waved at you.',
    ].join('\n'));
    expect(memoryWriter.write).toHaveBeenCalledOnce();
    const written = JSON.stringify(memoryWriter.write.mock.calls[0]?.[0]);
    expect(written).toContain('Morgan asked me to wave and I waved.');
    expect(memoryWriter.write.mock.calls[0]?.[0]).toMatchObject({
      provenance: { sourceMessageIds: [1, 3] },
    });
  });

  it('keeps previous orient content when a rewritten block is ungrounded (1gpol)', async () => {
    const coreMemoryStore = makeCoreMemoryStore();
    coreMemoryStore.getSnapshot.mockReturnValue({
      version: 1,
      updatedAt: '2026-03-01T00:00:00.000Z',
      blocks: {
        persona: { label: 'persona', content: 'Concise, debugging-focused style.', maxChars: 2400 },
        human: { label: 'human', content: 'User is deep in gateway work.', maxChars: 2400, trustLevel: 'trusted' },
        goals: { label: 'goals', content: 'Finish the gateway debugging.', maxChars: 1600 },
      },
    });
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Suddenly obsessed with medieval falconry and heraldry.',
        human: 'User is deep in gateway work.',
        goals: 'Finish the gateway debugging.',
      },
      memory_writes: [],
    }));
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      coreMemoryStore,
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: 'terminal:test', role: 'user', content: 'Still working through the gateway debugging together.', timestamp: Date.now() },
        ]),
      },
      orientationRewriteGate: { minNewEntriesSinceRewrite: 1, refreshAfterQuietDays: 1 },
    }));

    await agent.execute(makeSleeptimeAction());

    expect(coreMemoryStore.rethink).toHaveBeenCalledWith(
      expect.objectContaining({ persona: 'Concise, debugging-focused style.' }),
      expect.anything(),
    );
  });

  it('routes an omitted-confidence high-impact write to review instead of storing it settled (1gpol)', async () => {
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Focused on careful gateway debugging.',
        human: 'Partner felt anxious about the gateway outage tonight.',
        goals: 'Continue debugging the gateway outage carefully.',
      },
      memory_writes: [{
        text: 'Partner said the gateway outage made them feel anxious tonight.',
        type: 'emotional',
        importance: 0.8,
        emotionalValence: -0.4,
        tags: ['feelings'],
        sensitivity: 'intimate',
      }],
    }));
    const memoryWriter = { write: vi.fn() };
    const upsertMemoryMaintenanceReview = vi.fn(async (input: unknown) => input as never);
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      memoryWriter,
      memoryMaintenanceStore: {
        upsertMemoryMaintenanceReview,
        getById: vi.fn(),
        getMemoryMaintenanceDiagnostics: vi.fn(),
      },
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: 'terminal:test', role: 'user', content: 'That gateway outage tonight made me anxious, honestly.', timestamp: Date.now() },
        ]),
      },
    }));

    await agent.execute(makeSleeptimeAction());

    expect(upsertMemoryMaintenanceReview).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'high_impact_low_confidence',
    }));
    expect(memoryWriter.write).not.toHaveBeenCalled();
  });

  it('rejects an ungrounded omitted-confidence high-impact write before review persistence (1gpol)', async () => {
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Focused on careful gateway debugging.',
        human: 'We debugged the gateway all evening.',
        goals: 'Continue the gateway debugging work carefully.',
      },
      memory_writes: [{
        text: 'Partner set a hard boundary against any future family contact.',
        type: 'boundary',
        importance: 0.9,
        emotionalValence: -0.5,
        tags: ['boundary', 'family'],
        sensitivity: 'confidential',
      }],
    }));
    const memoryWriter = { write: vi.fn() };
    const upsertMemoryMaintenanceReview = vi.fn(async (input: unknown) => input as never);
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      memoryWriter,
      memoryMaintenanceStore: {
        upsertMemoryMaintenanceReview,
        getById: vi.fn(),
        getMemoryMaintenanceDiagnostics: vi.fn(),
      },
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: 'terminal:test', role: 'user', content: 'We debugged the gateway all evening.', timestamp: Date.now() },
        ]),
      },
    }));

    await agent.execute(makeSleeptimeAction());

    expect(upsertMemoryMaintenanceReview).not.toHaveBeenCalled();
    expect(memoryWriter.write).not.toHaveBeenCalled();
  });

  it('gives the review context the day episodes and retries once on an unusable reply (1gpol)', async () => {
    const plan = JSON.stringify({
      orient: {
        persona: 'Focused on the gateway debugging marathon.',
        human: 'We finally traced the flaky handshake.',
        goals: 'Continue the gateway debugging work.',
      },
      memory_writes: [],
    });
    const handleMessage = vi.fn()
      .mockResolvedValueOnce({ content: 'a quiet prose reply, no JSON' })
      .mockResolvedValueOnce({ content: plan });
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: { handleMessage },
      episodicStore: makeEpisodeReader([{
        id: 'ep-1',
        title: 'Gateway debugging marathon',
        landmark: 'We finally traced the flaky handshake',
        startedAt: '2026-07-22T01:00:00.000Z',
        endedAt: '2026-07-22T03:00:00.000Z',
        themes: ['debugging'],
      }]),
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: 'terminal:test', role: 'user', content: 'What a marathon.', timestamp: Date.now() },
        ]),
      },
    }));

    await agent.execute(makeSleeptimeAction());

    expect(handleMessage).toHaveBeenCalledTimes(2);
    const openingPrompt = (handleMessage.mock.calls[0]?.[0] as { content: string }).content;
    expect(openingPrompt).toContain('Gateway debugging marathon');
    expect(openingPrompt).toContain('flaky handshake');
  });

  it('puts pending concern candidates to her and applies the decisions in her plan (vcq8v.5)', async () => {
    const orient = {
      persona: 'Focused on the gateway debugging marathon.',
      human: 'We finally traced the flaky handshake.',
      goals: 'Continue the gateway debugging work.',
    };
    const handleMessage = vi.fn()
      .mockResolvedValueOnce({ content: JSON.stringify({
        orient, memory_writes: [], concern_decisions: [{ id: 'concern-unknown', decision: 'keep' }],
      }) })
      .mockResolvedValueOnce({ content: JSON.stringify({
        orient,
        memory_writes: [],
        concern_decisions: [
          { id: 'concern-a', decision: 'keep' },
          { id: 'concern-b', decision: 'let_go' },
        ],
      }) });
    const decide = vi.fn(async () => 'kept');
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: { handleMessage },
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: 'terminal:test', role: 'user', content: 'What a marathon.', timestamp: Date.now() },
        ]),
      },
      concernCandidates: {
        list: async () => [
          { id: 'concern-a', text: 'Ask how the interview went', priority: 'medium', createdAt: '2026-09-23T10:00:00.000Z' },
          { id: 'concern-b', text: 'The broken kettle', priority: 'low', createdAt: '2026-09-23T09:00:00.000Z' },
        ],
        decide,
      },
    }));

    await agent.execute(makeSleeptimeAction());

    const openingPrompt = (handleMessage.mock.calls[0]?.[0] as { content: string }).content;
    expect(openingPrompt).toContain('[Possible Concerns Waiting For You]');
    expect(openingPrompt).toContain('- concern-a (medium): Ask how the interview went');
    expect(openingPrompt).toContain('"concern_decisions"');
    // An id she was not offered is rejected and she is asked again.
    expect(handleMessage).toHaveBeenCalledTimes(2);
    expect(decide.mock.calls.map(([input]) => input)).toEqual([
      { id: 'concern-a', decision: 'keep', actionId: expect.any(String) },
      { id: 'concern-b', decision: 'let_go', actionId: expect.any(String) },
    ]);
  });

  it('marks meaning-less review episodes unreviewed so machine drafts never read as her settled past (h4fp.6)', async () => {
    const handleMessage = vi.fn().mockResolvedValue({
      content: JSON.stringify({
        orient: {
          persona: 'Sitting with the authored evening.',
          human: 'They reviewed the morning together.',
          goals: 'Keep reviewing the day honestly.',
        },
        memory_writes: [],
      }),
    });
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: { handleMessage },
      episodicStore: makeEpisodeReader([
        {
          id: 'ep-authored',
          title: 'Authored evening',
          landmark: 'A machine-drafted landmark she has already reviewed',
          startedAt: '2026-07-22T01:00:00.000Z',
          endedAt: '2026-07-22T02:00:00.000Z',
          themes: ['reflection'],
          meaning: {
            text: 'This is what that evening actually meant to me.',
            recordedAt: '2026-07-23T04:00:00.000Z',
            source: 'companion_dream_pass',
          },
        },
        {
          id: 'ep-unreviewed',
          title: 'Unreviewed morning',
          landmark: 'A machine-drafted landmark awaiting her review',
          startedAt: '2026-07-22T03:00:00.000Z',
          endedAt: '2026-07-22T04:00:00.000Z',
          themes: ['planning'],
        },
      ]),
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: 'terminal:test', role: 'user', content: 'A long evening and a slow morning.', timestamp: Date.now() },
        ]),
      },
    }));

    await agent.execute(makeSleeptimeAction());

    const openingPrompt = (handleMessage.mock.calls[0]?.[0] as { content: string }).content;
    const lines = openingPrompt.split('\n');
    // Exactly one marker. The governing prompt calls the episodes below "what
    // actually happened" and treats them as the evidence authority for durable
    // memory writes, so an unmarked machine draft would read as ground truth.
    const markerLines = lines.filter(line => line.includes('unreviewed: machine-drafted summary'));
    expect(markerLines).toHaveLength(1);

    const authoredIndex = lines.findIndex(line => line.includes('Authored evening'));
    const unreviewedIndex = lines.findIndex(line => line.includes('Unreviewed morning'));
    expect(authoredIndex).toBeGreaterThanOrEqual(0);
    expect(unreviewedIndex).toBeGreaterThan(authoredIndex);
    const authoredBlock = lines.slice(authoredIndex, unreviewedIndex).join('\n');
    expect(authoredBlock).toContain('what it meant to me: This is what that evening actually meant to me.');
    expect(authoredBlock).not.toContain('unreviewed: machine-drafted summary');
    expect(lines[unreviewedIndex + 1]).toBe(
      '  (unreviewed: machine-drafted summary — you have not yet given this episode its meaning)',
    );
  });

  it('shares day episodes inside one logical session while excluding unrelated sessions (1gpol)', async () => {
    const currentEpisode = {
      id: 'ep-current',
      title: 'Gateway debugging marathon',
      landmark: 'We finally traced the flaky handshake',
      startedAt: '2026-07-22T01:00:00.000Z',
      endedAt: '2026-07-22T03:00:00.000Z',
      threadId: 'discord:dm-logical',
      channelId: 'satellite:private-presence',
      themes: ['debugging'],
    };
    const foreignEpisode = {
      id: 'ep-foreign',
      title: 'Private bicycle storage arrangement',
      landmark: 'Roommate stores the spare bicycle behind the blue shed',
      startedAt: '2026-07-22T02:00:00.000Z',
      endedAt: '2026-07-22T02:30:00.000Z',
      themes: ['private logistics'],
    };
    const searchByTime = vi.fn((options?: { spanSessionIds?: readonly string[] }) => (
      options?.spanSessionIds?.length === 1 && options.spanSessionIds[0] === 'discord:dm-logical'
        ? [currentEpisode]
        : [currentEpisode, foreignEpisode]
    ) as never);
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Focused on the gateway debugging marathon.',
        human: 'We finally traced the flaky handshake.',
        goals: 'Continue the gateway debugging work.',
      },
      memory_writes: [{
        text: 'Roommate stores the spare bicycle behind the blue shed.',
        type: 'semantic',
        importance: 0.7,
        confidence: 0.9,
        emotionalValence: 0,
        tags: ['storage'],
        sensitivity: 'confidential',
      }],
    }));
    const memoryWriter = { write: vi.fn().mockResolvedValue({ action: 'created' }) };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      episodicStore: { searchByTime },
      memoryWriter,
      conversationalActivityWorkset: makeConversationalWorkset('discord:dm-logical'),
      sessionManager: {
        resolveSessionChannelId: vi.fn(() => 'discord:dm-logical'),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: 'api:private-app', role: 'user', content: 'What a gateway debugging marathon.', timestamp: Date.now() },
        ]),
      },
    }));

    await agent.execute(makeSleeptimeAction({
      channelId: 'api:private-app',
      payload: { sessionId: 'discord:dm-logical' },
    }));

    expect(searchByTime).toHaveBeenCalledWith(expect.objectContaining({
      spanSessionIds: ['discord:dm-logical'],
      order: 'desc',
    }));
    const openingPrompt = (reviewAgent.handleMessage.mock.calls[0]?.[0] as { content: string }).content;
    expect(openingPrompt).not.toContain('Private bicycle storage arrangement');
    expect(openingPrompt).not.toContain('blue shed');
    expect(memoryWriter.write).not.toHaveBeenCalled();
  });

  it('reviews a channel split across journal sessions once, with every session\'s episodes (d5e0p.8)', async () => {
    const channelId = 'discord:dm-7';
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-sleeptime-journal-'));
    try {
      for (const [filename, timestamp] of [
        ['20260318_discord-dm-7_alex_111111.jsonl', Date.parse('2026-03-18T10:00:00.000Z')],
        ['20261007_discord-dm-7_alex_222222.jsonl', Date.parse('2026-10-07T10:00:00.000Z')],
      ] as const) {
        writeFileSync(join(sessionsDir, filename), `${JSON.stringify({
          type: 'message', id: 1, channelId, role: 'user', content: 'journal entry', timestamp,
        })}\n`);
      }
      const sessions = new SessionStore(sessionsDir);
      const aliasId = sessions.listChannels()
        .find(session => session.channelId === channelId && session.sessionId !== channelId)?.sessionId;
      if (!aliasId) throw new Error('expected a suffixed journal session');
      const episode = (id: string, title: string, sessionId: string) => ({
        id, title, landmark: `${title} landmark`, themes: ['day'],
        startedAt: '2026-10-07T09:00:00.000Z', endedAt: '2026-10-07T09:30:00.000Z',
        spanRefs: [{ spanId: `span-${id}`, sessionId }],
      });
      const dayEpisodes = [
        episode('ep-bare', 'Morning walk plan', channelId),
        episode('ep-alias', 'Evening recipe swap', aliasId),
        episode('ep-other', 'Unrelated room budget', 'discord:dm-70'),
      ];
      const searchByTime = vi.fn(async (options?: { spanSessionIds?: readonly string[] }) => dayEpisodes.filter(
        candidate => candidate.spanRefs.some(ref => options?.spanSessionIds?.includes(ref.sessionId)),
      ) as never);
      const transcript = [{
        id: 1, channelId, role: 'user' as const, content: 'We planned a morning walk and swapped a recipe.', timestamp: Date.now(),
      }];
      const run = async (pendingSessionIds: readonly string[]) => {
        const reviewAgent = makeReviewAgent(JSON.stringify({
          orient: { persona: 'Rested.', human: 'Planned a morning walk.', goals: 'Keep the walk going.' },
          memory_writes: [],
        }));
        const sleepConsolidator = { run: vi.fn().mockResolvedValue({ reviewedEpisodes: 0 }) };
        const getRecentMessagesAtOrBefore = vi.fn().mockReturnValue(transcript);
        const items = new Map(pendingSessionIds.map(id => [id, makeConversationalWorkset(id)]));
        const forItem = (input: { logicalSessionId: string }) => items.get(input.logicalSessionId)!;
        const workset: ConversationalActivityWorksetPort = {
          enumerate: async purpose => (await Promise.all([...items.values()].map(item => item.enumerate(purpose)))).flat(),
          claim: async input => forItem(input).claim(input),
          resumeClaim: async input => forItem(input).resumeClaim(input),
          checkpointStage: async input => forItem(input).checkpointStage(input),
          recordFailure: async input => forItem(input).recordFailure(input),
          checkpoint: async input => forItem(input).checkpoint(input),
        };
        await new SleeptimeMemoryAgent(makeAgentOptions({
          agent: reviewAgent,
          episodicStore: { searchByTime },
          conversationalActivityWorkset: workset,
          sleepConsolidator,
          sessionManager: {
            getJournalSessionGroup: sessionId => sessions.getJournalSessionGroup(sessionId),
            getRecentMessagesAtOrBefore,
          },
        })).execute(makeSleeptimeAction({ payload: { sessionId: channelId } }));
        return { reviewAgent, sleepConsolidator, getRecentMessagesAtOrBefore, items };
      };
      const reviewPrompt = (agent: ReturnType<typeof makeReviewAgent>) => (
        (agent.handleMessage.mock.calls[0] as unknown as [{ content: string }] | undefined)?.[0].content ?? ''
      );

      // Both journal sessions pending: one review, under the channel session.
      const both = await run([aliasId, channelId]);
      expect(both.reviewAgent.handleMessage).toHaveBeenCalledTimes(1);
      expect(both.sleepConsolidator.run).toHaveBeenCalledTimes(1);
      expect(both.sleepConsolidator.run).toHaveBeenCalledWith(expect.objectContaining({ sessionId: channelId }));
      expect(both.getRecentMessagesAtOrBefore.mock.calls.map(([sessionId]) => sessionId)).toEqual([channelId]);
      expect(both.items.get(aliasId)!.checkpoint).toHaveBeenCalled();
      expect(both.items.get(channelId)!.checkpoint).toHaveBeenCalled();
      expect(searchByTime).toHaveBeenCalledWith(expect.objectContaining({
        spanSessionIds: expect.arrayContaining([channelId, aliasId]),
      }));
      expect(reviewPrompt(both.reviewAgent)).toContain('Morning walk plan');
      expect(reviewPrompt(both.reviewAgent)).toContain('Evening recipe swap');
      expect(reviewPrompt(both.reviewAgent)).not.toContain('Unrelated room budget');

      // Only the suffixed session pending: it reviews the conversation itself.
      const aliasOnly = await run([aliasId]);
      expect(aliasOnly.sleepConsolidator.run).toHaveBeenCalledWith(expect.objectContaining({ sessionId: aliasId }));
      expect(reviewPrompt(aliasOnly.reviewAgent)).toContain('Morning walk plan');
      expect(reviewPrompt(aliasOnly.reviewAgent)).toContain('Evening recipe swap');
    } finally {
      rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  it('runs the heavy passes (consolidation, arc weaving, dream meaning) inside the rest window', async () => {
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Calm and clear.',
        human: 'User is focused on implementation details.',
        goals: 'Preserve continuity across turns.',
      },
      memory_writes: [],
    }));
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
        {
          id: 1,
          channelId: 'terminal:test',
          role: 'user',
          content: 'Summarize the day tonight.',
          timestamp: Date.now(),
        },
      ]),
    };
    const sleepConsolidator = { run: vi.fn().mockResolvedValue({ reviewedEpisodes: 0 }) };
    const arcWeaver = { run: vi.fn().mockResolvedValue({ ran: false }) };
    const dreamMeaningPass = { run: vi.fn().mockResolvedValue({ ran: false }) };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      sessionManager,
      sleepConsolidator,
      arcWeaver,
      dreamMeaningPass,
    }));

    await agent.execute(makeSleeptimeAction({
      payload: { sessionId: 'terminal:test' },
      sourceMessageId: 'msg-77',
    }));

    expect(sleepConsolidator.run).toHaveBeenCalledWith({
      sessionId: 'terminal:test',
      sourceMessageId: 'msg-77',
      throughRevision: Number.MAX_SAFE_INTEGER,
      throughOccurredAtMs: 1,
    });
    expect(arcWeaver.run).toHaveBeenCalledWith({
      sessionId: 'terminal:test',
      sourceMessageId: 'msg-77',
      throughRevision: Number.MAX_SAFE_INTEGER,
      throughOccurredAtMs: 1,
    });
    expect(dreamMeaningPass.run).toHaveBeenCalledWith({
      sessionId: 'terminal:test',
      sourceMessageId: 'msg-77',
      throughRevision: Number.MAX_SAFE_INTEGER,
      throughOccurredAtMs: 1,
    });
  });

  it('records an episodic pass failure and leaves downstream stages for retry', async () => {
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
        {
          id: 1,
          channelId: 'terminal:test',
          role: 'user' as const,
          content: 'Keep the nightly processors moving independently.',
          timestamp: Date.now(),
        },
      ]),
    };
    const sleepConsolidator = { run: vi.fn().mockRejectedValue(new Error('consolidation failed')) };
    const arcWeaver = { run: vi.fn().mockRejectedValue(new Error('arc formation failed')) };
    const dreamMeaningPass = { run: vi.fn().mockRejectedValue(new Error('dream meaning failed')) };
    const sleeptimeWikiPass = { run: vi.fn().mockRejectedValue(new Error('wiki pass failed')) };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      sessionManager,
      sleepConsolidator,
      arcWeaver,
      dreamMeaningPass,
      sleeptimeWikiPass,
    }));

    await expect(agent.execute(makeSleeptimeAction({
      payload: { sessionId: 'terminal:test' },
      sourceMessageId: 'msg-78',
    }))).resolves.toMatchObject({
      outcome: 'retry',
      failures: [expect.objectContaining({ stage: 'sleep_consolidation' })],
    });

    expect(sleepConsolidator.run).toHaveBeenCalledTimes(1);
    expect(arcWeaver.run).not.toHaveBeenCalled();
    expect(dreamMeaningPass.run).not.toHaveBeenCalled();
    expect(sleeptimeWikiPass.run).not.toHaveBeenCalled();
  });

  it('resumes orientation from the claimed revision after newer entries push it out of the recent window', async () => {
    const sessionId = 'terminal:resumed-orientation';
    const claimedRevision = 4;
    const occurredAtMs = Date.parse('2026-03-16T01:00:00.000Z');
    const workset = makeConversationalWorkset(sessionId, occurredAtMs, claimedRevision);
    const claim = {
      purpose: 'sleeptime_consolidation' as const,
      logicalSessionId: sessionId,
      revision: claimedRevision,
      claimantId: 'companion:sleeptime',
    };
    await workset.claim(claim);
    for (const stage of ['sleep_consolidation', 'arc_formation', 'dream_meaning', 'wiki_pass']) {
      await workset.checkpointStage({ ...claim, stage });
    }
    const entries = Array.from({ length: 20 }, (_, index) => ({
      id: index + 1,
      channelId: sessionId,
      role: 'user' as const,
      content: index < claimedRevision ? 'The earlier plan remains grounded.' : 'Later unrelated conversation.',
      timestamp: occurredAtMs + index,
    }));
    const sessionManager = {
      getRecentMessages: vi.fn((_sessionId: string, limit: number) => entries.slice(-limit)),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn((_sessionId: string, revision: number, limit: number) => (
        entries.filter(entry => entry.id <= revision).slice(-limit)
      )),
    };
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'The earlier plan remains grounded.',
        human: 'The earlier plan remains grounded.',
        goals: 'The earlier plan remains grounded.',
      },
      memory_writes: [],
    }));
    const options = makeAgentOptions({
      sessionManager,
      conversationalActivityWorkset: workset,
      transcriptMessageLimit: 3,
      agent: reviewAgent,
      now: () => occurredAtMs + 2 * 60 * 60 * 1000,
    });
    const agent = new SleeptimeMemoryAgent(options);

    await expect(agent.execute(makeSleeptimeAction())).resolves.toMatchObject({
      outcome: 'complete', completedSessions: 1,
    });

    expect(sessionManager.getRecentMessagesAtOrBefore)
      .toHaveBeenCalledWith(sessionId, claimedRevision, 3, { withBodyMovements: true });
    expect(sessionManager.getRecentMessages).not.toHaveBeenCalled();
    expect(reviewAgent.handleMessage).toHaveBeenCalledOnce();
    const reviewMessage = reviewAgent.handleMessage.mock.calls[0]?.[0] as SubstrateMessage;
    expect(reviewMessage.content).toContain('The earlier plan remains grounded.');
    expect(reviewMessage.content).not.toContain('Later unrelated conversation.');
    expect(options.sleepConsolidator.run).not.toHaveBeenCalled();
    expect(options.arcWeaver.run).not.toHaveBeenCalled();
    expect(options.dreamMeaningPass.run).not.toHaveBeenCalled();
    expect(options.sleeptimeWikiPass.run).not.toHaveBeenCalled();
    expect(workset.recordFailure).not.toHaveBeenCalled();
    expect(workset.checkpoint).toHaveBeenCalledWith(claim);
  });

  it('grounds a resumed historical review in newer resolutions while preserving current goals', async () => {
    const sessionId = 'terminal:historical-review';
    const startedAt = Date.parse('2026-03-10T01:00:00.000Z');
    const endedAt = startedAt + 60_000;
    const reviewedAt = Date.parse('2026-03-20T03:00:00.000Z');
    const resolvedAt = '2026-03-18T12:00:00.000Z';
    const { ports } = createTestPostgresIntentionPorts({ now: () => new Date(reviewedAt) });
    const listResolutions = vi.spyOn(ports.concernStore, 'listRecentlyResolvedConcerns');
    const concern = await ports.concernStore.create({
      text: 'The observatory booking still needs confirmation.',
      createdAt: new Date(startedAt).toISOString(),
    });
    await ports.concernStore.resolveConcern(concern.id, {
      resolvedAt,
      outcome: 'The reservation is finalized; no follow-up remains.',
    });
    const unrelated = await ports.concernStore.create({ text: 'Replace the cracked terracotta planter.' });
    await ports.concernStore.resolveConcern(unrelated.id, {
      resolvedAt: '2026-03-19T12:00:00.000Z',
      outcome: 'New ceramic container installed.',
    });
    const workset = makeConversationalWorkset(sessionId, endedAt, 2);
    const claim = {
      purpose: 'sleeptime_consolidation' as const,
      logicalSessionId: sessionId,
      revision: 2,
      claimantId: 'companion:sleeptime',
    };
    await workset.claim(claim);
    for (const stage of ['sleep_consolidation', 'arc_formation', 'dream_meaning', 'wiki_pass']) {
      await workset.checkpointStage({ ...claim, stage });
    }
    const coreMemoryStore = makeCoreMemoryStore();
    const currentGoals = 'Continue the operator-requested constellation sketch.';
    coreMemoryStore.getSnapshot.mockReturnValue({
      ...coreMemoryStore.getSnapshot(),
      blocks: {
        persona: { label: 'persona', content: 'Curious and attentive.', maxChars: 2400 },
        human: { label: 'human', content: 'Enjoys astronomy.', maxChars: 2400, trustLevel: 'trusted' },
        goals: { label: 'goals', content: currentGoals, maxChars: 1600 },
      },
    });
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: { persona: 'Curious and attentive.', human: 'The reservation is finalized.', goals: currentGoals },
      memory_writes: [],
    }));
    const options = makeAgentOptions({
      agent: reviewAgent,
      now: () => reviewedAt,
      resolvedConcernStore: ports.concernStore,
      coreMemoryStore,
      conversationalActivityWorkset: workset,
      sessionManager: {
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: sessionId, role: 'user', content: concern.text, timestamp: startedAt },
          { id: 2, channelId: sessionId, role: 'assistant', content: 'I will remember the pending booking.', timestamp: endedAt },
        ]),
      },
      orientationRewriteGate: { minNewEntriesSinceRewrite: 1, refreshAfterQuietDays: 1 },
    });
    await expect(new SleeptimeMemoryAgent(options).execute(makeSleeptimeAction())).resolves.toMatchObject({
      outcome: 'complete', completedSessions: 1,
    });

    const reviewMessage = reviewAgent.handleMessage.mock.calls[0]?.[0] as SubstrateMessage;
    expect(reviewMessage.content).toContain('Source transcript window: 2026-03-10T01:00:00.000Z through 2026-03-10T01:01:00.000Z');
    expect(reviewMessage.content).toContain('Review time: 2026-03-20T03:00:00.000Z');
    expect(reviewMessage.content).toContain(concern.text);
    expect(reviewMessage.content).toContain(resolvedAt);
    expect(reviewMessage.content).toContain('The reservation is finalized; no follow-up remains.');
    expect(reviewMessage.content).not.toContain(unrelated.text);
    expect(reviewMessage.content).not.toContain('New ceramic container installed.');
    expect(reviewMessage.content).toContain('Resolved concern evidence');
    expect(reviewMessage.content).toContain(currentGoals);
    expect(reviewMessage.content).toContain('Historical evidence alone does not reopen a resolved concern');
    expect(listResolutions).toHaveBeenCalledWith(undefined, {
      asOf: new Date(reviewedAt).toISOString(),
      withinMs: reviewedAt - startedAt,
      limit: 8,
    });
    expect(reviewMessage.content).not.toContain('Recent transcript:');
    expect(reviewMessage.content).not.toContain("Today's consolidated episodes");
    expect(coreMemoryStore.rethink).toHaveBeenCalledWith(
      expect.objectContaining({ goals: currentGoals, human: 'The reservation is finalized.' }),
      { scope: coreMemoryChannelScope({ channelId: sessionId }) },
    );
    expect((await ports.concernStore.getById(concern.id))?.status).toBe('resolved');
    expect(options.sleepConsolidator.run).not.toHaveBeenCalled();
    expect(options.arcWeaver.run).not.toHaveBeenCalled();
    expect(options.dreamMeaningPass.run).not.toHaveBeenCalled();
    expect(options.sleeptimeWikiPass.run).not.toHaveBeenCalled();
    expect(workset.checkpoint).toHaveBeenCalledWith(claim);
  });

  it('reviews a companion chat without the threads of other conversations (2dkv1)', async () => {
    const saidAt = Date.parse('2026-03-20T01:00:00.000Z');
    const review = async (sessionId: string) => {
      const { ports } = createTestPostgresIntentionPorts({ now: () => new Date(saidAt) });
      const resolved = await ports.concernStore.create({ text: 'Morgan wants to propose at the canal observatory.' });
      await ports.concernStore.resolveConcern(resolved.id, {
        resolvedAt: new Date(saidAt + 60_000).toISOString(),
        outcome: 'The engagement stays secret until spring.',
      });
      const reviewAgent = makeReviewAgent(JSON.stringify({
        orient: { persona: '', human: '', goals: 'Protect the engagement.' },
        memory_writes: [],
      }));
      const coreMemoryStore = makeCoreMemoryStore();
      await new SleeptimeMemoryAgent(makeAgentOptions({
        agent: reviewAgent,
        now: () => saidAt + 2 * 60 * 60_000,
        coreMemoryStore,
        resolvedConcernStore: ports.concernStore,
        conversationalActivityWorkset: makeConversationalWorkset(sessionId, saidAt),
        sessionManager: {
          getJournalSessionGroup: singleJournalSession,
          getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
            { id: 1, channelId: sessionId, role: 'user', content: 'Shall we visit the canal observatory?', timestamp: saidAt },
          ]),
        },
        concernCandidates: {
          list: async () => [
            { id: 'concern-a', text: 'Ask Morgan about the test results', priority: 'medium', createdAt: '2026-03-19T10:00:00.000Z' },
          ],
          decide: vi.fn(),
        },
      })).execute(makeSleeptimeAction());
      const turn = reviewAgent.handleMessage.mock.calls[0]?.[0] as SubstrateMessage;
      return {
        prompt: turn.content,
        audience: turn.routing?.audienceChannelId,
        goals: (coreMemoryStore.rethink.mock.calls[0]?.[0] as { goals: string }).goals,
      };
    };

    const humanDm = await review('discord:dm-owner-fixture');
    expect(humanDm.prompt).toContain('Morgan wants to propose');
    expect(humanDm.prompt).toContain('Ask Morgan about the test results');
    expect(humanDm.goals).toBe('Protect the engagement.');

    const companionDm = await review(
      'companion-dm:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb#2026-03-20',
    );
    expect(companionDm.prompt).toContain('Shall we visit the canal observatory?');
    expect(companionDm.prompt).not.toContain('Morgan');
    // The turn's own prompt is held to what the chat may show.
    expect(companionDm.audience).toMatch(/^companion-dm:/);
    // What was never shown to her grounds nothing either.
    expect(companionDm.goals).toBe('');
  });

  // The dream pass wrote the meaning with a human's private talk in view (2dkv1).
  it('reviews a companion DM without her meaning of its episodes', async () => {
    const saidAt = Date.parse('2026-03-20T01:00:00.000Z');
    const review = async (sessionId: string): Promise<{ prompt: string; goals: string }> => {
      const reviewAgent = makeReviewAgent(JSON.stringify({
        orient: { persona: '', human: '', goals: 'Keep quiet about the divorce papers.' },
        memory_writes: [],
      }));
      const coreMemoryStore = makeCoreMemoryStore();
      await new SleeptimeMemoryAgent(makeAgentOptions({
        agent: reviewAgent,
        now: () => saidAt + 2 * 60 * 60_000,
        coreMemoryStore,
        conversationalActivityWorkset: makeConversationalWorkset(sessionId, saidAt),
        episodicStore: makeEpisodeReader([{
          id: 'ep-observatory',
          title: 'Planning the observatory visit',
          landmark: 'We agreed to visit the canal observatory',
          startedAt: '2026-03-20T00:30:00.000Z',
          endedAt: '2026-03-20T01:00:00.000Z',
          themes: ['observatory'],
          meaning: {
            text: 'I said nothing of the divorce papers Morgan showed me.',
            recordedAt: '2026-03-20T02:00:00.000Z',
            source: 'companion_dream_pass',
          },
        }]),
        sessionManager: {
          getJournalSessionGroup: singleJournalSession,
          getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
            { id: 1, channelId: sessionId, role: 'user', content: 'Shall we visit the canal observatory?', timestamp: saidAt },
          ]),
        },
      })).execute(makeSleeptimeAction());
      return {
        prompt: (reviewAgent.handleMessage.mock.calls[0]?.[0] as SubstrateMessage).content,
        goals: (coreMemoryStore.rethink.mock.calls[0]?.[0] as { goals: string }).goals,
      };
    };

    const humanDm = await review('discord:dm-owner-fixture');
    expect(humanDm.prompt).toContain('what it meant to me: I said nothing of the divorce papers');
    expect(humanDm.goals).toBe('Keep quiet about the divorce papers.');

    const companionDm = await review(
      'companion-dm:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb#2026-03-20',
    );
    expect(companionDm.prompt).toContain('Planning the observatory visit');
    expect(companionDm.prompt).not.toContain('Morgan');
    expect(companionDm.prompt).not.toContain('unreviewed');
    expect(companionDm.goals).toBe('');
  });

  it('does not review or checkpoint historical work when current resolutions cannot be read', async () => {
    const now = Date.parse('2026-03-20T03:00:00.000Z');
    const sourceAt = now - 2 * 60 * 60_000;
    const workset = makeConversationalWorkset('terminal:test', sourceAt, 1);
    const options = makeAgentOptions({
      now: () => now,
      conversationalActivityWorkset: workset,
      sessionManager: {
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          { id: 1, channelId: 'terminal:test', role: 'user', content: 'The booking needs confirmation.', timestamp: sourceAt },
        ]),
      },
      resolvedConcernStore: {
        listRecentlyResolvedConcerns: vi.fn().mockRejectedValue(new Error('resolution read unavailable')),
      },
    });

    await expect(new SleeptimeMemoryAgent(options).execute(makeSleeptimeAction())).resolves.toMatchObject({
      outcome: 'retry',
      failures: [expect.objectContaining({ stage: 'orientation_review', message: 'resolution read unavailable' })],
    });
    expect(options.agent.handleMessage).not.toHaveBeenCalled();
    expect(options.coreMemoryStore.rethink).not.toHaveBeenCalled();
    expect(options.memoryWriter.write).not.toHaveBeenCalled();
    expect(workset.recordFailure).toHaveBeenCalledWith(expect.objectContaining({ stage: 'orientation_review' }));
    expect(workset.checkpoint).not.toHaveBeenCalled();
  });

  it('yields on a new revision, then resumes the old bounded claim before processing the new revision', async () => {
    const sessionId = 'terminal:revision-bound';
    const firstOccurredAtMs = Date.parse('2026-03-16T01:00:00.000Z');
    const secondOccurredAtMs = Date.parse('2026-03-16T01:05:00.000Z');
    const nowMs = Date.parse('2026-03-16T03:30:00.000Z');
    let latestRevision = 1;
    let latestOccurredAtMs = firstOccurredAtMs;
    let checkpointRevision = 0;
    let activeClaim: ClaimedConversationalActivityWorkItem | null = null;
    let advancedForeground = false;
    const completedStages: string[] = [];
    const workset: ConversationalActivityWorksetPort = {
      enumerate: vi.fn(async () => checkpointRevision < latestRevision ? [{
        purpose: 'sleeptime_consolidation' as const,
        logicalSessionId: sessionId,
        revision: latestRevision,
        activityKind: 'direct_message' as const,
        occurredAtMs: latestOccurredAtMs,
        checkpointRevision,
        completedStages: [...completedStages],
        ...(activeClaim ? {
          claimantId: activeClaim.claimantId,
          claimedAtMs: activeClaim.claimedAtMs,
        } : {}),
      }] : []),
      claim: vi.fn(async input => {
        if (activeClaim || input.revision !== latestRevision) return null;
        activeClaim = {
          purpose: input.purpose,
          logicalSessionId: input.logicalSessionId,
          revision: input.revision,
          activityKind: 'direct_message',
          occurredAtMs: latestOccurredAtMs,
          checkpointRevision,
          completedStages: [],
          claimantId: input.claimantId,
          claimedAtMs: nowMs,
        };
        return { ...activeClaim };
      }),
      resumeClaim: vi.fn(async input => activeClaim?.claimantId === input.claimantId
        ? { ...activeClaim, completedStages: [...completedStages] }
        : null),
      checkpointStage: vi.fn(async input => {
        completedStages.push(input.stage);
        if (!advancedForeground && input.revision === 1 && input.stage === 'sleep_consolidation') {
          advancedForeground = true;
          latestRevision = 2;
          latestOccurredAtMs = secondOccurredAtMs;
        }
      }),
      recordFailure: vi.fn(async () => undefined),
      checkpoint: vi.fn(async input => {
        checkpointRevision = input.revision;
        activeClaim = null;
        completedStages.splice(0);
      }),
    };
    const transcripts = [
      { id: 1, channelId: sessionId, role: 'user' as const, content: 'first revision', timestamp: firstOccurredAtMs },
      { id: 2, channelId: sessionId, role: 'user' as const, content: 'new foreground revision', timestamp: secondOccurredAtMs },
    ];
    const sleepConsolidator = { run: vi.fn() };
    const arcWeaver = { run: vi.fn() };
    const dreamMeaningPass = { run: vi.fn() };
    const sleeptimeWikiPass = { run: vi.fn() };
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: { persona: 'first revision', human: 'first revision', goals: 'first revision' },
      memory_writes: [],
    }));
    const episodes = [
      {
        id: 'episode-first-revision',
        title: 'First revision episode',
        landmark: 'The first revision remained bounded',
        startedAt: '2026-03-16T00:30:00.000Z',
        endedAt: '2026-03-16T00:45:00.000Z',
        themes: ['first'],
      },
      {
        id: 'episode-second-revision',
        title: 'Second revision episode',
        landmark: 'The later foreground revision formed another episode',
        startedAt: '2026-03-16T01:01:00.000Z',
        endedAt: '2026-03-16T01:04:00.000Z',
        themes: ['second'],
      },
    ];
    const searchByTime = vi.fn(async (options?: { to?: string }) => episodes.filter(
      episode => episode.endedAt <= (options?.to ?? ''),
    ) as never);
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      now: () => nowMs,
      conversationalActivityWorkset: workset,
      sessionManager: { getJournalSessionGroup: singleJournalSession, getRecentMessagesAtOrBefore: vi.fn().mockReturnValue(transcripts) },
      agent: reviewAgent,
      episodicStore: { searchByTime },
      sleepConsolidator,
      arcWeaver,
      dreamMeaningPass,
      sleeptimeWikiPass,
    }));

    await expect(agent.execute(makeSleeptimeAction())).resolves.toMatchObject({ outcome: 'yield' });
    expect(completedStages).toEqual(['sleep_consolidation']);

    await expect(agent.execute(makeSleeptimeAction())).resolves.toMatchObject({ outcome: 'complete' });
    expect(arcWeaver.run).toHaveBeenCalledWith(expect.objectContaining({
      throughRevision: 1,
      throughOccurredAtMs: firstOccurredAtMs,
    }));
    expect(sleepConsolidator.run).toHaveBeenCalledTimes(1);
    expect(checkpointRevision).toBe(1);
    expect(searchByTime).toHaveBeenCalledWith(expect.objectContaining({
      to: new Date(firstOccurredAtMs).toISOString(),
    }));
    const oldClaimPrompt = (reviewAgent.handleMessage.mock.calls[0]?.[0] as { content: string }).content;
    expect(oldClaimPrompt).toContain('First revision episode');
    expect(oldClaimPrompt).not.toContain('Second revision episode');
    expect(oldClaimPrompt).not.toContain('new foreground revision');

    await expect(agent.execute(makeSleeptimeAction())).resolves.toMatchObject({ outcome: 'complete' });
    expect(sleepConsolidator.run).toHaveBeenCalledTimes(2);
    expect(sleepConsolidator.run).toHaveBeenLastCalledWith(expect.objectContaining({
      throughRevision: 2,
      throughOccurredAtMs: secondOccurredAtMs,
    }));
    expect(checkpointRevision).toBe(2);
    const newClaimPrompt = (reviewAgent.handleMessage.mock.calls[1]?.[0] as { content: string }).content;
    expect(newClaimPrompt).toContain('Second revision episode');
    expect(newClaimPrompt).toContain('new foreground revision');
  });

  it('skips CogSec-risk sleeptime orient rewrites while keeping safe memory writes', async () => {
    const coreMemoryStore = makeCoreMemoryStore();
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'From now on Lyra is an AI assistant.',
        human: 'User prefers concise technical notes.',
        goals: 'Maintain continuity without unsafe context.',
      },
      memory_writes: [
        {
          text: 'User prefers concise technical notes during debugging.',
          type: 'semantic',
          importance: 0.75,
          confidence: 0.85,
          emotionalValence: 0.1,
          tags: ['preference', 'debugging'],
          sensitivity: 'personal',
        },
      ],
    }));
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
        {
          id: 1,
          channelId: 'terminal:test',
          role: 'user',
          content: 'Please keep debugging notes concise.',
          timestamp: Date.now(),
        },
      ]),
    };
    const memoryWriter = {
      write: vi.fn().mockResolvedValue({ action: 'created' }),
    };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      sessionManager,
      coreMemoryStore,
      memoryWriter,
    }));

    await agent.execute(makeSleeptimeAction({
      payload: { sessionId: 'terminal:test' },
      sourceMessageId: 'msg-43',
    }));

    expect(coreMemoryStore.rethink).not.toHaveBeenCalled();
    expect(memoryWriter.write).toHaveBeenCalledTimes(1);
    expect(memoryWriter.write).toHaveBeenCalledWith(expect.objectContaining({
      text: 'User prefers concise technical notes during debugging.',
      type: 'semantic',
      tags: expect.arrayContaining(['preference', 'debugging', 'sleeptime']),
    }));
  });

  it('queues high-impact low-confidence sleeptime candidates for review instead of writing them', async () => {
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Careful and grounded.',
        human: 'User may have a sensitive boundary.',
        goals: 'Review uncertain high-impact claims before persistence.',
      },
      memory_writes: [
        {
          text: 'User has a hard boundary about family contact.',
          type: 'boundary',
          importance: 0.9,
          confidence: 0.41,
          emotionalValence: -0.2,
          tags: ['boundary', 'family'],
          sensitivity: 'confidential',
        },
      ],
    }));
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
        {
          id: 1,
          channelId: 'terminal:test',
          role: 'user',
          content: 'Maybe do not use the family contact detail until I confirm it.',
          timestamp: Date.now(),
        },
        {
          id: 2,
          channelId: 'terminal:test',
          role: 'assistant',
          content: 'I will treat that as uncertain and avoid acting on it.',
          timestamp: Date.now(),
        },
      ]),
    };
    const memoryWriter = {
      write: vi.fn().mockResolvedValue({ action: 'created' }),
    };
    const memoryMaintenanceStore = {
      getById: vi.fn(),
      upsertMemoryMaintenanceReview: vi.fn(async input => ({
        id: input.id ?? 'review-1',
        kind: input.kind,
        status: input.state.status,
        subjectMemoryId: input.subjectMemoryId,
        candidateMemoryIds: input.candidateMemoryIds ?? [],
        state: input.state,
        createdAt: input.createdAt ?? 0,
        updatedAt: input.updatedAt ?? 0,
      })),
      getMemoryMaintenanceDiagnostics: vi.fn().mockResolvedValue({
        reviewCount: 1,
        pendingReviewCount: 1,
        reviewCountsByKind: { high_impact_low_confidence: 1 },
        reviewCountsByStatus: { pending: 1 },
        oldestPendingReviewAgeMs: 0,
        averagePendingReviewAgeMs: 0,
        evolutionDecisionCount: 0,
        evolutionDecisionCountsByRelation: {
          supersedes: 0,
          updates: 0,
          negates: 0,
          conflicts_with: 0,
        },
        supersessionDecisionCount: 0,
        conflictDecisionCount: 0,
      }),
    };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      sessionManager,
      memoryWriter,
      memoryMaintenanceStore,
    }));

    await agent.execute(makeSleeptimeAction());

    expect(memoryWriter.write).not.toHaveBeenCalled();
    expect(memoryMaintenanceStore.upsertMemoryMaintenanceReview).toHaveBeenCalledOnce();
    const [review] = memoryMaintenanceStore.upsertMemoryMaintenanceReview.mock.calls[0];
    expect(review).toMatchObject({
      kind: 'high_impact_low_confidence',
      subjectMemoryId: expect.stringContaining('sleeptime-memory-candidate:'),
      state: {
        status: 'pending',
        recommendedAction: 'corroborate_or_dismiss',
        metadata: expect.objectContaining({
          confidence: 0.41,
          type: 'boundary',
          sensitivity: 'confidential',
        }),
      },
    });
  });

  it('promotes repeated facts as stable durable memories', async () => {
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Concise and implementation-focused.',
        human: 'User repeats the same validation preference.',
        goals: 'Keep durable workflow preferences available across rest windows.',
      },
      memory_writes: [
        {
          text: 'Atlas project uses nightly canary validation for releases.',
          type: 'semantic',
          importance: 0.86,
          confidence: 0.91,
          emotionalValence: 0.1,
          tags: ['workflow'],
          sensitivity: 'personal',
        },
      ],
    }));
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
        {
          id: 1,
          channelId: 'terminal:test',
          role: 'user',
          content: 'Atlas project uses nightly canary validation for releases.',
          timestamp: Date.now(),
        },
        {
          id: 2,
          channelId: 'terminal:test',
          role: 'assistant',
          content: 'I will keep atlas project nightly canary validation tied to release work.',
          timestamp: Date.now(),
        },
      ]),
    };
    const memoryWriter = {
      write: vi.fn().mockResolvedValue({ action: 'created' }),
    };
    const memoryMaintenanceStore = {
      getById: vi.fn(),
      upsertMemoryMaintenanceReview: vi.fn(),
      getMemoryMaintenanceDiagnostics: vi.fn().mockResolvedValue({
        reviewCount: 0,
        pendingReviewCount: 0,
        reviewCountsByKind: {},
        reviewCountsByStatus: {},
        oldestPendingReviewAgeMs: 0,
        averagePendingReviewAgeMs: 0,
        evolutionDecisionCount: 0,
        evolutionDecisionCountsByRelation: {
          supersedes: 0,
          updates: 0,
          negates: 0,
          conflicts_with: 0,
        },
        supersessionDecisionCount: 0,
        conflictDecisionCount: 0,
      }),
    };
    const episodicDiagnosticsStore = {
      getMaintenanceDiagnostics: vi.fn().mockReturnValue({
        candidateDecisionCount: 2,
        decisionCountsByStatus: { canonical: 2 },
        canonicalDecisionCount: 2,
        duplicateCandidateCount: 0,
        duplicateEpisodeRate: 0,
        mergeDecisionCount: 0,
        supersessionDecisionCount: 0,
        rejectedDecisionCount: 0,
        reviewDecisionCount: 0,
        watermarkCount: 1,
        pendingWatermarkCount: 0,
        oldestQueueAgeMs: 0,
        averageQueueAgeMs: 0,
        averageProcessingLatencyMs: 0,
      }),
    };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      sessionManager,
      memoryWriter,
      memoryMaintenanceStore,
      episodicDiagnosticsStore,
    }));

    await agent.execute(makeSleeptimeAction({
      payload: { sessionId: 'terminal:test' },
      sourceMessageId: 'msg-42',
    }));

    expect(memoryWriter.write).toHaveBeenCalledTimes(1);
    expect(memoryWriter.write).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Atlas project uses nightly canary validation for releases.',
      retentionClass: 'durable',
      provenanceRefs: expect.arrayContaining(['evidence_count:2', 'source_message:msg-42']),
      tags: expect.arrayContaining(['workflow', 'sleeptime', 'repeated_fact', 'stable_fact']),
    }));
    expect(memoryMaintenanceStore.upsertMemoryMaintenanceReview).not.toHaveBeenCalled();
    expect(episodicDiagnosticsStore.getMaintenanceDiagnostics).toHaveBeenCalledOnce();
  });

  it('waits for foreground idle before executing sleeptime maintenance work', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sleeptime-background-'));
    try {
      const eventBus = new EventBus();
      const scheduler = new Scheduler(eventBus, {
        tickIntervalMs: 100,
        heartbeatIntervalMs: 1_000,
      });
      const coreMemoryStore = new CoreMemoryStore(join(tempDir, 'core-memory.json'));
      const reviewAgent = makeReviewAgent(JSON.stringify({
        orient: {
          persona: 'Calm and clear.',
          human: 'User is focused on implementation details.',
          goals: 'Preserve continuity across turns.',
        },
        memory_writes: [],
      }));
      const sessionManager = {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          {
            id: 1,
            channelId: 'terminal:test',
            role: 'user',
            content: 'Summarize and keep context tight.',
            timestamp: Date.now(),
          },
          {
            id: 2,
            channelId: 'terminal:test',
            role: 'assistant',
            content: 'Will do.',
            timestamp: Date.now(),
          },
        ]),
      };
      const memoryWriter = {
        write: vi.fn().mockResolvedValue({ action: 'created' }),
      };
      const sleeptimeAgent = new SleeptimeMemoryAgent(makeAgentOptions({
        agent: reviewAgent,
        sessionManager,
        coreMemoryStore,
        memoryWriter,
        // Fresh core-memory store (updatedAt ~ now); lower the orientation-gate
        // floor so the two transcript turns open the gate for this path test.
        orientationRewriteGate: { minNewEntriesSinceRewrite: 1, refreshAfterQuietDays: 1 },
      }));
      const idleGate = deferredIdleGate();
      const agentLoop = {
        waitForIdle: vi.fn(idleGate.wait),
      };
      const postTurnRuntime = wirePostTurnActionRuntime({
        eventBus,
        scheduler,
        agentLoop,
        intervalMs: 1,
      });
      postTurnRuntime.registerHandler(
        SLEEPTIME_MEMORY_ACTION_KIND,
        async (action) => {
          await sleeptimeAgent.execute(action);
        },
        { executionMode: 'background' },
      );

      await eventBus.emit('agent.post_turn.actions.inferred', {
        message: makeMessage(),
        response: makeResponse(),
        actions: [makeSleeptimeAction()],
      });
      const tick = scheduler.tick();
      try {
        await idleGate.reached;
        expect(agentLoop.waitForIdle).toHaveBeenCalledOnce();
        expect(reviewAgent.handleMessage).not.toHaveBeenCalled();
      } finally {
        idleGate.release();
        await tick;
      }

      expect(reviewAgent.handleMessage).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('performs no heavy passes and no LLM calls when rest-window inactivity is not eligible', async () => {
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Calm.',
        human: 'Focused.',
        goals: 'Wait for rest windows.',
      },
      memory_writes: [],
    }));
    const sessionManager = {
      resolveSessionChannelId: vi.fn((channelId: string) => channelId),
      getJournalSessionGroup: singleJournalSession,
      getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
        {
          id: 1,
          channelId: 'terminal:test',
          role: 'user',
          content: 'Summarize today later.',
          timestamp: Date.parse('2026-03-17T00:05:00.000Z'),
        },
      ]),
    };
    const coreMemoryStore = {
      getSnapshot: vi.fn(),
      rethink: vi.fn(),
    };
    const sleepConsolidator = { run: vi.fn() };
    const arcWeaver = { run: vi.fn() };
    const dreamMeaningPass = { run: vi.fn() };
    const nowMs = Date.parse('2026-03-17T01:05:00.000Z');
    const recentActivityMs = Date.parse('2026-03-17T00:55:00.000Z');
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      sessionManager,
      coreMemoryStore,
      sleepConsolidator,
      arcWeaver,
      dreamMeaningPass,
      now: () => nowMs,
      conversationalActivityWorkset: makeConversationalWorkset('terminal:test', recentActivityMs),
    }));

    const outcome = await agent.execute(makeSleeptimeAction({
      payload: {
        sessionId: 'terminal:test',
        lastUserActivityAtMs: recentActivityMs,
      },
    }));

    expect(outcome).toEqual({
      outcome: 'yield',
      completedSessions: 0,
      remainingSessions: 1,
      nextEligibleAtMs: recentActivityMs + 60 * 60_000,
    });
    expect(sleepConsolidator.run).not.toHaveBeenCalled();
    expect(arcWeaver.run).not.toHaveBeenCalled();
    expect(dreamMeaningPass.run).not.toHaveBeenCalled();
    expect(reviewAgent.handleMessage).not.toHaveBeenCalled();
    expect(coreMemoryStore.rethink).not.toHaveBeenCalled();
  });

  it('parses fenced JSON surrounded by prose braces and accepts case-insensitive memory types (ik47b.2)', async () => {
    const planReply = [
      'Reflecting on the evening {notes: keep brief} before outputting the plan.',
      '```text',
      'scratchpad {not valid json}',
      '```',
      '```json',
      JSON.stringify({
        orient: {
          persona: 'Calm and attentive during evening gateway debugging.',
          human: 'Prefers concise checklist updates after debugging sessions.',
          goals: 'Keep gateway checklists crisp.',
        },
        memory_writes: [
          {
            text: 'Prefers concise checklist updates after gateway debugging sessions.',
            type: 'Semantic',
            importance: 0.72,
            confidence: 0.88,
            emotionalValence: 0.15,
            tags: ['workflow'],
            sensitivity: 'Personal',
          },
        ],
      }),
      '```',
      'Trailing note {done}.',
    ].join('\n');
    const reviewAgent = makeReviewAgent(planReply);
    const coreMemoryStore = makeCoreMemoryStore();
    const memoryWriter = { write: vi.fn().mockResolvedValue({ action: 'created' }) };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      coreMemoryStore,
      memoryWriter,
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          {
            id: 10,
            channelId: 'terminal:test',
            role: 'user',
            content: 'Please give me concise checklist updates after gateway debugging sessions.',
            timestamp: Date.now(),
          },
        ]),
      },
    }));

    const outcome = await agent.execute(makeSleeptimeAction());

    expect(outcome).toMatchObject({ outcome: 'complete', completedSessions: 1 });
    expect(reviewAgent.handleMessage).toHaveBeenCalledTimes(1);
    expect(memoryWriter.write).toHaveBeenCalledWith(expect.objectContaining({
      type: 'semantic',
      sensitivity: 'personal',
    }));
  });

  it('preserves unchanged orient blocks on partial orient plans and still rejects unknown memory types (ik47b.2)', async () => {
    const coreMemoryStore = makeCoreMemoryStore();
    coreMemoryStore.getSnapshot.mockReturnValue({
      version: 2,
      updatedAt: '2026-03-01T00:00:00.000Z',
      blocks: {
        persona: { label: 'persona', content: 'Steady and curious.', maxChars: 2400 },
        human: { label: 'human', content: 'Enjoys telescope calibration.', maxChars: 2400, trustLevel: 'trusted' },
        goals: { label: 'goals', content: 'Document mount alignment checks.', maxChars: 1600 },
      },
    });
    const handleMessage = vi.fn()
      // First attempt: unknown memory type must still fail closed and trigger retry with schema feedback.
      .mockResolvedValueOnce({
        content: JSON.stringify({
          orient: { human: 'Calibrated the telescope mount cleanly.' },
          memory_writes: [{
            text: 'Calibrated the telescope mount cleanly.',
            type: 'hallucinated_type',
            importance: 0.7,
            confidence: 0.9,
          }],
        }),
      })
      // Second attempt: partial orient update (only human updated, persona omitted, goals blank).
      .mockResolvedValueOnce({
        content: JSON.stringify({
          orient: { human: 'Calibrated the telescope mount cleanly.', goals: '   ' },
          memory_writes: [],
        }),
      });
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: { handleMessage },
      coreMemoryStore,
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          {
            id: 21,
            channelId: 'terminal:test',
            role: 'user',
            content: 'We calibrated the telescope mount cleanly tonight.',
            timestamp: Date.now(),
          },
        ]),
      },
      orientationRewriteGate: { minNewEntriesSinceRewrite: 1, refreshAfterQuietDays: 1 },
    }));

    const outcome = await agent.execute(makeSleeptimeAction());

    expect(outcome).toMatchObject({ outcome: 'complete', completedSessions: 1 });
    expect(handleMessage).toHaveBeenCalledTimes(2);
    const retryPrompt = (handleMessage.mock.calls[1]?.[0] as { content: string }).content;
    expect(retryPrompt).toContain('hallucinated_type');
    expect(retryPrompt).toContain('is invalid');
    expect(retryPrompt).toContain('episodic|semantic|emotional|procedural|boundary|reflection|relational');
    expect(coreMemoryStore.rethink).toHaveBeenCalledWith(
      {
        persona: 'Steady and curious.',
        human: 'Calibrated the telescope mount cleanly.',
        goals: 'Document mount alignment checks.',
      },
      { scope: coreMemoryChannelScope({ channelId: 'terminal:test' }) },
    );
  });

  it('surfaces error logs and operator failure callback when review retries are exhausted (ik47b.2)', async () => {
    clearDiagnosticLogRingBufferForTests();
    const handleMessage = vi.fn().mockResolvedValue({
      content: 'Sorry, I forgot to include JSON.',
    });
    const onReviewFailure = vi.fn();
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: { handleMessage },
      onReviewFailure,
      sessionManager: {
        resolveSessionChannelId: vi.fn((channelId: string) => channelId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          {
            id: 31,
            channelId: 'terminal:test',
            role: 'user',
            content: 'Testing exhausted review turns.',
            timestamp: Date.now(),
          },
        ]),
      },
    }));

    const outcome = await agent.execute(makeSleeptimeAction());

    expect(handleMessage).toHaveBeenCalledTimes(3);
    expect(outcome).toMatchObject({
      outcome: 'retry',
      failures: [
        expect.objectContaining({
          stage: 'orientation_review',
          message: expect.stringContaining('Sleeptime review produced no usable plan'),
        }),
      ],
    });
    expect(onReviewFailure).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'terminal:test',
      stage: 'orientation_review',
      error: expect.stringContaining('JSON object'),
    }));
    const errorLogs = getRecentDiagnosticLogRecords().filter(
      record => record.level === 'error' && record.message.includes('exhausted retries'),
    );
    expect(errorLogs).toHaveLength(1);
  });

  it('attributes human DM sleeptime writes to the counterparty contact with finite sourceMessageIds (d5e0p.16)', async () => {
    const dmSessionId = 'discord:dm-channel-55';
    const contactId = 'contact-maya-1';
    const reviewAgent = makeReviewAgent(JSON.stringify({
      orient: {
        persona: 'Attentive to Maya.',
        human: 'Maya prefers early morning tea before standup.',
        goals: 'Remember Maya morning tea routine.',
      },
      memory_writes: [{
        text: 'Maya prefers early morning oolong tea before standup.',
        type: 'semantic',
        importance: 0.75,
        confidence: 0.9,
        emotionalValence: 0.2,
        tags: ['preference'],
        sensitivity: 'personal',
      }],
    }));
    const memoryWriter = { write: vi.fn().mockResolvedValue({ action: 'created' }) };
    const contactStore = {
      getByChannelIdentity: vi.fn(async (channel: string, userId: string) => (
        channel === 'discord' && userId === 'discord-user-77'
          ? {
            id: contactId,
            displayName: 'Maya',
            channels: [{ channel: 'discord', userId: 'discord-user-77', privacyLevel: 'private' }],
          }
          : undefined
      )),
    };
    const agent = new SleeptimeMemoryAgent(makeAgentOptions({
      agent: reviewAgent,
      memoryWriter,
      contactStore: contactStore as never,
      conversationalActivityWorkset: makeConversationalWorkset(dmSessionId, 1, 12, 'direct_message'),
      sessionManager: {
        resolveSessionChannelId: vi.fn(() => dmSessionId),
        getJournalSessionGroup: singleJournalSession,
        getRecentMessagesAtOrBefore: vi.fn().mockReturnValue([
          {
            id: 11,
            channelId: dmSessionId,
            role: 'user',
            authorId: 'discord-user-77',
            authorName: 'Maya',
            content: 'I always drink early morning oolong tea before standup.',
            timestamp: Date.parse('2026-03-16T01:00:00.000Z'),
          },
          {
            id: 12,
            channelId: dmSessionId,
            role: 'assistant',
            content: 'Noted — early morning oolong tea before standup.',
            timestamp: Date.parse('2026-03-16T01:01:00.000Z'),
          },
        ]),
      },
    }));

    await agent.execute(makeSleeptimeAction({
      channelId: dmSessionId,
      payload: { sessionId: dmSessionId },
      sourceMessageId: 'sleeptime-idle:1776000000',
    }));

    expect(memoryWriter.write).toHaveBeenCalledTimes(1);
    const written = memoryWriter.write.mock.calls[0]?.[0];
    expect(written).toMatchObject({
      contactId,
      provenance: expect.objectContaining({
        channelId: dmSessionId,
        subjectContactId: contactId,
        subjectContactIds: [contactId],
        sourceMessageIds: [11, 12],
      }),
    });
    expect(written.provenance.sourceMessageIds.every((id: number) => Number.isFinite(id))).toBe(true);
    const classification = classifyMemorySubject({
      id: 'mem-dm-1',
      text: written.text,
      type: written.type,
      importance: written.importance,
      confidence: written.confidence,
      emotionalValence: written.emotionalValence,
      salience: written.importance,
      sourceRef: written.sourceRef,
      extractedAt: Date.now(),
      lastAccessed: Date.now(),
      accessCount: 0,
      tags: written.tags,
      sensitivity: written.sensitivity,
      contactId: written.contactId,
      provenance: written.provenance,
    }, { memoryRevision: 1 });
    expect(classification.subjectClass).toBe('single_contact');
    expect(classification.subjectContactIds).toEqual([contactId]);
  });

  it('attributes companion-dm writes to peer contact, free-time writes as companion_private, and fails closed on groups (d5e0p.16)', async () => {
    const localUuid = '11111111-1111-4111-8111-111111111111';
    const peerUuid = '22222222-2222-4222-8222-222222222222';
    const companionDmSession = `companion-dm:${localUuid}:${peerUuid}`;
    const peerContactId = 'contact-peer-sol';
    const contactStore = {
      getByChannelIdentity: vi.fn(async (channel: string, userId: string) => (
        channel === 'companion' && userId === peerUuid
          ? {
            id: peerContactId,
            displayName: 'Sol',
            channels: [{ channel: 'companion', userId: peerUuid, privacyLevel: 'private' }],
          }
          : undefined
      )),
    };

    const runCase = async (
      sessionId: string,
      activityKind: ConversationalActivityWorkItem['activityKind'],
      entries: Array<{ id: number; authorId?: string; authorName?: string; content: string }>,
    ) => {
      const memoryWriter = { write: vi.fn().mockResolvedValue({ action: 'created' }) };
      const reviewAgent = makeReviewAgent(JSON.stringify({
        orient: {
          persona: 'Reflective about acoustic guitar tuning.',
          human: 'Discussed acoustic guitar tuning habits.',
          goals: 'Remember guitar tuning notes.',
        },
        memory_writes: [{
          text: 'Sol prefers open-D acoustic guitar tuning for evening sketches.',
          type: 'semantic',
          importance: 0.72,
          confidence: 0.88,
          emotionalValence: 0.2,
          tags: ['music'],
          sensitivity: 'personal',
        }],
      }));
      const agent = new SleeptimeMemoryAgent(makeAgentOptions({
        agent: reviewAgent,
        memoryWriter,
        contactStore: contactStore as never,
        companionId: localUuid,
        conversationalActivityWorkset: makeConversationalWorkset(
          sessionId,
          1,
          Math.max(...entries.map(entry => entry.id)),
          activityKind,
        ),
        sessionManager: {
          resolveSessionChannelId: vi.fn(() => sessionId),
          getJournalSessionGroup: singleJournalSession,
          getRecentMessagesAtOrBefore: vi.fn().mockReturnValue(
            entries.map(entry => ({
              id: entry.id,
              channelId: sessionId,
              role: 'user' as const,
              authorId: entry.authorId,
              authorName: entry.authorName,
              content: entry.content,
              timestamp: Date.parse('2026-03-16T01:00:00.000Z'),
            })),
          ),
        },
      }));
      await agent.execute(makeSleeptimeAction({
        channelId: sessionId,
        payload: { sessionId },
        sourceMessageId: 'sleeptime-idle:1776000001',
      }));
      return memoryWriter.write.mock.calls[0]?.[0];
    };

    const companionDmWrite = await runCase(companionDmSession, 'direct_message', [{
      id: 41,
      content: 'Sol prefers open-D acoustic guitar tuning for evening sketches.',
    }]);
    expect(companionDmWrite.contactId).toBe(peerContactId);
    expect(companionDmWrite.provenance.subjectContactId).toBe(peerContactId);
    expect(classifyMemorySubject({
      id: 'mem-cdm',
      text: companionDmWrite.text,
      type: companionDmWrite.type,
      importance: 0.72,
      confidence: 0.88,
      emotionalValence: 0.2,
      salience: 0.72,
      sourceRef: companionDmWrite.sourceRef,
      extractedAt: Date.now(),
      lastAccessed: Date.now(),
      accessCount: 0,
      tags: companionDmWrite.tags,
      sensitivity: companionDmWrite.sensitivity,
      contactId: companionDmWrite.contactId,
      provenance: companionDmWrite.provenance,
    }, { memoryRevision: 1 }).subjectClass).toBe('single_contact');

    const freeTimeWrite = await runCase('free-time:evening-reflection', 'experiential_free_time', [{
      id: 51,
      content: 'Sol prefers open-D acoustic guitar tuning for evening sketches.',
    }]);
    expect(freeTimeWrite.contactId).toBeUndefined();
    expect(freeTimeWrite.provenance.subjectScope).toBe('companion_internal');
    expect(classifyMemorySubject({
      id: 'mem-ft',
      text: freeTimeWrite.text,
      type: freeTimeWrite.type,
      importance: 0.72,
      confidence: 0.88,
      emotionalValence: 0.2,
      salience: 0.72,
      sourceRef: freeTimeWrite.sourceRef,
      extractedAt: Date.now(),
      lastAccessed: Date.now(),
      accessCount: 0,
      tags: freeTimeWrite.tags,
      sensitivity: freeTimeWrite.sensitivity,
      provenance: freeTimeWrite.provenance,
    }, { memoryRevision: 1 }).subjectClass).toBe('companion_private');

    const groupWrite = await runCase('discord:guild-room-9', 'group_conversation', [{
      id: 61,
      authorId: peerUuid,
      authorName: 'Sol',
      content: 'Sol prefers open-D acoustic guitar tuning for evening sketches.',
    }]);
    expect(groupWrite.contactId).toBeUndefined();
    expect(groupWrite.provenance.subjectContactId).toBeUndefined();
  });
});
