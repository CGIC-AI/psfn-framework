import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  createAgentLoopEgressReplySender,
  createSessionRoomTranscript,
} from '../../app/agent/egress-reply-sender.js';
import type { EgressReplyDeliveryRequest } from '../../core/agent/arbiter/egress-lease-phase.js';
import type { LLMProviderPort } from '../../core/agent/contracts.js';
import { executePostTurnBackgroundWork } from '../../core/agent/background-work/post-turn-runtime.js';
import { BackgroundWorkSupervisor } from '../../core/agent/background-work/supervisor.js';
import {
  createBackgroundWorkIdentity,
  fingerprintBackgroundWorkPayload,
  fingerprintBackgroundWorkTurnRecord,
  type AutoCompactionBackgroundPayload,
  type EnqueueBackgroundWorkInput,
} from '../../core/agent/background-work/types.js';
import { createPostTurnOutboundGates } from '../../core/scheduler/post-turn-outbound-gates.js';
import { SessionManager } from '../../core/session/manager.js';
import { resolveSessionEntryTurnContext } from '../../core/session/turn-provenance.js';
import { createTurnId } from '../../core/turns/id.js';
import type {
  AgentResponse,
  LLMContext,
  TurnID,
  TurnRecord,
} from '../../shared/contracts/runtime.js';
import { EventBus } from '../../shared/event-bus.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { OutboundReplyDeduper } from '../../system/lifecycle/outbound-reply-dedupe.js';
import { openSessionStore } from '../../test-support/in-memory-turn-record-rows.js';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { createPostgresPool } from '../postgres.js';
import { SessionStore } from '../sessions/store.js';
import { PostgresBackgroundWorkStore } from './background-work-store.js';
import { PostgresTurnRecordEligibilityFence } from './turn-record-eligibility-fence.js';

/**
 * Whether auto-compaction may run next to a live chat turn, which decides if
 * the foreground lease can be retired (psfn-framework-hwars.15). The real
 * supervisor, job store, eligibility fence, session journal and compaction run
 * here; the summary model call is held open, so that a test chooses the instant
 * at which the compaction commits.
 *
 * Every message carries a marker and the fake summary repeats the markers it
 * was given. One list of markers therefore shows what a model reads: the
 * summary first, then the verbatim messages.
 *
 * Known defects are `it.fails`: they turn red, and have to become `it`, as soon
 * as the behaviour is fixed. The lease is what prevents the two that name it.
 */

const SESSION = 'api:live-compaction';
const SCHEMA = 'companion_a';
const CHANNEL_META = { isDirectMessage: false } as const;
/** Long enough that eight messages exceed the history budget of the job. */
const FILLER = Array.from({ length: 400 }, (_, index) => `leaf${String(index % 10)}`).join(' ');

function markersIn(text: string): number[] {
  return [...text.matchAll(/MSG\((\d+)\)/gu)].map(match => Number(match[1]));
}

function upTo(last: number): number[] {
  return Array.from({ length: last }, (_, index) => index + 1);
}

