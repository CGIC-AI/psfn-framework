import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertSocketPathFits, mkdtempForSockets } from './unix-socket-path.js';

/** The error code of a real listen on this path, or null when it worked. */
async function listenErrorCode(socketPath: string): Promise<string | null> {
  const server = createServer();
  return await new Promise((resolve) => {
    server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
    server.listen(socketPath, () => server.close(() => resolve(null)));
  });
}

describe('Unix socket path length', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sock-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('accepts the longest path listen is sure to bind and refuses what it cannot', async () => {
    const longest = join(dir, 's'.repeat(107 - Buffer.byteLength(dir) - 1));

    expect(await listenErrorCode(longest)).toBeNull();
    expect(() => { assertSocketPathFits(longest); }).not.toThrow();

    expect(() => { assertSocketPathFits(`${longest}s`); }).toThrow(
      `Unix socket path is 108 bytes, the limit is 107: ${longest}s. Use a shorter temp directory.`,
    );
    // Linux still binds 108 bytes, without the closing NUL. From 109 on it is
    // the EINVAL that this check is there to explain.
    expect(await listenErrorCode(`${longest}ss`)).toBe('EINVAL');
  });

  it('counts bytes, not characters', () => {
    expect(() => { assertSocketPathFits(`/${'ü'.repeat(60)}`); }).toThrow(/is 121 bytes/);
  });

  it('creates the directory only if its longest socket will fit', () => {
    vi.stubEnv('TMPDIR', dir);
    const room = 107 - Buffer.byteLength(join(dir, 'h-XXXXXX', 'x')) + 1;

    expect(() => mkdtempForSockets('h-', 's'.repeat(room + 1))).toThrow(/is 108 bytes/);
    expect(readdirSync(dir)).toEqual([]);

    const made = mkdtempForSockets('h-', 's'.repeat(room));
    expect(readdirSync(dir)).toHaveLength(1);
    expect(Buffer.byteLength(join(made, 's'.repeat(room)))).toBe(107);
  });
});
