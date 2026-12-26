import { threadId, Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelThread, type ModelThread } from './model-thread.js';

const cores = vi.hoisted(() => ({ allowed: 48 }));
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  cpus: () => Array.from({ length: 48 }),
  availableParallelism: () => cores.allowed,
}));

// Stands in for transformers.js and runs where the library would run: a call
// answers with the thread that computed it and with everything it was given.
const LIBRARY = `data:text/javascript,${encodeURIComponent(`
  import { threadId } from 'node:worker_threads';
  export const env = { cacheDir: 'as shipped' };
  const mark = (flags, index) => { Atomics.store(flags, index, 1); Atomics.notify(flags, index); };
  let loads = 0;
  export async function pipeline(task, model, load) {
    loads += 1;
    if (model === 'lab/late-model' && loads === 1) throw new Error('the model has not arrived yet');
    return async (text, options) => {
      if (text === 'refused') throw new RangeError('this text cannot be read');
      if (text === 'stray') void Promise.reject(new Error('nobody waits for this'));
      if (text === 'tensor') return { dims: [1, 2], data: Float32Array.of(0.5, 0.25), dispose() {} };
      if (text === 'native work') {
        mark(options.flags, 0);
        Atomics.wait(options.flags, 2, 0, 20);
        mark(options.flags, 1);
      }
      return { threadId, loads, token: process.env.HF_TOKEN, task, model, load, cacheDir: env.cacheDir, text, options };
    };
  }
`)}`;

function modelThread(model = 'lab/small-model'): ModelThread {
  return createModelThread({ task: 'feature-extraction', model, dtype: 'fp32', cacheDir: '/models', library: LIBRARY });
}

describe('a local model on a thread of its own', () => {
  const ask = modelThread();

  afterEach(() => {
    cores.allowed = 48;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('computes beside the thread that asks and loads the model once', async () => {
    const first = await ask('a kettle', { pooling: 'mean' });
    const second = await ask('a lamp', { pooling: 'mean' });

    expect(first).toMatchObject({
      task: 'feature-extraction', model: 'lab/small-model', load: { dtype: 'fp32' },
      cacheDir: '/models', text: 'a kettle', options: { pooling: 'mean' },
    });
    const { threadId: computedOn } = first as { threadId: number };
    expect(computedOn).not.toBe(threadId);
    expect(second).toMatchObject({ threadId: computedOn, loads: 1, text: 'a lamp' });
  });

  it('starts with the first text, in the environment of that moment', async () => {
    vi.stubEnv('HF_TOKEN', 'before');
    const late = modelThread();
    vi.stubEnv('HF_TOKEN', 'resolved meanwhile');
    await expect(late('a kettle', {})).resolves.toMatchObject({ token: 'resolved meanwhile' });
  });

  it.each([
    ['as many threads as the process may use', 2, { intraOpNumThreads: 2 }],
    ['the threads of the runtime when every core may be used', 48, {}],
  ])('computes with %s, and none of them turns while it waits', async (_name, allowed, threads) => {
    cores.allowed = allowed;
    const { load } = await modelThread()('a kettle', {}) as { load: unknown };
    expect(load).toEqual({
      dtype: 'fp32',
      session_options: { ...threads, extra: { session: { intra_op: { allow_spinning: '0' } } } },
    });
  });

  it('hands over a tensor as its numbers and its shape', async () => {
    await expect(ask('tensor', {})).resolves.toEqual({ dims: [1, 2], data: Float32Array.of(0.5, 0.25) });
  });

  it('fails only the text the model refuses', async () => {
    const [before, refused, after] = await Promise.allSettled([ask('one', {}), ask('refused', {}), ask('two', {})]);

    expect(before).toMatchObject({ status: 'fulfilled', value: { text: 'one' } });
    expect(refused).toMatchObject({ status: 'rejected', reason: new RangeError('this text cannot be read') });
    expect(after).toMatchObject({ status: 'fulfilled', value: { text: 'two' } });
  });

  // The native library registers itself once per process: when its only thread
  // has ended, no other thread can load it again.
  it('loads the model again in the same thread when it could not be loaded', async () => {
    const late = modelThread('lab/late-model');
    await expect(late('one', {})).rejects.toThrow('the model has not arrived yet');
    await expect(late('two', {})).resolves.toMatchObject({ loads: 2, text: 'two' });
  });

  it('outlives a rejection inside the library that nobody waits for', async () => {
    const { threadId: computedOn } = await ask('stray', {}) as { threadId: number };
    await expect(ask('two', {})).resolves.toMatchObject({ threadId: computedOn, loads: 1, text: 'two' });
  });

  it('keeps the process alive only while a text waits', async () => {
    const held: boolean[] = [];
    vi.spyOn(Worker.prototype, 'ref').mockImplementation(() => { held.push(true); });
    vi.spyOn(Worker.prototype, 'unref').mockImplementation(() => { held.push(false); });

    await Promise.all([ask('one', {}), ask('two', {})]);
    expect(held).toEqual([true, true, false]);
  });

  it('lets a process end only between two texts', async () => {
    const others = process.listeners('exit');
    const last = modelThread();
    await last('one', {});
    const [atExit] = process.listeners('exit').filter(listener => !others.includes(listener));
    const flags = (): Int32Array => new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
    const [running, next] = [flags(), flags()];

    void last('native work', { flags: running });
    void last('native work', { flags: next });
    Atomics.wait(running, 0, 0);
    atExit?.(0);

    expect([...running]).toEqual([1, 1, 0]);
    expect([...next]).toEqual([0, 0, 0]);
  });
});
