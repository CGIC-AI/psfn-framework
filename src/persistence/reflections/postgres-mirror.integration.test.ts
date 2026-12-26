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

  it('answers what a reflection and a start ask with one statement each, however many runs there are', async () => {
    await withStore(async (store, statements) => {
      const recentRun = (index: number, id: string) => ({
        id,
        templateId: 'musing',
        channelId: 'internal:reflection:musing',
        mode: 'agent',
        executionSource: 'scheduled',
        createdAt: runAt(index).occurredAt,
        reflection: `Reflection ${String(index)}`,
      });
      const ask = async (question: () => Promise<unknown>): Promise<unknown> => {
        statements.length = 0;
        const answer = await question();
        expect(statements).toHaveLength(1);
        return answer;
      };

      for (const [from, runs] of [[0, 6], [6, 60]] as const) {
        for (let index = from; index < runs; index += 1) {
          await store.mirrorEntry(runAt(index, index % 2 === 0
            ? { dailyJournalEntryId: `daily-${String(index)}` }
            : { reflectionJournalEntryId: `reflection-${String(index)}` }));
        }
        // Later than every run, but neither filed as one nor a run at all.
        await store.mirrorEntry(runAt(runs + 1, { id: `edit-${String(runs)}`, kind: 'reflection_mutation' }));

        await expect(ask(() => store.listRecentRuns('daily', 2))).resolves.toEqual([
          recentRun(runs - 2, `daily-${String(runs - 2)}`),
          recentRun(runs - 4, `daily-${String(runs - 4)}`),
        ]);
        await expect(ask(() => store.listRecentRuns('reflection', 2))).resolves.toEqual([
          recentRun(runs - 1, `reflection-${String(runs - 1)}`),
          recentRun(runs - 3, `reflection-${String(runs - 3)}`),
        ]);
        await expect(ask(() => store.readLastRunTimes())).resolves.toEqual(
          new Map([['musing', Date.parse(runAt(runs - 1).occurredAt)]]),
        );
        await expect(ask(() => store.findMirroredIds([runAt(0).id, runAt(runs - 1).id, 'never-written'])))
          .resolves.toEqual(new Set([runAt(0).id, runAt(runs - 1).id]));
      }
    });
  });

  it('orders runs of the same moment by their id', async () => {
    await withStore(async (store) => {
      for (const id of ['run-b', 'run-c', 'run-a']) {
        await store.mirrorEntry(runAt(0, { id, dailyJournalEntryId: `daily-of-${id}` }));
      }
      const newest = await store.listRecentRuns('daily', 2);
      expect(newest.map(run => run.id)).toEqual(['daily-of-run-c', 'daily-of-run-b']);
    });
  });

  it('stores a reflection whose text the database cannot hold as it is', async () => {
    await withStore(async (store) => {
      await store.mirrorEntry(runAt(0, {
        dailyJournalEntryId: 'daily-0',
        metacognitiveFlags: [{ flag: 'odd', confidence: 0.5, evidence: 'NUL \u0000 and half a pair \ud83d' }],
        reflection: 'NUL \u0000 and half a pair \ud83d',
      }));
      await expect(store.listRecentRuns('daily', 1)).resolves.toEqual([
        expect.objectContaining({ id: 'daily-0', reflection: 'NUL  and half a pair \ufffd' }),
      ]);
    });
  });
});
