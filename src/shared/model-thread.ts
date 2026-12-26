import { availableParallelism, cpus } from 'node:os';
import { Worker } from 'node:worker_threads';
import { createComponentLogger } from './logger.js';
import { toErrorMessage } from './utils/errors.js';

const log = createComponentLogger('ModelThread');

interface ModelThreadOptions {
  /** The kind of pipeline transformers.js builds around the model. */
  task: string;
  model: string;
  dtype: string;
  cacheDir?: string;
  /** Test seam: address of a module that stands in for transformers.js. */
  library?: string;
}

/** Asks the model about one text; a tensor arrives as its numbers and its shape. */
export type ModelThread = (text: string, options: Record<string, unknown>) => Promise<unknown>;

type Reply = { id: number | null } & ({ output: unknown } | { error: unknown });

// Evaluated as text, so it runs alike from source, from the bundled processes
// and from the published core package. The two bits of the state say that the
// library is at work (1) and that the process ends (2).
const MODEL_THREAD_SOURCE = String.raw`
const { on } = require('node:events');
const { parentPort, workerData } = require('node:worker_threads');
const state = new Int32Array(workerData.state);

async function undisturbed(work) {
  if (Atomics.or(state, 0, 1) === 2) await new Promise(() => {});
  try {
    return await work();
  } finally {
    Atomics.and(state, 0, 2);
    Atomics.notify(state, 0);
  }
}

async function load() {
  const { pipeline, env } = await import(workerData.library);
  if (workerData.cacheDir) env.cacheDir = workerData.cacheDir;
  return await pipeline(workerData.task, workerData.model, workerData.load);
}

process.on('unhandledRejection', (error) => { parentPort.postMessage({ id: null, error }); });

(async () => {
  let run;
  for await (const [{ id, text, options }] of on(parentPort, 'message')) {
    try {
      const output = await undisturbed(async () => {
        run ??= await load();
        return await run(text, options);
      });
      parentPort.postMessage({ id, output: output.dims ? { data: output.data, dims: output.dims } : output });
    } catch (error) {
      parentPort.postMessage({ id, error });
    }
  }
})();
`;

/**
 * ONNX Runtime starts a thread for every core it sees, and these go on turning
 * while they wait for the next piece of work. In a container it sees the cores
 * of the machine, not the share the process may use: the turning alone uses that
 * share up, and then the system stops the whole process until the next period.
 */
function sessionOptions(): Record<string, unknown> {
  const allowed = availableParallelism();
  return {
    ...(allowed < cpus().length ? { intraOpNumThreads: allowed } : {}),
    extra: { session: { intra_op: { allow_spinning: '0' } } },
  };
}

function startThread(options: ModelThreadOptions): ModelThread {
  log.info(`Loading model ${options.model}`);
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(MODEL_THREAD_SOURCE, {
    eval: true,
    workerData: {
      state: state.buffer,
      library: options.library ?? import.meta.resolve('@huggingface/transformers'),
      task: options.task,
      model: options.model,
      cacheDir: options.cacheDir,
      load: { dtype: options.dtype, session_options: sessionOptions() },
    },
  });
  // Node stops its threads when the process ends, and the native library answers
  // that by aborting the process if it happens in the middle of its work. A text
  // is done long before the two seconds; a model still being downloaded is not.
  process.on('exit', () => {
    if (Atomics.or(state, 0, 2) === 1) Atomics.wait(state, 0, 3, 2_000);
  });

  const waiting = new Map<Reply['id'], PromiseWithResolvers<unknown>>();
  worker.on('message', (reply: Reply) => {
    const call = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (waiting.size === 0) worker.unref();
    if ('output' in reply) call?.resolve(reply.output);
    else if (call) call.reject(reply.error);
    else log.error(`Unhandled rejection in the thread of model ${options.model}`, { error: toErrorMessage(reply.error) });
  });

  let lastId = 0;
  return async (text, callOptions) => {
    const id = ++lastId;
    worker.postMessage({ id, text, options: callOptions });
    // An idle model does not keep a script from ending, a text that waits does.
    worker.ref();
    const call = Promise.withResolvers<unknown>();
    waiting.set(id, call);
    return await call.promise;
  };
}

/**
 * A small model of transformers.js on a thread of its own. The runtime computes
 * on the thread that asks, so on the main thread nothing else in the process
 * would move until a text is done. The thread starts with the first text and
 * stays: the native library cannot be loaded a second time once its thread has
 * ended. A model that could not be loaded is tried again with the next text, and
 * an uncaught error in the thread is one of the process, as on the main thread.
 */
export function createModelThread(options: ModelThreadOptions): ModelThread {
  let thread: ModelThread | undefined;
  return async (text, callOptions) => {
    thread ??= startThread(options);
    return await thread(text, callOptions);
  };
}
