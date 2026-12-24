import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The size of the kernel's sockaddr_un.sun_path, closing NUL included. A path that
// does not fit fails in listen with a bare EINVAL that does not mention its length.
const SUN_PATH_BYTES = 108;

export function assertSocketPathFits(socketPath: string): void {
  const bytes = Buffer.byteLength(socketPath);
  if (bytes >= SUN_PATH_BYTES) {
    throw new Error(
      `Unix socket path is ${bytes} bytes, the limit is ${SUN_PATH_BYTES - 1}: ${socketPath}. `
      + 'Use a shorter temp directory.',
    );
  }
}

/** A temp directory for a harness that listens below it. Refuses before it creates anything. */
export function mkdtempForSockets(prefix: string, longestSocketName: string): string {
  const template = join(tmpdir(), prefix);
  // mkdtemp appends six characters.
  assertSocketPathFits(join(`${template}XXXXXX`, longestSocketName));
  return mkdtempSync(template);
}
