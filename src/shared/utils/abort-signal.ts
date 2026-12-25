export function combineAbortSignal(
  primary?: AbortSignal,
  secondary?: AbortSignal,
): AbortSignal | undefined {
  if (!primary) return secondary;
  if (!secondary) return primary;

  const abortSignalAny = (AbortSignal as unknown as {
    any?: (signals: AbortSignal[]) => AbortSignal;
  }).any;
  if (abortSignalAny) {
    return abortSignalAny([primary, secondary]);
  }

  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  primary.addEventListener('abort', onAbort, { once: true });
  secondary.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}

/** Waits for `event`, but no longer than until `signal` aborts. */
export async function settledOrAborted(event: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return;
  const aborted = Promise.withResolvers<void>();
  const stop = (): void => { aborted.resolve(); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    await Promise.race([event, aborted.promise]);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
