import { readdirSync, readlinkSync } from 'node:fs';

/** How many files and folders below `folder` this process holds open. */
export function openFilesBelow(folder: string): number {
  return readdirSync('/proc/self/fd').filter((descriptor) => {
    try {
      return readlinkSync(`/proc/self/fd/${descriptor}`).startsWith(folder);
    } catch {
      return false;
    }
  }).length;
}
