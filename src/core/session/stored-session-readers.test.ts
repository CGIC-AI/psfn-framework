import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hydrateStartupActiveCoreMemoryBlocks } from '../../faculties/core-memory/startup-hydration.js';
import { EpisodicSynthesizer } from '../../faculties/memory/episodic/synthesis.js';
import { EpisodeSynthesisLane } from '../../faculties/memory/episodic/synthesis-lane.js';
import { MemoryExtractor } from '../../faculties/memory/extraction.js';
import { hydrateStartupActiveMemoryContexts } from '../../faculties/memory/startup-hydration.js';
import { hydrateStartupWikiContexts } from '../../faculties/wiki/startup-hydration.js';
import { AdminPromptsServiceContext } from '../../operator/garden/services/prompts-service-context.js';
import { PostgresEpisodicStore } from '../../faculties/memory/episodic/postgres-store.js';
import type { SessionStore } from '../../persistence/sessions/store.js';
import { EventBus } from '../../shared/event-bus.js';
import { DEFAULT_TEMPORAL_WAKEUP_CONFIG } from '../../system/config/scheduler-config.js';
import { FakeEpisodicPool } from '../../test-support/fake-postgres-episodic-pool.js';
import { InMemoryMemoryStore } from '../../test-support/in-memory-memory-store.js';
import { openSessionStore } from '../../test-support/in-memory-turn-record-rows.js';
import { makeReasoningWireConfig } from '../../test-support/reasoning-wire.js';
import { registerAmbientPresenceOperation } from '../scheduler/ambient-presence.js';
import { collectDailyReviewEvidence } from '../scheduler/reflection-template-runtime/daily-review-evidence.js';
import { resolveReflectionContactContextBundle } from '../scheduler/reflection-template-runtime/reflection-contact-context.js';
import { evaluateReflectionNoveltyGate } from '../scheduler/reflection-template-runtime/reflection-novelty-gate.js';
import { Scheduler } from '../scheduler/scheduler.js';
import {
  registerTemporalWakeupTasks,
  TEMPORAL_WAKEUP_MORNING_TASK_ID,
} from '../scheduler/temporal-wakeup.js';
import { SessionManager } from './manager.js';

/**
 * Background work is given the id of the session it is about. `session
 * new|resume` moves the companion to another session, and only what comes in
 * from outside follows it there: a background lane reads, and leaves its notes
 * in, the session it was given (psfn-framework-sjc5b).
 */
