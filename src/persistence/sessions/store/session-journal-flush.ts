import { statSync, type Stats } from 'node:fs';
import { dirname } from 'node:path';
import { fsyncDirectorySync, fsyncTreeSync } from '../../../shared/utils/fs.js';

/** The state in which each file, by path, was last forced onto the disk by this process. */
export type FlushedFiles = Map<string, Stats>;

/**
 * Forces the files of one conversation onto the disk. Waiting for the disk is
 * the slow part, so a file that has not changed since it was last forced is left
 * out: of a conversation in many files only the newest one is still written to.
 */
export function flushSessionJournalFiles(
  filePaths: readonly string[],
  flushed: FlushedFiles,
): void {
  const changed = new Map<string, Stats>();
  let hasNewName = false;
  for (const filePath of filePaths) {
    // Taken first: a line that comes in while the file is forced makes another state.
    const now = statSync(filePath);
    const before = flushed.get(filePath);
    const isSameFile = before?.dev === now.dev && before.ino === now.ino;
    if (
      isSameFile
      && before.size === now.size
      && before.mtimeMs === now.mtimeMs
      && before.ctimeMs === now.ctimeMs
    ) continue;
    fsyncTreeSync(filePath);
    changed.set(filePath, now);
    hasNewName ||= !isSameFile;
  }
  // The name of a file stands in its folder, which has to be forced as well.
  if (hasNewName) fsyncDirectorySync(dirname(filePaths[0]!));
  for (const [filePath, state] of changed) flushed.set(filePath, state);
}
