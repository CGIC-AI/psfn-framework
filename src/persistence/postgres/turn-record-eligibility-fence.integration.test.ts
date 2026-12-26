import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';

import {
  PostgresPoolOwner,
  createPostgresPool,
  ensurePostgresSchemaExists,
  runWithPostgresPoolOwner,
} from '../postgres.js';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { PostgresBackgroundWorkStore } from './background-work-store.js';
import {
  PostgresTurnRecordEligibilityFence,
  TURN_RECORD_ELIGIBILITY_FENCE_POOL_CAPACITY,
  TURN_RECORD_ELIGIBILITY_FENCE_POOL_LANE,
} from './turn-record-eligibility-fence.js';

const SCHEMA = 'companion_fence';
const SHARED_LANE_CAPACITY = 3;
const NESTED_CONNECT_TIMEOUT_MS = 750;

async function provisionSchema(databaseUrl: string): Promise<void> {
  const bootstrap = createPostgresPool(databaseUrl, { applicationName: 'fence-bootstrap', max: 1 });
  try {
    await ensurePostgresSchemaExists(bootstrap, SCHEMA);
  } finally {
    await bootstrap.end();
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/**
 * The stall shape from bead psfn-framework-52epa: a fenced background
 * operation holds one pool client for its whole duration and, inside, needs a
 * second client from the same pool (the claim-ownership check every post-turn
 * handler makes first). Three such holders on a capacity-three lane leave
 * nothing for the nested check — or for a foreground turn.
 */
async function runFencedHoldersWithNestedAccess(
  fence: PostgresTurnRecordEligibilityFence,
  nested: Pool,
  holderCount: number,
): Promise<{ allHeld: Promise<void>; nestedSettled: Promise<void>; release: () => void; results: Promise<PromiseSettledResult<void>[]> }> {
  const release = deferred();
  let heldCount = 0;
  const allHeld = deferred();
  let nestedSettledCount = 0;
  const nestedSettled = deferred();
  const results = Promise.allSettled(Array.from({ length: holderCount }, (_, index) => (
    fence.withTurnRecordEligibilityFence(
      { logicalSessionId: `session-${String(index)}`, turnId: `turn-${String(index)}` },
      async () => {
        heldCount += 1;
        if (heldCount === holderCount) allHeld.resolve();
        await allHeld.promise;
        // What `effects.assertOwned()` does under the fence: one more client.
        try {
          await nested.query('SELECT 1');
        } finally {
          nestedSettledCount += 1;
          if (nestedSettledCount === holderCount) nestedSettled.resolve();
          // Keep timed-out holders from freeing a client for another nested
          // attempt before the deadlock observation is complete.
          await release.promise;
        }
      },
    )
  )));
  return { allHeld: allHeld.promise, nestedSettled: nestedSettled.promise, release: release.resolve, results };
}

describe('PostgresTurnRecordEligibilityFence against PostgreSQL', () => {
  let harness: PostgresTestHarness;

  beforeAll(async () => {
    harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
  }, 90_000);

  afterAll(async () => {
    await harness.stop();
  }, 30_000);

  it('deadlocks three fenced holders and a foreground caller on one capacity-three lane (the pre-fix shape)', async () => {
    const database = await harness.createDatabase();
    await provisionSchema(database.databaseUrl);
    // A raw pool outside any owner: the exact shared-lane capacity, with a
    // bounded wait so the deadlock reports itself instead of hanging the test.
    const shared = createPostgresPool(database.databaseUrl, {
      applicationName: 'fence-shared-lane',
      schema: SCHEMA,
      max: SHARED_LANE_CAPACITY,
      connectionTimeoutMillis: NESTED_CONNECT_TIMEOUT_MS,
    });
    let holders: Awaited<ReturnType<typeof runFencedHoldersWithNestedAccess>> | undefined;
    try {
      const fence = new PostgresTurnRecordEligibilityFence(shared, SCHEMA);
      holders = await runFencedHoldersWithNestedAccess(fence, shared, SHARED_LANE_CAPACITY);
      await holders.allHeld;

      // The foreground turn's first durable step waits on the same lane.
      await expect(shared.query('SELECT 1')).rejects.toThrow('timeout exceeded when trying to connect');

      await holders.nestedSettled;
      holders.release();
      const settled = await holders.results;
      // Every holder's nested access timed out too: each was waiting on the
      // clients the other holders were keeping.
      expect(settled.map(result => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
      for (const result of settled) {
        expect(result.status === 'rejected' && String(result.reason))
          .toContain('timeout exceeded when trying to connect');
      }
      // Every fence released its client and its advisory key on the way out.
      await expect(shared.query('SELECT 1')).resolves.toBeDefined();
      const locks = await shared.query<{ count: string }>(
        "SELECT count(*) AS count FROM pg_locks WHERE locktype = 'advisory'",
      );
      expect(Number(locks.rows[0]?.count)).toBe(0);
    } finally {
      holders?.release();
      await holders?.results;
      await shared.end();
    }
  }, 30_000);

  it('keeps foreground work and nested claim checks flowing when the fence has its own lane', async () => {
    const database = await harness.createDatabase();
    await provisionSchema(database.databaseUrl);
    const owner = new PostgresPoolOwner('test');
    let shared!: Pool;
    let fencePool!: Pool;
    let store!: PostgresBackgroundWorkStore;
    let holders: Awaited<ReturnType<typeof runFencedHoldersWithNestedAccess>> | undefined;
    try {
      await runWithPostgresPoolOwner(owner, async () => {
        // Production composition: every store of the authority shares one
        // capacity-three physical pool; the fence rides its own lane.
        shared = createPostgresPool(database.databaseUrl, {
          applicationName: 'fence-shared-lane',
          schema: SCHEMA,
          connectionTimeoutMillis: NESTED_CONNECT_TIMEOUT_MS,
        });
        fencePool = createPostgresPool(database.databaseUrl, {
          applicationName: TURN_RECORD_ELIGIBILITY_FENCE_POOL_LANE,
          schema: SCHEMA,
          lane: TURN_RECORD_ELIGIBILITY_FENCE_POOL_LANE,
          max: TURN_RECORD_ELIGIBILITY_FENCE_POOL_CAPACITY,
          connectionTimeoutMillis: NESTED_CONNECT_TIMEOUT_MS,
        });
        store = await PostgresBackgroundWorkStore.connect(database.databaseUrl, { schema: SCHEMA });
      });
      expect(shared.options.max).toBe(SHARED_LANE_CAPACITY);
      expect(owner.telemetry().physicalPoolCount).toBe(2);

      const fence = new PostgresTurnRecordEligibilityFence(fencePool, SCHEMA);
      // One more holder than the shared lane could ever carry.
      holders = await runFencedHoldersWithNestedAccess(
        fence,
        shared,
        SHARED_LANE_CAPACITY + 1,
      );
      await holders.allHeld;

      // A later turn on another channel: `beginForeground` on the shared lane
      // completes while four background fences are held.
      await expect(store.beginForeground({
        logicalSessionId: 'session-foreground',
        leaseOwner: 'turn-owner',
        leaseId: 'lease-foreground',
        nowMs: Date.now(),
        leaseDurationMs: 60_000,
      })).resolves.toBeUndefined();
      await expect(shared.query('SELECT 1')).resolves.toBeDefined();

      holders.release();
      const settled = await holders.results;
      expect(settled.map(result => result.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
      await expect(store.endForeground({
        logicalSessionId: 'session-foreground',
        leaseOwner: 'turn-owner',
        leaseId: 'lease-foreground',
        nowMs: Date.now(),
      })).resolves.toBe(true);
    } finally {
      holders?.release();
      await holders?.results;
      await store.close();
      await Promise.allSettled([shared.end(), fencePool.end()]);
      await owner.close();
    }
  }, 30_000);

  it('times out behind a held advisory key, releases the waiter, and acquires once the holder lets go', async () => {
    const database = await harness.createDatabase();
    await provisionSchema(database.databaseUrl);
    const pool = createPostgresPool(database.databaseUrl, {
      applicationName: 'fence-timeout',
      schema: SCHEMA,
      max: 2,
    });
    let holder: PoolClient | undefined;
    try {
      const fence = new PostgresTurnRecordEligibilityFence(pool, SCHEMA, { acquireTimeoutMs: 400 });
      const key = { logicalSessionId: 'session-held', turnId: 'turn-held' };
      const advisoryKey = JSON.stringify(['turn-record-source-eligibility-v2', SCHEMA, key.turnId]);
      holder = await pool.connect();
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [advisoryKey]);

      const startedAt = Date.now();
      await expect(fence.withTurnRecordEligibilityFence(key, async () => 'should-not-run'))
        .rejects.toMatchObject({ name: 'TurnRecordEligibilityFenceTimeoutError', phase: 'acquire' });
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      // The waiter's client is back in the pool: a second acquire attempt
      // would otherwise exhaust a two-client pool.
      expect(pool.idleCount + (pool.totalCount - pool.idleCount)).toBeLessThanOrEqual(2);

      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [advisoryKey]);
      await expect(fence.withTurnRecordEligibilityFence(key, async () => 'ran')).resolves.toBe('ran');
    } finally {
      holder?.release();
      await pool.end();
    }
  }, 30_000);

  it('keeps only the earlier locks of a set while it waits for one that is held', async () => {
    const database = await harness.createDatabase();
    await provisionSchema(database.databaseUrl);
    const pool = createPostgresPool(database.databaseUrl, {
      applicationName: 'fence-set',
      schema: SCHEMA,
      max: 4,
    });
    try {
      const fence = new PostgresTurnRecordEligibilityFence(pool, SCHEMA);
      const turn = (turnId: string) => ({ logicalSessionId: 'session', turnId });
      const holderIn = deferred();
      const holderMayGo = deferred();
      const holder = fence.withTurnRecordEligibilityFence(turn('turn-2'), async () => {
        holderIn.resolve();
        await holderMayGo.promise;
      });
      await holderIn.promise;

      const order: string[] = [];
      const set = fence.withTurnRecordEligibilityFences(
        [turn('turn-3'), turn('turn-1'), turn('turn-2')],
        async () => { order.push('set'); },
      );
      const firstOfSet = JSON.stringify(['turn-record-source-eligibility-v2', SCHEMA, 'turn-1']);
      let isWaiting = false;
      while (!isWaiting) {
        const { rows } = await pool.query<{ held: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks, hashtextextended($1, 0) AS lock(id)
            WHERE locktype = 'advisory' AND granted
              AND (classid::bigint << 32 | objid::bigint) = lock.id
          ) AS held
        `, [firstOfSet]);
        isWaiting = rows[0]?.held === true;
      }
      // Whoever needs the last one meanwhile gets it.
      await fence.withTurnRecordEligibilityFence(turn('turn-3'), async () => { order.push('last'); });
      holderMayGo.resolve();
      await Promise.all([holder, set]);

      expect(order).toEqual(['last', 'set']);
      const { rows } = await pool.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory'");
      expect(rows).toEqual([]);
    } finally {
      await pool.end();
    }
  }, 30_000);
});
