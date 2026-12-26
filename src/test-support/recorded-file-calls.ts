type NodeFs = typeof import('node:fs');

/** What the code under test did since the last `clear`, in order, by path. */
export const fileCalls = {
  opened: [] as string[],
  listed: [] as string[],
  clear(): void {
    fileCalls.opened.length = 0;
    fileCalls.listed.length = 0;
  },
};

/**
 * The real `node:fs` that also writes down every file it opens and every folder
 * it lists. A guard against one file or one listing per item compares the calls
 * for a small set with the calls for a large one.
 *
 *     vi.mock('node:fs', async (importOriginal) => {
 *       const { recordFileCalls } = await import('../test-support/recorded-file-calls.js');
 *       return recordFileCalls(await importOriginal<typeof import('node:fs')>());
 *     });
 */
export function recordFileCalls(actual: NodeFs): NodeFs {
  const recorded = <T extends (...args: never[]) => unknown>(call: T, seen: string[]): T => (
    ((...args: Parameters<T>): unknown => {
      // A descriptor was written down when its file was opened.
      if (typeof args[0] !== 'number') seen.push(String(args[0]));
      return call(...args);
    }) as T
  );
  return {
    ...actual,
    openSync: recorded(actual.openSync, fileCalls.opened),
    readFileSync: recorded(actual.readFileSync, fileCalls.opened),
    readdirSync: recorded(actual.readdirSync, fileCalls.listed),
  };
}
