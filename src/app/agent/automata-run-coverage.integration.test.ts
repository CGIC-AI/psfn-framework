import { fromAny } from '@total-typescript/shoehorn';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  createBackgroundWorkRunRedeliveryOracle,
  memoryExtractionJobRunBinding,
} from '../../core/agent/background-work/automata-run-redelivery.js';
import type {
  ClaimedBackgroundWorkJob,
  MemoryExtractionBackgroundPayload,
} from '../../core/agent/background-work/types.js';
import { buildSessionMetadataWithTurn } from '../../core/session/turn-provenance.js';
import type { SessionEntry } from '../../core/session/types.js';
import { createTurnId } from '../../core/turns/id.js';
import { runGovernedAutomataClass } from '../../faculties/automata/bus/class-lifecycle.js';
import { reconcileRestartOrphanHandoffs } from '../../faculties/automata/bus/run-settlement.js';
import type { ProductionAutomataClassId } from '../../faculties/automata/registry-contract.js';
import { AUTOMATA_RUN_PROCESS_RESTART_REASON } from '../../faculties/automata/run-registry.js';
import {
  AUTOMATA_TERMINAL_HANDOFF_SOURCE,
  AUTOMATA_TERMINAL_NO_FINDING_SOURCE,
} from '../../faculties/automata/terminal-lifecycle.js';
import { MemoryExtractor } from '../../faculties/memory/extraction.js';
import { resetLastExtractionCount } from '../../faculties/memory/extraction/runtime-helpers.js';
import { loadAutomataPolicySeedDefaults } from '../../system/config/automata-policy-config.js';
import {
  createAutomataBusTestDatabase,
  startAutomataBusPostgresProcess,
  type AutomataBusPostgresProcess,
} from '../../operator/garden/services/automata-bus-postgres-process.test-support.js';
import {
  PGVECTOR_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { createBackgroundWorkAutomataLifecycle } from './automata-background-work-lifecycle.js';

const INTEGRATION_TIMEOUT_MS = 120_000;
const COMPANION_ID = 'companion-public-example';

let harness: PostgresTestHarness;

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: PGVECTOR_POSTGRES_TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  await harness.stop();
}, INTEGRATION_TIMEOUT_MS);

interface ExtractionJob {
  job: ClaimedBackgroundWorkJob;
  payload: MemoryExtractionBackgroundPayload;
}

function extractionJob(name: string): ExtractionJob {
  const createdAtMs = Date.now();
  const sessionId = `api:${name}`;
  return {
    job: {
      jobId: `job-${name}`,
      idempotencyKey: `memory-extraction:${name}`,
      logicalSessionId: sessionId,
      kind: 'memory_extraction',
      payloadSchemaVersion: 1,
      payload: {},
      payloadFingerprint: 'fingerprint',
      sourceTurnId: `turn-${name}`,
      sourceRequestId: `request-${name}`,
      sourceChannelId: sessionId,
      state: 'running',
      reasonCode: 'started',
      attemptCount: 1,
      maxAttempts: 3,
      createdAtMs,
      availableAtMs: createdAtMs,
      updatedAtMs: createdAtMs,
      leaseOwner: 'worker-1',
      leaseExpiresAtMs: createdAtMs + 60_000,
      revision: 1,
      deferCount: 0,
      welfareClaimed: false,
    },
    payload: {
      schemaVersion: 1,
      kind: 'memory_extraction',
      source: {
        schemaVersion: 1,
        logicalSessionId: sessionId,
        channelId: sessionId,
        turnId: `turn-${name}`,
        requestId: `request-${name}`,
        turnRecordFingerprint: 'fingerprint',
        createdAtMs,
      },
    },
  };
}

function entries(channelId: string, text: (index: number) => string): SessionEntry[] {
  return Array.from({ length: 6 }, (_value, index) => ({
    id: index + 1,
    channelId,
    role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
    content: text(index),
    timestamp: 1_000 + index,
  }));
}

const FACTS = [
  'Marta moved to Lisbon last spring',
  'Marta takes sailing lessons every weekend',
  'Marta plans to buy a small wooden boat',
] as const;
const FACTS_RESPONSE = `<response>${FACTS.map(text => (
  `<fact><text>${text}</text><type>semantic</type><importance>0.9</importance><confidence>0.95</confidence></fact>`
)).join('')}</response>`;

const FILLER = () => 'please recap';
const MEANINGFUL = (index: number) => `My sister Marta moved to Lisbon and started sailing lessons, part ${index}.`;

