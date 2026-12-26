import { describe, expect, it, vi } from 'vitest';

import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import {
  CompanionAvailabilityRuntime,
  attachToolAvailability,
  type CompanionAvailabilitySnapshot,
  type CompanionAvailabilityStorePort,
  type QueuedCompanionMessage,
} from './companion-availability.js';
import { EventBus } from '../../shared/event-bus.js';
import { Scheduler } from '../scheduler/scheduler.js';
import { POSTGRES_COMPANION_AVAILABILITY_MIGRATIONS } from '../../persistence/postgres/migrations.js';
import {
  registerGatewayMessageHandlers,
  type GatewayMessageAgentLoop,
  type GatewayMessageGateway,
} from '../../app/agent/gateway-message-handlers.js';
import { createNoopSatelliteRoutingPort } from './satellite-adapter-port.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';

const TEST_DRAIN_RETRY_DELAY_MS = 10;

const NO_INTERRUPTED_MESSAGES = {
  maxAttempts: 3,
  maxAgeMs: 1,
  onAbandoned: () => { throw new Error('no message was given up on'); },
};

class MemoryAvailabilityStore implements CompanionAvailabilityStorePort {
  state: CompanionAvailabilitySnapshot = {
    state: 'available',
    sinceMs: 1,
    revision: 1,
  };
  queued: QueuedCompanionMessage[] = [];

  async readState(): Promise<CompanionAvailabilitySnapshot> {
    return this.state;
  }

  async writeState(state: CompanionAvailabilitySnapshot): Promise<void> {
    if (state.revision <= this.state.revision) throw new Error('Companion availability singleton update failed');
    this.state = state;
  }

  async enqueue(message: SubstrateMessage, enqueuedAtMs: number): Promise<'enqueued' | 'duplicate'> {
    if (this.queued.some(entry => entry.message.id === message.id && entry.message.channelId === message.channelId)) {
      return 'duplicate';
    }
    this.queued.push({
      sequence: this.queued.length + 1,
      enqueuedAtMs,
      message,
      phase: 'waiting',
      attempts: 0,
      firstHandledAtMs: null,
    });
    return 'enqueued';
  }

  async listPending(limit: number, heldChannelIds: readonly string[]): Promise<QueuedCompanionMessage[]> {
    return this.queued
      .filter(entry => isPending(entry) && !heldChannelIds.includes(entry.message.channelId))
      .slice(0, limit);
  }

  /** The order between channels runs against PostgreSQL, as noted below. */
  async hasPendingAhead(channelId: string): Promise<boolean> {
    return this.queued.some(entry => isPending(entry) && entry.message.channelId === channelId);
  }

  async beginHandling(
    queued: QueuedCompanionMessage,
    begunAtMs: number,
  ): Promise<QueuedCompanionMessage | null> {
    return this.replace({
      ...queued,
      phase: 'handling',
      attempts: queued.attempts + 1,
      firstHandledAtMs: queued.firstHandledAtMs ?? begunAtMs,
    });
  }

  async releaseHandling(queued: QueuedCompanionMessage): Promise<void> {
    this.replace({ ...queued, phase: 'interrupted' });
  }

  async remove(queued: QueuedCompanionMessage): Promise<boolean> {
    const index = this.queued.findIndex(entry => entry.sequence === queued.sequence);
    if (index < 0) return false;
    this.queued.splice(index, 1);
    return true;
  }

  private replace(next: QueuedCompanionMessage): QueuedCompanionMessage | null {
    const index = this.queued.findIndex(entry => entry.sequence === next.sequence);
    if (index < 0) return null;
    this.queued[index] = next;
    return next;
  }

  // Takeover and live messages run against PostgreSQL in
  // interrupted-discord-message.integration.test.ts.
  async recoverInterrupted(): Promise<void> {}
  async acceptHandling(): Promise<null> { return null; }
  async absorbHandling(): Promise<boolean> { return true; }
  async markReplyBegun(): Promise<boolean> { return true; }
}

function isPending(entry: QueuedCompanionMessage): boolean {
  return entry.phase === 'waiting' || entry.phase === 'interrupted';
}

