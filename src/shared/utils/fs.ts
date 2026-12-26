import { createHash } from 'node:crypto';
import {
  closeSync,
  chmodSync,
  constants,
  createReadStream,
  existsSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type DurableWriteStage = 'after_file_sync' | 'after_publish' | 'after_directory_sync';

export interface DurableWriteOptions {
  /** Publish without replacing any existing final path. */
  exclusive?: boolean;
  /**
   * Exact POSIX mode for the newly published file; defaults to owner-only.
   * Applied with fchmod after create so the process umask cannot narrow it.
   */
  mode?: number;
  faultInjection?: (stage: DurableWriteStage, path: string) => void;
}

export interface FileDigest {
  sha256: string;
  sizeBytes: number;
}

/** Reads the file piece by piece: a large one neither fills the memory nor holds up the process. */
export async function hashFile(path: string): Promise<FileDigest> {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const piece of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(piece);
    sizeBytes += piece.length;
  }
  return { sha256: hash.digest('hex'), sizeBytes };
}

export function fsyncDirectorySync(path: string): void {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Flushes a completed tree bottom-up so a later directory rename can publish it durably. */
export function fsyncTreeSync(path: string): void {
  const stats = lstatSync(path);
  if (stats.isDirectory()) {
    for (const entry of readdirSync(path)) fsyncTreeSync(join(path, entry));
    fsyncDirectorySync(path);
    return;
  }
  if (!stats.isFile()) throw new Error(`Durable tree contains a non-regular entry: ${path}`);
  const descriptor = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export function ensureDirectoryDurableSync(path: string): void {
  if (existsSync(path)) return;
  const parent = dirname(path);
  if (parent !== path) ensureDirectoryDurableSync(parent);
  try {
    mkdirSync(path);
    fsyncDirectorySync(parent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function temporaryPathBeside(path: string): string {
  return `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
}

export function writeFileDurableAtomicSync(
  path: string,
  content: string | Buffer,
  options: DurableWriteOptions = {},
): void {
  const parent = dirname(path);
  ensureDirectoryDurableSync(parent);
  const temporary = temporaryPathBeside(path);
  let descriptor: number | null = null;
  try {
    const mode = options.mode ?? 0o600;
    descriptor = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      mode,
    );
    // open(2) masks the requested mode with the process umask; a canonical
    // owner-file mode must be published exactly, whatever the umask.
    fchmodSync(descriptor, mode);
    writeFileSync(descriptor, content);
    fsyncSync(descriptor);
    options.faultInjection?.('after_file_sync', path);
    closeSync(descriptor);
    descriptor = null;
    if (options.exclusive) {
      linkSync(temporary, path);
      unlinkSync(temporary);
    } else {
      renameSync(temporary, path);
    }
    options.faultInjection?.('after_publish', path);
    fsyncDirectorySync(parent);
    options.faultInjection?.('after_directory_sync', path);
  } catch (error) {
    if (descriptor !== null) {
      try { closeSync(descriptor); } catch { /* best-effort cleanup */ }
    }
    try { unlinkSync(temporary); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/**
 * {@link writeFileDurableAtomicSync} for a file too long to be built in memory
 * and written in one go. Answers with the digest of what it was given, so that
 * a later read of the file proves what the disk has kept.
 */
export async function writeFileDurableAtomic(
  path: string,
  pieces: AsyncIterable<string>,
): Promise<FileDigest> {
  const parent = dirname(path);
  ensureDirectoryDurableSync(parent);
  const temporary = temporaryPathBeside(path);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  try {
    const file = await open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    try {
      await file.chmod(0o600);
      for await (const piece of pieces) {
        const bytes = Buffer.from(piece);
        hash.update(bytes);
        sizeBytes += bytes.length;
        await file.writeFile(bytes);
      }
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    const directory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return { sha256: hash.digest('hex'), sizeBytes };
}

export function unlinkDurableSync(path: string): void {
  unlinkSync(path);
  fsyncDirectorySync(dirname(path));
}

export interface WriteJsonAtomicOptions {
  space?: number;
  trailingNewline?: boolean;
  mode?: number;
}

export function writeJsonAtomic(path: string, value: unknown, options: WriteJsonAtomicOptions = {}): void {
  mkdirSync(dirname(path), { recursive: true });

  const space = options.space ?? 2;
  const trailingNewline = options.trailingNewline ?? true;
  const tmpPath = temporaryPathBeside(path);
  const body = JSON.stringify(value, null, space);
  const payload = trailingNewline ? `${body}\n` : body;

  try {
    writeFileSync(tmpPath, payload, {
      encoding: 'utf-8',
      ...(options.mode === undefined ? {} : { mode: options.mode }),
    });
    // The create mode is umask-masked; an explicit mode must be exact.
    if (options.mode !== undefined) chmodSync(tmpPath, options.mode);
    renameSync(tmpPath, path);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
}
