// The first code of a process. No imports in here: whatever this file pulled in would have to be loaded
// before a stop signal is heard. In a container the process is number 1, and the kernel drops SIGTERM for
// it as long as nobody listens: a pod replaced in its first seconds would live on for the grace period.

/** Logs carry no error text, so this line names the command that prints a refused owner file and why. */
export const FATAL_ERROR_MESSAGE = 'Fatal error; if startup stopped here, run preflight-startup-owner-files to see which setting it refused';

const STOP_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

// Nothing to wind down yet: Postgres rolls back what is open, and this runs between two steps of the
// start, never in the middle of a synchronous write.
function stopAtOnce(signal: NodeJS.Signals): void {
  console.log(`Received ${signal} during startup, stopping at once`);
  process.exit(0);
}

/**
 * Node hands a signal over between two turns of the event loop, and it loads all the code of a process
 * without one. The first step may still belong to the turn we are in, the second is behind a whole one.
 */
function pendingSignalsHeard(): Promise<void> {
  return new Promise(resolve => { setImmediate(() => setImmediate(resolve)); });
}

/** Listens for a stop signal first, loads the code of the process after that and starts it last. */
export async function startProcess(importMain: () => Promise<{ start: () => void }>): Promise<void> {
  for (const signal of STOP_SIGNALS) process.on(signal, stopAtOnce);
  try {
    await pendingSignalsHeard();
    const { start } = await importMain();
    await pendingSignalsHeard();
    start();
  } catch (error) {
    console.error(FATAL_ERROR_MESSAGE, error);
    process.exit(1);
  }
}

/** For a main.ts, which starts nothing by itself: run in place of its entry it would end with code 0. */
export function refuseDirectStart(): void {
  if (!process.argv[1]?.endsWith('/main.ts')) return;
  console.error(`${process.argv[1]} starts nothing by itself, run the entry.ts beside it`);
  process.exit(1);
}

/** For the real handlers, once they are in place. */
export function releaseEarlyStop(): void {
  for (const signal of STOP_SIGNALS) process.off(signal, stopAtOnce);
}
