import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubstrateAgent, type LLMProviderPort, type LLMResponse } from '../../../core/agent/substrate-agent.js';
import { ReflectionPolicyStore } from '../../../core/scheduler/reflection-policy.js';
import { Scheduler } from '../../../core/scheduler/scheduler.js';
import { InternalStateComputer, INTERNAL_STATE_NEUTRAL_EMOTION } from '../../../core/self-model/state.js';
import { SessionManager } from '../../../core/session/manager.js';
import { ReflectionMetacognitionJournalStore } from '../../../persistence/journals/reflection-metacognition-journal.js';
import {
  resolveReflectionMetacognitionJournalPath,
  resolveReflectionPolicyPath,
} from '../../../persistence/layout.js';
import { SessionStore } from '../../../persistence/sessions/store.js';
import { ModelCallPreemptedError } from '../../../primitives/llm/model-call-gate.js';
import { EventBus, type EventMap } from '../../../shared/event-bus.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import { InMemoryReflectionTable } from '../../../test-support/in-memory-reflection-table.js';
import { wireReflectionRuntime } from './parity.js';
import { wirePostTurnActionRuntime } from './post-turn-actions.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REFLECTION_CHANNEL = 'internal:reflection:daily-review';
const SCHEDULED_RUN = 'heartbeat.run_template:scheduled:daily-review';
const REQUESTED_RUN = 'heartbeat.run_template:daily-review';
/** What the reflection's tool turn does before it answers in its third model call. */
const TOOL_TURN = [
  ['memory', { action: 'timeline' }],
  ['journal', { action: 'write', content: 'A note from the day.' }],
] as const;
const TOOL_TURN_RUNS = ['memory.timeline', 'journal.write'];

/**
 * psfn-framework-62lqz: a chat turn that cuts a scheduled reflection off made it
 * start over from its first model call as soon as the chat turn ended, so an
 * active conversation paid for the same tool turn again and again.
 *
 * Everything below the model is real: agent, scheduler, durable queue, sessions.
 */
