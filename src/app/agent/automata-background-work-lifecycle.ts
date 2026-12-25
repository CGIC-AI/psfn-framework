import type {
  BackgroundWorkAutomataLifecyclePort,
} from '../../core/agent/background-work/supervisor.js';
import type {
  BackgroundWorkGovernedClassRunner,
  StoredBackgroundWorkJob,
} from '../../core/agent/background-work/types.js';
import {
  runGovernedAutomataClass,
  type AutomataClassLifecycleRuntime,
} from '../../faculties/automata/bus/class-lifecycle.js';
import { settleWorkerlessAutomataRun } from '../../faculties/automata/bus/run-settlement.js';
import {
  backgroundWorkLinkedRunIds,
  memoryExtractionJobRunBinding,
  RUN_CLASS_JOB_KIND,
} from '../../core/agent/background-work/automata-run-redelivery.js';
import type {
  AutomataRunRecord,
  ProductionAutomataClassId,
} from '../../faculties/automata/registry-contract.js';
import type { AutomataRunRegistry } from '../../faculties/automata/run-registry.js';
import {
  loadLatestMemoryExtractionRun,
  MEMORY_EXTRACTION_WORKER_ID,
} from '../../faculties/memory/extraction/memory-extraction-automata-run.js';

/**
 * The run this job's extraction opened or adopted, or null when extraction
 * never started. A run another job owns fails the binding check; a run the
 * extractor opened for the same turn is adopted as it is, at its latest retry.
 */
async function findExtractionRun(
  registry: AutomataRunRegistry,
  job: StoredBackgroundWorkJob,
): Promise<AutomataRunRecord | null> {
  const binding = memoryExtractionJobRunBinding(job);
  const run = await loadLatestMemoryExtractionRun(registry, binding.runId);
  if (!run || run.workerId === MEMORY_EXTRACTION_WORKER_ID) return run;
  return await registry.ensureRun(binding);
}

function isOpenRun(run: AutomataRunRecord): boolean {
  return run.status === 'queued' || run.status === 'running';
}

async function settleFailedRun(
  runtime: AutomataClassLifecycleRuntime,
  run: AutomataRunRecord,
  reasonCode: StoredBackgroundWorkJob['reasonCode'],
): Promise<void> {
  if (!isOpenRun(run)) return;
  await settleWorkerlessAutomataRun(runtime, run, {
    lifecycleState: 'failed',
    outcome: 'blocked',
    stateReason: 'background_work_failed',
    failureReason: reasonCode,
  });
}

/** Fail the run of an extraction job that ended; one that never opened its run still leaves a blocked one. */
async function failExtractionJobRun(
  runtime: AutomataClassLifecycleRuntime,
  job: StoredBackgroundWorkJob,
  reasonCode: StoredBackgroundWorkJob['reasonCode'],
): Promise<void> {
  const { registry } = runtime;
  await registry.settleUnheldRun(job.sourceRequestId, async () => {
    const run = await findExtractionRun(registry, job)
      ?? await registry.register(memoryExtractionJobRunBinding(job));
    await settleFailedRun(runtime, run, reasonCode);
  });
}

/**
 * vxllk: settle every open Automata run a dead-lettered job could have opened
 * (the same derivation the restart redelivery oracle uses). Only runs of the
 * job's own class are touched. An extraction job that died before its run was
 * opened still leaves one blocked run, so the failure stays visible. A run
 * another extraction is working on right now is settled when that one is done.
 */
async function failRunsOfExpiredJob(
  runtime: AutomataClassLifecycleRuntime,
  job: StoredBackgroundWorkJob,
  reasonCode: StoredBackgroundWorkJob['reasonCode'],
): Promise<void> {
  const { registry } = runtime;
  let linked = 0;
  for (const runId of backgroundWorkLinkedRunIds(job)) {
    const settledNow = await registry.settleUnheldRun(runId, async () => {
      const run = await loadLatestMemoryExtractionRun(registry, runId);
      if (!run || RUN_CLASS_JOB_KIND[run.automatonClass] !== job.kind) return;
      linked += 1;
      await settleFailedRun(runtime, run, reasonCode);
    });
    if (!settledNow) linked += 1;
  }
  if (linked > 0 || job.kind !== 'memory_extraction') return;
  await failExtractionJobRun(runtime, job, reasonCode);
}

