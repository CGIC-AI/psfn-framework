import { createHash, Hash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { plantFifo } from '../../test-support/planted-fifo.js';
import {
  copyFileWithDigest,
  hashFile,
  removeTree,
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
  vi.restoreAllMocks();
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

/** Runs `change` when a copy has read its first piece, and notes how long every piece is. */
function afterTheFirstPiece(change: () => void): number[] {
  const pieceLengths: number[] = [];
  const update = Reflect.get(Hash.prototype, 'update') as (this: Hash, piece: Buffer) => Hash;
  vi.spyOn(Hash.prototype, 'update').mockImplementation(function (this: Hash, piece) {
    if (pieceLengths.push(piece.length) === 1) change();
    return update.call(this, piece as Buffer);
  });
  return pieceLengths;
}

describe('copyFileWithDigest', () => {
  it('answers with the digest of the copy, for an empty file as for a long one', async () => {
    const directory = restrictiveUmask();
    for (const [name, content] of Object.entries({
      empty: Buffer.alloc(0),
      short: Buffer.from('short'),
      long: randomBytes(2_500_000),
    })) {
      const source = join(directory, name);
      writeFileSync(source, content);
      await expect(copyFileWithDigest(source, `${source}.copy`)).resolves
        .toEqual({ sha256: sha256(content), sizeBytes: content.length });
      expect(readFileSync(`${source}.copy`).equals(content)).toBe(true);
    }
  });

  it('holds only a small piece of a long file at a time', async () => {
    const source = join(restrictiveUmask(), 'long');
    writeFileSync(source, randomBytes(3_000_000));
    const pieceLengths = afterTheFirstPiece(() => undefined);
    await copyFileWithDigest(source, `${source}.copy`);
    expect(pieceLengths.reduce((sum, length) => sum + length, 0)).toBe(3_000_000);
    expect(Math.max(...pieceLengths)).toBeLessThan(1_000_000);
  });

  it('keeps the rights, whatever the umask', async () => {
    const source = join(restrictiveUmask(), 'tool');
    writeFileSync(source, 'run\n');
    for (const mode of [0o777, 0o640, 0o400]) {
      chmodSync(source, mode);
      await copyFileWithDigest(source, `${source}.${mode}`);
      expect(statSync(`${source}.${mode}`).mode & 0o7777).toBe(mode);
    }
  });

  it('ends where a journal ended at the start, although it grows meanwhile', async () => {
    const source = join(restrictiveUmask(), 'journal.jsonl');
    const lines = '{"line":true}\n'.repeat(100_000);
    writeFileSync(source, lines);
    afterTheFirstPiece(() => appendFileSync(source, '{"line":'));
    const { sizeBytes } = await copyFileWithDigest(source, `${source}.copy`);
    expect(sizeBytes).toBe(lines.length);
    expect(readFileSync(`${source}.copy`, 'utf8')).toBe(lines);
  });

  it('describes what it has when the file is cut short meanwhile', async () => {
    const source = join(restrictiveUmask(), 'long');
    writeFileSync(source, randomBytes(2_000_000));
    afterTheFirstPiece(() => truncateSync(source, 10));
    const digest = await copyFileWithDigest(source, `${source}.copy`);
    vi.restoreAllMocks();
    const copy = readFileSync(`${source}.copy`);
    expect(copy.length).toBeLessThan(2_000_000);
    expect(digest).toEqual({ sha256: sha256(copy), sizeBytes: copy.length });
  });

  it('writes over nothing', async () => {
    const source = join(restrictiveUmask(), 'new');
    writeFileSync(source, 'new');
    writeFileSync(`${source}.copy`, 'old');
    await expect(copyFileWithDigest(source, `${source}.copy`)).rejects.toThrow('EEXIST');
    expect(readFileSync(`${source}.copy`, 'utf8')).toBe('old');
  });

  it('follows a link only where the caller expects one', async () => {
    const directory = restrictiveUmask();
    const link = join(directory, 'link');
    writeFileSync(join(directory, 'target'), 'target');
    symlinkSync(join(directory, 'target'), link);
    await expect(copyFileWithDigest(link, `${link}.copy`)).rejects.toThrow('ELOOP');
    expect(existsSync(`${link}.copy`)).toBe(false);
    await copyFileWithDigest(link, `${link}.copy`, { followLinks: true });
    expect(readFileSync(`${link}.copy`, 'utf8')).toBe('target');
  });

  it('refuses a named pipe instead of waiting for somebody to write into it', async () => {
    const pipe = join(restrictiveUmask(), 'pipe');
    plantFifo(pipe);
    await expect(copyFileWithDigest(pipe, `${pipe}.copy`)).rejects.toThrow('Not a regular file');
    expect(existsSync(`${pipe}.copy`)).toBe(false);
  });
});

describe('removeTree', () => {
  it('removes everything below, and links without what they point to', async () => {
    const directory = restrictiveUmask();
    const tree = join(directory, 'tree');
    mkdirSync(join(tree, 'one', 'two'), { recursive: true });
    mkdirSync(join(tree, 'empty'));
    writeFileSync(join(directory, 'kept'), 'kept');
    writeFileSync(join(tree, 'one', 'two', 'read-only'), 'gone', { mode: 0o400 });
    symlinkSync(directory, join(tree, 'one', 'link'));
    await removeTree(tree);
    expect(readdirSync(directory)).toEqual(['kept']);
  });
});
