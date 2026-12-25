import { EventEmitter } from 'node:events';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPostgresPool } from '../postgres.js';
import { runWithPostgresDeadline } from './deadline.js';

const INSERT = 'INSERT INTO trams (id) VALUES ($1)';
const never = () => new Promise<never>(() => undefined);

/** A connection whose statements answer as the test says. */
function connection(answer: (text: string) => Promise<unknown> = async text => ({ rows: [{ text }] })) {
  const query = vi.fn(answer);
  const release = vi.fn();
  return Object.assign(new EventEmitter(), { query, release });
}

/** A pool of this repository that hands out what the test gives it. */
function poolWith(connect: () => Promise<unknown>) {
  const pool = createPostgresPool('postgres://user:pass@localhost:5432/psfn');
  pool.connect = fromAny(vi.fn(connect));
  return pool;
}

describe('runWithPostgresDeadline', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('gives a statement its time at the server too and hands back its answer', async () => {
    const client = connection();
    const pool = poolWith(async () => client);

    await expect(runWithPostgresDeadline(500, () => pool.query(INSERT, [7])))
      .resolves.toEqual({ rows: [{ text: INSERT }] });

    expect(client.query.mock.calls).toEqual([
      ['BEGIN; SET LOCAL statement_timeout = 500'],
      [INSERT, [7]],
      ['COMMIT'],
    ]);
    expect(client.release).toHaveBeenCalledExactlyOnceWith();
    expect(client.listenerCount('error')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['the statement', INSERT],
    ['the commit', 'COMMIT'],
  ])('closes the connection when %s gets no answer', async (_what, silent) => {
    const client = connection(async text => (text === silent ? await never() : { rows: [] }));
    const pool = poolWith(async () => client);
    const lost = expect(runWithPostgresDeadline(500, () => pool.query(INSERT, [7])))
      .rejects.toThrow('Timed out after 500 ms');

    await vi.advanceTimersByTimeAsync(499);
    expect(client.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await lost;
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(client.query).toHaveBeenLastCalledWith(...(silent === INSERT ? [INSERT, [7]] : [silent]));
  });

  it('counts the wait for a connection, and gives one that comes too late back unused', async () => {
    const client = connection();
    const connected = Promise.withResolvers<unknown>();
    const pool = poolWith(() => connected.promise);
    const lost = expect(runWithPostgresDeadline(500, () => pool.query(INSERT, [7])))
      .rejects.toThrow('Timed out after 500 ms');

    await vi.advanceTimersByTimeAsync(500);
    await lost;
    connected.resolve(client);
    await vi.advanceTimersByTimeAsync(0);

    expect(client.query).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledExactlyOnceWith();
  });

  it('keeps nothing of a statement that fails, and says why it did', async () => {
    const client = connection(async (text) => {
      if (text === INSERT) throw new Error('no such table');
      return { rows: [] };
    });

    await expect(runWithPostgresDeadline(500, () => poolWith(async () => client).query(INSERT, [7])))
      .rejects.toThrow('no such table');

    expect(client.query).not.toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('survives a connection that breaks under the statement', async () => {
    const broken = Promise.withResolvers<never>();
    const client = connection(async text => (text === INSERT ? await broken.promise : { rows: [] }));
    const lost = expect(runWithPostgresDeadline(500, () => poolWith(async () => client).query(INSERT, [7])))
      .rejects.toThrow('Connection terminated unexpectedly');
    await vi.advanceTimersByTimeAsync(0);

    // The driver tells both; an error event nobody listens to is thrown.
    client.emit('error', new Error('Connection terminated unexpectedly'));
    broken.reject(new Error('Connection terminated unexpectedly'));

    await lost;
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('ends work that waits for something else, and lets work inside keep a time of its own', async () => {
    const client = connection();
    const pool = poolWith(async () => client);
    let inner: Promise<unknown> = Promise.resolve();
    const lost = expect(runWithPostgresDeadline(500, async () => {
      inner = runWithPostgresDeadline(30_000, () => pool.query(INSERT, [7]));
      return await never();
    })).rejects.toThrow('Timed out after 500 ms');

    await vi.advanceTimersByTimeAsync(500);

    await lost;
    await inner;
    expect(client.query).toHaveBeenNthCalledWith(1, 'BEGIN; SET LOCAL statement_timeout = 30000');
  });

  it('leaves every other statement as it was', async () => {
    const connect = vi.fn(never);

    void poolWith(connect).query(INSERT, [7]);

    // The driver's own way, which hands a callback over.
    expect(connect).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
  });
});
