import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LLMProviderPort } from '../agent/contracts.js';
import { ParentTurnContinuationBudgetExceededError } from '../agent/turn-limits.js';
import { EventBus, type EventMap } from '../../shared/event-bus.js';
import {
  resolveReflectionDailyJournalsDir,
  resolveReflectionMetacognitionJournalPath,
  resolveReflectionPolicyPath,
} from '../../persistence/layout.js';
import { ReflectionMetacognitionJournalStore } from '../../persistence/journals/reflection-metacognition-journal.js';
import { ReflectionDailyJournalStore } from '../../persistence/journals/reflection-substrate.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import { SessionManager } from '../session/manager.js';
import { ReflectionPolicyStore } from './reflection-policy.js';
import type { ReflectionAgent } from './reflection-runtime-contracts.js';
import { Scheduler } from './scheduler.js';
import { createReflectionTemplateRuntime } from './reflection-template-runtime.js';
import { createEmptyToolCallOutcomeCounts } from '../../shared/contracts/tool-call-outcome.js';

describe('createReflectionTemplateRuntime failure resilience', () => {
  let tempDir: string;

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('journals a flagged degraded reflection when optional evidence grounding exhausts the parent turn', async () => {
    tempDir = createDailyReflectionDataDir('reflection-template-runtime-resilience-');
    const llmProvider: LLMProviderPort = {
      stream: vi.fn(async () => ({
        content: '',
        toolCalls: [],
        model: 'mock-stream',
        inputTokens: 0,
        outputTokens: 0,
        stopReason: 'stop',
      })),
      complete: vi.fn(async () => ({
        content: 'A bounded reflection still completed from the starter evidence.',
        toolCalls: [],
        model: 'mock-reasoning',
        inputTokens: 12,
        outputTokens: 18,
        stopReason: 'stop',
      })),
    };
    const handleMessage = vi.fn<ReflectionAgent['handleMessage']>(async () => {
      throw new ParentTurnContinuationBudgetExceededError({
        schemaVersion: 1,
        reason: 'wall_clock_limit',
        promptEntries: 3,
        maxPromptEntries: 36,
        elapsedMs: 300_000,
        maxWallTimeMs: 300_000,
      });
    });
    const runtime = createReflectionTemplateRuntime({
      scheduler: createScheduler(),
      agentLoop: {
        handleMessage,
        getCurrentAuthoritativeSystemPrompt: () => [
          '<immutable_human_safety_amendments>test policy</immutable_human_safety_amendments>',
          '<identity>test identity</identity>',
          '<runtime_emotional_affect>test affect</runtime_emotional_affect>',
        ].join('\n\n'),
      },
      dataDir: tempDir,
      runtimeOptions: { llmProvider },
    });

    const result = await runtime.runTemplateNow('daily-review');

    expect(result.reflection).toBe('A bounded reflection still completed from the starter evidence.');
    expect(handleMessage).toHaveBeenCalledOnce();
    const metacognitionEntries = new ReflectionMetacognitionJournalStore(
      resolveReflectionMetacognitionJournalPath(tempDir),
    ).listRecent({ limit: 1 });
    expect(metacognitionEntries[0]).toMatchObject({
      kind: 'reflection_run',
      templateId: 'daily-review',
      reflection: 'A bounded reflection still completed from the starter evidence.',
      metacognitiveFlags: expect.arrayContaining([
        expect.objectContaining({
          flag: 'reflection_evidence_grounding_degraded',
          confidence: 1,
        }),
        expect.objectContaining({
          flag: 'daily_review_evidence_degraded',
          confidence: 1,
        }),
      ]),
    });
    const dailyEntries = new ReflectionDailyJournalStore(
      resolveReflectionDailyJournalsDir(tempDir),
    ).listRecent({ limit: 1 });
    expect(dailyEntries[0]?.tags).toEqual(expect.arrayContaining([
      'degraded',
      'evidence-grounding-unavailable',
    ]));
    expect(dailyEntries[0]?.prompt).toContain('[Evidence Grounding Degraded]');
  });

  // psfn-framework-lpxg3.2: the grounding turn COMPLETES, but an optional
  // read inside it was withheld. The reflection must finish from bounded
  // starter evidence, carry an explicit degraded flag, and say the evidence is
  // unseen — never treat the hold as absence or as fact.
  it.each([
    {
      templateId: 'daily-review',
      outcome: 'content_withheld' as const,
      tag: 'evidence-content-withheld',
      promptFragment: 'held by intake screening',
    },
    {
      templateId: 'weekly-review',
      outcome: 'screening_unavailable' as const,
      tag: 'evidence-screening-unavailable',
      promptFragment: 'could not reach a verdict',
    },
    {
      templateId: 'daily-review',
      outcome: 'execution_failure' as const,
      tag: 'evidence-read-failed',
      promptFragment: 'did not complete for this run',
    },
  ])(
    'continues $templateId from starter evidence when an optional read reports $outcome',
    async ({ templateId, outcome, tag, promptFragment }) => {
      tempDir = createDeliberationReflectionDataDir(
        `reflection-template-runtime-degraded-${outcome}-`,
        templateId,
      );
      const llmProvider = createSuccessfulDeliberationProvider();
      const handleMessage = vi.fn<ReflectionAgent['handleMessage']>(async () => ({
        content: 'Evidence note: one optional lookup returned nothing usable.',
        metadata: {
          toolCallOutcomes: {
            ...createEmptyToolCallOutcomeCounts(),
            success: 1,
            [outcome]: 1,
          },
        },
      }));
      const runtime = createReflectionTemplateRuntime({
        scheduler: createScheduler(),
        agentLoop: {
          handleMessage,
          getCurrentAuthoritativeSystemPrompt: authoritativeSystemPrompt,
        },
        dataDir: tempDir,
        runtimeOptions: { llmProvider },
      });

      const result = await runtime.runTemplateNow(templateId);

      expect(result.reflection).toBe('Reflection completed.');
      const metacognitionEntries = new ReflectionMetacognitionJournalStore(
        resolveReflectionMetacognitionJournalPath(tempDir),
      ).listRecent({ limit: 1 });
      expect(metacognitionEntries[0]?.metacognitiveFlags).toEqual(expect.arrayContaining([
        expect.objectContaining({
          flag: 'reflection_evidence_grounding_degraded',
          confidence: 1,
        }),
      ]));
      const dailyEntries = new ReflectionDailyJournalStore(
        resolveReflectionDailyJournalsDir(tempDir),
      ).listRecent({ limit: 1 });
      expect(dailyEntries[0]?.tags).toEqual(expect.arrayContaining(['degraded', tag]));
      expect(dailyEntries[0]?.prompt).toContain('[Evidence Grounding Degraded]');
      expect(dailyEntries[0]?.prompt).toContain(promptFragment);
    },
  );

  it('publishes the degraded-evidence cause as a typed bus event (sap72)', async () => {
    tempDir = createDeliberationReflectionDataDir(
      'reflection-template-runtime-degraded-event-',
      'daily-review',
    );
    const eventBus = new EventBus();
    const degraded: EventMap['reflection.evidence.degraded'][] = [];
    eventBus.on('reflection.evidence.degraded', payload => { degraded.push(payload); });
    const runtime = createReflectionTemplateRuntime({
      scheduler: createScheduler(),
      agentLoop: {
        handleMessage: vi.fn<ReflectionAgent['handleMessage']>(async () => ({
          content: 'Evidence note: one optional lookup came back partial.',
          metadata: {
            toolCallOutcomes: {
              ...createEmptyToolCallOutcomeCounts(),
              success: 1,
              partial_result: 1,
            },
          },
        })),
        getCurrentAuthoritativeSystemPrompt: authoritativeSystemPrompt,
      },
      dataDir: tempDir,
      runtimeOptions: { llmProvider: createSuccessfulDeliberationProvider(), eventBus },
    });

    await runtime.runTemplateNow('daily-review');

    expect(degraded).toHaveLength(1);
    expect(degraded[0]).toMatchObject({
      templateId: 'daily-review',
      executionSource: 'manual',
      cause: 'partial_result',
    });
    // Content-free: the event names the cause, never the withheld evidence.
    expect(Object.keys(degraded[0]!).sort()).toEqual([
      'cause',
      'channelId',
      'executionSource',
      'templateId',
      'templateName',
      'timestamp',
    ]);
  });

  it('leaves a clean grounding run undegraded and unflagged', async () => {
    tempDir = createDailyReflectionDataDir('reflection-template-runtime-clean-grounding-');
    const llmProvider = createSuccessfulDeliberationProvider();
    const runtime = createReflectionTemplateRuntime({
      scheduler: createScheduler(),
      agentLoop: {
        handleMessage: vi.fn<ReflectionAgent['handleMessage']>(async () => ({
          content: 'Evidence note: everything requested came back.',
          metadata: {
            toolCallOutcomes: { ...createEmptyToolCallOutcomeCounts(), success: 2 },
          },
        })),
        getCurrentAuthoritativeSystemPrompt: authoritativeSystemPrompt,
      },
      dataDir: tempDir,
      runtimeOptions: { llmProvider },
    });

    await runtime.runTemplateNow('daily-review');

    const dailyEntries = new ReflectionDailyJournalStore(
      resolveReflectionDailyJournalsDir(tempDir),
    ).listRecent({ limit: 1 });
    // The daily-review evidence bundle degrades on its own for this fixture,
    // so only the GROUNDING degradation must be absent.
    expect(dailyEntries[0]?.tags).not.toContain('evidence-grounding-unavailable');
    expect(dailyEntries[0]?.tags).not.toContain('evidence-content-withheld');
    expect(dailyEntries[0]?.tags).not.toContain('evidence-screening-unavailable');
    expect(dailyEntries[0]?.prompt).not.toContain('[Evidence Grounding Degraded]');
  });

  it('degrades on an upstream idle timeout during optional evidence grounding', async () => {
    tempDir = createDailyReflectionDataDir('reflection-template-runtime-upstream-timeout-');
    const llmProvider = createSuccessfulDeliberationProvider();
    const runtime = createReflectionTemplateRuntime({
      scheduler: createScheduler(),
      agentLoop: {
        handleMessage: vi.fn(async () => {
          throw new Error('litellm.Timeout Upstream idle timeout exceeded');
        }),
        getCurrentAuthoritativeSystemPrompt: authoritativeSystemPrompt,
      },
      dataDir: tempDir,
      runtimeOptions: { llmProvider },
    });

    await expect(runtime.runTemplateNow('daily-review'))
      .resolves.toMatchObject({ reflection: 'Reflection completed.' });
  });

  it('fails closed when optional evidence grounding raises an unknown error', async () => {
    tempDir = createDailyReflectionDataDir('reflection-template-runtime-fail-closed-');
    const llmProvider = createSuccessfulDeliberationProvider();
    const runtime = createReflectionTemplateRuntime({
      scheduler: createScheduler(),
      agentLoop: {
        handleMessage: vi.fn(async () => {
          throw new Error('reflection policy contract is malformed');
        }),
        getCurrentAuthoritativeSystemPrompt: authoritativeSystemPrompt,
      },
      dataDir: tempDir,
      runtimeOptions: { llmProvider },
    });

    await expect(runtime.runTemplateNow('daily-review'))
      .rejects.toThrow('reflection policy contract is malformed');
    expect(llmProvider.complete).not.toHaveBeenCalled();
  });

  it('leaves a failed scheduled reflection on the scheduler task for Garden polling', async () => {
    tempDir = createDailyReflectionDataDir(
      'reflection-template-runtime-scheduler-failure-',
      'standard',
    );
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_700_000_000_000);
    const scheduler = createScheduler();
    await createReflectionTemplateRuntime({
      scheduler,
      agentLoop: {
        handleMessage: vi.fn(async () => {
          throw new Error('upstream reflection generation timed out');
        }),
      },
      dataDir: tempDir,
    }).start();

    nowSpy.mockReturnValue(1_700_000_000_000 + (2 * 24 * 60 * 60_000));
    await scheduler.tick();

    expect(scheduler.getTask('reflection:daily-review')).toMatchObject({
      state: 'idle',
      lastOutcome: 'failed',
      lastError: 'Error: upstream reflection generation timed out',
      lastErrorAt: 1_700_172_800_000,
    });
  });

  it('defers a busy or preempted scheduled reflection through the durable action queue (tpkqi)', async () => {
    tempDir = createDailyReflectionDataDir(
      'reflection-template-runtime-durable-deferral-',
      'standard',
    );
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_700_000_000_000);
    const scheduler = createScheduler();
    const enqueue = vi.fn(() => 'queued' as const);
    await createReflectionTemplateRuntime({
      scheduler,
      agentLoop: {
        handleMessage: vi.fn<ReflectionAgent['handleMessage']>().mockRejectedValueOnce(
          new Error('Agent is already processing another prompt. Background run preempted by a foreground turn.'),
        ),
        waitForIdle: vi.fn(async () => undefined),
      },
      dataDir: tempDir,
      runtimeOptions: {
        postTurnActions: {
          enqueue,
          cancel: vi.fn(() => false),
          listQueued: vi.fn(() => []),
          registerHandler: vi.fn(() => () => undefined),
        } as never,
      },
    }).start();

    nowSpy.mockReturnValue(1_700_000_000_000 + (2 * 24 * 60 * 60_000));
    await scheduler.tick();

    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'heartbeat.run_template',
      dedupeKey: 'heartbeat.run_template:scheduled:daily-review',
      // No event bus here, so nobody saw whether the tool turn started a tool.
      payload: { templateId: 'daily-review', requestedSource: 'scheduled', toolTurnSpent: true },
    }));
    expect(scheduler.getTask('reflection:daily-review')).toMatchObject({ lastOutcome: 'succeeded' });
  });

  it('refuses a run asked for within a turn when no queue can take it', async () => {
    tempDir = createDailyReflectionDataDir('reflection-template-runtime-in-turn-', 'standard');
    const sessionManager = new SessionManager(
      new SessionStore(join(tempDir, 'sessions')), fromAny({ dataDir: tempDir, channels: {} }),
    );
    const handleMessage = vi.fn<ReflectionAgent['handleMessage']>();
    const runtime = createReflectionTemplateRuntime({
      scheduler: createScheduler(), agentLoop: { handleMessage }, dataDir: tempDir, runtimeOptions: { sessionManager },
    });
    const turn = sessionManager.createCapturedSessionReads({ logicalSessionId: 'api:p:1', sourceChannelId: 'api:p:1' });

    await expect(turn.run(() => runtime.runTemplateNow('daily-review')))
      .rejects.toThrow('cannot start before the running turn has ended');
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it('leaves a busy scheduled reflection on the scheduler task when no queue can take it', async () => {
    tempDir = createDailyReflectionDataDir('reflection-template-runtime-no-queue-', 'standard');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_700_000_000_000);
    const scheduler = createScheduler();
    await createReflectionTemplateRuntime({
      scheduler,
      agentLoop: {
        handleMessage: vi.fn(async () => {
          throw new Error('Agent is already processing another prompt');
        }),
      },
      dataDir: tempDir,
    }).start();

    nowSpy.mockReturnValue(1_700_000_000_000 + (2 * 24 * 60 * 60_000));
    await scheduler.tick();

    expect(scheduler.getTask('reflection:daily-review')).toMatchObject({
      state: 'idle',
      lastOutcome: 'failed',
      lastError: 'Error: Agent is already processing another prompt',
    });
  });
});

