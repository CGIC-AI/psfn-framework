import { describe, expect, it, vi } from 'vitest';
import { ChannelSendRefusedError } from '../../shared/channel-send-refused.js';
import { EventBus } from '../../shared/event-bus.js';
import { Scheduler } from './scheduler.js';
import {
  rehydrateScheduledPromptTasks,
} from './scheduled-prompts.js';
import type {
  ScheduledPromptRecord,
  ScheduledPromptStorePort,
} from './scheduled-prompt-store-port.js';

function createRecord(overrides: Partial<ScheduledPromptRecord> = {}): ScheduledPromptRecord {
  return {
    id: 'planned:stored-1',
    name: 'Stored Prompt',
    prompt: 'Please remember to review the durable scheduled prompt.',
    runAt: '2099-03-08T07:00:00.000Z',
    createdAt: '2099-03-07T12:00:00.000Z',
    source: 'schedule_tool',
    channelId: 'internal:planned:stored-1',
    channelType: 'terminal',
    authorId: 'scheduler',
    authorName: 'Stored Prompt',
    status: 'pending',
    deliveryChannelId: 'discord:heartbeat',
    ...overrides,
  };
}

function createStore(records: ScheduledPromptRecord[]): ScheduledPromptStorePort {
  return {
    create: vi.fn(),
    listPending: vi.fn(async () => records.filter(record => record.status === 'pending')),
    markCompleted: vi.fn(async (id: string, options = {}) => {
      const record = records.find(candidate => candidate.id === id && candidate.status === 'pending');
      if (!record) return null;
      record.status = 'completed';
      record.completedAt = options.completedAt ?? new Date().toISOString();
      return record;
    }),
    markFailed: vi.fn(async (id: string, { failedAt, failureReason }) => {
      const record = records.find(candidate => candidate.id === id && candidate.status === 'pending');
      if (!record) return null;
      Object.assign(record, { status: 'failed', completedAt: failedAt, failureReason });
      return record;
    }),
  };
}

function createRuntime(records: ScheduledPromptRecord[]) {
  const scheduler = new Scheduler(new EventBus(), {
    tickIntervalMs: 100,
    heartbeatIntervalMs: 500,
  });
  const store = createStore(records);
  const agentLoop = {
    handleMessage: vi.fn(async () => ({ content: 'scheduled response' })),
    recordUndeliveredReply: vi.fn(),
  };
  const sender = {
    send: vi.fn(async () => undefined),
  };
  return { scheduler, store, agentLoop, sender };
}

