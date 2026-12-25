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

/** Listens for a stop signal first and loads the code of the process after that. */
export function startProcess(importMain: () => Promise<unknown>): void {
  for (const signal of STOP_SIGNALS) process.on(signal, stopAtOnce);
  // Node loads all of it without a turn of the event loop: a signal that is already here is heard before,
  // one that comes meanwhile right after.
  setImmediate(() => {
    importMain().catch((error: unknown) => {
      console.error(FATAL_ERROR_MESSAGE, error);
      process.exit(1);
    });
  });
}

/** For the real handlers, once they are in place. */
export function releaseEarlyStop(): void {
  for (const signal of STOP_SIGNALS) process.off(signal, stopAtOnce);
}
