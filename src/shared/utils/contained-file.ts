import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export interface MaterializedContainedFile {
  canonicalPath: string;
  sizeBytes: number;
  linkCount: number;
  bytes: Buffer | null;
}

export interface MaterializeContainedFileOptions {
  path: string;
  root: string;
  /** Files above this size are validated but not read into memory. */
  readMaxBytes: number;
  /** Deterministic race seam used by regression tests. */
  beforeOpen?: () => void;
  /** Reject files with another hard-link name, even when both names are contained. */
  requireSingleLink?: boolean;
}

function isStrictSubpath(candidate: string, root: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return Boolean(pathFromRoot)
    && pathFromRoot !== '..'
    && !pathFromRoot.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    && !isAbsolute(pathFromRoot);
}

function sameFile(before: Stats, after: Stats): boolean {
  return before.dev === after.dev
    && before.ino === after.ino
    && before.size === after.size
    && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs
    && before.nlink === after.nlink;
}

/**
 * Opens first, then validates the actual opened descriptor through `/proc` and
 * reads that same descriptor. `O_NOFOLLOW` rejects a final-component symlink;
 * descriptor canonicalization also catches parent-directory swaps.
 */
export function materializeContainedFileSync(
  options: MaterializeContainedFileOptions,
): MaterializedContainedFile {
  const noFollow = constants.O_NOFOLLOW;
  if (typeof noFollow !== 'number') {
    throw new Error('Contained file materialization requires O_NOFOLLOW support');
  }
  const requestedPath = resolve(options.path);
  const canonicalRoot = realpathSync(resolve(options.root));
  options.beforeOpen?.();

  // O_NONBLOCK keeps a planted FIFO from blocking before fstat() rejects it.
  const descriptor = openSync(requestedPath, constants.O_RDONLY | noFollow | constants.O_NONBLOCK);
  let operationError: unknown;
  let result: MaterializedContainedFile | undefined;
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile()) throw new Error('Contained file source must be a regular file');
    if (options.requireSingleLink && before.nlink !== 1) {
      throw new Error('Contained file source has an unrecorded hard-link alias');
    }
    const descriptorPath = `/proc/self/fd/${descriptor}`;
    const canonicalPath = realpathSync(descriptorPath);
    if (!isStrictSubpath(canonicalPath, canonicalRoot)) {
      throw new Error('Contained file source resolves outside its authenticated root');
    }
    let bytes: Buffer | null = null;
    if (before.size <= options.readMaxBytes) {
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
    result = { canonicalPath, sizeBytes: before.size, linkCount: before.nlink, bytes };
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
