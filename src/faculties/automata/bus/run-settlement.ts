import { createComponentLogger } from '../../../shared/logger.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import type { AutomataRunRecord } from '../registry-contract.js';
import {
  AUTOMATA_RUN_PROCESS_RESTART_REASON,
  type AutomataRunRegistry,
} from '../run-registry.js';
import {
  automataLineageFromRun,
  readCommittedAutomataTerminalHandoff,
} from '../terminal-lifecycle.js';
import { AUTOMATA_CLASS_GOVERNED_ADAPTERS } from './class-adapters.js';
import type { AutomataClassLifecycleRuntime } from './class-lifecycle.js';
import {
  openAutomataBusWorkerRun,
  type AutomataWorkerOutcome,
  type AutomataWorkerRunPort,
  type AutomataWorkerSettlement,
} from './worker-execution.js';

const log = createComponentLogger('automata.bus.run-settlement');

function isTerminalRun(run: AutomataRunRecord): boolean {
  return run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled';
}

/** Only an eligible class with a governed adapter owes the Bus a terminal handoff. */
function owesTerminalHandoff(registry: AutomataRunRegistry, run: AutomataRunRecord): boolean {
  return AUTOMATA_CLASS_GOVERNED_ADAPTERS.some(entry => entry.automatonClass === run.automatonClass)
    && registry.listClasses().some(entry => (
      entry.id === run.automatonClass && entry.busEligibility === 'eligible'
    ));
}

/**
 * Settle one registered run that no worker is executing any more: a run its
 * background-work job closes, or one a restart orphaned.
 *
 * It takes the same handoff-then-terminalize path as a live worker. A terminal
 * the Bus already holds for the attempt wins and is never recorded again. A run
 * the registry already terminalized only gets the handoff it is missing.
 */
export async function settleWorkerlessAutomataRun(
  runtime: AutomataClassLifecycleRuntime,
  run: AutomataRunRecord,
  outcome: Omit<AutomataWorkerOutcome, 'resultKind'>,
): Promise<AutomataWorkerSettlement> {
  const { registry } = runtime;
  const terminal = owesTerminalHandoff(registry, run) ? runtime.terminal ?? null : null;
  const lineage = automataLineageFromRun(run);
  const port: AutomataWorkerRunPort = {
    begin: async () => {
      const committed = await readCommittedAutomataTerminalHandoff(terminal, lineage, run.workerGeneration);
      return {
        companionId: run.companionId,
        lineage,
        attempt: run.workerGeneration,
        execute: committed === null,
        ...(committed ? { replayTerminal: committed } : {}),
      };
    },
    terminalize: async (request) => {
      const current = registry.getRun(run.runId);
      if (!current) throw new Error(`Automata run "${run.runId}" disappeared before terminalization.`);
      if (isTerminalRun(current)) return;
      if (current.status === 'queued' && request.lifecycleState === 'completed') {
        await registry.transition(run.runId, {
          status: 'running',
          reason: request.stateReason,
          atMs: request.atMs,
        });
      }
      await registry.transition(run.runId, {
        status: request.lifecycleState,
        reason: request.stateReason,
        outcome: request.outcome,
        ...(request.failureReason ? { failureReason: request.failureReason } : {}),
        atMs: request.atMs,
      });
    },
  };
  const session = await openAutomataBusWorkerRun({
    access: null,
    run: port,
    terminal,
    briefingQuery: run.taskSummary,
    formation: 'handoff_only',
    ...(runtime.policy ? { policy: runtime.policy } : {}),
    ...(runtime.telemetry ? { telemetry: runtime.telemetry } : {}),
  });
  const settlement = await session.settle({ ...outcome, resultKind: 'none' });
  if (settlement.handoff.status === 'failed') {
    log.error('Automata terminal handoff failed for a run without a worker', {
      automatonClass: run.automatonClass,
      runId: run.runId,
      error: settlement.handoff.error,
    });
  }
  return settlement;
}

/**
 * Give every restart-orphaned run the Bus terminal handoff it still owes.
 *
 * Hydration fails those runs before the Bus writer exists, so the handoff is
 * derived afterwards from the durable run records. That also covers a process
 * that died between the two steps. Runs already handed off are only read.
 * `limit` bounds the handoffs attempted per start, newest run first. A failure
 * is logged and never rejects; the next start tries it again. The orphans are
 * picked before the first await, so work opened meanwhile is never one of them.
 */
export async function reconcileRestartOrphanHandoffs(
  runtime: AutomataClassLifecycleRuntime,
  limit: number,
): Promise<void> {
  if (!runtime.terminal) return;
  const orphans = runtime.registry.listRetainedRunsForRuntime().filter(run => (
    run.status === 'failed'
    && run.statusReason === AUTOMATA_RUN_PROCESS_RESTART_REASON
    && owesTerminalHandoff(runtime.registry, run)
  ));
  let attempted = 0;
  let recorded = 0;
  for (const [index, run] of orphans.entries()) {
    if (attempted >= limit) {
      log.warn('Restart-orphaned Automata runs remain without a checked terminal handoff', {
        limit,
        remaining: orphans.length - index,
      });
      break;
    }
    try {
      const { handoff } = await settleWorkerlessAutomataRun(runtime, run, {
        lifecycleState: 'failed',
        outcome: run.outcome ?? 'blocked',
        stateReason: run.statusReason,
        ...(run.failureReason ? { failureReason: run.failureReason } : {}),
        ...(run.finishedAtMs === undefined ? {} : { atMs: run.finishedAtMs }),
      });
      if (handoff.status === 'recorded' && handoff.replay) continue;
      attempted += 1;
      if (handoff.status === 'recorded') recorded += 1;
    } catch (error) {
      attempted += 1;
      log.error('Restart-orphaned Automata run could not be reconciled with the Bus', {
        automatonClass: run.automatonClass,
        runId: run.runId,
        error: toErrorMessage(error),
      });
    }
  }
  if (attempted > 0) {
    log.info('Reconciled restart-orphaned Automata runs with the Bus', { attempted, recorded });
  }
}
