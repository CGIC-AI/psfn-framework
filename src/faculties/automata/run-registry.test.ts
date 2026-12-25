import { describe, expect, it, vi } from 'vitest';
import {
  PRODUCTION_AUTOMATA_CLASSES,
  parseAutomataOwnerPolicy,
} from './registry-contract.js';
import {
  AUTOMATA_RUN_PROCESS_RESTART_REASON,
  AutomataRunRegistry,
  InMemoryAutomataRunStore,
} from './run-registry.js';
import { NO_AUTOMATA_REDELIVERY, automataRedeliveryOf } from '../../test-support/automata-run-redelivery.js';

function policy() {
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

describe('AutomataRunRegistry', () => {
  it('never lets a hold and a settlement of one run id overlap', async () => {
    const registry = await AutomataRunRegistry.hydrate({
      redelivery: NO_AUTOMATA_REDELIVERY,
      companionId: 'companion-a',
      policy: policy(),
      store: new InMemoryAutomataRunStore(),
    });
    const order: string[] = [];
    let endSettlement!: () => void;
    const settlement = registry.settleUnheldRun('run', async () => {
      order.push('settling');
      await new Promise<void>((resolve) => { endSettlement = resolve; });
      order.push('settled');
    });
    const holds = Promise.all([registry.holdRun('run'), registry.holdRun('run')])
      .then((releases) => { order.push('held'); return releases; });
    await registry.settleUnheldRun('other-run', async () => { order.push('other run settled'); });
    endSettlement();
    await expect(settlement).resolves.toBe(true);
    const [releaseFirst, releaseLast] = await holds;

    // Neither owner waits for the holders, even if one never releases.
    await expect(registry.settleUnheldRun('run', async () => {
      throw new Error('store unavailable');
    })).resolves.toBe(false);
    await expect(registry.settleUnheldRun('run', async () => { order.push('left settlement'); }))
      .resolves.toBe(false);
    await releaseFirst();
    expect(order).toEqual(['settling', 'other run settled', 'settled', 'held']);
    // A settlement that fails here is logged: it is not the holder's failure.
    await releaseLast();
    expect(order.at(-1)).toBe('left settlement');

    // A direct settlement still reports its failure, and leaves the run id free.
    await expect(registry.settleUnheldRun('run', async () => {
      throw new Error('store unavailable');
    })).rejects.toThrow('store unavailable');
    await (await registry.holdRun('run'))();
  });

  it('keeps three companions independent across restart, including identical run ids and artifacts', async () => {
    const companionIds = ['companion-a', 'companion-b', 'companion-c'];
    const stores = companionIds.map(() => new InMemoryAutomataRunStore());
    for (const [index, companionId] of companionIds.entries()) {
      const registry = await AutomataRunRegistry.hydrate({
        redelivery: NO_AUTOMATA_REDELIVERY,
        companionId,
        policy: policy(),
        store: stores[index]!,
        nowMs: 100,
      });
      await registry.register({
        runId: 'same-logical-run',
        automatonClass: 'subagent.bounded',
        workerId: `worker-${companionId}`,
        taskId: `task-${companionId}`,
        taskLabel: `Task ${companionId}`,
        taskSummary: `Private work for ${companionId}`,
        artifacts: [{
          kind: 'report',
          ref: `artifact:${companionId}`,
          custody: 'durable',
        }],
        createdAtMs: 100,
      });
    }

    for (const [index, companionId] of companionIds.entries()) {
      const restarted = await AutomataRunRegistry.hydrate({
        redelivery: NO_AUTOMATA_REDELIVERY,
        companionId,
        policy: policy(),
        store: stores[index]!,
        nowMs: 101,
      });
      expect(restarted.getCompanionId()).toBe(companionId);
      expect(restarted.getRun('same-logical-run')).toMatchObject({
        companionId,
        taskId: `task-${companionId}`,
        artifacts: [{ ref: `artifact:${companionId}` }],
      });
      expect(JSON.stringify(restarted.listRetainedRunsForRuntime()))
        .not.toContain(`artifact:${companionIds[(index + 1) % companionIds.length]}`);
    }
  });

  it('hydrates retained active and recent runs and preserves task-to-session discovery', async () => {
    const store = new InMemoryAutomataRunStore();
    const first = await AutomataRunRegistry.hydrate({ redelivery: NO_AUTOMATA_REDELIVERY, companionId: 'companion-a', policy: policy(), store, nowMs: 100 });
    await first.register({
      runId: 'run-active',
      // A lease_retry class: its durable redelivery owner re-enters it.
      automatonClass: 'background.intention_post_turn_hooks',
      workerId: 'background-work:intention_post_turn_hooks',
      taskId: 'task-active',
      taskLabel: 'active task',
      taskSummary: 'inspect active state',
      sessionIds: ['subagent:subagent-1'],
      createdAtMs: 100,
    });
    await first.transition('run-active', { status: 'running', reason: 'agent_initialized', atMs: 125 });
    await first.register({
      runId: 'run-recent',
      automatonClass: 'subagent.bounded',
      workerId: 'subagent-2',
      taskId: 'task-recent',
      taskLabel: 'recent task',
      taskSummary: 'inspect recent state',
      sessionIds: ['subagent:subagent-2'],
      createdAtMs: 150,
    });
    await first.transition('run-recent', { status: 'running', reason: 'agent_initialized', atMs: 160 });
    await first.transition('run-recent', { status: 'completed', reason: 'completed', outcome: 'completed', atMs: 175 });

    const restarted = await AutomataRunRegistry.hydrate({ redelivery: automataRedeliveryOf(['run-active']), companionId: 'companion-a', policy: policy(), store, nowMs: 200 });

    expect(restarted.getRun('run-active')?.status).toBe('running');
    expect(restarted.getRun('run-recent')?.status).toBe('completed');
    expect(restarted.findByTask('task-recent')[0]?.sessionIds).toEqual(['subagent:subagent-2']);

    const restartedAfterDiscoveryRetention = await AutomataRunRegistry.hydrate({
      redelivery: automataRedeliveryOf(['run-active']),
      companionId: 'companion-a',
      policy: policy(),
      store,
      nowMs: 20_000,
    });
    expect(restartedAfterDiscoveryRetention.getRun('run-active')?.status).toBe('running');
    expect(restartedAfterDiscoveryRetention.getRun('run-recent')).toBeNull();
  });

  it('fails orphaned runs without a redelivery path at restart and leaves redelivered lease-retry runs to their owner', async () => {
    const store = new InMemoryAutomataRunStore();
    const first = await AutomataRunRegistry.hydrate({ redelivery: NO_AUTOMATA_REDELIVERY, companionId: 'companion-a', policy: policy(), store, nowMs: 100 });
    const register = (runId: string, automatonClass: string, workerId: string) => first.register({
      runId,
      automatonClass,
      workerId,
      taskId: `task-${runId}`,
      taskLabel: runId,
      taskSummary: `inspect ${runId}`,
      sessionIds: [`session-${runId}`],
      createdAtMs: 100,
    });
    await register('subagent-running', 'subagent.bounded', 'subagent-1');
    await first.transition('subagent-running', { status: 'running', reason: 'agent_initialized', atMs: 110 });
    await register('reflection-queued', 'scheduler.reflection', 'reflection');
    await register('hooks-running', 'background.intention_post_turn_hooks', 'background-work:intention_post_turn_hooks');
    await first.transition('hooks-running', { status: 'running', reason: 'background_work_claimed', atMs: 110 });
    await register('subagent-done', 'subagent.bounded', 'subagent-2');
    await first.transition('subagent-done', { status: 'running', reason: 'agent_initialized', atMs: 110 });
    await first.transition('subagent-done', { status: 'completed', reason: 'completed', outcome: 'completed', atMs: 120 });
    const update = vi.spyOn(store, 'update');

    const restarted = await AutomataRunRegistry.hydrate({ redelivery: automataRedeliveryOf(['hooks-running']), companionId: 'companion-a', policy: policy(), store, nowMs: 500 });

    for (const [runId, previousStatus] of [['subagent-running', 'running'], ['reflection-queued', 'queued']] as const) {
      expect(restarted.getRun(runId)).toMatchObject({
        status: 'failed',
        statusReason: AUTOMATA_RUN_PROCESS_RESTART_REASON,
        outcome: 'blocked',
        finishedAtMs: 500,
        failureReason: expect.stringContaining(`Run was ${previousStatus} when its owning process exited`),
      });
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ runId, status: 'failed' }), previousStatus);
      // Durable, not just in memory.
      expect((await store.loadExact('companion-a', runId))?.status).toBe('failed');
    }
    expect(restarted.getRun('hooks-running')?.status).toBe('running');
    expect(restarted.getRun('subagent-done')).toMatchObject({ status: 'completed', finishedAtMs: 120 });
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('fails a lease-retry run that no live background-work job owns', async () => {
    const store = new InMemoryAutomataRunStore();
    const first = await AutomataRunRegistry.hydrate({ redelivery: NO_AUTOMATA_REDELIVERY, companionId: 'companion-a', policy: policy(), store, nowMs: 100 });
    for (const runId of ['turn-1:memory-extraction', 'extraction-queued']) {
      await first.register({
        runId,
        automatonClass: 'memory.extraction',
        workerId: 'memory-extraction',
        taskId: 'session-1',
        taskLabel: 'Memory extraction',
        taskSummary: 'Memory extraction triggered by response_turn',
        sessionIds: ['session-1'],
        createdAtMs: 100,
      });
    }
    await first.transition('turn-1:memory-extraction', { status: 'running', reason: 'memory_extraction_started', atMs: 110 });
    const asked: unknown[] = [];
    const update = vi.spyOn(store, 'update');

    const restarted = await AutomataRunRegistry.hydrate({
      redelivery: {
        async findRedeliveredRunIds(candidates, nowMs) {
          asked.push({ candidates, nowMs });
          return new Set<string>();
        },
      },
      companionId: 'companion-a',
      policy: policy(),
      store,
      nowMs: 900,
    });

    // One consultation, before anything is exposed, naming every orphan.
    expect(asked).toEqual([{
      candidates: expect.arrayContaining([
        { automatonClass: 'memory.extraction', lineageRunIds: ['turn-1:memory-extraction'] },
        { automatonClass: 'memory.extraction', lineageRunIds: ['extraction-queued'] },
      ]),
      nowMs: 900,
    }]);
    for (const [runId, previousStatus] of [['turn-1:memory-extraction', 'running'], ['extraction-queued', 'queued']] as const) {
      expect(restarted.getRun(runId)).toMatchObject({
        status: 'failed',
        statusReason: AUTOMATA_RUN_PROCESS_RESTART_REASON,
        outcome: 'blocked',
        finishedAtMs: 900,
        failureReason: expect.stringContaining('no live background-work job owns this run'),
      });
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ runId, status: 'failed' }), previousStatus);
      expect((await store.loadExact('companion-a', runId))?.status).toBe('failed');
    }
  });

  it('keeps a lease-retry retry run whose lineage root a live job will re-enter', async () => {
    const store = new InMemoryAutomataRunStore();
    const first = await AutomataRunRegistry.hydrate({ redelivery: NO_AUTOMATA_REDELIVERY, companionId: 'companion-a', policy: policy(), store, nowMs: 100 });
    const base = {
      automatonClass: 'memory.extraction',
      workerId: 'memory-extraction',
      taskId: 'session-1',
      taskLabel: 'Memory extraction',
      taskSummary: 'Memory extraction triggered by response_turn',
      sessionIds: ['session-1'],
      createdAtMs: 100,
    };
    await first.register({ ...base, runId: 'request-root' });
    await first.transition('request-root', { status: 'running', reason: 'memory_extraction_started', atMs: 105 });
    await first.transition('request-root', {
      status: 'failed',
      reason: 'memory_extraction_failed',
      outcome: 'blocked',
      failureReason: 'orchestration_failure',
      atMs: 106,
    });
    await first.register({ ...base, runId: 'retry-of-root', sourceRunId: 'request-root', workerGeneration: 2 });
    await first.transition('retry-of-root', { status: 'running', reason: 'memory_extraction_started', atMs: 110 });

    const restarted = await AutomataRunRegistry.hydrate({
      redelivery: automataRedeliveryOf(['request-root']),
      companionId: 'companion-a',
      policy: policy(),
      store,
      nowMs: 900,
    });

    expect(restarted.getRun('retry-of-root')?.status).toBe('running');
  });

  it('fails hydration closed when the oracle vouches for an unrequested run', async () => {
    const store = new InMemoryAutomataRunStore();
    const first = await AutomataRunRegistry.hydrate({ redelivery: NO_AUTOMATA_REDELIVERY, companionId: 'companion-a', policy: policy(), store, nowMs: 100 });
    await first.register({
      runId: 'hooks-queued',
      automatonClass: 'background.intention_post_turn_hooks',
      workerId: 'background-work:intention_post_turn_hooks',
      taskId: 'session-1',
      taskLabel: 'hooks',
      taskSummary: 'hooks',
      createdAtMs: 100,
    });
    await expect(AutomataRunRegistry.hydrate({
      redelivery: { findRedeliveredRunIds: async () => new Set(['someone-else']) },
      companionId: 'companion-a',
      policy: policy(),
      store,
    })).rejects.toThrow('unrequested run "someone-else"');
    expect((await store.loadExact('companion-a', 'hooks-queued'))?.status).toBe('queued');
  });

  it('fails closed on unknown class, status, and transition', async () => {
    const registry = await AutomataRunRegistry.hydrate({
      redelivery: NO_AUTOMATA_REDELIVERY,
      companionId: 'companion-a',
      policy: policy(),
      store: new InMemoryAutomataRunStore(),
    });
    await expect(registry.register({
      runId: 'unknown-class',
      automatonClass: 'not.registered',
      workerId: 'worker',
      taskId: 'task',
      taskLabel: 'task',
      taskSummary: 'task',
    })).rejects.toThrow('Unknown automata class');
    await registry.register({
      runId: 'run-1',
      automatonClass: 'subagent.bounded',
      workerId: 'subagent-1',
      taskId: 'task-1',
      taskLabel: 'task',
      taskSummary: 'task',
    });
    await expect(registry.transition('run-1', { status: 'paused', reason: 'bad' }))
      .rejects.toThrow('Unknown automata run status');
    await expect(registry.transition('run-1', { status: 'completed', reason: 'skip' }))
      .rejects.toThrow('queued -> completed');
  });

  it('keeps terminal retries and linked work-product references idempotent across hydration', async () => {
    const store = new InMemoryAutomataRunStore();
    const registry = await AutomataRunRegistry.hydrate({
      redelivery: NO_AUTOMATA_REDELIVERY,
      companionId: 'companion-a',
      policy: policy(),
      store,
      nowMs: 100,
    });
    await registry.register({
      runId: 'run-terminal',
      automatonClass: 'subagent.bounded',
      workerId: 'worker-terminal',
      taskId: 'task-terminal',
      taskLabel: 'Trace storage lineage',
      taskSummary: 'Inspect exact durable evidence references',
      parentRunId: 'run-parent',
      sourceRunId: 'run-root',
      sessionIds: ['subagent:worker-terminal', 'session-parent'],
      createdAtMs: 100,
    });
    await registry.transition('run-terminal', { status: 'running', reason: 'agent_initialized', atMs: 110 });
    const terminal = {
      status: 'completed',
      reason: 'completed',
      outcome: 'completed',
      atMs: 120,
    } as const;
    await registry.transition('run-terminal', terminal);
    await expect(registry.transition('run-terminal', { ...terminal, atMs: 999 })).resolves.toMatchObject({
      status: 'completed',
      finishedAtMs: 120,
    });
    const refs = [{ kind: 'automata_bus_handoff', ref: 'handoff:terminal', custody: 'durable' }] as const;
    await registry.linkArtifacts('run-terminal', refs);
    await registry.linkArtifacts('run-terminal', refs);

    const restarted = await AutomataRunRegistry.hydrate({
      redelivery: NO_AUTOMATA_REDELIVERY,
      companionId: 'companion-a',
      policy: policy(),
      store,
      nowMs: 125,
    });
    expect(restarted.findByTaskDescription('durable evidence', 5)).toEqual([
      expect.objectContaining({
        runId: 'run-terminal',
        parentRunId: 'run-parent',
        sourceRunId: 'run-root',
        artifacts: refs,
      }),
    ]);
  });

  it('makes bus eligibility exhaustive and operator-owned', () => {
    expect(() => parseAutomataOwnerPolicy({
      schemaVersion: 1,
      bus: {
        ...policy().bus,
        eligibleClasses: ['subagent.bounded'],
        excludedClasses: [],
      },
      rawSessionRetentionMs: 30,
      retentionMs: { ephemeral: 1, standard: 2, extended: 3 },
      recentRunLimit: 5,
      operatorMutationLimit: 10,
    })).toThrow('does not assign bus policy');
    expect(() => parseAutomataOwnerPolicy({
      ...policy(),
      hiddenEligibilityOverride: true,
    })).toThrow('contains unknown keys');
  });

  it('requires an owner-supplied positive raw-session retention window', () => {
    expect(policy().rawSessionRetentionMs).toBe(30_000);
    expect(() => parseAutomataOwnerPolicy({
      ...policy(),
      rawSessionRetentionMs: 0,
    })).toThrow('rawSessionRetentionMs must be a positive safe integer');
    const { rawSessionRetentionMs: _missing, ...missing } = policy();
    expect(() => parseAutomataOwnerPolicy(missing)).toThrow(
      'rawSessionRetentionMs must be a positive safe integer',
    );
  });

  it('validates every Bus query bound and identity behavior fail closed', () => {
    expect(policy().bus.query).toEqual({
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
    });

    expect(() => parseAutomataOwnerPolicy({
      ...policy(),
      bus: {
        ...policy().bus,
        query: { ...policy().bus.query, maxSearchResults: 41 },
      },
    })).toThrow('maxSearchResults must not exceed candidateLimit');
    expect(() => parseAutomataOwnerPolicy({
      ...policy(),
      bus: {
        ...policy().bus,
        query: { ...policy().bus.query, semanticWeight: 0.8 },
      },
    })).toThrow('weights must sum to 1');
    expect(() => parseAutomataOwnerPolicy({
      ...policy(),
      bus: {
        ...policy().bus,
        query: { ...policy().bus.query, modelIdentityPolicy: 'trust-index' },
      },
    })).toThrow('modelIdentityPolicy');
    expect(() => parseAutomataOwnerPolicy({
      ...policy(),
      bus: {
        ...policy().bus,
        query: { ...policy().bus.query, hiddenLimit: 1 },
      },
    })).toThrow('contains unknown keys');
  });

  it('requires an owner-supplied positive Bus reindex lease duration', () => {
    expect(policy().bus.reindex).toEqual({ leaseDurationMs: 60_000 });
    expect(() => parseAutomataOwnerPolicy({
      ...policy(),
      bus: {
        ...policy().bus,
        reindex: { leaseDurationMs: 0 },
      },
    })).toThrow('bus.reindex.leaseDurationMs must be a positive safe integer');
  });

  it('requires an owner-supplied Bus index-lag retry policy', () => {
    const withLagDrain = (lagDrain: Record<string, unknown>) => (
      () => parseAutomataOwnerPolicy({ ...policy(), bus: { ...policy().bus, lagDrain } })
    );
    const { lagDrain, ...busWithoutLagDrain } = policy().bus;
    expect(() => parseAutomataOwnerPolicy({ ...policy(), bus: busWithoutLagDrain }))
      .toThrow('bus.lagDrain must be an object');
    expect(withLagDrain({ ...lagDrain, maxAttempts: 0 }))
      .toThrow('bus.lagDrain.maxAttempts must be a positive safe integer');
    expect(withLagDrain({ ...lagDrain, retryMaxMs: lagDrain.retryBaseMs - 1 }))
      .toThrow('bus.lagDrain.retryBaseMs must not exceed retryMaxMs');
    expect(withLagDrain({ ...lagDrain, jitterMs: 1 })).toThrow('contains unknown keys');
  });

  it('requires an owner-supplied Bus learning-health window and empty-run threshold', () => {
    expect(policy().bus.health).toEqual({ activityWindowMs: 86_400_000, emptyRunThreshold: 5 });
    const { health: _health, ...busWithoutHealth } = policy().bus;
    expect(() => parseAutomataOwnerPolicy({ ...policy(), bus: busWithoutHealth }))
      .toThrow('bus.health must be an object');
    expect(() => parseAutomataOwnerPolicy({
      ...policy(),
      bus: { ...policy().bus, health: { activityWindowMs: 1, emptyRunThreshold: 0 } },
    })).toThrow('bus.health.emptyRunThreshold must be a positive safe integer');
    expect(() => parseAutomataOwnerPolicy({
      ...policy(),
      bus: { ...policy().bus, health: { activityWindowMs: 1, emptyRunThreshold: 1, streak: 2 } },
    })).toThrow('contains unknown keys');
  });

  it('requires explicit owner bounds for governed lesson proposals', () => {
    const configured = parseAutomataOwnerPolicy({
      ...policy(),
      bus: {
        ...policy().bus,
        lessonProposal: { maxChangeChars: 4_000, maxSourceIds: 20 },
      },
    });
    expect(configured.bus.lessonProposal).toEqual({ maxChangeChars: 4_000, maxSourceIds: 20 });
    expect(() => parseAutomataOwnerPolicy({
      ...configured,
      bus: {
        ...configured.bus,
        lessonProposal: { maxChangeChars: 0, maxSourceIds: 20 },
      },
    })).toThrow('lessonProposal.maxChangeChars must be a positive safe integer');
  });
});
