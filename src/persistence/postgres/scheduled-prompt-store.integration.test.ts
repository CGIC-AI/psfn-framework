import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
