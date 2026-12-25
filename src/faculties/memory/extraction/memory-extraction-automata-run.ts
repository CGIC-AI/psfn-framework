import { createHash } from 'node:crypto';
import type {
  AutomataWorkerRunBinding,
  AutomataWorkerRunPort,
} from '../../automata/bus/worker-access.js';
import type { AutomataRunRecord } from '../../automata/registry-contract.js';
import {
  AUTOMATA_RUN_PROCESS_RESTART_REASON,
  type AutomataRunRegistry,
  type RegisterAutomataRunInput,
} from '../../automata/run-registry.js';
import {
  automataLineageFromRun,
  readCommittedAutomataTerminalHandoff,
  type AutomataTerminalLifecyclePort,
} from '../../automata/terminal-lifecycle.js';
import type { ExtractionTriggerReason } from './types.js';

/** Worker id of a run the extractor opened for itself, with no background-work job behind it. */
export const MEMORY_EXTRACTION_WORKER_ID = 'memory-extraction';
export const MEMORY_EXTRACTION_TASK_LABEL = 'Memory extraction';
const MEMORY_EXTRACTION_COMPLETED_REASON = 'memory_extraction_completed';
const MEMORY_EXTRACTION_FAILED_REASON = 'memory_extraction_failed';
const MEMORY_EXTRACTION_TURN_RUN_SUFFIX = ':memory-extraction';
/** Failure reason for an owner-less run interrupted by a retryable control signal (8fbwe). */
export const MEMORY_EXTRACTION_PREEMPTED_FAILURE = 'interrupted_without_owner';
/** Failure reason for an extraction that ended with an error. */
export const MEMORY_EXTRACTION_ORCHESTRATION_FAILURE = 'orchestration_failure';

/**
 * The run id an extraction opens for a turn whose context carries no request
 * id. Shared with background-work restart linkage so a redelivered job is
 * recognized as the owner of the run it would re-enter.
 */
export function memoryExtractionTurnRunId(turnId: string): string {
  return `${turnId}${MEMORY_EXTRACTION_TURN_RUN_SUFFIX}`;
}

/** The turn id a {@link memoryExtractionTurnRunId} run id was derived from. */
export function memoryExtractionTurnIdFromRunId(runId: string): string | undefined {
  if (!runId.endsWith(MEMORY_EXTRACTION_TURN_RUN_SUFFIX)) return undefined;
  const turnId = runId.slice(0, -MEMORY_EXTRACTION_TURN_RUN_SUFFIX.length);
  return turnId.length > 0 ? turnId : undefined;
}

function memoryExtractionRetryRunId(sourceRunId: string): string {
  return `memory-extraction-retry:${createHash('sha256').update(sourceRunId).digest('hex')}`;
}

/**
 * The latest attempt behind an extraction run id. A failed run the extractor
 * opened for itself may have been continued in a retry run; any other run is
 * its own latest attempt.
 */
export async function loadLatestMemoryExtractionRun(
  registry: AutomataRunRegistry,
  runId: string,
): Promise<AutomataRunRecord | null> {
  let run = await registry.loadExactRun(runId);
  while (run?.workerId === MEMORY_EXTRACTION_WORKER_ID && run.status === 'failed') {
    const retry = await registry.loadExactRun(memoryExtractionRetryRunId(run.runId));
    if (!retry) break;
    run = retry;
  }
  return run;
}

export interface BeginMemoryExtractionAutomataRunInput {
  runId: string;
  taskId: string;
  sessionId: string;
  triggerReason: ExtractionTriggerReason;
  createdAtMs?: number;
  /** Identity the run is registered under when a background-work job owns it. */
  ownerBinding?: MemoryExtractionOwnerBinding;
}

type MemoryExtractionOwnerBinding = Omit<RegisterAutomataRunInput, 'runId'>;

/**
 * 8fbwe: the run a background-work job owns for this extraction. The job
 * settles it if extraction leaves it open; without an owner, extraction must
 * terminalize the run it opens on every exit.
 */
export interface MemoryExtractionAutomataOwner {
  automataOwnerRunId?: string;
  /** What extraction registers that run with, once it is past its gates. */
  automataOwnerBinding?: MemoryExtractionOwnerBinding;
}

export function isBackgroundWorkOwnedRun(run: Pick<AutomataRunRecord, 'workerId'>): boolean {
  return run.workerId.startsWith('background-work:');
}

