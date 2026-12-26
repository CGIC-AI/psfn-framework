import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hashFile,
  writeFileDurableAtomic,
  writeFileDurableAtomicSync,
  writeJsonAtomic,
} from './fs.js';

/** What reaches the disk, in order: flushed files and folders, and the rename. */
const durableSteps = vi.hoisted((): string[] => []);
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const flush = handle.sync.bind(handle);
      handle.sync = async () => {
        await flush();
        durableSteps.push(`flush ${String(args[0])}`);
      };
      return handle;
    },
    rename: async (from: string, to: string) => {
      await fs.rename(from, to);
      durableSteps.push(`rename ${from} ${to}`);
    },
  };
});

let root: string | null = null;
let previousUmask: number | null = null;

afterEach(() => {
  if (previousUmask !== null) process.umask(previousUmask);
  previousUmask = null;
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
  durableSteps.length = 0;
});

function restrictiveUmask(): string {
  root = mkdtempSync(join(tmpdir(), 'durable-write-mode-'));
  // A restrictive operator/CI umask must not narrow a canonical owner mode.
  previousUmask = process.umask(0o027);
  return root;
}

describe('explicit file modes survive a restrictive umask', () => {
  it('publishes writeFileDurableAtomicSync output with the exact requested mode', () => {
    const path = join(restrictiveUmask(), 'owner.json');
    writeFileDurableAtomicSync(path, '{}\n', { mode: 0o644 });
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });

  it('publishes writeJsonAtomic output with the exact requested mode', () => {
    const path = join(restrictiveUmask(), 'owner.json');
    writeJsonAtomic(path, {}, { mode: 0o644 });
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });
});

async function* pieces(...content: string[]): AsyncGenerator<string> {
  for (const piece of content) {
    await Promise.resolve();
    yield piece;
  }
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

describe('writeFileDurableAtomic', () => {
  it('publishes the pieces as one owner-only file and answers with its digest', async () => {
    const directory = restrictiveUmask();
    const path = join(directory, 'long.json');
    const digest = await writeFileDurableAtomic(path, pieces('{"name":"', 'J\u00f6rg', '"}\n'));

    const written = readFileSync(path);
    expect(written.toString('utf8')).toBe('{"name":"J\u00f6rg"}\n');
    expect(digest).toEqual({ sha256: sha256(written), sizeBytes: written.length });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(directory)).toEqual(['long.json']);
  });

  it('flushes the file before it publishes it, and the folder afterwards', async () => {
    const directory = restrictiveUmask();
    const path = join(directory, 'long.json');
    await writeFileDurableAtomic(path, pieces('one', 'two'));

    const [flushFile, rename, flushFolder, ...more] = durableSteps;
    const temporary = flushFile?.replace('flush ', '') ?? '';
    expect(basename(temporary)).toMatch(/^long\.json\..+\.tmp$/u);
    expect(rename).toBe(`rename ${temporary} ${path}`);
    expect(flushFolder).toBe(`flush ${directory}`);
    expect(more).toEqual([]);
  });

  it('keeps the old file and leaves nothing behind when a piece fails', async () => {
    const directory = restrictiveUmask();
    const path = join(directory, 'long.json');
    writeFileSync(path, 'old');
    async function* failing(): AsyncGenerator<string> {
      yield* pieces('new');
      throw new Error('the source went away');
    }
    await expect(writeFileDurableAtomic(path, failing())).rejects.toThrow('the source went away');

    expect(readFileSync(path, 'utf8')).toBe('old');
    expect(readdirSync(directory)).toEqual(['long.json']);
  });
});

describe('hashFile', () => {
  it('answers with the digest and the size of the file', async () => {
    const path = join(restrictiveUmask(), 'dump');
    for (const content of [Buffer.alloc(0), randomBytes(2_500_000)]) {
      writeFileSync(path, content);
      await expect(hashFile(path)).resolves
        .toEqual({ sha256: sha256(content), sizeBytes: content.length });
    }
  });

  it('lets other work run while it reads', async () => {
    const path = join(restrictiveUmask(), 'dump');
    writeFileSync(path, randomBytes(8_000_000));
    let turns = 0;
    let hashing = true;
    const takeTurn = (): void => {
      if (!hashing) return;
      turns += 1;
      setImmediate(takeTurn);
    };
    takeTurn();
    await hashFile(path);
    hashing = false;
    expect(turns).toBeGreaterThan(5);
  });
});
