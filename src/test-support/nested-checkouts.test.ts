import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import pg from 'pg';
import { describe, expect, it } from 'vitest';

import { withPostgresClient } from '../persistence/postgres.js';
import { withoutNestedCheckouts } from './nested-checkouts.js';

/** Answers every statement one event-loop turn later, without a server. */
class LoopbackClient extends EventEmitter {
  readonly _queryable = true;
  connect(done: (error?: Error) => void): void { setImmediate(done); }
  end(done: () => void): void { setImmediate(done); }
  query(_text: string, values?: unknown, done?: (error: null, result: unknown) => void): unknown {
    const callback = typeof values === 'function' ? values as typeof done : done;
    if (!callback) return nextTurn({ rows: [] });
    setImmediate(callback, null, { rows: [] });
    return undefined;
  }
  ref(): void {}
  unref(): void {}
}

const createPool = () => new pg.Pool({ Client: LoopbackClient as unknown as typeof pg.Client, max: 3 });
const SECOND_CONNECTION = /Asked for a second connection of the same pool/u;

describe('withoutNestedCheckouts', () => {
  it('fails when a transaction calls something that asks the same pool', async () => {
    await expect(withoutNestedCheckouts(async () => {
      const pool = createPool();
      await withPostgresClient(pool, async () => {
        await nextTurn();
        await pool.query('SELECT 1');
      });
    })).rejects.toThrow(SECOND_CONNECTION);
  });

  it('fails when a helper returned the connection its caller now holds', async () => {
    await expect(withoutNestedCheckouts(async () => {
      const pool = createPool();
      const lease = async () => {
        await nextTurn();
        const client = await pool.connect();
        await client.query('SELECT 1');
        return { client };
      };
      const { client } = await lease();
      await pool.query('SELECT 1').finally(() => client.release());
    })).rejects.toThrow(SECOND_CONNECTION);
  });

  it('fails even when the code under test swallows the refusal', async () => {
    await expect(withoutNestedCheckouts(async () => {
      const pool = createPool();
      const client = await pool.connect();
      await pool.query('SELECT 1').catch(() => undefined);
      client.release();
    })).rejects.toThrow(SECOND_CONNECTION);
  });

  it('accepts one connection after the other, beside another holder, and of another pool', async () => {
    await expect(withoutNestedCheckouts(async () => {
      const pool = createPool();
      const other = createPool();
      const hold = async () => await withPostgresClient(pool, async () => await other.query('SELECT 1'));
      await hold();
      await pool.query('SELECT 1');
      await Promise.all([hold(), pool.query('SELECT 1'), hold(), hold(), hold()]);
      return pool.totalCount;
    })).resolves.toBe(3);
  });

  it('leaves the driver as it was', async () => {
    const { connect } = pg.Pool.prototype;
    await withoutNestedCheckouts(async () => undefined);
    expect(pg.Pool.prototype.connect).toBe(connect);
  });
});
