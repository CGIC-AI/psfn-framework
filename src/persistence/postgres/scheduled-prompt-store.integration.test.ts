import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { readCalendarContext } from '../../core/scheduler/calendar-context.js';
import { runCalendarAction } from '../../core/scheduler/calendar-actions.js';
import { rehydrateScheduledPromptTasks } from '../../core/scheduler/scheduled-prompts.js';
import { Scheduler } from '../../core/scheduler/scheduler.js';
import { ChannelSendRefusedError } from '../../shared/channel-send-refused.js';
import { EventBus } from '../../shared/event-bus.js';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { createPostgresPool } from '../postgres.js';
import { POSTGRES_SCHEDULED_PROMPT_MIGRATIONS } from './migrations.js';
import { PostgresScheduledPromptStore } from './scheduled-prompt-store.js';

const TIMEOUT_MS = 120_000;
let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
}, TIMEOUT_MS);

afterAll(async () => {
  await harness?.stop();
  harness = null;
}, TIMEOUT_MS);

describe('PostgresScheduledPromptStore', () => {
  it('keeps calendar dates through restart with scoped reads, bounded context and revision checks', async () => {
    if (!harness) throw new Error('Postgres integration harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const viewer = { channelId: 'api:test', contactId: 'alex', channels: ['api:test'], turnId: 'turn-a' };
    const first = await PostgresScheduledPromptStore.connect(databaseUrl);
    const trip = await first.calendar.create(viewer, {
      owner: 'shared', status: 'ongoing', title: 'City break', tags: ['trip'],
      starts: '2026-07-01', ends: '2026-07-12',
    });
    const ride = {
      owner: 'shared' as const, status: 'completed' as const, title: 'Rode the ferry', tags: ['experience'],
      starts: '2026-07-02', ends: '2026-07-02', parent_id: trip.event_id,
    };
    const earlier = await first.calendar.create(viewer, ride);
    expect(await first.calendar.create(viewer, ride)).toEqual(earlier);
    const calendar = (await PostgresScheduledPromptStore.connect(databaseUrl)).calendar;
    const museum = await calendar.create(viewer, {
      owner: 'partner', status: 'planned', title: 'Museum visit', tags: ['important'],
      starts: '2026-07-09', ends: '2026-07-09',
    });
    const routine = await calendar.create(viewer, {
      owner: 'companion', status: 'planned', title: 'Empty the bins', tags: ['routine', 'important'],
      starts: '2026-07-08', ends: '2026-07-08',
    });
    const today = new Date('2026-07-08T16:00:00Z');
    expect(await calendar.rolling(viewer, today)).toEqual([trip, earlier, museum]);
    const range = { from: '2026-07-08', through: '2026-07-08', limit: 10 };
    expect(await calendar.list(viewer, { ...range, tag: 'routine' })).toEqual([routine]);
    expect(await calendar.list(viewer, { ...range, owner: 'shared' })).toEqual([trip]);
    expect(await calendar.rolling(viewer, new Date('2026-07-15T16:00:00Z'))).toEqual([]);
    for (const outsider of [{ ...viewer, contactId: 'other' }, { ...viewer, channelId: 'api:b', channels: ['api:b'] }]) {
      expect(await calendar.find(outsider, museum.event_id)).toBeUndefined();
      expect(await calendar.list(outsider, range)).toEqual([]);
      expect(await calendar.rolling(outsider, today)).toEqual([]);
      await expect(calendar.update(outsider, museum)).rejects.toThrow('unavailable');
      await expect(calendar.create(outsider, ride)).rejects.toThrow('unavailable');
    }
    const moved = await calendar.update(viewer, { ...museum, starts: '2026-07-10', ends: '2026-07-10' });
    expect(moved.revision).toBe(2);
    expect(await calendar.create(viewer, museum)).toEqual(moved);
    await expect(calendar.update(viewer, museum)).rejects.toThrow('changed');
    expect(await calendar.rolling(viewer, today)).toEqual([trip, earlier]);
    const cancelled = await calendar.update(viewer, { ...moved, status: 'cancelled' });
    expect(await calendar.find(viewer, museum.event_id)).toEqual(cancelled);
    const outing = await calendar.create(viewer, {
      ...ride, starts: '2026-07-07', ends: '2026-07-07', title: 'Walked the pier',
    });
    for (const hour of [13, 14, 17, 18, 19]) {
      const starts = `2026-07-08T${hour}:00:00.000Z`;
      await calendar.create(viewer, { ...museum, tags: ['visit'], starts, ends: starts });
    }
    expect((await calendar.rolling(viewer, today)).map(item => item.starts)).toEqual([
      trip.starts, earlier.starts, outing.starts, '2026-07-08T17:00:00.000Z', '2026-07-08T18:00:00.000Z',
    ]);
    const context = {
      callType: 'tool', purpose: 'agent.turn', turnId: 'turn-b', channelId: viewer.channelId,
      viewerMemorySubjectContactId: viewer.contactId, viewerIsDirectMessage: true, viewerChannelPrivacy: 'private',
      viewerTrustLevel: 'primary', requesterProvenance: 'human', requestAudience: 'primary_contact',
    } as const;
    const during = await readCalendarContext(calendar, context, today);
    expect(during?.block).toContain('ongoing · day 8 of 12');
    expect(during?.block).toContain('Rode the ferry');
    expect(during?.block).toContain('Walked the pier');
    expect(during?.block).not.toContain('Empty the bins');
    await runWithRequestContext(context, () => runCalendarAction(calendar, 'calendar_update', {
      event_id: trip.event_id, revision: trip.revision, ends: '2026-07-08', status: 'completed',
    }, today));
    const after = await readCalendarContext(calendar, context, today);
    expect(after?.block).not.toContain('Rode the ferry');
    expect(after?.block).toContain('Walked the pier');
    expect(after?.block).not.toContain('ongoing · day');
    expect(await first.listPending()).toEqual([]);
  });

  it('records a refused follow-up from before the failed state as failed, once and across restarts', async () => {
    if (!harness) throw new Error('Postgres integration harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    // The table as an installation without the failed state has it: only its first statement ever ran.
    const pool = createPostgresPool(databaseUrl, { applicationName: 'scheduled-prompt-test', allowExitOnIdle: true });
    try {
      await pool.query(POSTGRES_SCHEDULED_PROMPT_MIGRATIONS[0]!);
      const insert = `
        INSERT INTO scheduler_scheduled_prompts VALUES
          ($1, 'Follow-up', 'Ask how it went.', '2026-03-08T07:00:00.000Z', '2026-03-07T12:00:00.000Z',
           'intention_appraisal', 'room-1', 'discord', 'system:intention', 'Whisper', $2, 'room-1', $3)`;
      await pool.query(insert, ['follow-up', 'pending', null]);
      await pool.query(insert, ['answered', 'completed', '2026-03-08T07:00:01.000Z']);

      const reason = 'The Discord channel does not exist or is not visible to the bot';
      const restart = async () => {
        const store = await PostgresScheduledPromptStore.connect(databaseUrl);
        const scheduler = new Scheduler(new EventBus(), { tickIntervalMs: 100, heartbeatIntervalMs: 500 });
        const agentLoop = {
          handleMessage: vi.fn(async () => ({ content: 'How did it go?' })),
          recordUndeliveredReply: vi.fn(),
        };
        await rehydrateScheduledPromptTasks({
          scheduler,
          agentLoop,
          sender: { send: async () => { throw new ChannelSendRefusedError(reason, { permanent: true }); } },
          scheduledPromptStore: store,
          isApprovedPrimaryChannel: () => true,
        });
        await scheduler.tick();
        return { store, agentLoop };
      };

      const first = await restart();
      expect(first.agentLoop.recordUndeliveredReply).toHaveBeenCalledExactlyOnceWith('room-1', reason);

      const second = await restart();
      expect(second.agentLoop.handleMessage).not.toHaveBeenCalled();
      expect(await second.store.getById('follow-up')).toMatchObject({
        status: 'failed',
        completedAt: expect.any(String),
        failureReason: reason,
      });
      expect(await second.store.getById('answered')).toMatchObject({ status: 'completed' });
      expect(await second.store.markCompleted('follow-up')).toBeNull();
      await expect(pool.query(insert, ['no-reason', 'failed', '2026-03-08T07:00:01.000Z']))
        .rejects.toThrow('scheduler_scheduled_prompts_check');
    } finally {
      await pool.end();
    }
  });
});
