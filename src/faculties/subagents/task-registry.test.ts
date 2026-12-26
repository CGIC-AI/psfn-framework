import { describe, expect, it } from 'vitest';
import { SubagentTaskRegistry } from './task-registry.js';
import {
  PRODUCTION_AUTOMATA_CLASSES,
  parseAutomataOwnerPolicy,
} from '../automata/registry-contract.js';
import {
  AUTOMATA_RUN_PROCESS_RESTART_REASON,
  AutomataRunRegistry,
  InMemoryAutomataRunStore,
} from '../automata/run-registry.js';
import { NO_AUTOMATA_REDELIVERY } from '../../test-support/automata-run-redelivery.js';

function automataPolicy() {
  return parseAutomataOwnerPolicy({
    schemaVersion: 1,
    bus: {
      eligibleClasses: PRODUCTION_AUTOMATA_CLASSES
        .filter(entry => entry.id !== 'memory.retrieval')
        .map(entry => entry.id),
      excludedClasses: ['memory.retrieval'],
      query: {
        maxQueryChars: 512,
        candidateLimit: 40,
        maxSearchResults: 20,
        maxBriefingItems: 8,
        maxBriefingChars: 4_000,
        maxBriefingClaimChars: 500,
        resultCacheEnabled: true,
        resultCacheTtlMs: 30_000,
        semanticWeight: 0.7,
        lexicalWeight: 0.3,
        exactFallbackEnabled: true,
        modelIdentityPolicy: 'configured-provider-strict',
      },
      reindex: { leaseDurationMs: 60_000 },
      lagDrain: { batchLimit: 10, retryBaseMs: 1_000, retryMaxMs: 60_000, maxAttempts: 5 },
      health: { activityWindowMs: 86_400_000, emptyRunThreshold: 5 },
      reviewer: {
        enabled: true,
        cadenceMs: 60_000,
        model: 'gpt-5.4-nano',
        similarityThreshold: 0.9,
        maxFindingsPerRun: 100,
        maxNominationsPerRun: 80,
        maxCandidatesPerCluster: 8,
        maxClustersPerRun: 20,
        maxReviewsPerRun: 5,
        maxEvidenceRefsPerReview: 20,
        maxReviewInputChars: 24_000,
        maxDecisionReasonChars: 2_000,
        maxOutputTokens: 1_200,
        deadlineMs: 120_000,
        tokenCeiling: 4_000,
        costCeilingUsd: 0.25,
      },
      lessonProposal: { maxChangeChars: 4_000, maxSourceIds: 20 },
    },
    rawSessionRetentionMs: 30_000,
    retentionMs: { ephemeral: 1_000, standard: 10_000, extended: 20_000 },
    recentRunLimit: 25,
    operatorMutationLimit: 100,
  });
}