function createExtractor(process: AutomataBusPostgresProcess, options: { preGate?: boolean } = {}) {
  const complete = vi.fn().mockResolvedValue({ content: '<response></response>' });
  const decide = vi.fn(async () => ({
    ok: true,
    answers: { nothing_to_do: { type: 'noul', pYes: 0.95 } },
    backend: 'jev',
    probabilitySource: 'jev',
    latencyMs: 1,
  }));
  const persistMemoryWrite = vi.fn(async (_write: { memory: { text: string } }) => undefined);
  const extractor = new MemoryExtractor(
    fromAny({ complete }),
    fromAny({ getMessageCount: vi.fn().mockReturnValue(6), getRecentMessages: vi.fn().mockReturnValue([]) }),
    fromAny({
      getMemoriesByChannel: vi.fn().mockReturnValue([]),
      searchByEmbedding: vi.fn().mockResolvedValue([]),
      persistMemoryWrite,
    }),
    fromAny({ embed: vi.fn(async () => new Float32Array(8).fill(0.5)), embedBatch: vi.fn(), dims: 8 }),
    fromAny({ emit: vi.fn().mockResolvedValue(undefined) }),
    { extractionInterval: 5 },
    null,
    null,
    null,
    {
      automataBusWorkerAccess: process.lifecycle.workerAccess,
      automataRunRegistry: process.registry,
      automataTerminalLifecycle: process.lifecycle.terminal,
      ...(options.preGate
        ? { decisions: fromAny({ decide, siteSettings: () => ({ enabled: true, threshold: 0.8 }) }) }
        : {}),
    },
  );
  return { extractor, complete, decide, persistMemoryWrite };
}

async function extract(
  extractor: MemoryExtractor,
  { job, payload }: ExtractionJob,
  text: (index: number) => string,
  crossBoundary?: () => Promise<void>,
): Promise<void> {
  const { runId, ...automataOwnerBinding } = memoryExtractionJobRunBinding(job);
  await extractor.maybeExtract(
    payload.source.logicalSessionId,
    undefined,
    payload.source.turnId,
    undefined,
    undefined,
    crossBoundary,
    entries(payload.source.logicalSessionId, text),
    async () => undefined,
    { preemptionProtected: false, automataOwnerRunId: runId, automataOwnerBinding },
  );
}

/** An owner-less compaction of the job's own turn: it names its run after the same request. */
function compact(extractor: MemoryExtractor, { payload }: ExtractionJob): Promise<void> {
  const { logicalSessionId, requestId } = payload.source;
  return extractor.queueCompactionExtraction(
    logicalSessionId,
    entries(logicalSessionId, MEANINGFUL).map(entry => ({
      ...entry,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: createTurnId(),
        requestId,
        role: entry.role,
      }),
    })),
  );
}

function preemption(): Error {
  return Object.assign(new Error('model call preempted'), { name: 'ModelCallPreemptedError' });
}

const JOB_ENDINGS = [
  { endedBy: 'onCompleted', status: 'completed', statusReason: 'background_work_completed', failureReason: undefined },
  { endedBy: 'onFailed', status: 'failed', statusReason: 'background_work_failed', failureReason: 'retry_exhausted' },
  { endedBy: 'onExpiredTerminal', status: 'failed', statusReason: 'background_work_failed', failureReason: 'lease_expired' },
] as const;

async function endJob(
  lifecycle: ReturnType<typeof createBackgroundWorkAutomataLifecycle>,
  shared: ExtractionJob,
  endedBy: typeof JOB_ENDINGS[number]['endedBy'],
): Promise<void> {
  if (endedBy === 'onCompleted') await lifecycle.onCompleted(shared);
  else if (endedBy === 'onFailed') await lifecycle.onFailed({ ...shared, reasonCode: 'retry_exhausted' });
  else await lifecycle.onExpiredTerminal({ job: shared.job, reasonCode: 'lease_expired' });
}

async function coverageOf(process: AutomataBusPostgresProcess, automatonClass: ProductionAutomataClassId) {
  const { coverage } = await process.snapshot();
  const view = coverage.classes.find(entry => entry.automatonClass === automatonClass);
  if (!view) throw new Error(`Coverage has no class ${automatonClass}`);
  return view;
}

async function terminalHandoffs(process: AutomataBusPostgresProcess, runId: string) {
  return (await process.history()).filter(event => (
    event.context.runId === runId
    && event.type === 'finding'
    && (event.body.source === AUTOMATA_TERMINAL_HANDOFF_SOURCE
      || event.body.source === AUTOMATA_TERMINAL_NO_FINDING_SOURCE)
  ));
}

async function startFreeTimeRun(process: AutomataBusPostgresProcess, runId: string): Promise<void> {
  await process.registry.register({
    runId,
    automatonClass: 'scheduler.free_time',
    workerId: 'free-time',
    taskId: 'free-time-task',
    taskLabel: 'Free time',
    taskSummary: 'One bounded free-time run.',
    sessionIds: ['session-free-time'],
  });
  await process.registry.transition(runId, { status: 'running', reason: 'automata_run_started' });
}

