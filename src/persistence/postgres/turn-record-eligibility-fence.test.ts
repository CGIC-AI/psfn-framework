import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import {
  assertBackgroundWorkFitsTurnRecordFenceLane,
  TURN_RECORD_ELIGIBILITY_FENCE_POOL_CAPACITY,
  PostgresTurnRecordEligibilityFence,
  TurnRecordEligibilityFenceTimeoutError,
} from './turn-record-eligibility-fence.js';

const FENCE_KEY = {
  logicalSessionId: 'session:recovery',
  turnId: 'turn_01JQRECOVERY00000000000000',
};

describe('PostgresTurnRecordEligibilityFence', () => {
  it('aborts an exhausted pool wait and releases a connection that arrives later', async () => {
    let provideClient!: (client: PoolClient) => void;
    const connection = new Promise<PoolClient>((resolve) => {
      provideClient = resolve;
    });
    const release = vi.fn();
    const query = vi.fn();
    const client = { query, release } as unknown as PoolClient;
    const pool = { options: {}, connect: vi.fn(() => connection) } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test');
    const controller = new AbortController();
    const operation = vi.fn(async () => 'should-not-run');

    const waiting = fence.withTurnRecordEligibilityFence(
      FENCE_KEY,
      operation,
      { signal: controller.signal },
    );
    expect(pool.connect).toHaveBeenCalledOnce();
    controller.abort();

    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    provideClient(client);
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(query).not.toHaveBeenCalled();
    expect(operation).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith();
  });

  it('aborts an advisory-lock wait without running the protected operation', async () => {
    let markAttempted!: () => void;
    const attempted = new Promise<void>((resolve) => {
      markAttempted = resolve;
    });
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (!sql.includes('pg_try_advisory_lock')) {
        throw new Error(`Unexpected query: ${sql}`);
      }
      markAttempted();
      return { rows: [{ acquired: false }] };
    });
    const client = { query, release } as unknown as PoolClient;
    const pool = { options: {}, connect: vi.fn(async () => client) } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test');
    const controller = new AbortController();
    const operation = vi.fn(async () => 'should-not-run');

    const waiting = fence.withTurnRecordEligibilityFence(
      FENCE_KEY,
      operation,
      { signal: controller.signal },
    );
    await attempted;
    controller.abort();

    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(operation).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it('releases an acquired advisory lock after the protected operation', async () => {
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: true }] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ unlocked: true }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    const client = { query, release } as unknown as PoolClient;
    const pool = { options: {}, connect: vi.fn(async () => client) } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test');

    await expect(fence.withTurnRecordEligibilityFence(
      FENCE_KEY,
      async () => 'completed',
    )).resolves.toBe('completed');

    expect(query).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it('keeps the result of finished work when the connection breaks before the lock is given back', async () => {
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      throw new Error('Connection terminated unexpectedly');
    });
    const client = { query, release } as unknown as PoolClient;
    const pool = { options: {}, connect: vi.fn(async () => client) } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test');

    await expect(fence.withTurnRecordEligibilityFence(FENCE_KEY, async () => 'recorded')).resolves.toBe('recorded');
    // The connection is destroyed, and the lock with it.
    expect(release).toHaveBeenCalledWith(expect.any(Error));

    await expect(fence.withTurnRecordEligibilityFence(FENCE_KEY, async () => { throw new Error('not recorded'); }))
      .rejects.toThrow('both failed');
  });

  it('releases a waiter that cannot acquire the advisory key inside the bound', async () => {
    let now = 1_000;
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        now += 100;
        return { rows: [{ acquired: false }] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    const client = { query, release } as unknown as PoolClient;
    const pool = { options: {}, connect: vi.fn(async () => client) } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test', {
      acquireTimeoutMs: 250,
      now: () => now,
    });
    const operation = vi.fn(async () => 'should-not-run');

    await expect(fence.withTurnRecordEligibilityFence(FENCE_KEY, operation))
      .rejects.toBeInstanceOf(TurnRecordEligibilityFenceTimeoutError);
    await expect(fence.withTurnRecordEligibilityFence(FENCE_KEY, operation))
      .rejects.toMatchObject({ name: 'TurnRecordEligibilityFenceTimeoutError', phase: 'acquire' });

    expect(operation).not.toHaveBeenCalled();
    // No key was acquired, so nothing is unlocked and the client goes back
    // to the pool healthy: the waiter is released, not the holder.
    expect(query.mock.calls.every(([sql]) => String(sql).includes('pg_try_advisory_lock'))).toBe(true);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it('surfaces an exhausted pool wait as the fence timeout instead of parking forever', async () => {
    const pool = {
      options: { connectionTimeoutMillis: 200 },
      connect: vi.fn(async () => {
        throw new Error('timeout exceeded when trying to connect');
      }),
    } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test');
    const operation = vi.fn(async () => 'should-not-run');

    await expect(fence.withTurnRecordEligibilityFence(FENCE_KEY, operation))
      .rejects.toMatchObject({
        name: 'TurnRecordEligibilityFenceTimeoutError',
        phase: 'connect',
        timeoutMs: 200,
      });
    expect(operation).not.toHaveBeenCalled();
  });

  it('releases a partially acquired key set when a later key times out', async () => {
    let now = 0;
    const release = vi.fn();
    const held = new Set<string>();
    const query = vi.fn(async (sql: string, [asked]: [string | string[]]) => {
      const keys = [asked].flat();
      if (sql.includes('pg_try_advisory_lock')) {
        now += 100;
        const free = keys.filter(key => key.includes('turn-a'));
        for (const key of free) held.add(key);
        return { rows: keys.map(key => ({ key, acquired: free.includes(key) })) };
      }
      if (sql.includes('pg_advisory_unlock')) {
        return { rows: keys.map(key => ({ unlocked: held.delete(key) })) };
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    const client = { query, release } as unknown as PoolClient;
    const pool = { options: {}, connect: vi.fn(async () => client) } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test', {
      acquireTimeoutMs: 250,
      now: () => now,
    });

    await expect(fence.withTurnRecordEligibilityFences(
      [
        { logicalSessionId: 'session', turnId: 'turn-a' },
        { logicalSessionId: 'session', turnId: 'turn-b' },
      ],
      async () => 'should-not-run',
    )).rejects.toMatchObject({ name: 'TurnRecordEligibilityFenceTimeoutError' });

    expect(held).toEqual(new Set());
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it.each([2, 40])('takes and gives back %i free locks with one statement each', async (count) => {
    const release = vi.fn();
    const query = vi.fn(async (sql: string, [asked]: [string | string[]]) => ({
      rows: [asked].flat().map(key => (
        sql.includes('pg_try_advisory_lock') ? { key, acquired: true } : { unlocked: true }
      )),
    }));
    const client = { query, release } as unknown as PoolClient;
    const pool = { options: {}, connect: vi.fn(async () => client) } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test');

    await expect(fence.withTurnRecordEligibilityFences(
      Array.from({ length: count }, (_, index) => ({ logicalSessionId: 'session', turnId: `turn-${String(index)}` })),
      async () => 'completed',
    )).resolves.toBe('completed');

    expect(query).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it('does not hand a connection back that lost one of its locks', async () => {
    const release = vi.fn();
    const query = vi.fn(async (sql: string, [asked]: [string | string[]]) => ({
      rows: [asked].flat().map(key => (
        sql.includes('pg_try_advisory_lock') ? { key, acquired: true } : { unlocked: !key.includes('turn-b') }
      )),
    }));
    const client = { query, release } as unknown as PoolClient;
    const pool = { options: {}, connect: vi.fn(async () => client) } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test');

    await expect(fence.withTurnRecordEligibilityFences(
      ['turn-a', 'turn-b', 'turn-c'].map(turnId => ({ logicalSessionId: 'session', turnId })),
      async () => { throw new Error('not completed'); },
    )).rejects.toThrow('fence release both failed');

    expect(release).toHaveBeenCalledWith(expect.any(Error));
  });

  it('does not hand a connection back that may hold some locks of a statement that failed', async () => {
    const release = vi.fn();
    const query = vi.fn(async (sql: string, [asked]: [string | string[]]) => {
      if (sql.includes('pg_try_advisory_lock')) throw new Error('out of shared memory');
      return { rows: [asked].flat().map(key => ({ unlocked: key.includes('turn-a') })) };
    });
    const client = { query, release } as unknown as PoolClient;
    const pool = { options: {}, connect: vi.fn(async () => client) } as unknown as Pool;
    const fence = new PostgresTurnRecordEligibilityFence(pool, 'companion:test');

    await expect(fence.withTurnRecordEligibilityFences(
      ['turn-a', 'turn-b'].map(turnId => ({ logicalSessionId: 'session', turnId })),
      async () => 'should-not-run',
    )).rejects.toThrow('fence release both failed');

    expect(release).toHaveBeenCalledWith(expect.any(Error));
  });
});

describe('assertBackgroundWorkFitsTurnRecordFenceLane (psfn-framework-wp8h2)', () => {
  it('accepts the default and anything leaving a lane client free', () => {
    expect(() => assertBackgroundWorkFitsTurnRecordFenceLane(4)).not.toThrow();
    expect(() => assertBackgroundWorkFitsTurnRecordFenceLane(TURN_RECORD_ELIGIBILITY_FENCE_POOL_CAPACITY - 1))
      .not.toThrow();
  });

  it('refuses background concurrency that could fill the fence lane', () => {
    expect(() => assertBackgroundWorkFitsTurnRecordFenceLane(TURN_RECORD_ELIGIBILITY_FENCE_POOL_CAPACITY))
      .toThrow(/must be below the TurnRecord eligibility fence lane capacity \(8\)/);
    expect(() => assertBackgroundWorkFitsTurnRecordFenceLane(32)).toThrow(/maxConcurrentSessions \(32\)/);
  });
});