describe('scheduled reflection cut off by a chat turn', () => {
  let dataDir: string;
  let reflectionTable: InMemoryReflectionTable;
  let model: ScriptedModel;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-03-02T12:00:00Z') });
    dataDir = mkdtempSync(join(tmpdir(), 'reflection-preemption-'));
    reflectionTable = new InMemoryReflectionTable();
    useOnlyDailyReview('deliberation');
    model = new ScriptedModel();
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function useOnlyDailyReview(mode: 'standard' | 'deliberation'): void {
    const policyStore = new ReflectionPolicyStore(resolveReflectionPolicyPath(dataDir));
    const policy = policyStore.load();
    for (const template of policy.templates) {
      template.enabled = template.id === 'daily-review';
      template.internalStateInput = false;
      template.mode = mode;
    }
    policyStore.save(policy);
  }

  /** One companion process. A second one over the same data directory and database is a restart. */
  async function startCompanion() {
    const eventBus = new EventBus();
    const healthEvents: Array<EventMap['runtime.health.event']['event']> = [];
    eventBus.on('runtime.health.event', ({ event }) => { healthEvents.push(event); });
    const scheduler = new Scheduler(eventBus, { tickIntervalMs: 100, heartbeatIntervalMs: 1_000 });
    const config = makeConfig(dataDir);
    const sessions = new SessionManager(new SessionStore(join(dataDir, 'sessions')), config, eventBus);
    const agent = new SubstrateAgent(
      eventBus, model.provider, sessions, 'You are Companion.', config, { backgroundWorkDisabled: true },
    );
    // She knows whom she is talking to, so a run looks that person's session up.
    vi.spyOn(agent, 'getCurrentInternalState').mockReturnValue(new InternalStateComputer().computeState({
      emotionState: INTERNAL_STATE_NEUTRAL_EMOTION,
      activeConcerns: [],
      trustLevel: 'regular',
      contactId: 'partner-1',
      sessionMetrics: { userMessageText: '', responseText: '', toolCallCount: 0, recentTurnCount: 0 },
    }));
    for (const name of ['memory', 'journal']) agent.registerTool(model.tool(name), 'core');
    const queue = wirePostTurnActionRuntime({
      eventBus, scheduler, agentLoop: agent, persistencePath: join(dataDir, 'post-turn-actions.json'),
    });
    const tools = new Map<string, Parameters<SubstrateAgent['registerTool']>[0]>();
    const registrar = {
      registerTool: (...[tool, category]: Parameters<SubstrateAgent['registerTool']>) => {
        tools.set(tool.name, tool);
        // Like the companion's sandbox: a turn sees only the text a nested call answers with.
        agent.registerTool({
          ...tool,
          execute: async (...call) => ({ content: (await tool.execute(...call)).content, details: {} }),
        }, category);
      },
    };
    await wireReflectionRuntime(registrar, scheduler, agent, { send: async () => undefined }, dataDir, undefined, {
      reflectionStore: new ReflectionMetacognitionJournalStore(
        resolveReflectionMetacognitionJournalPath(dataDir),
        { mirror: reflectionTable },
      ),
      eventBus,
      llmProvider: model.provider,
      llmRetry: { maxRetries: 1, baseDelayMs: 1 },
      postTurnActions: queue,
      sessionManager: sessions,
      intentionAppraisalEnabled: false,
      episodicProcessingRestWindow: {
        enabled: true, startLocalTime: '00:00', endLocalTime: '09:00', timeZone: 'UTC', inactivityThresholdMinutes: 60,
      },
    });

    let chatCount = 0;
    const chats: Array<Promise<unknown>> = [];
    const chat = async (): Promise<void> => {
      chatCount += 1;
      const turn = agent.handleMessage({
        id: `chat-${Date.now()}-${chatCount}`,
        channelId: 'api:partner:session-1',
        channelType: 'api',
        authorId: 'partner-1',
        authorName: 'Partner',
        content: 'Are you there?',
        timestamp: new Date(),
      });
      chats.push(turn);
      await turn;
    };
    // The chat turn comes from outside: it must not inherit the reflection's turn context.
    const outside = AsyncLocalStorage.snapshot();
    model.partnerWrites = () => outside(() => { void chat(); });
    /** Let `ms` pass, with the scheduler waking up every `stepMs`. */
    const pass = async (ms: number, stepMs = ms): Promise<void> => {
      for (let passed = 0; passed < ms; passed += stepMs) {
        vi.setSystemTime(Date.now() + stepMs);
        await scheduler.tick();
        await Promise.all(chats.splice(0));
      }
    };
    const schedule = async (params: Record<string, unknown>) => await tools.get('schedule')!.execute('schedule-1', params);
    return { scheduler, queue, chat, pass, schedule, healthEvents };
  }

  /** The companion asks for the reflection in a chat turn, and reads there what became of it. */
  const askDuringChat = async (companion: Awaited<ReturnType<typeof startCompanion>>): Promise<string> => {
    model.chatAsksFor = { action: 'run_template', template_id: 'daily-review' };
    await companion.chat();
    return model.chatWasTold;
  };

  const completedRuns = () => new ReflectionMetacognitionJournalStore(
    resolveReflectionMetacognitionJournalPath(dataDir),
  ).listRecent().filter(entry => entry.kind === 'reflection_run');

  it('waits for a quiet hour and then finishes without a second tool turn, however long the chat goes on', async () => {
    const companion = await startCompanion();
    model.partnerWritesDuringCall = 3;
    await companion.pass(DAY);
    expect(model.toolTurnCalls).toBe(3);

    // The partner keeps writing: every run started now would be cut off again.
    for (let message = 0; message < 10; message += 1) {
      await companion.pass(2 * MINUTE, 30_000);
      await companion.chat();
    }
    expect(model.toolTurnCalls).toBe(3);
    expect(completedRuns()).toHaveLength(0);

    await companion.pass(3 * HOUR, 10 * MINUTE);

    // The turn had written to the journal when it was cut off, so the run goes on from its starter evidence.
    expect(model.toolTurnCalls).toBe(3);
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(model.deliberationCalls).toBe(3);
    expect(completedRuns()).toEqual([expect.objectContaining({
      templateId: 'daily-review',
      executionSource: 'deferred_post_turn',
      initiatedBy: 'scheduler',
      prompt: expect.stringContaining('[Evidence Grounding Degraded]'),
      metacognitiveFlags: expect.arrayContaining([
        expect.objectContaining({ flag: 'reflection_evidence_grounding_degraded' }),
      ]),
    })]);
    expect(companion.healthEvents).toEqual([]);
  });

  it('repeats a tool turn that was cut off before it had started a tool', async () => {
    const companion = await startCompanion();
    model.partnerWritesDuringCall = 1;
    await companion.pass(DAY);
    model.partnerWritesDuringCall = 0;
    await companion.pass(3 * HOUR, 10 * MINUTE);

    expect(model.toolTurnCalls).toBe(1 + 3);
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toEqual([expect.objectContaining({
      prompt: expect.stringContaining('[Reflection Tool Results]\nI looked back over the day.'),
    })]);
  });

  it('keeps the result of a finished tool turn when the deliberation is cut off', async () => {
    const companion = await startCompanion();
    model.deliberationIsPreempted = true;
    await companion.pass(DAY);
    model.deliberationIsPreempted = false;
    // Somebody else took the model, so no partner activity is visible here; the run waits all the same.
    await companion.pass(50 * MINUTE, 10 * MINUTE);
    expect(completedRuns()).toHaveLength(0);
    await companion.pass(3 * HOUR, 10 * MINUTE);

    expect(model.toolTurnCalls).toBe(3);
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toEqual([expect.objectContaining({
      prompt: expect.stringContaining('[Reflection Tool Results]\nI looked back over the day.'),
    })]);
  });

  it('keeps the tool turn of a run that was refused because the partner was being answered', async () => {
    const companion = await startCompanion();
    model.chatTakes = new Promise((resolve) => { model.answerChat = resolve; });
    vi.setSystemTime(Date.now() + DAY);
    const chat = companion.chat();
    await vi.waitFor(() => expect(model.chatCalls).toBe(1));
    const slot = companion.scheduler.tick();
    await vi.waitFor(() => expect(companion.queue.listQueued()).toHaveLength(1));
    expect(model.toolTurnCalls).toBe(0);
    model.answerChat();
    await Promise.all([chat, slot]);

    // Nothing of the run had happened, and the queue still knows that after a restart.
    const restarted = await startCompanion();
    await restarted.pass(3 * HOUR, 10 * MINUTE);
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toEqual([expect.objectContaining({
      prompt: expect.stringContaining('[Reflection Tool Results]\nI looked back over the day.'),
    })]);
  });

  it('does not repeat the tool turn when a later attempt fails for another reason', async () => {
    const companion = await startCompanion();
    model.partnerWritesDuringCall = 1;
    await companion.pass(DAY);
    model.partnerWritesDuringCall = 0;
    model.deliberationError = new Error('The provider is down');
    await companion.pass(3 * HOUR, 10 * MINUTE);

    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toHaveLength(0);
    expect(companion.queue.getStatus().failures.recentFailures).toEqual([expect.objectContaining({
      reason: 'retries_exhausted',
      error: expect.stringContaining('The provider is down'),
    })]);
  });

  it('does not start the slot again when a template is edited while its run waits', async () => {
    await (await startCompanion()).pass(DAY);
    model.forgetCalls();
    const companion = await startCompanion();
    model.partnerWritesDuringCall = 3;
    await companion.pass(DAY);
    model.partnerWritesDuringCall = 0;

    await companion.schedule({ action: 'update_template', template_id: 'daily-review', name: 'Evening Reflection' });
    await companion.pass(10 * MINUTE, MINUTE);
    expect(model.toolTurnCalls).toBe(3);
    expect(companion.queue.listQueued()).toHaveLength(1);

    await companion.schedule({ action: 'update_template', template_id: 'daily-review', enabled: false });
    await companion.pass(3 * HOUR, 10 * MINUTE);
    expect(companion.queue.listQueued()).toEqual([]);
    expect(model.deliberationCalls).toBe(0);
    expect(completedRuns()).toHaveLength(1);
  });

  it('queues a run asked for in a chat turn, and starts it when that turn has ended', async () => {
    const companion = await startCompanion();
    model.chatTakes = new Promise((resolve) => { model.answerChat = resolve; });
    const asked = askDuringChat(companion);
    await vi.waitFor(() => expect(model.chatCalls).toBe(1));
    expect(companion.queue.listQueued()).toEqual([expect.objectContaining({ dedupeKey: REQUESTED_RUN })]);
    const passed = companion.pass(MINUTE);
    expect(model.toolTurnCalls).toBe(0);
    model.answerChat();
    expect(await asked).toContain('Queued manual reflection run');
    await passed;
    await companion.pass(MINUTE);

    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toEqual([expect.objectContaining({
      executionSource: 'deferred_post_turn', initiatedBy: 'companion',
    })]);
    expect(companion.queue.listQueued()).toEqual([]);
  });

  it('starts a run somebody asked for right after the chat turn, and waits only once it was cut off', async () => {
    const companion = await startCompanion();
    await askDuringChat(companion);

    model.partnerWritesDuringCall = 3;
    await companion.pass(MINUTE);
    expect(model.toolTurnCalls).toBe(3);
    await companion.pass(30 * MINUTE, MINUTE);
    expect(model.deliberationCalls).toBe(0);

    await companion.pass(3 * HOUR, 10 * MINUTE);
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toEqual([expect.objectContaining({ initiatedBy: 'companion' })]);
  });

  it('gives up with a clear failure when every attempt is cut off, and the next slot runs', async () => {
    const companion = await startCompanion();
    model.partnerWritesDuringCall = 3;
    model.deliberationIsPreempted = true;
    await companion.pass(DAY);
    // Quiet hours pass between the attempts, and every attempt is cut off again.
    await companion.pass(20 * HOUR, 10 * MINUTE);

    expect(model.toolTurnCalls).toBe(3);
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toHaveLength(0);
    expect(companion.queue.listQueued()).toEqual([]);
    expect(companion.queue.getStatus().failures.recentFailures).toEqual([expect.objectContaining({
      actionKind: 'heartbeat.run_template',
      reason: 'retries_exhausted',
      attempt: 3,
      error: expect.stringContaining('Reflection "daily-review" was cut off by a foreground turn on attempt 3 of 3'),
    })]);
    expect(companion.healthEvents.map(event => [event.code, event.evidence])).toEqual([
      ['scheduler_task_failed', { attemptCount: 1 }],
      ['scheduler_task_failed', { attemptCount: 2 }],
      ['scheduler_task_failed', { attemptCount: 3, terminal: true }],
    ]);
    // A restart does not bring it back.
    expect((await startCompanion()).queue.listQueued()).toEqual([]);

    model.partnerWritesDuringCall = 0;
    model.deliberationIsPreempted = false;
    await companion.pass(5 * HOUR, 10 * MINUTE);
    expect(completedRuns()).toEqual([expect.objectContaining({ executionSource: 'scheduled' })]);
  });

  it('drops a run that found no quiet hour before the next slot, and that slot runs', async () => {
    const companion = await startCompanion();
    model.partnerWritesDuringCall = 3;
    await companion.pass(DAY);
    model.partnerWritesDuringCall = 0;
    // Somebody writes every half hour, day and night.
    for (let halfHour = 0; halfHour < 48 && completedRuns().length === 0; halfHour += 1) {
      await companion.pass(30 * MINUTE, 10 * MINUTE);
      await companion.chat();
    }

    expect(completedRuns()).toEqual([expect.objectContaining({ executionSource: 'scheduled' })]);
    expect(companion.queue.listQueued()).toEqual([]);
    expect(companion.queue.getStatus().terminal.recentTerminals).toEqual([
      expect.objectContaining({ actionKind: 'heartbeat.run_template', reason: 'cancelled' }),
    ]);
    expect(companion.healthEvents).toEqual([expect.objectContaining({
      code: 'scheduler_task_failed',
      evidence: expect.objectContaining({ terminal: true }),
    })]);
  });

  it('goes on once after a restart when a chat turn cut it off during the shutdown', async () => {
    // Yesterday's run finished, so a restart knows which slot it owes.
    await (await startCompanion()).pass(DAY);
    expect(completedRuns()).toHaveLength(1);
    model.forgetCalls();

    const stopping = await startCompanion();
    expect(stopping.queue.listQueued()).toEqual([]);
    model.partnerWritesDuringCall = 3;
    let stopped: Promise<void> | undefined;
    model.beforeInterruption = () => { stopped = stopping.scheduler.stop(); };
    await stopping.pass(DAY);
    await stopped;
    expect(model.toolTurnCalls).toBe(3);

    const restarted = await startCompanion();
    await restarted.pass(10 * MINUTE, MINUTE);
    await restarted.chat();
    await restarted.pass(3 * HOUR, 10 * MINUTE);

    expect(model.toolTurnCalls).toBe(3);
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toHaveLength(2);
    expect(restarted.queue.listQueued()).toEqual([]);
  });

  it.each(['first', 'second'])('goes on without its tool turn after the process was killed in the middle of its %s attempt', async (attempt) => {
    await (await startCompanion()).pass(DAY);
    const killed = await startCompanion();
    if (attempt === 'second') {
      model.partnerWritesDuringCall = 1;
      await killed.pass(DAY);
      model.partnerWritesDuringCall = 0;
    }
    model.forgetCalls();

    model.toolTurnHangs = true;
    void killed.pass(DAY, attempt === 'first' ? DAY : HOUR);
    await vi.waitFor(() => expect(model.toolTurnCalls).toBe(3));

    model.toolTurnHangs = false;
    const restarted = await startCompanion();
    // Nothing has assembled the authoritative prompt yet, so the run waits for a turn that does.
    await restarted.pass(5 * HOUR, 10 * MINUTE);
    expect(completedRuns()).toHaveLength(1);
    await restarted.chat();
    await restarted.pass(3 * HOUR, 10 * MINUTE);

    expect(model.toolTurnCalls).toBe(3);
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toHaveLength(2);
  });

  it.each(['cut off', 'killed'])('does not bring back a run that was %s and then cancelled by the operator', async (interruption) => {
    await (await startCompanion()).pass(DAY);
    model.forgetCalls();

    let companion = await startCompanion();
    if (interruption === 'cut off') {
      model.partnerWritesDuringCall = 3;
      await companion.pass(DAY);
      model.partnerWritesDuringCall = 0;
    } else {
      model.toolTurnHangs = true;
      void companion.pass(DAY);
      await vi.waitFor(() => expect(model.toolTurnCalls).toBe(3));
      model.toolTurnHangs = false;
      companion = await startCompanion();
    }
    // What the Garden's action pipe calls.
    expect(companion.queue.cancel(SCHEDULED_RUN)).toBe(true);

    const restarted = await startCompanion();
    expect(restarted.queue.listQueued()).toEqual([]);
    await restarted.chat();
    await restarted.pass(4 * HOUR, 10 * MINUTE);
    expect(model.toolTurnCalls).toBe(3);
    expect(model.deliberationCalls).toBe(0);
    expect(completedRuns()).toHaveLength(1);
  });

  it.each(['tool turn', 'deliberation'])('does not bring back a run whose %s failed for another reason', async (step) => {
    await (await startCompanion()).pass(DAY);
    model.forgetCalls();

    const failing = await startCompanion();
    const outage = new Error('The provider is down');
    if (step === 'tool turn') model.toolTurnError = outage;
    else model.deliberationError = outage;
    await failing.pass(DAY);
    expect(failing.scheduler.getTask('reflection:daily-review')).toMatchObject({ lastOutcome: 'failed' });
    model.toolTurnError = undefined;
    model.deliberationError = undefined;

    const restarted = await startCompanion();
    expect(restarted.queue.listQueued()).toEqual([]);
    await restarted.chat();
    await restarted.pass(4 * HOUR, 10 * MINUTE);
    expect(model.deliberationCalls).toBe(0);
    // The next slot starts a new run.
    await restarted.pass(DAY, HOUR);
    expect(completedRuns()).toHaveLength(2);
  });

  it.each(['the same process', 'a restarted process'])('keeps what a waiting run has done when the companion is asked for it again in %s', async (process) => {
    let companion = await startCompanion();
    await askDuringChat(companion);
    model.partnerWritesDuringCall = 3;
    await companion.pass(MINUTE);
    model.partnerWritesDuringCall = 0;
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);

    if (process === 'a restarted process') companion = await startCompanion();
    await askDuringChat(companion);
    expect(companion.queue.listQueued()).toHaveLength(1);
    await companion.pass(4 * HOUR, 10 * MINUTE);

    expect(model.toolTurnCalls).toBe(3);
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toHaveLength(1);
  });

  it('does not repeat the tools of a second request that joined a waiting run', async () => {
    const companion = await startCompanion();
    await askDuringChat(companion);
    // Asked for again while nobody is being answered: this one starts, and is cut off after its tools.
    model.partnerWritesDuringCall = 3;
    await companion.schedule({ action: 'run_template', template_id: 'daily-review' });
    model.partnerWritesDuringCall = 0;
    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(companion.queue.listQueued()).toHaveLength(1);
    await companion.pass(4 * HOUR, 10 * MINUTE);

    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toHaveLength(1);
  });

  it('ends a run without a deliberation as failed instead of acting twice, also across a restart', async () => {
    useOnlyDailyReview('standard');
    await (await startCompanion()).pass(DAY);
    model.forgetCalls();

    const stopping = await startCompanion();
    model.partnerWritesDuringCall = 3;
    await stopping.pass(DAY);
    model.partnerWritesDuringCall = 0;
    const restarted = await startCompanion();
    await restarted.chat();
    await restarted.pass(3 * HOUR, 10 * MINUTE);

    expect(model.toolRuns).toEqual(TOOL_TURN_RUNS);
    expect(completedRuns()).toHaveLength(1);
    expect(restarted.queue.getStatus().failures.recentFailures).toEqual([expect.objectContaining({
      reason: 'retries_exhausted',
      error: expect.stringContaining('it may have acted, so it is not repeated'),
    })]);

    await restarted.pass(DAY, HOUR);
    expect(completedRuns()).toHaveLength(2);
  });
});