describe('background lanes while the companion is in another session', () => {
  const STORED = 'api:harbour-room';
  const ACTIVE = 'api:telescope-room';
  const CONTACT = 'contact-harbour';
  const EVENING = Date.parse('2026-06-10T21:00:00.000Z');
  const MORNING = Date.parse('2026-06-11T08:05:00.000Z');

  let dir: string;
  let store: SessionStore;
  let manager: SessionManager;
  let seen: string[];

  beforeEach(() => {
    vi.stubEnv('TZ', 'UTC');
    vi.useFakeTimers({ toFake: ['Date'] });
    const config = makeReasoningWireConfig({}, {
      modelRoster: { chat: { model: 'test-model', provider: 'test', maxTokens: 1024, contextWindow: 128_000 } },
    });
    dir = mkdtempSync(join(tmpdir(), 'stored-session-readers-'));
    rmSync(config.dataDir, { recursive: true, force: true });
    store = openSessionStore(dir);
    manager = new SessionManager(store, { ...config, dataDir: dir }, new EventBus());
    seen = [];
    for (const [session, word, author, minutes] of [
      [ACTIVE, 'telescope', 'user-telescope', 0],
      [STORED, 'harbour', 'user-harbour', 30],
    ] as const) {
      for (let line = 0; line < 3; line += 1) {
        vi.setSystemTime(EVENING + (minutes + line * 2) * 60_000);
        manager.recordUserMessage(session, `We talked about the ${word} for a long while, part ${line}.`, author, author, true);
        vi.setSystemTime(EVENING + (minutes + line * 2 + 1) * 60_000);
        manager.recordAssistantMessage(session, `I remember the ${word} well, part ${line}.`, undefined, true);
      }
    }
    vi.setSystemTime(MORNING);
    manager.setActiveContextSession(ACTIVE);
    expect(manager.resolveSessionForIngress(STORED)).toBe(ACTIVE);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const llm = (content: string) => fromPartial<never>({
    stream: vi.fn(),
    complete: vi.fn(async (context: unknown) => {
      seen.push(JSON.stringify(context));
      return { content, model: 'test-model', inputTokens: 1, outputTokens: 1, toolCalls: [], stopReason: 'end_turn' };
    }),
  });

  const contactStore = fromPartial<never>({
    getById: async () => ({
      id: CONTACT,
      conversationChannels: [{ channelId: STORED, lastSeen: new Date(EVENING).toISOString() }],
    }),
  });

  const extractor = () => new MemoryExtractor(
    llm('<response></response>'),
    manager,
    new InMemoryMemoryStore().asPort(),
    fromPartial({ embed: async () => new Float32Array(8), embedBatch: async () => [], dims: 8 }),
    new EventBus(),
    { extractionInterval: 1 } as never,
    undefined,
    store,
  );

  const notesIn = (session: string) => store.getRecent(session, 50)
    .filter(entry => entry.role === 'system')
    .map(entry => entry.content);

  /** What each lane saw of the conversation it was given. */
  const readers: Record<string, () => Promise<unknown>> = {
    'active memory startup hydration': () => hydrateStartupActiveMemoryContexts({
      sessionManager: manager,
      memoryProvider: fromPartial({
        refreshActiveMemoryContext: async (input: { channelId: string; contextText: string }) => {
          if (input.channelId === STORED) seen.push(input.contextText);
          return null;
        },
      }),
    }),
    'wiki startup hydration': () => hydrateStartupWikiContexts({
      sessionManager: manager,
      tuning: { recentSessionLimit: 4, recentMessageLimit: 18, maxContextChars: 6_000 } as never,
      wikiRetrieval: fromPartial({
        refreshWikiContextBlock: async (input: { channelId: string; queryText: string }) => {
          if (input.channelId === STORED) seen.push(input.queryText);
          return null;
        },
      }),
    }),
    'core memory startup hydration': async () => {
      manager.setCoreMemoryProvider(fromPartial({
        formatForContext: (context: { channelId: string; participantId?: string }) => {
          if (context.channelId === STORED) seen.push(String(context.participantId));
          return 'block';
        },
      }));
      hydrateStartupActiveCoreMemoryBlocks({ sessionManager: manager });
    },
    'episode synthesis': async () => {
      const episodes = new PostgresEpisodicStore(fromPartial<Pool>(new FakeEpisodicPool()));
      const lane = new EpisodeSynthesisLane({
        sessionManager: manager,
        synthesizer: new EpisodicSynthesizer(episodes, manager, {}),
        watermarkStore: episodes,
        workset: fromPartial({
          enumerate: async () => [workItem()],
          claim: async () => ({ ...workItem(), claimantId: 'episode-synthesis', claimedAtMs: MORNING }),
          resumeClaim: async () => null,
          recordFailure: async (input: { message: string }) => { throw new Error(input.message); },
          checkpoint: async () => undefined,
          releaseClaim: async () => undefined,
        }),
        config: {
          daytimeSlots: ['09:00'], timezone: 'local', turnThreshold: 24, minRelevantTurns: 2,
          transcriptMessageLimit: 96, maxEpisodesPerRun: 6, gapSplitMinutes: 45, maxEntriesPerEpisode: 14,
          minConversationalEntries: 2, minSingleEntryChars: 120,
          sessionFailure: { maxAttempts: 3, retryBaseDelayMinutes: 30 }, finalPassIdleMinutes: 180,
        },
      });
      await lane.execute({ id: 'timer', channelId: STORED, sourceMessageId: 'timer', payload: { trigger: 'timer' } });
      seen.push(JSON.stringify(await episodes.searchByTime({
        from: new Date(EVENING - 1).toISOString(), to: new Date(MORNING).toISOString(), limit: 10,
      })));
    },
    'daily review evidence': async () => {
      const evidence = await collectDailyReviewEvidence({
        nowMs: MORNING, windowMs: 24 * 60 * 60_000, sessionManager: manager,
        scope: { kind: 'contact', channelId: STORED, sessionId: STORED, canonicalContactId: CONTACT },
      });
      seen.push(evidence.promptSection);
    },
    'reflection contact context': async () => {
      const context = await resolveReflectionContactContextBundle({
        template: fromPartial({ id: 'daily' }),
        reflectionPolicy: fromPartial({}),
        internalStateContext: null,
        reflectionChannelId: 'internal:reflection:daily',
        reflectionCanonicalContactId: CONTACT,
        runtimeOptions: { sessionManager: manager, contactStore },
        agentLoop: fromPartial({}),
        logger: fromPartial({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }),
      });
      seen.push(JSON.stringify(context.recentSessionMessages));
    },
    'memory extraction': async () => {
      await extractor().maybeExtract(STORED);
    },
  };

  function workItem() {
    return {
      purpose: 'episodic_synthesis' as const, logicalSessionId: STORED, revision: 6,
      activityKind: 'direct_message' as const, occurredAtMs: EVENING, checkpointRevision: 0, completedStages: [],
    };
  }

  it.each(Object.keys(readers))('%s reads the session it was given', async (name) => {
    await readers[name]!();

    expect(seen.join('\n')).not.toContain('telescope');
    expect(seen.join('\n')).toContain('harbour');
  });

  it('counts what is new for a reflection in the session of its contact', async () => {
    // Only the session the companion is in has gone on since the last reflection.
    manager.recordUserMessage(ACTIVE, 'The telescope arrived.', 'user-telescope', 'user-telescope', true);

    const gate = await evaluateReflectionNoveltyGate({
      template: fromPartial({ id: 'daily' }),
      reflectionChannelId: 'internal:reflection:daily',
      canonicalContactId: CONTACT,
      groupScope: undefined,
      runtimeOptions: {
        sessionManager: manager,
        contactStore,
        episodicWatermarkStore: fromPartial({
          getProcessingWatermark: async () => ({ lastProcessedAt: new Date(MORNING - 60_000).toISOString() }),
        }),
      },
    });

    expect(gate.inputs.newEntriesSinceLastReflection).toBe(0);
    expect(gate.open).toBe(false);
  });

  it('attributes a re-extracted range to the session it came from', async () => {
    const markers = vi.spyOn(store, 'insertExtractionMarker');

    await extractor().extractDirectBackfillRange({
      channelId: STORED,
      recoveredEntries: store.getRecent(STORED, 10),
      canonicalContactId: CONTACT,
    });

    expect(markers.mock.calls.map(([session]) => session)).toEqual([STORED]);
  });

  it('wakes the channel it chose with its own catch-up, and notes the wake there', async () => {
    const scheduler = new Scheduler(new EventBus(), { tickIntervalMs: 60_000, heartbeatIntervalMs: 1_800_000 });
    registerTemporalWakeupTasks({
      scheduler,
      sessionManager: manager,
      config: {
        ...DEFAULT_TEMPORAL_WAKEUP_CONFIG,
        morningWake: { ...DEFAULT_TEMPORAL_WAKEUP_CONFIG.morningWake, timezone: 'utc' },
        idleRefresher: { ...DEFAULT_TEMPORAL_WAKEUP_CONFIG.idleRefresher, enabled: false },
      },
      summarizeCatchUp: async ({ entries }) => entries.map(entry => entry.content).join(' '),
      invokeWakeTurn: async () => null,
    });

    await scheduler.getTask(TEMPORAL_WAKEUP_MORNING_TASK_ID)!.handler({ signal: new AbortController().signal });

    expect(notesIn(STORED)).toEqual([expect.stringContaining('I remember the harbour well')]);
    expect(notesIn(STORED)[0]).not.toContain('telescope');
    expect(notesIn(ACTIVE)).toEqual([]);
  });

  it('leaves the ambient presence note in the session it is about, and finds it again there', async () => {
    const checkOnce = async () => {
      let handler: (() => Promise<void>) | undefined;
      registerAmbientPresenceOperation({
        backgroundMaintenance: fromPartial({
          registerOperation: (operation: { handler: () => Promise<void> }) => { handler = operation.handler; },
        }),
        sessionManager: manager,
      });
      await handler!();
    };

    await checkOnce();
    // As after a restart: nothing but the journal knows about the first note.
    await checkOnce();

    expect(notesIn(STORED)).toHaveLength(1);
    expect(notesIn(ACTIVE)).toEqual([]);
  });

  it('still means the session of the turn in progress by the channel of that turn', () => {
    // An API turn on this channel was admitted to the session the companion is in.
    const turn = manager.createCapturedSessionReads({ logicalSessionId: ACTIVE, sourceChannelId: STORED });

    turn.run(() => manager.appendContextSystemNote(STORED, 'Someone came in.'));

    expect(store.getRecent(ACTIVE, 50).filter(entry => entry.role === 'system'))
      .toMatchObject([{ content: 'Someone came in.', originChannelId: STORED }]);
    expect(notesIn(STORED)).toEqual([]);
  });

  it('notes a prompt edit once in every conversation', () => {
    new AdminPromptsServiceContext(fromPartial({ sessionStore: store, sessionManager: manager }))
      .injectPromptEditSystemNote('The operator edited a prompt.');

    expect(notesIn(STORED)).toEqual(['The operator edited a prompt.']);
    expect(notesIn(ACTIVE)).toEqual(['The operator edited a prompt.']);
  });
});
