import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { toErrorMessage } from './errors.js';

const PIECE_BYTES = 64 * 1024;

export interface MaterializedContainedFile {
  canonicalPath: string;
  stats: Stats;
  bytes: Buffer | null;
}

export interface MaterializeContainedFileOptions {
  path: string;
  root: string;
  /** Files above this size are validated but not read into memory. Without it none is read. */
  readMaxBytes?: number;
  /** Deterministic race seam used by regression tests. */
  beforeOpen?: () => void;
  /** Reject files with another hard-link name, even when both names are contained. */
  requireSingleLink?: boolean;
}

export interface OpenedContainedFile {
  handle: FileHandle;
  canonicalPath: string;
  stats: Stats;
}

function isStrictSubpath(candidate: string, root: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return Boolean(pathFromRoot)
    && pathFromRoot !== '..'
    && !pathFromRoot.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    && !isAbsolute(pathFromRoot);
}

/** An fs error names the path in its message. Only its code may travel on, never the error itself. */
export function reasonWithoutPath(error: unknown): string {
  const { code } = error as NodeJS.ErrnoException;
  return typeof code === 'string' ? code : toErrorMessage(error);
}

/** Same inode, and nobody has written to it in between. */
export function sameFile(before: Stats, after: Stats): boolean {
  return sameContent(before, after)
    && before.ctimeMs === after.ctimeMs
    && before.nlink === after.nlink;
}

/**
 * The same over a longer time, in which a volume may be mounted again: that sets the owner of every file on it once
 * more, and with it the time of the last change to the inode.
 */
export function sameContent(before: Stats, after: Stats): boolean {
  return before.dev === after.dev
    && before.ino === after.ino
    && before.size === after.size
    && before.mtimeMs === after.mtimeMs;
}

function openFlags(): number {
  const noFollow = constants.O_NOFOLLOW;
  if (typeof noFollow !== 'number') {
    throw new Error('Contained file materialization requires O_NOFOLLOW support');
  }
  // O_NONBLOCK keeps a planted FIFO from blocking before fstat() rejects it.
  return constants.O_RDONLY | noFollow | constants.O_NONBLOCK;
}

function assertContained(stats: Stats, canonicalPath: string, canonicalRoot: string): void {
  if (!stats.isFile()) throw new Error('Contained file source must be a regular file');
  if (!isStrictSubpath(canonicalPath, canonicalRoot)) {
    throw new Error('Contained file source resolves outside its authenticated root');
  }
}

/**
 * Opens first, then validates the actual opened descriptor through `/proc` and
 * reads that same descriptor. `O_NOFOLLOW` rejects a final-component symlink;
 * descriptor canonicalization also catches parent-directory swaps.
 */
export function materializeContainedFileSync(
  options: MaterializeContainedFileOptions,
): MaterializedContainedFile {
  const flags = openFlags();
  const requestedPath = resolve(options.path);
  const canonicalRoot = realpathSync(resolve(options.root));
  options.beforeOpen?.();

  const descriptor = openSync(requestedPath, flags);
  let operationError: unknown;
  let result: MaterializedContainedFile | undefined;
  try {
    const before = fstatSync(descriptor);
    const canonicalPath = realpathSync(`/proc/self/fd/${descriptor}`);
    assertContained(before, canonicalPath, canonicalRoot);
    if (options.requireSingleLink && before.nlink !== 1) {
      throw new Error('Contained file source has an unrecorded hard-link alias');
    }
    let bytes: Buffer | null = null;
    if (options.readMaxBytes !== undefined && before.size <= options.readMaxBytes) {
      bytes = Buffer.allocUnsafe(before.size);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const bytesRead = readSync(descriptor, bytes, offset, bytes.byteLength - offset, offset);
        if (bytesRead === 0) {
          throw new Error('Contained file source changed while it was being materialized');
        }
        offset += bytesRead;
      }
      const overflow = Buffer.allocUnsafe(1);
      if (readSync(descriptor, overflow, 0, 1, offset) !== 0) {
        throw new Error('Contained file source changed while it was being materialized');
      }
    }
    const after = fstatSync(descriptor);
    if (!sameFile(before, after)) {
      throw new Error('Contained file source changed while it was being materialized');
    }
    result = { canonicalPath, stats: before, bytes };
  } catch (error) {
    operationError = error;
  }
  try {
    closeSync(descriptor);
  } catch (closeError) {
    if (operationError !== undefined) {
      throw new AggregateError(
        [operationError, closeError],
        'Contained file validation and descriptor cleanup both failed',
      );
    }
    throw closeError;
  }
  if (operationError !== undefined) throw operationError;
  if (!result) throw new Error('Contained file materialization produced no result');
  return result;
}

/**
 * The same checks for a caller that streams instead of reading everything into
 * memory. That caller closes the handle.
 */
export async function openContainedFile(
  { path, root }: { path: string; root: string },
): Promise<OpenedContainedFile> {
  const canonicalRoot = await realpath(resolve(root));
  const handle = await open(resolve(path), openFlags());
  try {
    const stats = await handle.stat();
    const canonicalPath = await realpath(`/proc/self/fd/${handle.fd}`);
    assertContained(stats, canonicalPath, canonicalRoot);
    return { handle, canonicalPath, stats };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * The content of an opened file, piece by piece. The last piece comes only if
 * nobody has written to the file since it was opened, so no reader ever gets a
 * complete mixture of two versions.
 */
export async function* contentOf({ handle, stats }: OpenedContainedFile): AsyncGenerator<Buffer> {
  let position = 0;
  while (position < stats.size) {
    const { bytesRead, buffer } = await handle.read({
      buffer: Buffer.allocUnsafe(Math.min(PIECE_BYTES, stats.size - position)),
      position,
    });
    position += bytesRead;
    if (bytesRead === 0 || (position === stats.size && !sameFile(stats, await handle.stat()))) {
      throw new Error('it changed while it was being read');
    }
    yield buffer.subarray(0, bytesRead);
  }
}