/** Plays the reflection's tool turn and deliberation, answers chat turns, and counts what each costs. */
class ScriptedModel {
  toolTurnCalls = 0;
  deliberationCalls = 0;
  toolRuns: string[] = [];
  /** The partner writes while this model call of the tool turn is under way; 0 for never. */
  partnerWritesDuringCall = 0;
  toolTurnHangs = false;
  toolTurnError: Error | undefined;
  deliberationIsPreempted = false;
  deliberationError: Error | undefined;
  chatCalls = 0;
  /** What the companion asks `schedule` for before she answers the next chat turn. */
  chatAsksFor: Record<string, unknown> | undefined;
  chatWasTold = '';
  /** Holds a chat turn open until `answerChat`. */
  chatTakes: Promise<void> | undefined;
  answerChat: () => void = () => undefined;
  partnerWrites: () => void = () => undefined;
  beforeInterruption: () => void = () => undefined;

  readonly provider: LLMProviderPort = {
    stream: async (context, callbacks, options) => {
      const answer = (content: string, toolCalls: LLMResponse['toolCalls'] = []): LLMResponse => {
        if (content) callbacks?.onText?.(content);
        const response = respond(content, toolCalls);
        callbacks?.onDone?.(response);
        return response;
      };
      if (context.correlation?.channelId !== REFLECTION_CHANNEL) {
        const asksFor = this.chatAsksFor;
        this.chatAsksFor = undefined;
        if (asksFor) return answer('', [{ id: 'ask', name: 'schedule', input: asksFor }]);
        this.chatWasTold = JSON.stringify(context.messages.findLast(message => message.role === 'toolResult')?.content);
        this.chatCalls += 1;
        await this.chatTakes;
        return answer('I am here.');
      }
      this.toolTurnCalls += 1;
      if (this.toolTurnError) throw this.toolTurnError;
      const done = context.messages.filter(message => message.role === 'toolResult').length;
      const next = TOOL_TURN[done];
      const isCutOff = this.partnerWritesDuringCall === done + 1;
      if (isCutOff || (this.toolTurnHangs && !next)) {
        const cutOff = new Promise<never>((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('Request was aborted')), { once: true });
        });
        if (isCutOff) {
          this.beforeInterruption();
          this.partnerWrites();
        }
        return await cutOff;
      }
      if (next) return answer('', [{ id: `call-${this.toolTurnCalls}`, name: next[0], input: { ...next[1] } }]);
      return answer('I looked back over the day.');
    },
    complete: async () => {
      if (this.deliberationIsPreempted) {
        throw new ModelCallPreemptedError('openrouter', 'maintenance_reflection', 'interactive');
      }
      if (this.deliberationError) throw this.deliberationError;
      this.deliberationCalls += 1;
      return respond('Today I learned to wait for a quiet hour.');
    },
  };

  forgetCalls(): void {
    this.toolTurnCalls = 0;
    this.deliberationCalls = 0;
    this.toolRuns = [];
  }

  tool(name: string): Parameters<SubstrateAgent['registerTool']>[0] {
    return fromAny({
      name,
      label: name,
      description: `Test ${name} tool`,
      parameters: {
        type: 'object',
        properties: { action: { type: 'string' }, query: { type: 'string' }, content: { type: 'string' } },
      },
      execute: async (_toolCallId: string, params: { action: string }) => {
        this.toolRuns.push(`${name}.${params.action}`);
        return { content: [{ type: 'text', text: 'ok' }], details: {} };
      },
    });
  }
}