function message(id: string): SubstrateMessage {
  return {
    id,
    channelId: 'discord-room',
    channelType: 'discord',
    authorId: 'human-1',
    authorName: 'Example Person',
    content: `message ${id}`,
    timestamp: new Date('2026-08-06T12:00:00.000Z'),
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(settle => { resolve = settle; });
  return { promise, resolve };
}

/** The real Discord ingress of the agent in front of `runtime`, with a stand-in turn. */
function connectDiscord(
  runtime: CompanionAvailabilityRuntime,
  turn: Partial<Pick<GatewayMessageAgentLoop, 'handleMessage' | 'observeMessage'>>,
) {
  let onDiscordMessage: ((message: SubstrateMessage) => void | Promise<void>) | undefined;
  const gateway: GatewayMessageGateway = {
    onHandleMessage: () => {},
    onDiscordMessage: handler => { onDiscordMessage = handler; },
    discordSend: async () => {},
    discordSendMedia: async () => {},
    isConnected: () => true,
    onCompanionMessage: () => {},
    companionSend: async channelId => ({
      channelId,
      messageId: 'unused-companion-reply',
      deliveredTo: [],
      skippedOffline: [],
    }),
    companionSendInitiation: async input => ({
      channelId: input.channelId,
      messageId: 'unused-companion-initiation',
      deliveredTo: [],
      skippedOffline: [],
      permitOutcome: 'consumed',
    }),
    companionConsumeInitiationPermit: async () => ({ outcome: 'consumed' }),
    companionReportFailure: async () => undefined,
    onCompanionDeliveryFailure: () => {},
  };
  const agentLoop: GatewayMessageAgentLoop = {
    handleMessage: async () => { throw new Error('reply path is not used'); },
    observeMessage: async () => { throw new Error('observation path is not used'); },
    waitForIdle: async () => {},
    findRecordedIcpInitiation: async () => null,
    findIcpDeliveryObservation: async () => null,
    findRecordedCompanionSourceMessage: async () => null,
    findRecordedReply: () => null,
    recordIcpDeliveryObservation: async () => {},
    ...turn,
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  registerGatewayMessageHandlers({
    eventBus: new EventBus(),
    gateway,
    agentLoop,
    shardManager: { delegateSatelliteSession: async () => { throw new Error('unused'); } },
    safeguardAuditTrail: { append: vi.fn() },
    satelliteRouting: createNoopSatelliteRoutingPort(),
    config: { companionId: '11111111-1111-4111-8111-111111111111' } as SubstrateConfig,
    log,
    trackSessionActivity: vi.fn(),
    protectedMessageQueue: runtime,
  });
  if (!onDiscordMessage) throw new Error('Expected a Discord message handler');
  return { onDiscordMessage, log };
}

describe('CompanionAvailabilityRuntime', () => {
  it('keeps nested protected activity unavailable until the final lease exits', async () => {
    const store = new MemoryAvailabilityStore();
    const projected: string[] = [];
    const runtime = new CompanionAvailabilityRuntime({
      store,
      project: async snapshot => { projected.push(snapshot.state); return 'applied'; },
      now: vi.fn()
        .mockReturnValueOnce(10)
        .mockReturnValueOnce(20)
        .mockReturnValueOnce(30),
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });

    await runtime.initialize();
    const outer = await runtime.begin('do_not_disturb');
    const inner = await runtime.begin('do_not_disturb');
    await inner.release();
    expect(runtime.snapshot().state).toBe('do_not_disturb');
    await outer.release();

    expect(runtime.snapshot().state).toBe('available');
    expect(projected).toEqual(['available', 'do_not_disturb', 'available']);
  });

  it('keeps DND above overlapping idle work and restores idle when DND ends', async () => {
    const runtime = new CompanionAvailabilityRuntime({
      store: new MemoryAvailabilityStore(),
      project: async () => 'applied',
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    await runtime.initialize();
    const idle = await runtime.begin('idle');
    const protectedLease = await runtime.begin('do_not_disturb');
    expect(runtime.snapshot().state).toBe('do_not_disturb');
    await protectedLease.release();
    expect(runtime.snapshot().state).toBe('idle');
    await idle.release();
    expect(runtime.snapshot().state).toBe('available');
  });

  it('returns to available after failure and cancellation paths', async () => {
    const runtime = new CompanionAvailabilityRuntime({
      store: new MemoryAvailabilityStore(),
      project: async () => 'applied',
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    await runtime.initialize();

    await expect(runtime.run('do_not_disturb', async () => {
      throw new Error('failed protected task');
    })).rejects.toThrow('failed protected task');
    expect(runtime.snapshot().state).toBe('available');

    const lease = await runtime.begin('do_not_disturb');
    await lease.release();
    await lease.release();
    expect(runtime.snapshot().state).toBe('available');
  });

  it('lets messages through when protected time ends, even if that cannot be stored', async () => {
    const store = new MemoryAvailabilityStore();
    const runtime = new CompanionAvailabilityRuntime({
      store,
      project: async () => 'applied',
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    const delivered: string[] = [];
    runtime.setDeliverer(async queued => { delivered.push(queued.message.id); });
    await runtime.initialize();
    const lease = await runtime.begin('do_not_disturb');
    await runtime.enqueueIfUnavailable(message('during the review'));
    vi.spyOn(store, 'writeState').mockRejectedValueOnce(new Error('connection lost'));

    await expect(lease.release()).rejects.toThrow('connection lost');
    await runtime.waitForDrain();

    expect(runtime.snapshot().state).toBe('available');
    expect(delivered).toEqual(['during the review']);
    // The next change stores what is true then.
    await runtime.run('idle', () => { expect(store.state.state).toBe('idle'); });
    expect(store.state).toMatchObject(runtime.snapshot());
  });

  it('protects time again after the answer to a stored beginning was lost', async () => {
    const store = new MemoryAvailabilityStore();
    const runtime = new CompanionAvailabilityRuntime({
      store,
      project: async () => 'applied',
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    await runtime.initialize();
    const writeState = store.writeState.bind(store);
    vi.spyOn(store, 'writeState').mockImplementationOnce(async state => {
      await writeState(state);
      throw new Error('connection lost');
    });

    await expect(runtime.begin('do_not_disturb')).rejects.toThrow('connection lost');
    expect(runtime.snapshot().state).toBe('available');

    await runtime.run('do_not_disturb', () => { expect(runtime.snapshot().state).toBe('do_not_disturb'); });
    expect(store.state.state).toBe('available');
  });

  it('durably queues in FIFO order and acknowledges only after delivery succeeds', async () => {
    const store = new MemoryAvailabilityStore();
    const runtime = new CompanionAvailabilityRuntime({
      store,
      project: async () => 'applied',
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    const delivered: string[] = [];
    runtime.setDeliverer(async queued => {
      delivered.push(queued.message.id);
      if (queued.message.id === 'two') throw new Error('transport down');
    });
    await runtime.initialize();
    const lease = await runtime.begin('do_not_disturb');

    await expect(runtime.enqueueIfUnavailable(message('one'))).resolves.toBe(true);
    await expect(runtime.enqueueIfUnavailable(message('two'))).resolves.toBe(true);
    await expect(runtime.enqueueIfUnavailable(message('three'))).resolves.toBe(true);
    expect(delivered).toEqual([]);

    await lease.release();
    await runtime.waitForDrain();

    expect(delivered).toEqual(['one', 'two']);
    expect(store.queued.map(entry => entry.message.id)).toEqual(['two', 'three']);
  });

  it('retries a retained row after a transient delivery failure', async () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryAvailabilityStore();
      const runtime = new CompanionAvailabilityRuntime({
        store,
        project: async () => 'applied',
        queueReadBatchSize: 20,
        drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
        interrupted: NO_INTERRUPTED_MESSAGES,
      });
      const delivered: string[] = [];
      let failOnce = true;
      runtime.setDeliverer(async queued => {
        if (failOnce) {
          failOnce = false;
          throw new Error('transient transport failure');
        }
        delivered.push(queued.message.id);
      });
      await runtime.initialize();
      const lease = await runtime.begin('do_not_disturb');
      await runtime.enqueueIfUnavailable(message('older'));
      await lease.release();
      await runtime.waitForDrain();

      expect(store.queued.map(entry => entry.message.id)).toEqual(['older']);

      await vi.advanceTimersByTimeAsync(TEST_DRAIN_RETRY_DELAY_MS);
      await runtime.waitForDrain();

      expect(delivered).toEqual(['older']);
      expect(store.queued).toEqual([]);
      await runtime.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['enqueued', 'duplicate'] as const)(
    'drains a newer row after %s admission while the successful older drain finishes',
    async (outcome) => {
      const store = new MemoryAvailabilityStore();
      await store.enqueue(message('older'), 1);
      const admissionReachedEnqueue = deferred();
      const allowAdmissionCommit = deferred();
      const originalEnqueue = store.enqueue.bind(store);
      store.enqueue = vi.fn(async (queuedMessage, enqueuedAtMs) => {
        admissionReachedEnqueue.resolve();
        await allowAdmissionCommit.promise;
        const inserted = await originalEnqueue(queuedMessage, enqueuedAtMs);
        return outcome === 'duplicate' ? 'duplicate' : inserted;
      });
      const olderDeliveryStarted = deferred();
      const allowOlderDelivery = deferred();
      const drainObservedEmpty = deferred();
      const originalListPending = store.listPending.bind(store);
      let listCalls = 0;
      store.listPending = vi.fn(async (limit, heldChannelIds) => {
        const pending = await originalListPending(limit, heldChannelIds);
        listCalls += 1;
        if (listCalls === 2 && pending.length === 0) drainObservedEmpty.resolve();
        return pending;
      });
      const delivered: string[] = [];
      const runtime = new CompanionAvailabilityRuntime({
        store,
        project: async () => 'applied',
        queueReadBatchSize: 20,
        drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
        interrupted: NO_INTERRUPTED_MESSAGES,
      });
      runtime.setDeliverer(async queued => {
        delivered.push(queued.message.id);
        if (queued.message.id === 'older') {
          olderDeliveryStarted.resolve();
          await allowOlderDelivery.promise;
        }
      });

      await runtime.initialize();
      await olderDeliveryStarted.promise;
      const admission = runtime.enqueueIfUnavailable(message('newer'));
      await admissionReachedEnqueue.promise;

      allowOlderDelivery.resolve();
      await drainObservedEmpty.promise;
      allowAdmissionCommit.resolve();
      await expect(admission).resolves.toBe(true);
      await runtime.waitForDrain();

      expect(delivered).toEqual(['older', 'newer']);
      expect(store.queued).toEqual([]);
      await runtime.stop();
    },
  );

  it('retries a failed protected observation while live observation failures remain non-blocking', async () => {
    vi.useFakeTimers();
    let runtime: CompanionAvailabilityRuntime | undefined;
    try {
      const store = new MemoryAvailabilityStore();
      runtime = new CompanionAvailabilityRuntime({
        store,
        project: async () => 'applied',
        queueReadBatchSize: 20,
        drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
        interrupted: NO_INTERRUPTED_MESSAGES,
      });
      await runtime.initialize();
      const observeMessage = vi.fn()
        .mockRejectedValueOnce(new Error('live observation failure'))
        .mockRejectedValueOnce(new Error('protected observation failure'))
        .mockResolvedValueOnce(undefined);
      const { onDiscordMessage, log } = connectDiscord(runtime, { observeMessage });
      const liveMessage = {
        ...message('live-observation'),
        routing: { source: 'discord' as const, responseMode: 'observe' as const },
      };

      await expect(onDiscordMessage(liveMessage)).resolves.toBeUndefined();
      expect(store.queued).toEqual([]);
      expect(log.error).toHaveBeenCalledWith('Error handling message', {
        channelId: 'discord-room',
        messageId: 'live-observation',
        error: 'live observation failure',
      });

      const lease = await runtime.begin('do_not_disturb');
      const protectedMessage = {
        ...message('protected-observation'),
        routing: { source: 'discord' as const, responseMode: 'observe' as const },
      };
      await onDiscordMessage(protectedMessage);
      await lease.release();
      await runtime.waitForDrain();

      expect(observeMessage).toHaveBeenCalledTimes(2);
      expect(store.queued.map(entry => entry.message.id)).toEqual(['protected-observation']);
      expect(log.error).toHaveBeenCalledWith('Error handling message', {
        channelId: 'discord-room',
        messageId: 'protected-observation',
        error: 'protected observation failure',
      });

      await vi.advanceTimersByTimeAsync(TEST_DRAIN_RETRY_DELAY_MS);
      await runtime.waitForDrain();

      expect(observeMessage).toHaveBeenCalledTimes(3);
      expect(store.queued).toEqual([]);
    } finally {
      await runtime?.stop();
      vi.useRealTimers();
    }
  });

  it('resets stale protected state on restart and drains durable messages', async () => {
    const store = new MemoryAvailabilityStore();
    store.state = { state: 'do_not_disturb', sinceMs: 5, revision: 4 };
    await store.enqueue(message('before-restart'), 6);
    const delivered: string[] = [];
    const runtime = new CompanionAvailabilityRuntime({
      store,
      project: async () => 'applied',
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
      now: () => 10,
    });
    runtime.setDeliverer(async queued => { delivered.push(queued.message.id); });

    await runtime.initialize();
    await runtime.waitForDrain();

    expect(store.state).toEqual({ state: 'available', sinceMs: 10, revision: 5 });
    expect(delivered).toEqual(['before-restart']);
    expect(store.queued).toEqual([]);
  });

  it('adds one bounded factual return context without exposing the private activity', async () => {
    const store = new MemoryAvailabilityStore();
    const delivered: SubstrateMessage[] = [];
    const runtime = new CompanionAvailabilityRuntime({
      store,
      project: async () => 'applied',
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
      returnContextMaxChars: 12,
      now: vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(2).mockReturnValueOnce(3),
    });
    runtime.setDeliverer(async queued => { delivered.push(queued.message); });
    await runtime.initialize();
    const lease = await runtime.begin('do_not_disturb');
    await runtime.enqueueIfUnavailable({ ...message('one'), content: 'first long message' });
    await runtime.enqueueIfUnavailable({ ...message('two'), content: 'second long message' });
    await lease.release();
    await runtime.waitForDrain();

    const context = delivered[0].routing?.protectedTimeReturn;
    expect(context).toMatchObject({ schemaVersion: 1, queuedCount: 2 });
    expect(context?.messages.map(entry => entry.excerpt).join('').length).toBeLessThanOrEqual(12);
    expect(delivered[1].routing?.protectedTimeReturn).toBeUndefined();
    expect(JSON.stringify(context)).not.toContain('do_not_disturb');
  });

  it('does not claim unavailable projection support when an adapter lacks it', async () => {
    const store = new MemoryAvailabilityStore();
    const degraded: CompanionAvailabilitySnapshot[] = [];
    const runtime = new CompanionAvailabilityRuntime({
      store,
      project: async () => 'unsupported',
      onProjectionDegraded: snapshot => { degraded.push(snapshot); },
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    await runtime.initialize();
    const lease = await runtime.begin('idle');

    expect(degraded.at(-1)?.state).toBe('idle');
    expect(runtime.snapshot().state).toBe('idle');
    await lease.release();
  });

  it('keeps durable protection authoritative when channel projection fails', async () => {
    const projectionErrors: unknown[] = [];
    const runtime = new CompanionAvailabilityRuntime({
      store: new MemoryAvailabilityStore(),
      project: async snapshot => {
        if (snapshot.state === 'do_not_disturb') throw new Error('gateway disconnected');
        return 'applied';
      },
      onProjectionError: error => { projectionErrors.push(error); },
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    await runtime.initialize();

    const lease = await runtime.begin('do_not_disturb');
    expect(runtime.snapshot().state).toBe('do_not_disturb');
    expect(projectionErrors).toHaveLength(1);
    await lease.release();
    expect(runtime.snapshot().state).toBe('available');
  });

  it('projects overlapping long main-thread tools as one idle availability window', async () => {
    const runtime = new CompanionAvailabilityRuntime({
      store: new MemoryAvailabilityStore(),
      project: async () => 'applied',
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    await runtime.initialize();
    const eventBus = new EventBus();
    const detach = attachToolAvailability({
      eventBus,
      runtime,
      isLongRunningTool: name => name === 'analysis_workbench',
    });

    await eventBus.emit('agent.tool.start', {
      channelId: 'room', toolCallId: 'one', toolName: 'analysis_workbench',
    });
    await eventBus.emit('agent.tool.start', {
      channelId: 'room', toolCallId: 'two', toolName: 'analysis_workbench',
    });
    await eventBus.emit('agent.tool.end', {
      channelId: 'room', toolCallId: 'one', toolName: 'analysis_workbench', outcome: 'success', isError: false,
    });
    expect(runtime.snapshot().state).toBe('idle');
    await eventBus.emit('agent.tool.end', {
      channelId: 'room', toolCallId: 'two', toolName: 'analysis_workbench', outcome: 'success', isError: false,
    });
    expect(runtime.snapshot().state).toBe('available');
    await detach();
  });

  it.each([
    { outcome: 'granted late', begin: 'granted' as const, errors: [] },
    { outcome: 'not granted at all', begin: 'refused' as const, errors: ['connection lost'] },
  ])('does not stay idle after a tool call that ended before its lease was $outcome', async ({ begin, errors }) => {
    const store = new MemoryAvailabilityStore();
    const runtime = new CompanionAvailabilityRuntime({
      store,
      project: async () => 'applied',
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    await runtime.initialize();
    const eventBus = new EventBus();
    const reported: string[] = [];
    const detach = attachToolAvailability({
      eventBus,
      runtime,
      isLongRunningTool: name => name === 'analysis_workbench',
      onError: error => { reported.push((error as Error).message); },
    });
    const storing = deferred();
    const writeState = store.writeState.bind(store);
    vi.spyOn(store, 'writeState').mockImplementationOnce(async state => {
      await storing.promise;
      if (begin === 'refused') throw new Error('connection lost');
      await writeState(state);
    });

    // The tool refuses its arguments at once, while the beginning is still being stored.
    const call = { channelId: 'room', toolCallId: 'one', toolName: 'analysis_workbench' };
    const started = eventBus.emit('agent.tool.start', call);
    const ended = eventBus.emit('agent.tool.end', { ...call, outcome: 'error', isError: true });
    storing.resolve();
    await Promise.all([started, ended]);

    expect(runtime.snapshot().state).toBe('available');
    expect(reported).toEqual(errors);
    await detach();
  });

  it('wraps scheduler-marked tasks for their complete handler lifetime', async () => {
    const order: string[] = [];
    const scheduler = new Scheduler(new EventBus(), {
      tickIntervalMs: 100,
      heartbeatIntervalMs: 500,
    }, {
      runProtectedTask: async (state, handler) => {
        order.push(`begin:${state}`);
        try { await handler(); } finally { order.push(`end:${state}`); }
      },
    });
    scheduler.register({
      id: 'protected',
      name: 'Protected',
      type: 'every',
      intervalMs: 1_000,
      availability: 'do_not_disturb',
      handler: () => { order.push('handler'); },
      state: 'idle',
    });

    await scheduler.tick();
    expect(order).toEqual(['begin:do_not_disturb', 'handler', 'end:do_not_disturb']);
  });

  it('keeps messages waiting during a reflection and answers them in order afterwards', async () => {
    const store = new MemoryAvailabilityStore();
    const statuses: string[] = [];
    const availability = new CompanionAvailabilityRuntime({
      store,
      project: async ({ state }) => {
        statuses.push(state);
        return 'applied';
      },
      queueReadBatchSize: 20,
      drainRetryDelayMs: TEST_DRAIN_RETRY_DELAY_MS,
      interrupted: NO_INTERRUPTED_MESSAGES,
    });
    await availability.initialize();
    const answered: string[] = [];
    const { onDiscordMessage } = connectDiscord(availability, {
      handleMessage: async ({ id, channelId }) => {
        answered.push(id);
        return {
          channelId,
          content: `answer to ${id}`,
          metadata: { model: 'test', inputTokens: 0, outputTokens: 0, durationMs: 1 },
        };
      },
    });
    const scheduler = new Scheduler(new EventBus(), {
      tickIntervalMs: 100,
      heartbeatIntervalMs: 500,
    }, {
      runProtectedTask: (state, handler) => availability.run(state, handler),
    });
    const reflectionStarted = deferred();
    const reflectionFinished = deferred();
    scheduler.register({
      id: 'reflection',
      name: 'Reflection',
      type: 'every',
      intervalMs: 1_000,
      availability: 'do_not_disturb',
      handler: async () => {
        reflectionStarted.resolve();
        await reflectionFinished.promise;
      },
      state: 'idle',
    });

    const reflection = scheduler.tick();
    await reflectionStarted.promise;
    await onDiscordMessage(message('first'));
    await onDiscordMessage(message('second'));
    expect(answered).toEqual([]);
    expect(store.queued.map(entry => entry.message.id)).toEqual(['first', 'second']);

    reflectionFinished.resolve();
    await reflection;
    await availability.waitForDrain();
    expect(answered).toEqual(['first', 'second']);
    expect(store.queued).toEqual([]);
    expect(statuses).toEqual(['available', 'do_not_disturb', 'available']);
    await availability.stop();
  });

  it('defines a singleton coarse state and ordered idempotent Postgres queue', () => {
    const sql = POSTGRES_COMPANION_AVAILABILITY_MIGRATIONS.join('\n');
    expect(sql).toContain('companion_availability_state');
    expect(sql).toContain("CHECK (state IN ('available', 'idle', 'do_not_disturb'))");
    expect(sql).toContain('companion_protected_message_queue');
    expect(sql).toContain('BIGSERIAL PRIMARY KEY');
    expect(sql).toContain('UNIQUE (channel_id, message_id)');
  });
});