function createScheduler(): Scheduler {
  return new Scheduler(new EventBus(), {
    tickIntervalMs: 100,
    heartbeatIntervalMs: 1_000,
  });
}

function createDailyReflectionDataDir(
  prefix: string,
  mode: 'standard' | 'deliberation' = 'deliberation',
): string {
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  const policyStore = new ReflectionPolicyStore(resolveReflectionPolicyPath(dataDir));
  const policy = policyStore.load();
  const dailyTemplate = policy.templates.find(template => template.id === 'daily-review');
  if (!dailyTemplate) {
    throw new Error('daily-review template missing from defaults');
  }
  dailyTemplate.mode = mode;
  dailyTemplate.internalStateInput = false;
  policyStore.save(policy);
  return dataDir;
}

/**
 * Enable one deliberation template by id and strip its internal-state input so
 * the run exercises the grounding path only.
 */
function createDeliberationReflectionDataDir(prefix: string, templateId: string): string {
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  const policyStore = new ReflectionPolicyStore(resolveReflectionPolicyPath(dataDir));
  const policy = policyStore.load();
  const template = policy.templates.find(entry => entry.id === templateId);
  if (!template) {
    throw new Error(`${templateId} template missing from defaults`);
  }
  template.mode = 'deliberation';
  template.enabled = true;
  template.internalStateInput = false;
  policyStore.save(policy);
  return dataDir;
}

function createSuccessfulDeliberationProvider(): LLMProviderPort {
  return {
    stream: vi.fn(async () => ({
      content: '',
      toolCalls: [],
      model: 'mock-stream',
      inputTokens: 0,
      outputTokens: 0,
      stopReason: 'stop',
    })),
    complete: vi.fn(async () => ({
      content: 'Reflection completed.',
      toolCalls: [],
      model: 'mock-reasoning',
      inputTokens: 12,
      outputTokens: 18,
      stopReason: 'stop',
    })),
  };
}

function authoritativeSystemPrompt(): string {
  return [
    '<immutable_human_safety_amendments>test policy</immutable_human_safety_amendments>',
    '<identity>test identity</identity>',
    '<runtime_emotional_affect>test affect</runtime_emotional_affect>',
  ].join('\n\n');
}
