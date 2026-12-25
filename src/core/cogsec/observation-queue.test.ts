import { describe, expect, it, vi } from 'vitest';
import { logger } from '../../shared/logger.js';
import { createObservationQueue } from './observation-queue.js';

const UNBOUNDED = { maxItems: 100, maxBytes: 1_000_000 };

/** An observation that ends when the test says so. */
function controlled<T>(value: T): { observe: () => Promise<T>; finish: () => void; started: () => boolean } {
  let finish = (): void => undefined;
  let started = false;
  const done = new Promise<T>(resolve => { finish = () => resolve(value); });
  return {
    observe: () => { started = true; return done; },
    finish: () => finish(),
    started: () => started,
  };
}

describe('createObservationQueue', () => {
  it('starts an observation only after the caller has moved on', async () => {
    const queue = createObservationQueue(UNBOUNDED);
    const order: string[] = [];

    const observation = queue.run('message', async () => { order.push('observed'); });
    order.push('caller');
    // A caller takes several steps before it has handed its answer on.
    for (let step = 0; step < 50; step += 1) await Promise.resolve();
    order.push('caller continued');
    await observation;

    expect(order).toEqual(['caller', 'caller continued', 'observed']);
  });

  it('runs one observation after the other and keeps their order', async () => {
    const queue = createObservationQueue(UNBOUNDED);
    const first = controlled('first');
    const second = controlled('second');

    const firstResult = queue.run('receipt', first.observe);
    const secondResult = queue.run('receipt', second.observe);
    await vi.waitFor(() => { expect(first.started()).toBe(true); });
    expect(second.started()).toBe(false);

    first.finish();
    await expect(firstResult).resolves.toBe('first');
    second.finish();
    await expect(secondResult).resolves.toBe('second');
  });

  it('goes on after an observation that failed', async () => {
    const queue = createObservationQueue(UNBOUNDED);

    const failed = queue.run('receipt', async () => { throw new Error('store is away'); });
    const next = queue.run('receipt', async () => 'written');

    await expect(failed).resolves.toBeNull();
    await expect(next).resolves.toBe('written');
  });

  it('drops an observation when too many are open, and takes new ones once there is room', async () => {
    const queue = createObservationQueue({ maxItems: 1, maxBytes: 1_000 });
    const held = controlled('held');
    const skipped = vi.fn(async () => 'never');

    const open = queue.run('message', held.observe);
    await expect(queue.run('message', skipped)).resolves.toBeNull();
    held.finish();
    await open;

    await expect(queue.run('message', async () => 'after')).resolves.toBe('after');
    expect(skipped).not.toHaveBeenCalled();
  });

  it('counts the bytes an open observation keeps alive', async () => {
    const queue = createObservationQueue({ maxItems: 100, maxBytes: 1_000 });
    const picture = controlled('picture');

    const open = queue.run('image', picture.observe, 900);
    await expect(queue.run('image', async () => 'second', 200)).resolves.toBeNull();
    await vi.waitFor(() => { expect(picture.started()).toBe(true); });
    picture.finish();
    await open;

    await expect(queue.run('image', async () => 'second', 200)).resolves.toBe('second');
  });

  it('names what it loses and says whether that was dropped or failed', async () => {
    const written = vi.spyOn(logger, 'write');
    const onLost = vi.fn();
    const queue = createObservationQueue({
      maxItems: 1, maxBytes: 1_000, companionId: 'companion-a', onLost,
    });

    const failed = queue.run('message', async () => { throw new Error('store is away'); }, 10, 'envelope-1');
    await queue.run('message', async () => 'never', 10, 'envelope-2');
    await failed;

    const lines = written.mock.calls.map(([info]) => info as Record<string, unknown>);
    written.mockRestore();
    const lost = { purpose: 'message', companionId: 'companion-a' };
    expect(lines).toEqual([
      expect.objectContaining({
        ...lost, message: 'CogSec observation dropped', envelopeId: 'envelope-2', reason: 'queue_full',
      }),
      expect.objectContaining({
        ...lost, message: 'CogSec observation failed', envelopeId: 'envelope-1', error: new Error('store is away'),
      }),
    ]);
    expect(onLost.mock.calls).toEqual([
      ['message', 'dropped', 'queue_full'],
      ['message', 'failed', 'store is away'],
    ]);
  });

  it('names the turn of what it loses where there is no envelope', async () => {
    const written = vi.spyOn(logger, 'write');
    const queue = createObservationQueue({ ...UNBOUNDED, maxItems: 0 });

    await queue.run('delivery', async () => 'never', 0, undefined, 'turn-1');

    const lines = written.mock.calls.map(([info]) => info as Record<string, unknown>);
    written.mockRestore();
    expect(lines).toEqual([expect.objectContaining({ purpose: 'delivery', turnId: 'turn-1' })]);
  });

  it('gives a shared pool one observation at a time', async () => {
    const first = controlled('first');
    const execute = vi.fn(<T>(observe: () => Promise<T>) => observe());
    const queue = createObservationQueue({ ...UNBOUNDED, execute });

    const firstResult = queue.run('message', first.observe);
    const secondResult = queue.run('message', async () => 'second');
    await vi.waitFor(() => { expect(first.started()).toBe(true); });
    expect(execute).toHaveBeenCalledTimes(1);

    first.finish();
    await expect(firstResult).resolves.toBe('first');
    await expect(secondResult).resolves.toBe('second');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('settles once nothing is open, including what was added meanwhile', async () => {
    const queue = createObservationQueue(UNBOUNDED);
    const seen: string[] = [];

    void queue.run('message', async () => {
      seen.push('first');
      void queue.run('message', async () => { seen.push('second'); });
    });
    await queue.settled();

    expect(seen).toEqual(['first', 'second']);
  });

  it('tells whoever waits for room whether there will be any', async () => {
    const queue = createObservationQueue(UNBOUNDED);
    await expect(queue.settled()).resolves.toBe(true);

    const closed = queue.close(60_000);

    await expect(queue.settled()).resolves.toBe(false);
    await closed;
  });

  it('lets whoever waits for an observation act on its end before a shutdown goes on', async () => {
    const queue = createObservationQueue(UNBOUNDED);
    let written = false;
    void queue.run('message', async () => 'checked').then(async () => {
      for (let step = 0; step < 20; step += 1) await Promise.resolve();
      written = true;
    });

    await queue.close(1_000);

    expect(written).toBe(true);
  });

  it('takes no time for a shutdown when nothing is open', async () => {
    let nextTurn = false;
    setImmediate(() => { nextTurn = true; });

    await createObservationQueue(UNBOUNDED).close(1_000);

    expect(nextTurn).toBe(false);
  });

  it('does not hold up a shutdown, ends what is still open and takes nothing new afterwards', async () => {
    const queue = createObservationQueue(UNBOUNDED);
    const hanging = vi.fn(() => new Promise<string>(() => undefined));
    const ends: unknown[] = [];
    void queue.run('image', hanging).then(end => { ends.push(end); });
    await vi.waitFor(() => { expect(hanging).toHaveBeenCalled(); });

    await queue.close(1);
    expect(ends).toEqual([null]);
    const late = vi.fn(async () => 'late');
    await expect(queue.run('message', late)).resolves.toBeNull();

    expect(late).not.toHaveBeenCalled();
  });

  it('names a check that fails while a shutdown still waits for it', async () => {
    const written = vi.spyOn(logger, 'write');
    const onLost = vi.fn();
    const queue = createObservationQueue({ ...UNBOUNDED, onLost });
    const store = controlled('answered');
    const failing = queue.run('message', async () => {
      await store.observe();
      throw new Error('store is away');
    });
    await vi.waitFor(() => { expect(store.started()).toBe(true); });

    const closed = queue.close(60_000);
    store.finish();
    await failing;
    await closed;

    const lines = written.mock.calls.map(([info]) => info as Record<string, unknown>);
    written.mockRestore();
    expect(lines).toEqual([expect.objectContaining({ message: 'CogSec observation failed' })]);
    expect(onLost).not.toHaveBeenCalled();
  });

  it('starts nothing more once a shutdown has stopped waiting', async () => {
    const queue = createObservationQueue(UNBOUNDED);
    const running = controlled('running');
    const waiting = vi.fn(async () => 'against a closed store');
    void queue.run('message', running.observe);
    const left = queue.run('message', waiting);
    await vi.waitFor(() => { expect(running.started()).toBe(true); });

    await queue.close(1);
    running.finish();

    await expect(left).resolves.toBeNull();
    expect(waiting).not.toHaveBeenCalled();
  });

  it('closes once, however often it is told to', async () => {
    const written = vi.spyOn(logger, 'write');
    const queue = createObservationQueue(UNBOUNDED);
    void queue.run('image', () => new Promise<string>(() => undefined));

    const closed = queue.close(1);
    expect(queue.close(1)).toBe(closed);
    await closed;

    const lines = written.mock.calls.map(([info]) => info as Record<string, unknown>);
    written.mockRestore();
    expect(lines).toEqual([expect.objectContaining({ openItems: 1 })]);
  });
});