function assertExactMemoryExtractionRun(
  run: AutomataRunRecord,
  input: BeginMemoryExtractionAutomataRunInput,
): void {
  if (
    run.automatonClass !== 'memory.extraction'
    || (run.workerId !== MEMORY_EXTRACTION_WORKER_ID && !isBackgroundWorkOwnedRun(run))
    || run.taskId !== input.taskId
    || !run.sessionIds.includes(input.sessionId)
  ) {
    throw new Error('Memory extraction Automata run lineage does not match the authoritative request');
  }
}

/**
 * Triggers whose source remembers on its own that it is not done, and stops after its own bound: external intake is
 * delivered again, and a room's range is tried again from its watermark or by the operator. Both come back with the
 * run id of the attempt that failed, so for them that run is history and the next attempt opens a new one behind it.
 */
const RETRIED_BY_THEIR_SOURCE: ReadonlySet<ExtractionTriggerReason> = new Set<ExtractionTriggerReason>([
  'external_conversation',
  'observed_count',
  'observed_time',
  'direct_mention',
  'high_salience',
  'backlog_lag',
  'operator_backfill',
]);

/** Whether a failed run leaves room for another attempt. For everybody else it stays the last word. */
function mayTryAgain(run: AutomataRunRecord, triggerReason: ExtractionTriggerReason): boolean {
  if (run.workerId !== MEMORY_EXTRACTION_WORKER_ID || run.status !== 'failed') return false;
  const retried = RETRIED_BY_THEIR_SOURCE.has(triggerReason);
  // The source also outlives a restart in which no background-work job owned this run.
  if (run.statusReason === AUTOMATA_RUN_PROCESS_RESTART_REASON) return retried;
  return run.statusReason === MEMORY_EXTRACTION_FAILED_REASON
    && (run.failureReason === MEMORY_EXTRACTION_PREEMPTED_FAILURE
      || (retried && run.failureReason === MEMORY_EXTRACTION_ORCHESTRATION_FAILURE));
}

async function beginMemoryExtractionAutomataRun(
  registry: AutomataRunRegistry,
  input: BeginMemoryExtractionAutomataRunInput,
  terminal: AutomataTerminalLifecyclePort | null | undefined,
): Promise<AutomataWorkerRunBinding> {
  let run = await registry.loadExactRun(input.runId);
  let adopted = run !== null;
  if (!run) {
    run = await registry.register({
      runId: input.runId,
      automatonClass: 'memory.extraction',
      workerId: MEMORY_EXTRACTION_WORKER_ID,
      taskId: input.taskId,
      taskLabel: MEMORY_EXTRACTION_TASK_LABEL,
      taskSummary: `Memory extraction triggered by ${input.triggerReason}`,
      sessionIds: [input.sessionId],
      ...(input.createdAtMs === undefined ? {} : { createdAtMs: input.createdAtMs }),
      ...input.ownerBinding,
    });
  }
  assertExactMemoryExtractionRun(run, input);
  while (mayTryAgain(run, input.triggerReason)) {
    const sourceRunId: string = run.runId;
    const retryRunId = memoryExtractionRetryRunId(sourceRunId);
    const existingRetry: AutomataRunRecord | null = await registry.loadExactRun(retryRunId);
    if (existingRetry && (existingRetry.sourceRunId !== sourceRunId
      || existingRetry.workerGeneration !== run.workerGeneration + 1
      || existingRetry.workerId !== MEMORY_EXTRACTION_WORKER_ID)) {
      throw new Error('Memory extraction retry lineage does not match the failed run');
    }
    adopted = existingRetry !== null;
    run = existingRetry ?? await registry.register({
      runId: retryRunId,
      automatonClass: 'memory.extraction',
      workerId: MEMORY_EXTRACTION_WORKER_ID,
      workerGeneration: run.workerGeneration + 1,
      taskId: input.taskId,
      taskLabel: MEMORY_EXTRACTION_TASK_LABEL,
      taskSummary: `Memory extraction triggered by ${input.triggerReason}`,
      sourceRunId,
      sessionIds: [input.sessionId],
      ...(input.createdAtMs === undefined ? {} : { createdAtMs: input.createdAtMs }),
    });
    assertExactMemoryExtractionRun(run, input);
  }
  const binding = (record: AutomataRunRecord, execute: boolean): AutomataWorkerRunBinding => ({
    companionId: record.companionId,
    lineage: automataLineageFromRun(record),
    attempt: record.workerGeneration,
    execute,
    adopted,
  });

  if (run.status === 'completed') return binding(run, false);
  if (run.status === 'failed' || run.status === 'cancelled') {
    throw new Error(`Memory extraction Automata run is a terminal ${run.status} run`);
  }
  if (run.status === 'queued') {
    run = await registry.transition(run.runId, {
      status: 'running',
      reason: 'memory_extraction_started',
      ...(input.createdAtMs === undefined ? {} : { atMs: input.createdAtMs }),
    });
    return binding(run, true);
  }
  // Already running when this process opened it — either the background-work
  // supervisor started it or a previous attempt crashed. A committed Bus
  // terminal means the extraction already ran to a durable terminal and died
  // before terminalizing the registry (psfn-framework-8n40k): re-running it
  // would repeat a real, chargeable extraction model call. Skip the work and
  // converge the registry on the durable terminal instead.
  const committed = await readCommittedAutomataTerminalHandoff(
    terminal,
    automataLineageFromRun(run),
    run.workerGeneration,
  );
  if (!committed) return binding(run, true);
  return { ...binding(run, false), replayTerminal: committed };
}

