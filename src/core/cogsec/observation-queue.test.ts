import { describe, expect, it, vi } from 'vitest';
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
    await Promise.resolve();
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

  it('leaves the order to the executor it is given', async () => {
    const executed: string[] = [];
    const queue = createObservationQueue({
      ...UNBOUNDED,
      execute: async observe => { executed.push('pool'); return await observe(); },
    });

    await expect(queue.run('message', async () => 'checked')).resolves.toBe('checked');
    expect(executed).toEqual(['pool']);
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
});