describe('scheduled prompt rehydration', () => {
  it('rehydrates pending prompt records into one-shot scheduler tasks', async () => {
    const record = createRecord();
    const { scheduler, store, agentLoop, sender } = createRuntime([record]);

    const count = await rehydrateScheduledPromptTasks({
      scheduler,
      agentLoop,
      sender,
      scheduledPromptStore: store,
      isApprovedPrimaryChannel: () => false,
    });

    expect(count).toBe(1);
    expect(store.listPending).toHaveBeenCalledWith({ limit: 500 });
    expect(scheduler.getTask(record.id)).toMatchObject({
      id: record.id,
      name: record.name,
      type: 'one-shot',
      runAt: Date.parse(record.runAt),
      state: 'idle',
    });
  });

  it('fires past-due records on the first tick with a restart staleness note', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(Date.parse('2026-03-09T12:00:00.000Z'));
      const record = createRecord({
        id: 'planned:past-due',
        runAt: '2026-03-08T07:00:00.000Z',
      });
      const { scheduler, store, agentLoop, sender } = createRuntime([record]);

      await rehydrateScheduledPromptTasks({
        scheduler,
        agentLoop,
        sender,
        scheduledPromptStore: store,
        isApprovedPrimaryChannel: () => false,
      });
      await scheduler.tick();

      expect(agentLoop.handleMessage).toHaveBeenCalledOnce();
      expect(agentLoop.handleMessage.mock.calls[0]?.[0].content).toContain(
        'scheduled for 2026-03-08T07:00:00.000Z and delivered late after a restart',
      );
      expect(sender.send).toHaveBeenCalledWith('discord:heartbeat', 'scheduled response');
      expect(store.markCompleted).toHaveBeenCalledWith('planned:past-due', {
        completedAt: '2026-03-09T12:00:00.000Z',
      });
      expect(record.status).toBe('completed');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not double-fire completed prompt records after restart', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(Date.parse('2026-03-09T12:00:00.000Z'));
      const record = createRecord({
        id: 'planned:single-fire',
        runAt: '2026-03-08T07:00:00.000Z',
      });
      const firstRuntime = createRuntime([record]);
      await rehydrateScheduledPromptTasks({
        scheduler: firstRuntime.scheduler,
        agentLoop: firstRuntime.agentLoop,
        sender: firstRuntime.sender,
        scheduledPromptStore: firstRuntime.store,
        isApprovedPrimaryChannel: () => false,
      });
      await firstRuntime.scheduler.tick();
      expect(firstRuntime.agentLoop.handleMessage).toHaveBeenCalledOnce();

      const restarted = createRuntime([record]);
      await rehydrateScheduledPromptTasks({
        scheduler: restarted.scheduler,
        agentLoop: restarted.agentLoop,
        sender: restarted.sender,
        scheduledPromptStore: restarted.store,
        isApprovedPrimaryChannel: () => false,
      });
      await restarted.scheduler.tick();

      expect(restarted.agentLoop.handleMessage).not.toHaveBeenCalled();
      expect(restarted.scheduler.getTask(record.id)).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('sends nothing for a prompt stored without a destination, whatever is approved now', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(Date.parse('2026-03-09T12:00:00.000Z'));
      const record = createRecord({ runAt: '2026-03-08T07:00:00.000Z' });
      delete record.deliveryChannelId;
      const { scheduler, store, agentLoop, sender } = createRuntime([record]);

      await rehydrateScheduledPromptTasks({
        scheduler,
        agentLoop,
        sender,
        scheduledPromptStore: store,
        isApprovedPrimaryChannel: channelId => channelId === 'discord:heartbeat',
      });
      await scheduler.tick();

      expect(agentLoop.handleMessage).toHaveBeenCalledOnce();
      expect(sender.send).not.toHaveBeenCalled();
      expect(record.status).toBe('completed');
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('a scheduled prompt that comes due while she answers somebody else', () => {
  const REFUSED = 'Agent is already processing.';
  const GAVE_WAY = 'Agent is already processing another prompt. Background run preempted by a foreground turn.';

  it.each([
    ['is tried until it has its turn, whoever comes first', [REFUSED, REFUSED, REFUSED], undefined, 4, 'completed'],
    ['is tried again when it gave way to somebody', [REFUSED, GAVE_WAY, REFUSED], undefined, 4, 'completed'],
    ['is not begun a third time, because its tools may have acted', [GAVE_WAY, REFUSED, GAVE_WAY], undefined, 3, 'pending'],
    ['is not asked again when only its reply could not be sent', [], 'channel_busy', 1, 'pending'],
  ])('%s', async (_, refusals, unsent, turns, status) => {
    const records = [createRecord({ runAt: '2020-01-01T00:00:00.000Z' })];
    const { scheduler, store, agentLoop, sender } = createRuntime(records);
    for (const refusal of refusals) agentLoop.handleMessage.mockRejectedValueOnce(new Error(refusal));
    if (unsent) sender.send.mockRejectedValueOnce(new Error(unsent));
    const waitForIdle = vi.fn(async () => undefined);
    await rehydrateScheduledPromptTasks({
      scheduler,
      agentLoop: { ...agentLoop, waitForIdle },
      sender,
      scheduledPromptStore: store,
      isApprovedPrimaryChannel: async () => false,
    });

    await scheduler.tick();

    expect(agentLoop.handleMessage).toHaveBeenCalledTimes(turns);
    expect(waitForIdle).toHaveBeenCalledTimes(status === 'completed' ? refusals.length : turns - 1);
    expect(sender.send.mock.calls).toEqual(status === 'completed' || unsent ? [['discord:heartbeat', 'scheduled response']] : []);
    expect(records[0]?.status).toBe(status);
  });
});

describe('a scheduled prompt whose reply the channel refuses', () => {
  it('stays pending when the channel cannot be reached yet, and she knows that nobody got it', async () => {
    const record = createRecord({ runAt: '2020-01-01T00:00:00.000Z' });
    const runtime = createRuntime([record]);
    runtime.sender.send.mockRejectedValue(new ChannelSendRefusedError('not logged in'));
    await rehydrateScheduledPromptTasks({
      ...runtime,
      scheduledPromptStore: runtime.store,
      isApprovedPrimaryChannel: () => false,
    });

    await runtime.scheduler.tick();

    expect(record.status).toBe('pending');
    expect(runtime.agentLoop.recordUndeliveredReply)
      .toHaveBeenCalledExactlyOnceWith(record.channelId, 'not logged in');
  });

  it('is recorded as failed with the reason, noted to her, and not asked again after a restart', async () => {
    const record = createRecord({ runAt: '2020-01-01T00:00:00.000Z' });
    const reason = 'The Discord channel does not exist or is not visible to the bot';
    const run = async () => {
      const runtime = createRuntime([record]);
      runtime.sender.send.mockRejectedValue(new ChannelSendRefusedError(reason, { permanent: true }));
      await rehydrateScheduledPromptTasks({
        ...runtime,
        scheduledPromptStore: runtime.store,
        isApprovedPrimaryChannel: () => false,
        now: () => Date.parse('2026-03-09T12:00:00.000Z'),
      });
      await runtime.scheduler.tick();
      return runtime;
    };

    const { agentLoop, store } = await run();

    expect(record).toMatchObject({
      status: 'failed',
      completedAt: '2026-03-09T12:00:00.000Z',
      failureReason: reason,
    });
    expect(store.markCompleted).not.toHaveBeenCalled();
    expect(agentLoop.recordUndeliveredReply).toHaveBeenCalledExactlyOnceWith(record.channelId, reason);

    const restarted = await run();
    expect(restarted.agentLoop.handleMessage).not.toHaveBeenCalled();
  });
});
