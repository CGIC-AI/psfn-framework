// ── Work that gets its answers from the database in time, or goes on without ──
//
// A statement waits for its answer without end: behind a lock, or on a
// connection whose other side is gone. Giving up the wait alone is not enough:
// the row could still land after its loss was recorded, and the connection would
// stay taken. So whoever gives up here ends the statement too.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient } from 'pg';

interface Deadline {
  readonly ms: number;
  /** Rejects once the time is over. */
  readonly over: Promise<never>;
}

const deadlines = new AsyncLocalStorage<Deadline>();

/**
 * Runs `work` and rejects if it has not ended after `ms`. A `pool.query` it is
 * waiting for by then is undone; only a row whose commit was already on its way
 * can stay. Work inside with a deadline of its own keeps to that one.
 */
export async function runWithPostgresDeadline<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const over = Promise.withResolvers<never>();
  const timer = setTimeout(() => { over.reject(new Error(`Timed out after ${String(ms)} ms`)); }, ms);
  timer.unref();
  try {
    return await Promise.race([deadlines.run({ ms, over: over.promise }, work), over.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Makes `pool.query` keep to the deadline of the work it is called in. */
export function installPostgresDeadline(pool: Pool): void {
  const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  pool.query = ((...args: unknown[]) => {
    const deadline = deadlines.getStore();
    return deadline ? queryWithin(deadline, pool, args) : query(...args);
  }) as typeof pool.query;
}

async function queryWithin({ ms, over }: Deadline, pool: Pool, args: unknown[]): Promise<unknown> {
  const connecting = pool.connect();
  let client: PoolClient;
  try {
    client = await Promise.race([connecting, over]);
  } catch (error) {
    // A connection that comes too late goes back unused.
    void connecting.then(late => { late.release(); }, () => undefined);
    throw error;
  }
  // The statement rejects when its connection breaks. The event that comes with
  // it ends the process if nobody listens.
  const heard = (): void => undefined;
  client.on('error', heard);
  try {
    const result = await Promise.race([inTransaction(client, ms, args), over]);
    client.release();
    return result;
  } catch (error) {
    // Closes the connection: the server drops what was not committed.
    client.release(true);
    throw error;
  } finally {
    client.off('error', heard);
  }
}

async function inTransaction(client: PoolClient, ms: number, args: unknown[]): Promise<unknown> {
  // The server needs the limit as well: a statement that waits for a lock does
  // not notice that its connection was closed.
  await client.query(`BEGIN; SET LOCAL statement_timeout = ${String(ms)}`);
  const result: unknown = await Reflect.apply(client.query, client, args);
  await client.query('COMMIT');
  return result;
}