describe('SubagentTaskRegistry', () => {
  it('tracks active and completed tasks on the subagent worker lane', () => {
    const registry = new SubagentTaskRegistry();

    const queued = registry.register({
      subagentId: 'subagent-1',
      name: 'investigate',
      task: 'check runtime wiring',
      channelId: 'subagent:subagent-1',
      capabilities: ['general'],
      requiredCapabilities: ['general'],
      createdAt: 100,
    });

    expect(queued.lifecycleState).toBe('queued');
    expect(queued.workerLane).toBe('subagent');
    expect(registry.getActiveCount()).toBe(1);

    const running = registry.markRunning('subagent-1', 'agent_initialized', 125);
    expect(running.lifecycleState).toBe('running');
    expect(running.startedAt).toBe(125);

    const completed = registry.markCompleted('subagent-1', 'completed', 150);
    expect(completed.lifecycleState).toBe('completed');
    expect(completed.finishedAt).toBe(150);
    expect(registry.getActiveCount()).toBe(0);
    expect(registry.getRecentTasks(1)).toEqual([
      expect.objectContaining({
        subagentId: 'subagent-1',
        lifecycleState: 'completed',
        workerLane: 'subagent',
      }),
    ]);
  });

  // Register guard (rqn1.9): unknown-task transition errors propagate through
  // the subagent-tool catch into companion-visible failure text, so they must
  // read in the automata register (charter 6.28/8.12), never "subagent".
  it('names unknown-task transitions in the automata register (rqn1.9)', () => {
    const registry = new SubagentTaskRegistry();

    for (const transition of [
      () => registry.markRunning('missing-task', 'agent_initialized', 100),
      () => registry.markCompleted('missing-task', 'completed', 150),
    ]) {
      let message = '';
      try {
        void transition();
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/Unknown automaton task "missing-task"/);
      expect(message).not.toMatch(/\bsubagent\b/iu);
    }
  });

  it('fails closed on invalid lifecycle transitions', () => {
    const registry = new SubagentTaskRegistry();
    void registry.register({
      subagentId: 'subagent-2',
      name: 'research',
      task: 'collect notes',
      channelId: 'subagent:subagent-2',
      capabilities: ['general'],
      requiredCapabilities: [],
    });

    expect(() => registry.markCompleted('subagent-2', 'completed')).toThrow(
      'Invalid automaton task transition for subagent-2: queued -> completed.',
    );
  });

  it('tracks explicit cancellation as a terminal bounded-worker state', () => {
    const registry = new SubagentTaskRegistry();
    void registry.register({
      subagentId: 'subagent-3',
      name: 'cancelled-task',
      task: 'wait here',
      channelId: 'subagent:subagent-3',
      capabilities: ['general'],
      requiredCapabilities: [],
    });

    const cancelled = registry.markCancelled('subagent-3', 'cancel_requested', 200, 'operator_cancelled');

    expect(cancelled.lifecycleState).toBe('cancelled');
    expect(cancelled.finishedAt).toBe(200);
    expect(cancelled.failureReason).toBe('operator_cancelled');
    expect(registry.getActiveCount()).toBe(0);
  });

  it('uses the durable registry for lineage, task discovery, and linked references', async () => {
    const runRegistry = await AutomataRunRegistry.hydrate({
      redelivery: NO_AUTOMATA_REDELIVERY,
      companionId: 'companion-a',
      policy: automataPolicy(),
      store: new InMemoryAutomataRunStore(),
      nowMs: 100,
    });
    const registry = new SubagentTaskRegistry({ runRegistry });
    const task = await registry.register({
      subagentId: 'subagent-durable',
      name: 'Lineage investigator',
      task: 'Inspect session and evidence links',
      channelId: 'subagent:durable',
      capabilities: ['general'],
      requiredCapabilities: [],
      taskId: 'task-durable',
      parentRunId: 'run-parent',
      sourceRunId: 'run-root',
      sessionIds: ['subagent:durable', 'session-parent'],
      createdAt: 100,
    });
    expect(task.lineage).toEqual({
      automatonClass: 'subagent.bounded',
      runId: 'subagent-durable',
      taskId: 'task-durable',
      workerId: 'subagent-durable',
      parentRunId: 'run-parent',
      sourceRunId: 'run-root',
      sessionIds: ['subagent:durable', 'session-parent'],
    });
    expect(registry.findByTaskDescription('evidence links')).toHaveLength(1);
    await registry.linkReferences('subagent-durable', [{
      kind: 'automata_bus_evidence',
      ref: 'evidence:one',
      custody: 'durable',
    }]);
    expect(runRegistry.getRun('subagent-durable')?.artifacts).toEqual([{
      kind: 'automata_bus_evidence',
      ref: 'evidence:one',
      custody: 'durable',
    }]);
  });

  it('re-adopts an orphaned durable subagent run from a previous process as failed, not active', async () => {
    const store = new InMemoryAutomataRunStore();
    const previous = new SubagentTaskRegistry({
      runRegistry: await AutomataRunRegistry.hydrate({
        redelivery: NO_AUTOMATA_REDELIVERY,
        companionId: 'companion-a',
        policy: automataPolicy(),
        store,
        nowMs: 100,
      }),
    });
    await previous.register({
      subagentId: 'subagent-orphan',
      name: 'Orphan',
      task: 'Interrupted by a restart',
      channelId: 'subagent:orphan',
      capabilities: ['general'],
      requiredCapabilities: [],
      createdAt: 100,
    });
    await previous.markRunning('subagent-orphan', 'agent_initialized', 110);

    const restarted = new SubagentTaskRegistry({
      runRegistry: await AutomataRunRegistry.hydrate({
        redelivery: NO_AUTOMATA_REDELIVERY,
        companionId: 'companion-a',
        policy: automataPolicy(),
        store,
        nowMs: 500,
      }),
    });

    expect(restarted.getActiveCount()).toBe(0);
    expect(restarted.getRecentTasks()).toEqual([expect.objectContaining({
      subagentId: 'subagent-orphan',
      lifecycleState: 'failed',
      stateReason: AUTOMATA_RUN_PROCESS_RESTART_REASON,
      finishedAt: 500,
    })]);
  });
});
