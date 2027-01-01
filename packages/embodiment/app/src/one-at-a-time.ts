/**
 * Does one thing after the other. Whoever comes ends what is under way: that hears it from its signal, and the next
 * one begins as soon as it has let go of everything. So nobody who was slow changes what has come since.
 */
export class OneAtATime {
  private current = new AbortController();
  private last: Promise<void> = Promise.resolve();

  run(task: (signal: AbortSignal) => Promise<void>): Promise<void> {
    this.current.abort();
    const { signal } = this.current = new AbortController();
    const result = this.last.then(() => task(signal));
    this.last = result.catch(() => undefined);
    return result;
  }
}

/** Waits no longer than the signal allows, also for something that knows nothing of signals. */
export function unlessAborted<Value>(signal: AbortSignal, promise: Promise<Value>): Promise<Value> {
  return new Promise((done, failed) => {
    const abort = (): void => { failed(signal.reason as Error); };
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(done, failed).finally(() => { signal.removeEventListener('abort', abort); });
  });
}
