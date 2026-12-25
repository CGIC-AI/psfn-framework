import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../test-support/recorded-statements.js';
import type { ReflectionMetacognitionJournalEntry } from '../journals/reflection-metacognition-journal.js';
import { createPostgresPool } from '../postgres.js';
import { PostgresReflectionMetacognitionMirrorStore } from './postgres-mirror.js';

const FIRST_RUN_MS = Date.parse('2026-08-01T08:00:00.000Z');
const HOUR_MS = 3_600_000;

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
});

afterAll(async () => {
  if (harness) await harness.stop();
});

async function withStore(
  run: (
    store: PostgresReflectionMetacognitionMirrorStore,
    statements: string[],
  ) => Promise<void>,
): Promise<void> {
  if (!harness) throw new Error('postgres harness not started');
  const database = await harness.createDatabase();
  const pool: Pool = createPostgresPool(database.databaseUrl, {
    applicationName: 'reflection-mirror-test',
    allowExitOnIdle: true,
  });
  const statements = recordStatements(pool);
  try {
    await run(await PostgresReflectionMetacognitionMirrorStore.fromPool(pool), statements);
  } finally {
    await pool.end();
  }
}

function runAt(
  index: number,
  overrides: Partial<ReflectionMetacognitionJournalEntry> = {},
): ReflectionMetacognitionJournalEntry {
  return {
    id: `reflection-metacognition-${String(index).padStart(4, '0')}`,
    kind: 'reflection_run',
    occurredAt: new Date(FIRST_RUN_MS + index * HOUR_MS).toISOString(),
    templateId: 'musing',
    templateName: 'Musing',
    executionSource: 'scheduled',
    initiatorSurface: 'scheduler:reflection_template',
    initiatedBy: 'scheduler',
    channelId: 'internal:reflection:musing',
    mode: 'agent',
    prompt: 'Reflect briefly.',
    reflection: `Reflection ${String(index)}`,
    ...overrides,
  };
}

describe('PostgresReflectionMetacognitionMirrorStore', () => {
  it('counts each journal and its latest time in one statement, however many entries there are', async () => {
    await withStore(async (store, statements) => {
      const nothing = { count: 0, latestAt: null };
      await expect(store.readActivity()).resolves.toEqual({
        metacognition: nothing,
        daily: nothing,
        reflection: nothing,
      });

      await store.mirrorEntry(runAt(0, {
        reflectionJournalEntryId: 'reflection-0',
        dailyJournalEntryId: 'daily-0',
      }));
      await store.mirrorEntry(runAt(1, { reflectionJournalEntryId: 'reflection-1' }));
      await store.mirrorEntry(runAt(2, { kind: 'reflection_mutation' }));
      statements.length = 0;
      await expect(store.readActivity()).resolves.toEqual({
        metacognition: { count: 3, latestAt: '2026-08-01T10:00:00.000Z' },
        daily: { count: 1, latestAt: '2026-08-01T08:00:00.000Z' },
        reflection: { count: 2, latestAt: '2026-08-01T09:00:00.000Z' },
      });
      expect(statements).toHaveLength(1);

      for (let index = 3; index < 40; index += 1) {
        await store.mirrorEntry(runAt(index, { dailyJournalEntryId: `daily-${String(index)}` }));
      }
      statements.length = 0;
      await expect(store.readActivity()).resolves.toMatchObject({
        metacognition: { count: 40 },
        daily: { count: 38, latestAt: '2026-08-02T23:00:00.000Z' },
        reflection: { count: 2, latestAt: '2026-08-01T09:00:00.000Z' },
      });
      expect(statements).toHaveLength(1);
    });
  });
});
