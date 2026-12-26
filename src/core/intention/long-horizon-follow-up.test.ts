import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelType } from '../../shared/contracts/runtime.js';
import { EventBus } from '../../shared/event-bus.js';
import { wireReflectionRuntime } from '../scheduler/reflection-runtime.js';
import { Scheduler } from '../scheduler/scheduler.js';
import type {
  ScheduledPromptRecord,
  ScheduledPromptStorePort,
} from '../scheduler/scheduled-prompt-store-port.js';
import { createLongHorizonFollowUpRouter } from './long-horizon-follow-up.js';
import { createApprovedPrimaryChannelPolicy } from './proactive-outbound.js';

function makeInput() {
  return {
    content: 'Revisit the long-range commitment.',
    reason: 'The near-term attention queue is not a calendar.',
    dueAt: '2026-09-19T12:00:00.000Z',
    channelId: 'api:test',
    channelType: 'api' as const,
    authorId: 'system:intention' as const,
    authorName: 'Whisper' as const,
    contactId: 'contact-a',
    sourceMessageId: 'msg-long-horizon',
    contextSummary: 'Long-range commitment context.',
  };
}

function makeHarness(existing?: ScheduledPromptRecord) {
  const eventBus = new EventBus();
  const scheduler = new Scheduler(eventBus, {
    tickIntervalMs: 10,
    heartbeatIntervalMs: 1_000,
  });
  let record = existing;
  const create = vi.fn(async (input): Promise<ScheduledPromptRecord> => {
    if (record) throw new Error('duplicate key value violates unique constraint');
    record = {
      ...input,
      createdAt: input.createdAt ?? '2026-08-20T12:00:00.000Z',
      status: 'pending',
    };
    return record;
  });
  const store: ScheduledPromptStorePort = {
    create,
    getById: vi.fn(async id => record?.id === id ? record : null),
    listPending: vi.fn(async () => record ? [record] : []),
    markCompleted: vi.fn(async () => null),
    markFailed: vi.fn(async () => null),
  };
  const router = createLongHorizonFollowUpRouter({
    store,
    scheduler,
    agentLoop: {
      handleMessage: vi.fn(async () => ({ content: 'done' })),
      recordUndeliveredReply: vi.fn(),
    },
    sender: { send: vi.fn(async () => undefined) },
    now: () => Date.parse('2026-08-20T12:00:00.000Z'),
  });
  return { router, scheduler, store, create, get record() { return record; } };
}

describe('long-horizon intention routing', () => {
  it('persists and registers a scheduled prompt instead of a pending follow-up', async () => {
    const harness = makeHarness();
    const id = await harness.router(makeInput());

    expect(harness.record).toMatchObject({
      id,
      source: 'intention_appraisal',
      prompt: 'Revisit the long-range commitment.',
      runAt: '2026-09-19T12:00:00.000Z',
      channelId: 'api:test',
      authorId: 'system:intention',
      status: 'pending',
    });
    expect(harness.scheduler.getTask(id)).toMatchObject({
      id,
      type: 'one-shot',
      runAt: Date.parse('2026-09-19T12:00:00.000Z'),
    });
  });

  it('replays the exact durable schedule idempotently', async () => {
    const harness = makeHarness();
    const first = await harness.router(makeInput());
    const second = await harness.router(makeInput());

    expect(second).toBe(first);
    expect(harness.create).toHaveBeenCalledTimes(2);
    expect(harness.scheduler.getTask(first)).toBeDefined();
  });

  it('rejects a conflicting durable row instead of treating it as the same commitment', async () => {
    const initial = makeHarness();
    const id = await initial.router(makeInput());
    const conflicting: ScheduledPromptRecord = {
      ...initial.record!,
      id,
      prompt: 'Different work.',
    };
    const replay = makeHarness(conflicting);

    await expect(replay.router(makeInput())).rejects.toThrow('conflicts with the durable scheduled prompt');
  });
});

describe('where the reply to a long-horizon follow-up goes', () => {
  const HEARTBEAT_DM = 'discord:heartbeat';
  const FORMED_AT = Date.parse('2026-08-20T12:00:00.000Z');
  const DUE_AT = FORMED_AT + 60_000;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'follow-up-destination-'));
    vi.useFakeTimers({ now: FORMED_AT });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function makeStore(): ScheduledPromptStorePort {
    const records = new Map<string, ScheduledPromptRecord>();
    return {
      create: async (input) => {
        const record: ScheduledPromptRecord = {
          ...input,
          createdAt: input.createdAt ?? new Date().toISOString(),
          status: 'pending',
        };
        records.set(record.id, record);
        return record;
      },
      getById: async id => records.get(id) ?? null,
      listPending: async () => [...records.values()].filter(record => record.status === 'pending'),
      markCompleted: async (id) => {
        const record = records.get(id);
        if (!record) return null;
        record.status = 'completed';
        return record;
      },
    };
  }

  function makeRuntime() {
    return {
      scheduler: new Scheduler(new EventBus(), { tickIntervalMs: 10, heartbeatIntervalMs: 3_600_000 }),
      agentLoop: { handleMessage: vi.fn(async () => ({ content: 'the reply' })) },
      sender: { send: vi.fn(async () => undefined) },
    };
  }

  /** Forms one follow-up in a conversation and lets it fall due, with or without a restart in between. */
  async function fireFollowUp(input: {
    channelId: string;
    channelType: ChannelType;
    restart: boolean;
  }) {
    const store = makeStore();
    const formed = makeRuntime();
    const route = createLongHorizonFollowUpRouter({
      store,
      ...formed,
      isApprovedPrimaryChannel: createApprovedPrimaryChannelPolicy(HEARTBEAT_DM),
    });
    const id = await route({
      ...makeInput(),
      channelId: input.channelId,
      channelType: input.channelType,
      dueAt: new Date(DUE_AT).toISOString(),
    });

    let runtime = formed;
    if (input.restart) {
      runtime = makeRuntime();
      await wireReflectionRuntime(
        { registerTool: vi.fn() },
        runtime.scheduler,
        runtime.agentLoop,
        runtime.sender,
        dataDir,
        HEARTBEAT_DM,
        { scheduledPromptStore: store },
      );
    }
    vi.setSystemTime(DUE_AT + 1_000);
    await runtime.scheduler.tick();

    expect(runtime.agentLoop.handleMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channelId: input.channelId, channelType: input.channelType }),
    );
    expect(await store.getById(id)).toMatchObject({ status: 'completed' });
    return runtime.sender.send;
  }

  const conversations: Array<{ channelId: string; channelType: ChannelType }> = [
    { channelId: 'api:visitor', channelType: 'api' },
    { channelId: 'discord:room', channelType: 'discord' },
    { channelId: 'telegram:42', channelType: 'telegram' },
    { channelId: 'external:bridge-room', channelType: 'external' },
  ];
  for (const restart of [false, true]) {
    const when = restart ? 'after a restart' : 'without a restart';

    it.each(conversations)(
      `is recorded in $channelId and sent nowhere ${when}`,
      async (conversation) => {
        const send = await fireFollowUp({ ...conversation, restart });
        expect(send).not.toHaveBeenCalled();
      },
    );

    it(`is sent to the heartbeat DM it was formed in ${when}`, async () => {
      const send = await fireFollowUp({ channelId: HEARTBEAT_DM, channelType: 'discord', restart });
      expect(send).toHaveBeenCalledExactlyOnceWith(HEARTBEAT_DM, 'the reply');
    });
  }
});