/**
 * Settles the Automata run of a memory-extraction job. The extractor opens that
 * run only once extraction starts: a job its gates skip leaves no run, because
 * a run nobody worked on is neither a result nor a gap for the Bus to report.
 *
 * A pre-compaction or manual extraction of the same turn uses the same run id
 * and can still be running when the job ends. It holds the run meanwhile, and the
 * job's settlement then closes the run only if that extraction left it open.
 */
export function createBackgroundWorkAutomataLifecycle(
  runtime: AutomataClassLifecycleRuntime,
): BackgroundWorkAutomataLifecyclePort {
  const { registry } = runtime;
  return {
    async onClaimed({ job, payload }): Promise<void> {
      if (payload.kind !== 'memory_extraction') return;
      const run = await findExtractionRun(registry, job);
      if (!run || run.workerId === MEMORY_EXTRACTION_WORKER_ID) return;
      // The extractor refuses this run too; stop before the gates spend a call.
      if (run.status === 'failed' || run.status === 'cancelled') {
        throw new Error(`Automata memory extraction run "${run.runId}" cannot resume from ${run.status}.`);
      }
    },
    async onCompleted({ job, payload }): Promise<void> {
      if (payload.kind !== 'memory_extraction') return;
      // The governed lifecycle settles its own run. One is still open here when
      // the class is Bus-ineligible, or when an interrupted attempt opened it
      // and this one had nothing left to extract.
      await registry.settleUnheldRun(job.sourceRequestId, async () => {
        const run = await findExtractionRun(registry, job);
        if (!run || !isOpenRun(run)) return;
        await settleWorkerlessAutomataRun(runtime, run, {
          lifecycleState: 'completed',
          outcome: 'completed',
          stateReason: 'background_work_completed',
        });
      });
    },
    async onFailed({ job, payload, reasonCode }): Promise<void> {
      if (payload.kind !== 'memory_extraction') return;
      await failExtractionJobRun(runtime, job, reasonCode);
    },
    async onExpiredTerminal({ job, reasonCode }): Promise<void> {
      await failRunsOfExpiredJob(runtime, job, reasonCode);
    },
  };
}

const INTENTION_HOOKS_CLASS: ProductionAutomataClassId = 'background.intention_post_turn_hooks';
const INTENTION_HOOKS_WORKER_ID = 'background-work:intention_post_turn_hooks';

/**
 * Bind one background-work class to the governed Bus lifecycle.
 *
 * Core owns the unchanged worker logic and names its own durable run; the class
 * identity, Bus access, briefing, tool formation, terminal handoff, and
 * exactly-once terminalization all stay here, shared with every other governed
 * automata class.
 */
export function createIntentionPostTurnHooksAutomataRunner(
  runtime: AutomataClassLifecycleRuntime,
): BackgroundWorkGovernedClassRunner {
  return {
    run: async (binding, work) => {
      await runGovernedAutomataClass({
        runtime,
        spec: {
          automatonClass: INTENTION_HOOKS_CLASS,
          runId: binding.runId,
          workerId: INTENTION_HOOKS_WORKER_ID,
          taskId: binding.taskId,
          taskLabel: binding.taskLabel,
          taskSummary: binding.taskSummary,
          sessionIds: binding.sessionIds,
        },
        briefingQuery: binding.briefingQuery,
        work: async () => {
          const summary = await work();
          return { value: undefined, ...(summary === undefined ? {} : { summary }) };
        },
      });
    },
  };
}