describe('Automata coverage after background extraction jobs', () => {
  it('stays clean through more consecutive gated skips than the empty-streak threshold', async () => {
    const process = await startAutomataBusPostgresProcess({
      databaseUrl: await createAutomataBusTestDatabase(harness),
      companionId: COMPANION_ID,
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
      const lowSignal = createExtractor(process);
      const preGated = createExtractor(process, { preGate: true });
      const skipsPerGate = process.policy.bus.health.emptyRunThreshold + 1;
      for (let index = 0; index < skipsPerGate; index += 1) {
        const filler = extractionJob(`skip-low-signal-${index}`);
        await lifecycle.onClaimed(filler);
        await extract(lowSignal.extractor, filler, FILLER);
        await lifecycle.onCompleted(filler);

        const interval = extractionJob(`skip-interval-${index}`);
        await lifecycle.onClaimed(interval);
        await extract(preGated.extractor, interval, MEANINGFUL);
        await lifecycle.onCompleted(interval);
      }
      expect(preGated.decide).toHaveBeenCalledTimes(skipsPerGate);
      expect(lowSignal.complete).not.toHaveBeenCalled();
      expect(preGated.complete).not.toHaveBeenCalled();

      expect(process.registry.listRetainedRunsForRuntime()).toEqual([]);
      expect(await coverageOf(process, 'memory.extraction')).toMatchObject({
        runs: { total: 0 },
        terminalizationGaps: 0,
        degradationReasons: [],
        health: 'idle',
      });

      // A job that does extract opens the run under the job's own binding.
      const worked = extractionJob('worked');
      await lifecycle.onClaimed(worked);
      await extract(lowSignal.extractor, worked, MEANINGFUL);
      await lifecycle.onCompleted(worked);
      expect(lowSignal.complete).toHaveBeenCalled();
      expect(process.registry.getRun('request-worked')).toMatchObject({
        workerId: 'background-work:job-worked',
        status: 'completed',
      });
      expect(await terminalHandoffs(process, 'request-worked')).toHaveLength(1);
      expect(await coverageOf(process, 'memory.extraction')).toMatchObject({
        runs: { total: 1, completed: 1 },
        terminalizationGaps: 0,
        degradationReasons: [],
      });
    } finally {
      await process.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('hands off a run an interrupted attempt opened and the next attempt had no use for', async () => {
    const process = await startAutomataBusPostgresProcess({
      databaseUrl: await createAutomataBusTestDatabase(harness),
      companionId: COMPANION_ID,
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
      const { extractor, complete } = createExtractor(process);
      const interrupted = extractionJob('interrupted');
      complete.mockRejectedValueOnce(
        Object.assign(new Error('model call preempted'), { name: 'ModelCallPreemptedError' }),
      );
      await lifecycle.onClaimed(interrupted);
      await expect(extract(extractor, interrupted, MEANINGFUL)).rejects.toThrow('model call preempted');
      expect(process.registry.getRun('request-interrupted')?.status).toBe('running');

      await lifecycle.onClaimed(interrupted);
      await lifecycle.onCompleted(interrupted);
      expect(process.registry.getRun('request-interrupted')).toMatchObject({
        status: 'completed',
        statusReason: 'background_work_completed',
      });
      expect(await terminalHandoffs(process, 'request-interrupted')).toHaveLength(1);
      expect((await coverageOf(process, 'memory.extraction')).degradationReasons).toEqual([]);
    } finally {
      await process.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it.each([
    { settledBy: 'onFailed', status: 'failed', failureReason: 'retry_exhausted' },
    { settledBy: 'onExpiredTerminal', status: 'failed', failureReason: 'lease_expired' },
    { settledBy: 'onCompleted', status: 'completed', failureReason: undefined },
  ] as const)('settles the retry run a job opened behind an interrupted compaction ($settledBy)', async (
    { settledBy, status, failureReason },
  ) => {
    const process = await startAutomataBusPostgresProcess({
      databaseUrl: await createAutomataBusTestDatabase(harness),
      companionId: COMPANION_ID,
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
      const { extractor, complete } = createExtractor(process);
      const shared = extractionJob('shared');
      const { requestId } = shared.payload.source;
      complete.mockRejectedValue(
        Object.assign(new Error('model call preempted'), { name: 'ModelCallPreemptedError' }),
      );
      // The owner-less compaction names its run after the same request.
      await expect(compact(extractor, shared)).rejects.toThrow('model call preempted');
      expect(process.registry.getRun(requestId)).toMatchObject({
        status: 'failed',
        failureReason: 'interrupted_without_owner',
      });

      await lifecycle.onClaimed(shared);
      await expect(extract(extractor, shared, MEANINGFUL)).rejects.toThrow('model call preempted');
      const retry = process.registry.listRetainedRunsForRuntime().find(run => run.sourceRunId === requestId);
      expect(retry?.status).toBe('running');

      if (settledBy === 'onFailed') await lifecycle.onFailed({ ...shared, reasonCode: 'retry_exhausted' });
      else if (settledBy === 'onExpiredTerminal') {
        await lifecycle.onExpiredTerminal({ job: shared.job, reasonCode: 'lease_expired' });
      } else {
        // The next attempt is claimed and its gates skip it.
        await lifecycle.onClaimed(shared);
        await lifecycle.onCompleted(shared);
      }
      expect(process.registry.getRun(retry!.runId)).toMatchObject({
        status,
        ...(failureReason ? { failureReason, outcome: 'blocked' } : {}),
      });
      expect(await terminalHandoffs(process, retry!.runId)).toHaveLength(1);
      expect(await coverageOf(process, 'memory.extraction')).toMatchObject({
        runs: { total: 2, active: 0 },
        terminalizationGaps: 0,
        degradationReasons: [],
      });
    } finally {
      await process.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it.each(['onCompleted', 'onFailed', 'onExpiredTerminal'] as const)(
    'leaves a run a compaction is still working on for the compaction to settle (%s)',
    async (endedBy) => {
      const process = await startAutomataBusPostgresProcess({
        databaseUrl: await createAutomataBusTestDatabase(harness),
        companionId: COMPANION_ID,
      });
      try {
        const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
        const { extractor, complete } = createExtractor(process);
        const shared = extractionJob('concurrent');
        const { requestId } = shared.payload.source;
        let answer!: (response: { content: string }) => void;
        complete.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
        const compaction = compact(extractor, shared);
        await vi.waitFor(() => { expect(complete).toHaveBeenCalled(); });

        await lifecycle.onClaimed(shared);
        if (endedBy === 'onCompleted') await lifecycle.onCompleted(shared);
        else if (endedBy === 'onFailed') await lifecycle.onFailed({ ...shared, reasonCode: 'retry_exhausted' });
        else await lifecycle.onExpiredTerminal({ job: shared.job, reasonCode: 'lease_expired' });
        expect(process.registry.getRun(requestId)?.status).toBe('running');
        expect(await terminalHandoffs(process, requestId)).toEqual([]);

        answer({ content: '<response></response>' });
        await compaction;
        expect(process.registry.getRun(requestId)).toMatchObject({
          status: 'completed',
          statusReason: 'memory_extraction_completed',
        });
        const handoffs = await terminalHandoffs(process, requestId);
        expect(handoffs.map(event => event.body.source)).toEqual([AUTOMATA_TERMINAL_HANDOFF_SOURCE]);
      } finally {
        await process.close();
      }
    },
    INTEGRATION_TIMEOUT_MS,
  );

  it.each([
    { name: 'preempted', error: preemption },
    { name: 'errored', error: () => new Error('provider broke') },
  ])('lets a job resume its run after a compaction that adopted it ended ($name)', async ({ name, error }) => {
    const process = await startAutomataBusPostgresProcess({
      databaseUrl: await createAutomataBusTestDatabase(harness),
      companionId: COMPANION_ID,
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
      const { extractor, complete } = createExtractor(process);
      const shared = extractionJob(`adopted-${name}`);
      const { requestId } = shared.payload.source;
      complete.mockRejectedValueOnce(preemption());
      await lifecycle.onClaimed(shared);
      await expect(extract(extractor, shared, MEANINGFUL)).rejects.toThrow('model call preempted');

      complete.mockRejectedValueOnce(error());
      await expect(compact(extractor, shared)).rejects.toThrow();
      expect(complete).toHaveBeenCalledTimes(2);
      expect(process.registry.getRun(requestId)).toMatchObject({
        workerId: `background-work:job-adopted-${name}`,
        status: 'running',
      });
      expect(await terminalHandoffs(process, requestId)).toEqual([]);

      await lifecycle.onClaimed(shared);
      await extract(extractor, shared, MEANINGFUL);
      await lifecycle.onCompleted(shared);
      expect(complete).toHaveBeenCalledTimes(3);
      expect(process.registry.getRun(requestId)).toMatchObject({
        status: 'completed',
        statusReason: 'memory_extraction_completed',
      });
      expect(await terminalHandoffs(process, requestId)).toHaveLength(1);
    } finally {
      await process.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('lets a job resume a retry run after another compaction that adopted it errored', async () => {
    const process = await startAutomataBusPostgresProcess({
      databaseUrl: await createAutomataBusTestDatabase(harness),
      companionId: COMPANION_ID,
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
      const { extractor, complete } = createExtractor(process);
      const shared = extractionJob('adopted-retry');
      const { requestId } = shared.payload.source;
      complete.mockRejectedValueOnce(preemption());
      await expect(compact(extractor, shared)).rejects.toThrow('model call preempted');
      complete.mockRejectedValueOnce(preemption());
      await lifecycle.onClaimed(shared);
      await expect(extract(extractor, shared, MEANINGFUL)).rejects.toThrow('model call preempted');
      const retry = process.registry.listRetainedRunsForRuntime().find(run => run.sourceRunId === requestId)!;

      complete.mockRejectedValueOnce(new Error('provider broke'));
      await expect(compact(extractor, shared)).rejects.toThrow();
      expect(complete).toHaveBeenCalledTimes(3);
      expect(process.registry.getRun(retry.runId)?.status).toBe('running');

      await lifecycle.onClaimed(shared);
      await extract(extractor, shared, MEANINGFUL);
      await lifecycle.onCompleted(shared);
      expect(complete).toHaveBeenCalledTimes(4);
      expect(process.registry.getRun(retry.runId)).toMatchObject({
        status: 'completed',
        statusReason: 'memory_extraction_completed',
      });
      expect(await terminalHandoffs(process, retry.runId)).toHaveLength(1);
      expect(await coverageOf(process, 'memory.extraction')).toMatchObject({
        runs: { total: 2, active: 0 },
        terminalizationGaps: 0,
      });
    } finally {
      await process.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it.each([
    { name: 'adopted', worker: 'a compaction that adopted the job run', jobAttemptedFirst: true, compacts: true },
    { name: 'opened', worker: 'a compaction that opened the run', jobAttemptedFirst: false, compacts: true },
    { name: 'receipt', worker: 'a receipt-bound job', jobAttemptedFirst: false, compacts: false },
  ])('writes every fact once when a shutdown starts between two writes of $worker', async ({
    name, jobAttemptedFirst, compacts,
  }) => {
    const process = await startAutomataBusPostgresProcess({
      databaseUrl: await createAutomataBusTestDatabase(harness),
      companionId: COMPANION_ID,
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
      const { extractor, complete, persistMemoryWrite } = createExtractor(process);
      const shared = extractionJob(`mid-write-${name}`);
      const { requestId } = shared.payload.source;
      if (jobAttemptedFirst) {
        complete.mockRejectedValueOnce(preemption());
        await lifecycle.onClaimed(shared);
        await expect(extract(extractor, shared, MEANINGFUL)).rejects.toThrow('model call preempted');
      }
      complete.mockResolvedValueOnce({ content: FACTS_RESPONSE });
      let stopped!: Promise<boolean>;
      persistMemoryWrite.mockImplementationOnce(async () => { stopped = extractor.stop(); });
      if (compacts) await compact(extractor, shared);
      else await extract(extractor, shared, MEANINGFUL, async () => undefined);
      expect(await stopped).toBe(true);

      expect(persistMemoryWrite.mock.calls.map(([write]) => write.memory.text)).toEqual(FACTS);
      expect(process.registry.getRun(requestId)).toMatchObject({
        status: 'completed',
        statusReason: 'memory_extraction_completed',
      });
      expect(await terminalHandoffs(process, requestId)).toHaveLength(1);

      // The redelivered job finds the turn done and derives nothing a second time.
      resetLastExtractionCount();
      const redelivered = createExtractor(process);
      await lifecycle.onClaimed(shared);
      await extract(redelivered.extractor, shared, MEANINGFUL);
      await lifecycle.onCompleted(shared);
      expect(redelivered.complete).not.toHaveBeenCalled();
    } finally {
      await process.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('lets a job resume its run after a shutdown refused its first write', async () => {
    const process = await startAutomataBusPostgresProcess({
      databaseUrl: await createAutomataBusTestDatabase(harness),
      companionId: COMPANION_ID,
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
      const { extractor, complete, persistMemoryWrite } = createExtractor(process);
      const shared = extractionJob('refused-write');
      const { requestId } = shared.payload.source;
      complete.mockResolvedValue({ content: FACTS_RESPONSE });
      await lifecycle.onClaimed(shared);
      // The supervisor stops before the extractor does, and refuses the write boundary itself.
      await expect(extract(extractor, shared, MEANINGFUL, async () => {
        throw Object.assign(new Error('shutting down'), { name: 'BackgroundWorkShutdownRequeueError' });
      })).rejects.toThrow('shutting down');
      expect(persistMemoryWrite).not.toHaveBeenCalled();
      expect(process.registry.getRun(requestId)?.status).toBe('running');

      await lifecycle.onClaimed(shared);
      await extract(extractor, shared, MEANINGFUL, async () => undefined);
      await lifecycle.onCompleted(shared);
      expect(persistMemoryWrite.mock.calls.map(([write]) => write.memory.text)).toEqual(FACTS);
      expect(process.registry.getRun(requestId)).toMatchObject({
        status: 'completed',
        statusReason: 'memory_extraction_completed',
      });
      expect(await terminalHandoffs(process, requestId)).toHaveLength(1);
    } finally {
      await process.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it.each([
    { opener: 'job', jobAttemptedFirst: true, openerWorkerId: 'background-work:job-drain-job', runs: 1 },
    { opener: 'compaction', jobAttemptedFirst: false, openerWorkerId: 'memory-extraction', runs: 2 },
  ])('redelivers a job after a shutdown cut a compaction of its turn short (run opened by the $opener)', async ({
    opener, jobAttemptedFirst, openerWorkerId, runs,
  }) => {
    const databaseUrl = await createAutomataBusTestDatabase(harness);
    const shared = extractionJob(`drain-${opener}`);
    const { requestId } = shared.payload.source;
    const previous = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    try {
      const { extractor, complete } = createExtractor(previous);
      if (jobAttemptedFirst) {
        complete.mockRejectedValueOnce(preemption());
        await createBackgroundWorkAutomataLifecycle(previous.lifecycle).onClaimed(shared);
        await expect(extract(extractor, shared, MEANINGFUL)).rejects.toThrow('model call preempted');
        complete.mockClear();
      }
      let answer!: (response: { content: string }) => void;
      complete.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      const compaction = compact(extractor, shared);
      await vi.waitFor(() => { expect(complete).toHaveBeenCalledOnce(); });
      const stopped = extractor.stop();
      answer({ content: '<response></response>' });
      await compaction;
      expect(await stopped).toBe(true);
    } finally {
      await previous.close();
    }

    // Interval coverage lives in memory, so a restarted process starts without it.
    resetLastExtractionCount();
    const current = await startAutomataBusPostgresProcess({
      databaseUrl,
      companionId: COMPANION_ID,
      redelivery: createBackgroundWorkRunRedeliveryOracle({
        listNonTerminalJobsForRunLinkage: async () => [{
          ...shared.job, state: 'queued', leaseExpiryCount: 0, boundaryCrossed: false,
        }],
      }),
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(current.lifecycle);
      const { extractor, complete } = createExtractor(current);
      await lifecycle.onClaimed(shared);
      await extract(extractor, shared, MEANINGFUL);
      await lifecycle.onCompleted(shared);
      expect(complete).toHaveBeenCalledOnce();

      const opened = await current.registry.loadExactRun(requestId);
      const retry = current.registry.listRetainedRunsForRuntime().find(run => run.sourceRunId === requestId);
      expect(opened).toMatchObject({
        workerId: openerWorkerId,
        ...(jobAttemptedFirst ? {} : { status: 'failed', failureReason: 'interrupted_without_owner' }),
      });
      const finished = jobAttemptedFirst ? opened! : retry!;
      expect(finished).toMatchObject({ status: 'completed', statusReason: 'memory_extraction_completed' });
      expect(await terminalHandoffs(current, finished.runId)).toHaveLength(1);
      expect(await coverageOf(current, 'memory.extraction')).toMatchObject({
        runs: { total: runs, active: 0 },
        terminalizationGaps: 0,
        degradationReasons: [],
      });
    } finally {
      await current.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it.each(JOB_ENDINGS)(
    'closes the run of a job that ended while a compaction later interrupted was working on it ($endedBy)',
    async ({ endedBy, status, statusReason, failureReason }) => {
      const process = await startAutomataBusPostgresProcess({
        databaseUrl: await createAutomataBusTestDatabase(harness),
        companionId: COMPANION_ID,
      });
      try {
        const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
        const { extractor, complete } = createExtractor(process);
        const shared = extractionJob(`ended-${endedBy}`);
        const { requestId } = shared.payload.source;
        complete.mockRejectedValueOnce(preemption());
        await lifecycle.onClaimed(shared);
        await expect(extract(extractor, shared, MEANINGFUL)).rejects.toThrow('model call preempted');

        let interrupt!: (error: Error) => void;
        complete.mockReturnValueOnce(new Promise((_resolve, reject) => { interrupt = reject; }));
        const compaction = compact(extractor, shared);
        await vi.waitFor(() => { expect(complete).toHaveBeenCalledTimes(2); });
        await endJob(lifecycle, shared, endedBy);
        expect(process.registry.getRun(requestId)?.status).toBe('running');

        interrupt(preemption());
        await expect(compaction).rejects.toThrow('model call preempted');
        const run = process.registry.getRun(requestId);
        expect(run).toMatchObject({ status, statusReason });
        expect(run?.failureReason).toBe(failureReason);
        expect(await terminalHandoffs(process, requestId)).toHaveLength(1);
      } finally {
        await process.close();
      }
    },
    INTEGRATION_TIMEOUT_MS,
  );

  it.each(JOB_ENDINGS)(
    'keeps a compaction from adopting a run while its job is settling it ($endedBy)',
    async ({ endedBy, status, statusReason, failureReason }) => {
      const process = await startAutomataBusPostgresProcess({
        databaseUrl: await createAutomataBusTestDatabase(harness),
        companionId: COMPANION_ID,
      });
      try {
        const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
        const { extractor, complete } = createExtractor(process);
        const shared = extractionJob(`settling-${endedBy}`);
        const { requestId } = shared.payload.source;
        complete.mockRejectedValueOnce(preemption());
        await lifecycle.onClaimed(shared);
        await expect(extract(extractor, shared, MEANINGFUL)).rejects.toThrow('model call preempted');
        complete.mockClear();

        const terminal = process.lifecycle.terminal!;
        const recordTerminalHandoff = terminal.recordTerminalHandoff.bind(terminal);
        let letHandoffThrough!: () => void;
        const handoffGate = new Promise<void>((resolve) => { letHandoffThrough = resolve; });
        const record = vi.spyOn(terminal, 'recordTerminalHandoff').mockImplementationOnce(async (input) => {
          await handoffGate;
          return await recordTerminalHandoff(input);
        });
        const ending = endJob(lifecycle, shared, endedBy);
        await vi.waitFor(() => { expect(record).toHaveBeenCalledOnce(); });

        const compaction = compact(extractor, shared).then(() => 'resolved', () => 'rejected');
        const spentCall = await vi.waitFor(() => { expect(complete).toHaveBeenCalled(); }, { timeout: 1_500 })
          .then(() => true, () => false);
        letHandoffThrough();
        await ending;
        // The compaction finds the run already closed, before it spends a model call.
        expect(await compaction).toBe(status === 'completed' ? 'resolved' : 'rejected');
        expect(spentCall).toBe(false);
        expect(complete).not.toHaveBeenCalled();
        const run = process.registry.getRun(requestId);
        expect(run).toMatchObject({ status, statusReason });
        expect(run?.failureReason).toBe(failureReason);
        expect(await terminalHandoffs(process, requestId)).toHaveLength(1);
      } finally {
        await process.close();
      }
    },
    INTEGRATION_TIMEOUT_MS,
  );

  it('keeps terminal job failures visible as blocked runs with their handoff', async () => {
    const process = await startAutomataBusPostgresProcess({
      databaseUrl: await createAutomataBusTestDatabase(harness),
      companionId: COMPANION_ID,
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
      const failed = extractionJob('failed');
      await lifecycle.onFailed({ ...failed, reasonCode: 'retry_exhausted' });
      const expired = extractionJob('expired');
      await lifecycle.onExpiredTerminal({ job: expired.job, reasonCode: 'lease_expired' });

      for (const [runId, failureReason] of [
        ['request-failed', 'retry_exhausted'],
        ['request-expired', 'lease_expired'],
      ] as const) {
        expect(process.registry.getRun(runId)).toMatchObject({
          status: 'failed',
          statusReason: 'background_work_failed',
          outcome: 'blocked',
          failureReason,
        });
        expect(await terminalHandoffs(process, runId)).toHaveLength(1);
      }
      expect(await coverageOf(process, 'memory.extraction')).toMatchObject({
        runs: { failed: 2 },
        terminalizationGaps: 0,
        degradationReasons: [],
      });
    } finally {
      await process.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('registers and settles the job run without the Bus when the class is excluded', async () => {
    const seed = loadAutomataPolicySeedDefaults();
    const process = await startAutomataBusPostgresProcess({
      databaseUrl: await createAutomataBusTestDatabase(harness),
      companionId: COMPANION_ID,
      policy: {
        ...seed,
        bus: {
          ...seed.bus,
          eligibleClasses: seed.bus.eligibleClasses.filter(id => id !== 'memory.extraction'),
          excludedClasses: [...seed.bus.excludedClasses, 'memory.extraction'],
        },
      },
    });
    try {
      const lifecycle = createBackgroundWorkAutomataLifecycle(process.lifecycle);
      const { extractor, complete } = createExtractor(process);
      const worked = extractionJob('excluded');
      await lifecycle.onClaimed(worked);
      await extract(extractor, worked, MEANINGFUL);
      expect(complete).toHaveBeenCalled();
      expect(process.registry.getRun('request-excluded')).toMatchObject({
        workerId: 'background-work:job-excluded',
        status: 'running',
      });
      await lifecycle.onCompleted(worked);
      expect(process.registry.getRun('request-excluded')).toMatchObject({
        status: 'completed',
        statusReason: 'background_work_completed',
      });
      expect(await process.history()).toEqual([]);
    } finally {
      await process.close();
    }
  }, INTEGRATION_TIMEOUT_MS);
});

describe('Automata coverage after a restart orphans runs', () => {
  it('hands off a hydration-failed free-time run once, across repeated restarts', async () => {
    const databaseUrl = await createAutomataBusTestDatabase(harness);
    const previous = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    await startFreeTimeRun(previous, 'free-time-orphan');
    await previous.close();

    // This process dies between hydration and the handoff.
    const interrupted = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    expect(interrupted.registry.getRun('free-time-orphan')).toMatchObject({
      status: 'failed',
      statusReason: AUTOMATA_RUN_PROCESS_RESTART_REASON,
    });
    expect(await coverageOf(interrupted, 'scheduler.free_time')).toMatchObject({
      terminalizationGaps: 1,
      degradationReasons: ['terminalization_gap'],
    });
    await interrupted.close();

    for (let restart = 0; restart < 2; restart += 1) {
      const current = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
      try {
        await reconcileRestartOrphanHandoffs(current.lifecycle, current.policy.recentRunLimit);
        const handoffs = await terminalHandoffs(current, 'free-time-orphan');
        expect(handoffs).toHaveLength(1);
        expect(handoffs[0]?.occurredAt).toBe(
          new Date(current.registry.getRun('free-time-orphan')!.finishedAtMs!).toISOString(),
        );
        expect(await coverageOf(current, 'scheduler.free_time')).toMatchObject({
          runs: { failed: 1 },
          terminalizationGaps: 0,
          degradationReasons: [],
        });
      } finally {
        await current.close();
      }
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('does not count late handoffs of old orphans as empty runs after a newer useful one', async () => {
    const databaseUrl = await createAutomataBusTestDatabase(harness);
    const previous = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    const orphans = previous.policy.bus.health.emptyRunThreshold;
    for (let index = 0; index < orphans; index += 1) await startFreeTimeRun(previous, `free-time-old-${index}`);
    await previous.close();

    // This process fails the orphans, never hands them off, and does useful work.
    const useful = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    await runGovernedAutomataClass({
      runtime: useful.lifecycle,
      spec: {
        automatonClass: 'scheduler.free_time',
        runId: 'free-time-useful',
        workerId: 'free-time',
        taskId: 'free-time-task',
        taskLabel: 'Free time',
        taskSummary: 'One bounded free-time run.',
        sessionIds: ['session-free-time'],
      },
      briefingQuery: 'free time',
      work: async () => ({
        value: null,
        outcome: 'completed',
        resultKind: 'final',
        summary: 'Read one chapter and left a note.',
      }),
    });
    await useful.close();

    const current = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    try {
      expect((await coverageOf(current, 'scheduler.free_time')).terminalizationGaps).toBe(orphans);
      await reconcileRestartOrphanHandoffs(current.lifecycle, current.policy.recentRunLimit);
      expect(await coverageOf(current, 'scheduler.free_time')).toMatchObject({
        handoffs: { usefulHandoffs: 1, noFindingHandoffs: orphans, emptyStreak: 0 },
        terminalizationGaps: 0,
        degradationReasons: [],
      });
    } finally {
      await current.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('leaves alone a run whose real terminal reached the Bus before the crash', async () => {
    const databaseUrl = await createAutomataBusTestDatabase(harness);
    const previous = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    const spec = {
      automatonClass: 'scheduler.free_time' as const,
      runId: 'free-time-committed',
      workerId: 'free-time',
      taskId: 'free-time-task',
      taskLabel: 'Free time',
      taskSummary: 'One bounded free-time run.',
      sessionIds: ['session-free-time'],
    };
    // The handoff commits, then the process dies before the registry does.
    const transition = previous.registry.transition.bind(previous.registry);
    vi.spyOn(previous.registry, 'transition').mockImplementation(async (runId, input) => {
      if (input.status === 'completed') throw new Error('process died');
      return await transition(runId, input);
    });
    await expect(runGovernedAutomataClass({
      runtime: previous.lifecycle,
      spec,
      briefingQuery: 'free time',
      work: async () => ({
        value: null,
        outcome: 'completed',
        resultKind: 'final',
        summary: 'Read one chapter and left a note.',
      }),
    })).rejects.toThrow('process died');
    await previous.close();

    const current = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    try {
      const record = vi.spyOn(current.lifecycle.terminal!, 'recordTerminalHandoff');
      await reconcileRestartOrphanHandoffs(current.lifecycle, current.policy.recentRunLimit);
      expect(record).not.toHaveBeenCalled();
      const handoffs = await terminalHandoffs(current, spec.runId);
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]?.body).toMatchObject({ source: AUTOMATA_TERMINAL_HANDOFF_SOURCE });
      expect((await coverageOf(current, 'scheduler.free_time')).degradationReasons).toEqual([]);
    } finally {
      await current.close();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('attempts at most the limit per start and survives a failing Bus', async () => {
    const databaseUrl = await createAutomataBusTestDatabase(harness);
    const previous = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    for (const index of [1, 2, 3]) await startFreeTimeRun(previous, `free-time-${index}`);
    await previous.close();

    const current = await startAutomataBusPostgresProcess({ databaseUrl, companionId: COMPANION_ID });
    try {
      const terminal = current.lifecycle.terminal!;
      const broken = {
        ...terminal,
        recordTerminalHandoff: vi.fn().mockRejectedValue(new Error('bus unavailable')),
      };
      await reconcileRestartOrphanHandoffs({ ...current.lifecycle, terminal: broken }, 2);
      expect(broken.recordTerminalHandoff).toHaveBeenCalledTimes(2);
      expect((await coverageOf(current, 'scheduler.free_time')).terminalizationGaps).toBe(3);

      await reconcileRestartOrphanHandoffs(current.lifecycle, 2);
      expect((await coverageOf(current, 'scheduler.free_time')).terminalizationGaps).toBe(1);
      // Runs already handed off do not use up the next start's limit.
      await reconcileRestartOrphanHandoffs(current.lifecycle, 2);
      expect((await coverageOf(current, 'scheduler.free_time')).terminalizationGaps).toBe(0);
    } finally {
      await current.close();
    }
  }, INTEGRATION_TIMEOUT_MS);
});
