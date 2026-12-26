import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPostgresContactStore } from '../../core/contacts/postgres-adapter.js';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { createPostgresPool, ensurePostgresSchema, withPostgresClient } from '../postgres.js';

/** What a start does to a table of its own, by the way it runs its chain. */
const STARTS: Array<{ of: string; table: string; start: (pool: Pool) => Promise<unknown> }> = [
  {
    of: 'any chain',
    table: 'journal',
    start: pool => ensurePostgresSchema(pool, [
      'CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY, note TEXT)',
      'ALTER TABLE journal ADD COLUMN IF NOT EXISTS mood TEXT',
    ]),
  },
  {
    of: 'the contacts',
    table: 'contacts',
    start: pool => createPostgresContactStore('', undefined, { pool }),
  },
];

describe('schema changes beside open transactions', () => {
  let harness: PostgresTestHarness;
  beforeAll(async () => {
    harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
  });
  afterAll(async () => { await harness.stop(); });

  async function requestsQueuedFor(pool: Pool, table: string): Promise<number> {
    const result = await pool.query<{ queued: number }>(`
      SELECT count(*)::integer AS queued FROM pg_locks
      WHERE relation = $1::regclass AND NOT granted
    `, [table]);
    return result.rows[0]?.queued ?? 0;
  }

  it.each(STARTS)('lets others read a table while the start of $of waits for a long reader of it', async ({ table, start }) => {
    const database = await harness.createDatabase();
    const pool = createPostgresPool(database.databaseUrl, { max: 4 });
    try {
      await start(pool);

      const longReader = await pool.connect();
      try {
        await longReader.query('BEGIN');
        await longReader.query(`SELECT count(*) FROM ${table}`);

        const nextStart = start(pool).then(() => 'done', (error: unknown) => error);
        await vi.waitFor(async () => {
          expect(await requestsQueuedFor(pool, table)).toBe(1);
        }, { timeout: 5_000, interval: 5 });

        // The long reader stays open for all of this: a read that had to stand
        // behind the start until the start got its lock would never return.
        await withPostgresClient(pool, async (client) => {
          await client.query("SET LOCAL statement_timeout = '6s'");
          await client.query(`SELECT count(*) FROM ${table}`);
        });

        await longReader.query('COMMIT');
        await expect(nextStart).resolves.toBe('done');
      } finally {
        longReader.release();
      }
    } finally {
      await pool.end();
    }
  });
});