function respond(content: string, toolCalls: LLMResponse['toolCalls'] = []): LLMResponse {
  return {
    content,
    toolCalls,
    model: 'scripted-model',
    inputTokens: 10,
    outputTokens: 5,
    stopReason: toolCalls.length > 0 ? 'tool_use' : 'stop',
  };
}

function makeConfig(dataDir: string): SubstrateConfig {
  const route = { provider: 'openrouter', model: 'scripted-model' };
  return fromAny({
    companionId: '11111111-1111-4111-8111-111111111111',
    companionName: 'Companion',
    primaryProvider: 'openrouter',
    primaryMaxTokens: 1024,
    defaultContextWindow: 128_000,
    openRouterApiBaseUrl: 'http://localhost:19100/v1',
    dataDir,
    modelRoster: { chat: { ...route, maxTokens: 1024, contextWindow: 128_000 } },
    modelRegistry: {
      schemaVersion: 1,
      models: [{
        id: 'scripted-model',
        identity: { ...route, source: { type: 'openrouter' } },
        rank: 1,
        // A reflection turn runs on the model of the memory purpose.
        purposes: [{ purpose: 'chat', primary: true }, { purpose: 'memory', primary: true }],
        capabilities: { contextWindow: 128_000, maxOutputTokens: 1024 },
      }],
    },
    credentialVault: { get: () => 'test-key' },
    capabilityTier: 'standard',
    responseStyleOverrides: {},
    openRouterProviderOrder: [],
    observationMaskingWindow: 0,
    compactionThresholdPct: 80,
    continuityMessageLimit: 0,
    defaultTrustLevel: 'regular',
    channels: {},
    skills: {},
    scheduler: {},
    trustPolicy: {},
    runtimeHooks: {},
  });
}