describe('auto-compaction next to a live chat turn', () => {
  let harness: PostgresTestHarness;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
  }, 90_000);

  afterAll(async () => {
    await harness.stop();
  }, 30_000);

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function setupRig() {
    const database = await harness.createDatabase();
    const store = await PostgresBackgroundWorkStore.connect(database.databaseUrl, { schema: SCHEMA });
    cleanups.push(async () => await store.close());
    const fencePool = createPostgresPool(database.databaseUrl, { schema: SCHEMA, max: 4 });
    cleanups.push(async () => await fencePool.end());
    const sessionsDir = mkdtempSync(join(tmpdir(), 'live-compaction-'));
    cleanups.push(() => rmSync(sessionsDir, { recursive: true, force: true }));
    const sessionStore = openSessionStore(sessionsDir, {
      turnRecordEligibilityFence: new PostgresTurnRecordEligibilityFence(fencePool, SCHEMA),
    });
    const sessionManager = new SessionManager(sessionStore, {
      dataDir: sessionsDir,
      defaultContextWindow: 128_000,
      compactionThresholdPct: 70,
      // Far above what these cases write: a marker is only missing when the compaction hid it.
      sessionHistoryBudgetPct: 60,
      observationMaskingWindow: 100,
      modelRoster: {
        chat: {
          provider: 'test',
          model: 'test',
          contextWindow: 128_000,
          maxTokens: 4_096,
          contextBudget: { sessionHistoryMinTokens: 1 },
        },
      },
    } as unknown as SubstrateConfig);

    let markSummaryRequested!: () => void;
    let releaseSummary!: () => void;
    const summaryRequested = new Promise<void>((resolve) => { markSummaryRequested = resolve; });
    const summaryReleased = new Promise<void>((resolve) => { releaseSummary = resolve; });
    const llmProvider = {
      complete: async (context: LLMContext) => {
        markSummaryRequested();
        await summaryReleased;
        const seen = markersIn(context.messages.map(message => String(message.content)).join('\n'));
        return { content: `Summary of ${seen.map(marker => `MSG(${String(marker)})`).join(' ')}` };
      },
    } as unknown as LLMProviderPort;
    const supervisor = new BackgroundWorkSupervisor({
      maxConcurrentSessions: 4,
      leaseDurationMs: 300_000,
      retryBaseDelayMs: 1_000,
      retryMaxDelayMs: 300_000,
      shutdownTimeoutMs: 5_000,
      terminalRetentionMs: 604_800_000,
      cleanupIntervalMs: 3_600_000,
      welfare: { deferThreshold: 8, ageThresholdMs: 300_000, reserveSlots: 1, maxDefers: 16 },
      store,
      eventBus: new EventBus(),
      now: () => 2_000,
      executor: async execution => await executePostTurnBackgroundWork(execution, {
        sessionManager,
        llmProvider,
        getMemoryExtractor: () => null,
        runIntentionPostTurnHooks: async () => undefined,
        emotionRuntime: { triggerEmotionAppraisal: async () => undefined },
        getEmotionTemplateVariables: () => ({}),
        tuning: { extractionDrainRequeueDelayMs: 250, foregroundPreemptionDeferDelayMs: 250 },
      }),
    });
    cleanups.push(async () => {
      releaseSummary();
      await supervisor.stop();
    });

    let markers = 0;
    let clock = 100;
    const nextText = () => {
      markers += 1;
      return `MSG(${String(markers)}) ${FILLER}`;
    };
    const user = (turnId: TurnID, metadata?: string) => {
      sessionManager.recordUserMessage(SESSION, nextText(), 'user-1', 'Robin', false, undefined, {
        turnId, requestId: `request-${turnId}`, channelMeta: CHANNEL_META, ...(metadata ? { metadata } : {}),
      });
    };
    const assistant = (turnId: TurnID) => {
      sessionManager.recordAssistantMessage(SESSION, nextText(), 'user-1', false, undefined, {
        turnId, requestId: `request-${turnId}`, channelMeta: CHANNEL_META,
      });
    };
    const record = async (turnId: TurnID): Promise<TurnRecord> => {
      clock += 1;
      const turnRecord: TurnRecord = {
        schemaVersion: 1,
        turnId,
        requestId: `request-${turnId}`,
        sessionId: SESSION,
        channelId: SESSION,
        channelType: 'api',
        startedAt: clock - 1,
        completedAt: clock,
        status: 'completed',
        userMessage: { role: 'user', content: 'prompt', timestamp: clock - 1 },
        assistantMessage: { role: 'assistant', content: 'response', timestamp: clock },
        toolCalls: [],
        extractedMemoryIds: [],
        concernDeltaRefs: [],
        contactDeltaRefs: [],
        versionPointers: { model: 'test-model' },
        provenanceRefs: [],
      };
      await sessionManager.recordTurn(turnRecord);
      return turnRecord;
    };
    const capture = async () => await sessionManager.captureTurnSessionContext({
      channelId: SESSION,
      channelMeta: CHANNEL_META,
    });
    /** The markers a model reads in the prompt built from this snapshot. */
    const render = async (snapshot: Awaited<ReturnType<typeof capture>>) => {
      const context = await sessionManager.buildContext(
        SESSION, 'System', '', undefined, undefined, CHANNEL_META, [], snapshot,
      );
      return markersIn([
        context.systemPrompt,
        ...context.messages.map(message => JSON.stringify(message.content)),
      ].join('\n'));
    };

    return {
      supervisor,
      sessionManager,
      sessionStore,
      summaryRequested,
      releaseSummary,
      nextText,
      user,
      assistant,
      record,
      capture,
      render,
      /** Someone else talks in the room without starting a turn. */
      observe: () => { user(createTurnId(), JSON.stringify({ type: 'observed_message' })); },
      /** Stored as hers without a turn id and without a statement about it. */
      appendUnstated: () => { sessionManager.recordAssistantMessage(SESSION, nextText()); },
      nextPrompt: async () => await render(await capture()),
      stored: () => new SessionStore(sessionsDir)
        .getEntriesInRange(SESSION, 1, Number.MAX_SAFE_INTEGER)
        .flatMap(entry => markersIn(entry.content)),
      summaries: () => sessionStore.getCompactionSummaries(SESSION).map(summary => ({
        coveredUpTo: summary.coveredUpTo,
        markers: markersIn(summary.summary),
      })),
      jobState: async (job: EnqueueBackgroundWorkInput) => (await store.get(job.jobId))?.state,
      /** The job the turn path enqueues once the reply of this turn is the last stored message. */
      compactionJob: (turnRecord: TurnRecord): EnqueueBackgroundWorkInput => {
        const payload: AutoCompactionBackgroundPayload = {
          schemaVersion: 1,
          kind: 'auto_compaction',
          source: {
            schemaVersion: 1,
            logicalSessionId: SESSION,
            channelId: SESSION,
            turnId: turnRecord.turnId,
            requestId: turnRecord.requestId,
            turnRecordFingerprint: fingerprintBackgroundWorkTurnRecord(turnRecord),
            createdAtMs: turnRecord.completedAt,
            assistantSessionEntryId: sessionStore.getRecent(SESSION, 1)[0]!.id,
          },
          systemPromptTokenCount: 10,
          memoriesTokenCount: 5,
          adaptiveProfile: {
            enabled: false,
            source: 'disabled',
            category: 'default',
            sessionHistoryBudgetPct: 2,
            memoryRetrievalBudgetPct: 2,
          },
          turnBudgetCharacteristics: {},
        };
        return {
          ...createBackgroundWorkIdentity({
            logicalSessionId: SESSION, turnId: turnRecord.turnId, kind: payload.kind,
          }),
          logicalSessionId: SESSION,
          kind: payload.kind,
          payload,
          payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
          sourceTurnId: turnRecord.turnId,
          sourceRequestId: turnRecord.requestId,
          sourceChannelId: SESSION,
          createdAtMs: turnRecord.completedAt,
          maxAttempts: 3,
        };
      },
    };
  }

  type Rig = Awaited<ReturnType<typeof setupRig>>;

  async function completeTurn(rig: Rig): Promise<TurnRecord> {
    const turnId = createTurnId();
    rig.user(turnId);
    rig.assistant(turnId);
    return await rig.record(turnId);
  }

  async function compact(rig: Rig, sourceTurn: TurnRecord): Promise<void> {
    await rig.supervisor.enqueue([rig.compactionJob(sourceTurn)]);
    await rig.summaryRequested;
    rig.releaseSummary();
    await rig.supervisor.waitForIdle();
  }

  it.each(['message', 'capture', 'prompt', 'reply', 'record', 'end'] as const)(
    'keeps every message once and in order when it commits before the %s of a later turn',
    async (instant) => {
      const rig = await setupRig();
      await completeTurn(rig);
      rig.observe();
      rig.observe(); // The cut falls behind this one, MSG(4).
      await completeTurn(rig);
      await rig.supervisor.enqueue([rig.compactionJob(await completeTurn(rig))]);
      await rig.summaryRequested;
      const commitBefore = async (step: typeof instant) => {
        if (step !== instant) return;
        rig.releaseSummary();
        await rig.supervisor.waitForIdle();
      };

      const later = createTurnId();
      await commitBefore('message');
      rig.user(later);
      await commitBefore('capture');
      const snapshot = await rig.capture();
      await commitBefore('prompt');
      const promptOfLaterTurn = await rig.render(snapshot);
      await commitBefore('reply');
      rig.assistant(later);
      await commitBefore('record');
      await rig.record(later);
      await commitBefore('end');

      expect(rig.summaries()).toEqual([{ coveredUpTo: 4, markers: upTo(4) }]);
      expect(promptOfLaterTurn).toEqual(upTo(9));
      expect(await rig.nextPrompt()).toEqual(upTo(10));
      expect(rig.stored()).toEqual(upTo(10));
    },
  );

  // psfn-framework-somsi: a prompt never opens with an assistant message, so a
  // cut behind a user message hides the reply to it until the next compaction
  // summarizes it: today MSG(6) is missing. No live turn is needed, the lease
  // does not help.
  it.fails('keeps the reply that follows a cut behind a user message', async () => {
    const rig = await setupRig();
    for (let turn = 0; turn < 4; turn += 1) await completeTurn(rig);
    await compact(rig, await completeTurn(rig));

    expect(await rig.nextPrompt()).toEqual(upTo(10));
  });

  // psfn-framework-eemsr: a message without a turn whose writer does not state
  // that no TurnRecord will exist is not given to the summary, and the cut hides
  // it all the same: today MSG(3) is missing. API outbound and API history
  // seeding store such rows, and so did every writer before the statement
  // existed. The summary has to stay without them, so the cut has to spare them.
  // No live turn is needed, the lease does not help.
  it.fails('keeps a message without a turn when its writer states nothing', async () => {
    const rig = await setupRig();
    await completeTurn(rig);
    rig.appendUnstated(); // MSG(3)
    rig.observe();
    rig.observe(); // The cut falls behind this one, MSG(5).
    await completeTurn(rig);
    const job = rig.compactionJob(await completeTurn(rig));
    const before = await rig.nextPrompt();
    await rig.supervisor.enqueue([job]);
    await rig.summaryRequested;
    rig.releaseSummary();
    await rig.supervisor.waitForIdle();

    // Summarized or verbatim, either is fine, so the order is not compared.
    expect((await rig.nextPrompt()).sort((a, b) => a - b)).toEqual(before);
  });

  /**
   * A message arrives while a turn is still working and starts a second turn, so
   * it is stored in front of the reply of the first. The first turn then ends
   * and enqueues its compaction while the second is live.
   */
  async function overlapTurns(rig: Rig) {
    await completeTurn(rig);
    const first = createTurnId();
    const second = createTurnId();
    rig.user(first);
    rig.user(second); // MSG(4)
    for (let message = 0; message < 3; message += 1) rig.observe();
    rig.assistant(first);
    return { second, firstJob: rig.compactionJob(await rig.record(first)) };
  }

  it('waits under the foreground lease for a turn that overlaps its source turn', async () => {
    const rig = await setupRig();
    const lease = rig.supervisor.beginForeground(SESSION);
    await lease.ready;
    const { second, firstJob } = await overlapTurns(rig);
    await rig.supervisor.enqueue([firstJob]);
    await rig.supervisor.tick();
    expect(await rig.jobState(firstJob)).toBe('queued');

    rig.assistant(second);
    rig.releaseSummary();
    await rig.supervisor.enqueue([rig.compactionJob(await rig.record(second))]);
    await rig.supervisor.endForeground(lease);
    await rig.supervisor.tick();
    await rig.supervisor.waitForIdle();

    expect(await rig.jobState(firstJob)).toBe('stale_discarded');
    expect(rig.summaries()).toEqual([{ coveredUpTo: 5, markers: upTo(5) }]);
    expect(await rig.nextPrompt()).toEqual(upTo(9));
  });

  // psfn-framework-hwars.15: the overlapping turn has no TurnRecord yet, so its
  // message is withheld from the summary. The cut is an id behind it and hides
  // it as covered all the same: today MSG(4) is missing.
  it.fails('keeps the message of an overlapping turn without the foreground lease', async () => {
    const rig = await setupRig();
    const { second, firstJob } = await overlapTurns(rig);
    await rig.supervisor.enqueue([firstJob]);
    await rig.summaryRequested;
    rig.releaseSummary();
    await rig.supervisor.waitForIdle();
    rig.assistant(second);
    await rig.record(second);

    expect(await rig.nextPrompt()).toEqual(upTo(9));
  });

  // psfn-framework-hwars.15: the compaction fences every turn id in its window,
  // that of the overlapping turn included, until the summary is written.
  // Recording a turn needs the same fence and gives up after 30 seconds. Memory
  // extraction fences the same way, and the lease does not hold that back
  // (psfn-framework-s98ep).
  it.fails('lets an overlapping turn finish during the summary call without the foreground lease', async () => {
    const rig = await setupRig();
    const { second, firstJob } = await overlapTurns(rig);
    await rig.supervisor.enqueue([firstJob]);
    await rig.summaryRequested;
    rig.assistant(second);
    const recording = rig.record(second);
    const outcome = await Promise.race([
      recording.then(() => 'recorded'),
      new Promise(resolve => setTimeout(resolve, 500, 'waiting for the summary call')),
    ]);
    rig.releaseSummary();
    await recording;
    await rig.supervisor.waitForIdle();

    expect(outcome).toBe('recorded');
  });

  /**
   * What she sends on her own and what she answers in a room is stored without
   * a turn, so no TurnRecord ever exists for it (psfn-framework-eemsr).
   */
  describe('with a message that never had a turn of its own', () => {
    /** What the outreach handler stores once the message is sent. */
    function sendOutreach(rig: Rig): void {
      const gates = createPostTurnOutboundGates({
        runtimeOptions: { sessionManager: rig.sessionManager },
        telemetryEventBus: undefined,
        lastIntentionFollowUpActivationByChannel: new Map(),
      });
      const action = { id: 'outreach-1', dedupeKey: 'outreach:1', sourceMessageId: 'thought-1' };
      const payload = { channelId: SESSION, channelType: 'api' as const, content: rig.nextText() };
      gates.recordOutreachCompanionMessage(action, payload);
      gates.recordOutreachSessionAudit(action, payload, 'sent', 'sent');
    }

    async function replyInRoom(rig: Rig): Promise<void> {
      const sender = createAgentLoopEgressReplySender({
        generator: {
          handleMessage: async () => ({ content: rig.nextText() } as AgentResponse),
        },
        delivery: { send: async () => undefined },
        companionName: 'Juniper',
        outboundReplyGuard: new OutboundReplyDeduper(),
        resolveDestinationDisclosure: () => ({ channelPrivacy: 'public', broadcast: false }),
        roomTranscript: createSessionRoomTranscript(rig.sessionStore),
      });
      const { outcome } = await sender.deliver({
        reservation: {} as EgressReplyDeliveryRequest['reservation'],
        lease: {} as EgressReplyDeliveryRequest['lease'],
        appraisal: { action: 'reply', reasonCode: 'addressed', confidence: 0.9 },
        trigger: {
          kind: 'inbound_room_message',
          channelId: SESSION,
          channelType: 'discord',
          sourceEventId: 'event-1',
          authorId: 'user-1',
          authorName: 'Robin',
          content: 'Juniper, are you there?',
          occurredAtMs: 1_000,
        },
        nowMs: 1_000,
      });
      expect(outcome).toBe('delivered');
    }

    it.each([
      ['sent on her own', sendOutreach],
      ['answered in a room', replyInRoom],
    ])('summarizes what she %s', async (_case, store) => {
      const rig = await setupRig();
      const extracted: number[] = [];
      rig.sessionManager.setPreCompactionExtractionHandler(async ({ entries }) => {
        extracted.push(...entries.flatMap(entry => markersIn(entry.content)));
      });
      await completeTurn(rig);
      await store(rig); // MSG(3)
      rig.observe(); // The cut falls behind this one, MSG(4).
      await completeTurn(rig);
      await compact(rig, await completeTurn(rig));

      expect(rig.summaries().map(summary => summary.markers)).toEqual([upTo(4)]);
      expect(await rig.nextPrompt()).toEqual(upTo(8));
      // Memory extraction never saw such a message and still does not.
      expect(extracted).toEqual([1, 2, 4]);
    });

    /** Everything a model still reads of the session: the summary and the prompt. */
    async function readAfterCompaction(rig: Rig): Promise<number[]> {
      await completeTurn(rig);
      rig.observe();
      await compact(rig, await completeTurn(rig));
      const summaries = rig.summaries();
      expect(summaries).toHaveLength(1);
      return [...summaries.flatMap(summary => summary.markers), ...await rig.nextPrompt()];
    }

    it('still withholds a turn that was withdrawn next to it', async () => {
      const rig = await setupRig();
      const withdrawn = await completeTurn(rig);
      sendOutreach(rig);
      await rig.sessionStore.redactTurn(SESSION, withdrawn.turnId, {
        actor: 'operator:test', reason: 'withdrawn',
      });

      const read = await readAfterCompaction(rig);
      expect(read).toContain(4);
      expect(read).not.toContain(1);
      expect(read).not.toContain(2);
    });

    it('still withholds the message itself once it is withdrawn', async () => {
      const rig = await setupRig();
      await completeTurn(rig);
      sendOutreach(rig);
      const sent = rig.sessionStore.getEntriesInRange(SESSION, 1, Number.MAX_SAFE_INTEGER)
        .find(entry => markersIn(entry.content).includes(3))!;
      await rig.sessionStore.redactTurn(SESSION, resolveSessionEntryTurnContext(sent).turnId, {
        actor: 'operator:test', reason: 'withdrawn',
      });

      const read = await readAfterCompaction(rig);
      expect(read).toContain(4);
      expect(read).not.toContain(3);
    });

    // Stored before the writers said anything about a turn, or by a writer that
    // cannot vouch for the text: Discord messages collected at startup are
    // other people's words that no intake screening has seen.
    it.each(['assistant', 'user'] as const)(
      'still withholds a message of the %s from the summary when its writer states nothing',
      async (role) => {
        const rig = await setupRig();
        await completeTurn(rig);
        rig.sessionStore.append({
          channelId: SESSION, role, content: rig.nextText(), timestamp: 1_000,
        });
        await readAfterCompaction(rig);

        expect(rig.summaries()[0]!.markers).toContain(4);
        expect(rig.summaries()[0]!.markers).not.toContain(3);
      },
    );
  });
});