/**
 * Durable run adapter binding one memory-extraction run to the governed Bus
 * lifecycle. A run its background-work job already owns is adopted here rather
 * than duplicated, and terminalization stays idempotent so the
 * supervisor's own completion callback cannot record a second terminal.
 */
export function createMemoryExtractionAutomataRunPort(
  registry: AutomataRunRegistry,
  input: BeginMemoryExtractionAutomataRunInput,
  terminal?: AutomataTerminalLifecyclePort | null,
): AutomataWorkerRunPort {
  let boundRunId: string | undefined;
  return {
    begin: async () => {
      const binding = await beginMemoryExtractionAutomataRun(registry, input, terminal);
      boundRunId = binding.lineage.runId;
      return binding;
    },
    terminalize: async request => {
      if (!boundRunId) throw new Error('Memory extraction Automata run must begin before terminalization');
      if (request.lifecycleState === 'completed') {
        await completeMemoryExtractionAutomataRun(registry, boundRunId, request.atMs);
        return;
      }
      await failMemoryExtractionAutomataRun(
        registry,
        boundRunId,
        request.failureReason ?? request.stateReason,
        request.atMs,
      );
    },
  };
}

/**
 * The run id a memory derived by this extraction may record as its
 * `AutomataWorkerLineage.runId` (psfn-framework-ccgdz.3).
 *
 * Verified, never inferred: the id is returned only when the authoritative run
 * registry holds a `memory.extraction` run under it. The governed Bus lifecycle
 * hands its binding's lineage directly; this covers the Bus-ineligible path,
 * where a job-owned run is registered but no governed lifecycle opens. A correlation id that merely happens to equal a run id is
 * never accepted as one.
 */
export function resolveMemoryExtractionDerivationRunId(
  registry: AutomataRunRegistry | null | undefined,
  runId: string,
): string | undefined {
  if (!registry) return undefined;
  const run = registry.getRun(runId);
  if (!run || run.automatonClass !== 'memory.extraction') return undefined;
  return run.runId;
}

async function completeMemoryExtractionAutomataRun(
  registry: AutomataRunRegistry,
  runId: string,
  atMs = Date.now(),
): Promise<void> {
  const run = registry.getRun(runId);
  if (!run) throw new Error('Memory extraction Automata run disappeared before completion');
  if (run.status === 'completed') return;
  if (run.status !== 'running') {
    throw new Error(`Memory extraction Automata run cannot complete from ${run.status}`);
  }
  await registry.transition(run.runId, {
    status: 'completed',
    reason: MEMORY_EXTRACTION_COMPLETED_REASON,
    outcome: 'completed',
    atMs,
  });
}

export async function failMemoryExtractionAutomataRun(
  registry: AutomataRunRegistry,
  runId: string,
  failureReason = MEMORY_EXTRACTION_ORCHESTRATION_FAILURE,
  atMs = Date.now(),
): Promise<void> {
  const run = registry.getRun(runId);
  if (!run) throw new Error('Memory extraction Automata run disappeared before failure recording');
  if (run.status === 'failed'
    && run.statusReason === MEMORY_EXTRACTION_FAILED_REASON
    && run.failureReason === failureReason) {
    return;
  }
  if (run.status !== 'queued' && run.status !== 'running') {
    throw new Error(`Memory extraction Automata run cannot fail from ${run.status}`);
  }
  await registry.transition(run.runId, {
    status: 'failed',
    reason: MEMORY_EXTRACTION_FAILED_REASON,
    outcome: 'blocked',
    failureReason,
    atMs,
  });
}
