import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureIntentionSchema } from './intention-schema.js';
import { POSTGRES_INTENTION_MIGRATIONS } from './migrations.js';
import { PostgresPoolOwner } from './pool-owner.js';

const [FIRST_STATEMENT] = POSTGRES_INTENTION_MIGRATIONS;

function fakePool(failingRuns = 0): { pool: Pool; runs: () => number } {
  let runs = 0;
  const client = {
    // eslint-disable-next-line @typescript-eslint/require-await
    query: async (text: string) => {
      if (text === FIRST_STATEMENT) {
        runs += 1;
        if (runs <= failingRuns) throw new Error('connection lost');
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  const pool = {
    options: { max: 1 },
    on: () => undefined,
    // eslint-disable-next-line @typescript-eslint/require-await
    connect: async () => client,
    end: async () => undefined,
  } as unknown as Pool;
  return { pool, runs: () => runs };
}

describe('ensureIntentionSchema', () => {
  const owners: PostgresPoolOwner[] = [];
  afterEach(async () => {
    await Promise.all(owners.splice(0).map(owner => owner.close()));
  });

  function leases(physicalPool: Pool): () => Pool {
    const owner = new PostgresPoolOwner('test');
    owners.push(owner);
    return () => owner.acquire('postgres://example/db', { schema: 'companion_a' }, () => physicalPool);
  }

  it('runs the chain once for stores that open at the same time or later on one pool', async () => {
    const { pool, runs } = fakePool();
    const lease = leases(pool);
    await Promise.all([ensureIntentionSchema(lease()), ensureIntentionSchema(lease())]);
    await ensureIntentionSchema(lease());
    expect(runs()).toBe(1);
  });

  it('runs the chain for every pool of its own', async () => {
    const first = fakePool();
    const second = fakePool();
    await ensureIntentionSchema(first.pool);
    await ensureIntentionSchema(second.pool);
    expect([first.runs(), second.runs()]).toEqual([1, 1]);
  });

  it('tries again after a run that failed', async () => {
    const { pool, runs } = fakePool(1);
    const lease = leases(pool);
    const together = await Promise.allSettled([
      ensureIntentionSchema(lease()),
      ensureIntentionSchema(lease()),
    ]);
    expect(together.map(result => result.status)).toEqual(['rejected', 'rejected']);
    await ensureIntentionSchema(lease());
    expect(runs()).toBe(2);
  });
});
