import { statSync } from 'node:fs';

/**
 * Differs from an earlier answer once the file has been written, replaced or
 * removed since. A write in place that keeps the size shows only in the times,
 * which the kernel counts in steps of a few milliseconds.
 */
export function readFileState(path: string): string {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats
    ? [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(':')
    : 'missing';
}
