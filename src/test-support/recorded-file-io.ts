import fs from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

interface RecordedFileIo {
  bytesRead: number;
  bytesWritten: number;
}

type Call = (this: unknown, ...args: unknown[]) => unknown;

function sizeOf(content: unknown): number {
  return typeof content === 'string'
    ? Buffer.byteLength(content)
    : (content as { byteLength: number }).byteLength;
}

/**
 * Bytes this process reads from and writes to files while `work` runs. A guard
 * against reading a growing file as a whole compares the count for a small file
 * with the count for a large one.
 */
export async function recordFileIo(work: () => unknown): Promise<RecordedFileIo> {
  const io: RecordedFileIo = { bytesRead: 0, bytesWritten: 0 };
  const restore: Array<() => void> = [];
  // Node builds some of these functions on others; only the outermost call counts.
  let depth = 0;
  const record = (
    owner: object,
    name: string,
    count: (result: unknown, args: readonly unknown[]) => void,
  ): void => {
    const functions = owner as Record<string, Call>;
    const original = functions[name]!;
    functions[name] = function (this: unknown, ...args: unknown[]): unknown {
      depth += 1;
      let result: unknown;
      try {
        result = original.apply(this, args);
      } finally {
        depth -= 1;
      }
      if (depth > 0) return result;
      if (result instanceof Promise) {
        return result.then((value: unknown) => {
          count(value, args);
          return value;
        });
      }
      count(result, args);
      return result;
    };
    restore.push(() => { functions[name] = original; });
  };

  record(fs, 'readFileSync', result => { io.bytesRead += sizeOf(result); });
  record(fs, 'readSync', result => { io.bytesRead += result as number; });
  record(fs, 'writeFileSync', (_result, args) => { io.bytesWritten += sizeOf(args[1]); });
  record(fs, 'appendFileSync', (_result, args) => { io.bytesWritten += sizeOf(args[1]); });
  record(fs, 'writeSync', result => { io.bytesWritten += result as number; });
  const handle = await open('/dev/null');
  const handles = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  record(handles, 'read', result => { io.bytesRead += (result as { bytesRead: number }).bytesRead; });
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    for (const undo of restore) undo();
    syncBuiltinESMExports();
  }
  return io;
}
