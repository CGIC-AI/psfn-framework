import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface FilesystemIdentity {
  device: string;
  inode: string;
}

export interface PinnedDirectory {
  descriptor: number;
  identity: FilesystemIdentity;
  logicalPath: string;
}

export interface InspectedPinnedFile extends FilesystemIdentity {
  bytes: number;
  sha256: string;
  linkCount: number;
  mode: number;
}

export type PinnedRegularFileStat = Omit<InspectedPinnedFile, 'sha256'> & {
  changedAtNs: string;
  modifiedAtMs: number;
};

export interface ReadPinnedFile extends InspectedPinnedFile {
  changedAtNs: string;
  modifiedAtMs: number;
  content: Buffer;
}

const DIRECTORY_OPEN_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// O_NONBLOCK keeps a planted FIFO from blocking open() before fstat() can
// reject it; it does not change reads from regular files.
const LEAF_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const NO_REPLACE_PYTHON_BINARY = '/usr/bin/python3';
const NO_REPLACE_MOVE_TIMEOUT_MS = 5_000;

function procDescriptorPath(descriptor: number): string {
  return `/proc/self/fd/${descriptor}`;
}

export function filesystemIdentityForDescriptor(descriptor: number): FilesystemIdentity {
  const stats = fstatSync(descriptor, { bigint: true });
  return { device: stats.dev.toString(), inode: stats.ino.toString() };
}

function validateComponent(component: string, label: string): void {
  if (!component || component === '.' || component === '..' || component.includes(sep)) {
    throw new Error(`${label} contains an invalid path component`);
  }
}

function openChildDirectory(
  parentDescriptor: number,
  component: string,
  logicalPath: string,
  label: string,
  create: boolean,
  exclusiveCreate: boolean,
  mode: number,
): number | undefined {
  validateComponent(component, label);
  const operationPath = `${procDescriptorPath(parentDescriptor)}/${component}`;
  if (create) {
    try {
      mkdirSync(operationPath, { mode });
      fsyncSync(parentDescriptor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || exclusiveCreate) throw error;
    }
  }
  try {
    const descriptor = openSync(operationPath, DIRECTORY_OPEN_FLAGS);
    if (!fstatSync(descriptor).isDirectory()) {
      closeSync(descriptor);
      throw new Error(`${label} must be a directory without symlinks: ${logicalPath}`);
    }
    return descriptor;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!create && code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw new Error(`${label} must be a directory without symlinks: ${logicalPath}`);
    }
    throw error;
  }
}

export function pinAbsoluteDirectory(
  path: string,
  label: string,
  options: { create?: boolean; mode?: number } = {},
): PinnedDirectory {
  const logicalPath = resolve(path);
  let descriptor = openSync('/', DIRECTORY_OPEN_FLAGS);
  let traversed = '/';
  try {
    for (const component of logicalPath.split(sep).filter(Boolean)) {
      traversed = resolve(traversed, component);
      const child = openChildDirectory(
        descriptor,
        component,
        traversed,
        label,
        options.create === true,
        false,
        options.mode ?? 0o700,
      );
      if (child === undefined) throw new Error(`${label} does not exist: ${traversed}`);
      closeSync(descriptor);
      descriptor = child;
    }
    return { descriptor, identity: filesystemIdentityForDescriptor(descriptor), logicalPath };
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

export function relativeDirectoryPath(root: PinnedDirectory, target: string, label: string): string {
  const relativePath = relative(root.logicalPath, resolve(target));
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    throw new Error(`${label} must be a strict descendant of ${root.logicalPath}: ${target}`);
  }
  return relativePath;
}

export function pinRelativeDirectory(
  root: PinnedDirectory,
  relativePath: string,
  label: string,
  options: {
    allowMissing?: boolean;
    create?: boolean;
    exclusiveLeafCreate?: boolean;
    mode?: number;
  } = {},
): PinnedDirectory | undefined {
  if (!relativePath || relativePath.startsWith(sep)) {
    throw new Error(`${label} requires a non-empty relative path`);
  }
  const components = relativePath.split(sep);
  let descriptor = root.descriptor;
  let ownsDescriptor = false;
  let traversed = root.logicalPath;
  try {
    for (const [index, component] of components.entries()) {
      validateComponent(component, label);
      traversed = resolve(traversed, component);
      const child = openChildDirectory(
        descriptor,
        component,
        traversed,
        label,
        options.create === true,
        options.exclusiveLeafCreate === true && index === components.length - 1,
        options.mode ?? 0o700,
      );
      if (child === undefined) {
        if (options.allowMissing) {
          if (ownsDescriptor) closeSync(descriptor);
          return undefined;
        }
        throw new Error(`${label} does not exist: ${traversed}`);
      }
      if (ownsDescriptor) closeSync(descriptor);
      descriptor = child;
      ownsDescriptor = true;
    }
    return {
      descriptor,
      identity: filesystemIdentityForDescriptor(descriptor),
      logicalPath: resolve(root.logicalPath, relativePath),
    };
  } catch (error) {
    if (ownsDescriptor) closeSync(descriptor);
    throw error;
  }
}

export function pinnedLeafPath(directory: PinnedDirectory, leaf: string): string {
  validateComponent(leaf, 'Pinned filesystem operation');
  return `${procDescriptorPath(directory.descriptor)}/${leaf}`;
}

export function pinnedLeafExists(directory: PinnedDirectory, leaf: string): boolean {
  try {
    lstatSync(pinnedLeafPath(directory, leaf));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function assertNoReplaceMoveCapability(): void {
  if (process.platform !== 'linux') {
    throw new Error('Atomic no-replace directory publication requires Linux renameat2 support');
  }
}

function resolveNoReplaceHelper(): string {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDirectory, '../../scripts/ops/rename-noreplace.py'),
    resolve(moduleDirectory, '../scripts/ops/rename-noreplace.py'),
  ];
  for (const candidate of candidates) {
    try {
      const inspected = lstatSync(candidate, { bigint: true });
      if (
        inspected.isFile()
        && !inspected.isSymbolicLink()
        && inspected.nlink === 1n
        && realpathSync(candidate) === candidate
      ) {
        return candidate;
      }
    } catch {
      // Source and bundled builds place the committed helper at different
      // module-relative depths. Try only those two immutable candidates.
    }
  }
  throw new Error('Atomic no-replace directory publication helper is unavailable');
}

/**
 * Atomically moves a directory without replacing an existing destination.
 * A committed Python helper calls renameat2(RENAME_NOREPLACE) directly. The
 * pinned parent descriptors are inherited as child fds 3 and 4, so neither
 * parent pathname is reopened. The helper never copies and is invoked in
 * isolated/no-site mode with fixed argv and no shell. Interrupted helper exits
 * are resolved from source/destination identities rather than child status.
 */
export function renamePinnedDirectoryNoReplace(
  source: PinnedDirectory,
  sourceLeaf: string,
  destination: PinnedDirectory,
  destinationLeaf: string,
): void {
  assertNoReplaceMoveCapability();
  const sourcePath = pinnedLeafPath(source, sourceLeaf);
  const destinationPath = pinnedLeafPath(destination, destinationLeaf);
  const before = lstatSync(sourcePath, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new Error('Atomic no-replace publication source must be a real directory');
  }
  const expectedIdentity = { device: before.dev.toString(), inode: before.ino.toString() };

  const helperResult = spawnSync(NO_REPLACE_PYTHON_BINARY, [
    '-I',
    '-S',
    resolveNoReplaceHelper(),
    sourceLeaf,
    destinationLeaf,
  ], {
    stdio: ['ignore', 'ignore', 'ignore', source.descriptor, destination.descriptor],
    timeout: NO_REPLACE_MOVE_TIMEOUT_MS,
  });
  const helperFailure = helperResult.error ?? (
    helperResult.status === 0
      ? undefined
      : new Error('Atomic no-replace directory publication helper failed')
  );

  try {
    const remaining = lstatSync(sourcePath, { bigint: true });
    const remainingIdentity = {
      device: remaining.dev.toString(),
      inode: remaining.ino.toString(),
    };
    assertFilesystemIdentity(
      remainingIdentity,
      expectedIdentity,
      'Atomic no-replace publication source',
    );
    throw new Error('Atomic no-replace directory publication was refused', {
      ...(helperFailure ? { cause: helperFailure } : {}),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const published = lstatSync(destinationPath, { bigint: true });
  if (!published.isDirectory() || published.isSymbolicLink()) {
    throw new Error('Atomic no-replace publication destination is not the staged directory');
  }
  assertFilesystemIdentity(
    { device: published.dev.toString(), inode: published.ino.toString() },
    expectedIdentity,
    'Atomic no-replace publication destination',
  );
}

/** Inspect one regular leaf through its pinned parent without reading its content. */
export function statPinnedRegularFile(
  directory: PinnedDirectory,
  leaf: string,
  label: string,
  options: { requireSingleLink?: boolean } = {},
): PinnedRegularFileStat {
  const operationPath = pinnedLeafPath(directory, leaf);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(operationPath, LEAF_READ_FLAGS);
    const stats = fstatSync(descriptor, { bigint: true });
    if (!stats.isFile()) {
      throw new Error(`${label} must be a regular file without symlinks: ${resolve(directory.logicalPath, leaf)}`);
    }
    if (options.requireSingleLink && stats.nlink !== 1n) {
      throw new Error(`${label} has an unrecorded hard-link alias`);
    }
    const bytes = Number(stats.size);
    if (!Number.isSafeInteger(bytes)) {
      throw new Error(`${label} has an unsupported byte length`);
    }
    return {
      bytes,
      changedAtNs: stats.ctimeNs.toString(),
      modifiedAtMs: Number(stats.mtimeMs),
      device: stats.dev.toString(),
      inode: stats.ino.toString(),
      linkCount: Number(stats.nlink),
      mode: Number(stats.mode) & 0o777,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(`${label} must be a regular file without symlinks: ${resolve(directory.logicalPath, leaf)}`);
    }
    throw error;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/** Create, flush, and close a new regular file beneath a held directory. */
export function writePinnedFileExclusive(
  directory: PinnedDirectory,
  leaf: string,
  data: string | NodeJS.ArrayBufferView,
  options: { encoding?: BufferEncoding; mode?: number } = {},
): void {
  const descriptor = openSync(
    pinnedLeafPath(directory, leaf),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    options.mode ?? 0o600,
  );
  let operationError: unknown;
  try {
    if (typeof data === 'string') {
      writeFileSync(descriptor, data, options.encoding ?? 'utf8');
    } else {
      writeFileSync(descriptor, data);
    }
    fsyncSync(descriptor);
  } catch (error) {
    operationError = error;
  }
  try {
    closeSync(descriptor);
  } catch (closeError) {
    if (operationError !== undefined) {
      throw new AggregateError(
        [operationError, closeError],
        'Pinned file write and descriptor cleanup both failed',
      );
    }
    throw closeError;
  }
  if (operationError !== undefined) throw operationError;
}

/** Atomically replace one leaf while every operation stays beneath a pinned parent. */
export function writePinnedFileAtomic(
  directory: PinnedDirectory,
  leaf: string,
  data: string | NodeJS.ArrayBufferView,
  options: { encoding?: BufferEncoding; mode?: number } = {},
): void {
  const destinationPath = pinnedLeafPath(directory, leaf);
  const temporaryLeaf = `.pinned-write-${randomUUID()}.tmp`;
  const temporaryPath = pinnedLeafPath(directory, temporaryLeaf);
  let descriptor: number | null = null;
  let operationError: unknown;
  const cleanupErrors: unknown[] = [];
  try {
    descriptor = openSync(
      temporaryPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      options.mode ?? 0o600,
    );
    if (typeof data === 'string') {
      writeFileSync(descriptor, data, options.encoding ?? 'utf8');
    } else {
      writeFileSync(descriptor, data);
    }
    fsyncSync(descriptor);
    const ownedDescriptor = descriptor;
    descriptor = null;
    closeSync(ownedDescriptor);
    renameSync(temporaryPath, destinationPath);
    fsyncSync(directory.descriptor);
  } catch (error) {
    operationError = error;
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      unlinkSync(temporaryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors.push(error);
    }
  }
  if (operationError !== undefined || cleanupErrors.length > 0) {
    throw new AggregateError(
      [operationError, ...cleanupErrors].filter(error => error !== undefined),
      'Pinned atomic file write failed or cleanup was incomplete',
    );
  }
}

/** Remove one leaf and durably flush its pinned parent. */
export function unlinkPinnedLeaf(directory: PinnedDirectory, leaf: string): void {
  unlinkSync(pinnedLeafPath(directory, leaf));
  fsyncSync(directory.descriptor);
}

/** Flush directory-entry changes while retaining the descriptor-bound path. */
export function fsyncPinnedDirectory(directory: PinnedDirectory): void {
  fsyncSync(directory.descriptor);
}

export function listPinnedDirectoryNames(directory: PinnedDirectory): string[] {
  return readdirSync(`/proc/self/fd/${directory.descriptor}`).sort();
}

/** The same with what each entry is, so that nobody has to open one to find out. */
export function listPinnedDirectory(directory: PinnedDirectory): Dirent[] {
  return readdirSync(procDescriptorPath(directory.descriptor), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export function inspectPinnedRegularFile(
  directory: PinnedDirectory,
  leaf: string,
  label: string,
  options: { fsync?: boolean; maxBytes?: number; requireSingleLink?: boolean } = {},
): InspectedPinnedFile {
  const inspected = readPinnedRegularFile(directory, leaf, label, options);
  return {
    bytes: inspected.bytes,
    sha256: inspected.sha256,
    device: inspected.device,
    inode: inspected.inode,
    linkCount: inspected.linkCount,
    mode: inspected.mode,
  };
}

export function readPinnedRegularFile(
  directory: PinnedDirectory,
  leaf: string,
  label: string,
  options: { fsync?: boolean; maxBytes?: number; requireSingleLink?: boolean } = {},
): ReadPinnedFile {
  const operationPath = pinnedLeafPath(directory, leaf);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(operationPath, LEAF_READ_FLAGS);
    const stats = fstatSync(descriptor, { bigint: true });
    if (!stats.isFile()) {
      throw new Error(`${label} must be a regular file without symlinks: ${resolve(directory.logicalPath, leaf)}`);
    }
    if (options.requireSingleLink && stats.nlink !== 1n) {
      throw new Error(`${label} has an unrecorded hard-link alias`);
    }
    if (options.maxBytes !== undefined && stats.size > BigInt(options.maxBytes)) {
      throw new Error(`${label} exceeds the ${options.maxBytes}-byte read limit`);
    }
    if (options.fsync) fsyncSync(descriptor);
    let content: Buffer;
    if (options.maxBytes === undefined) {
      content = readFileSync(descriptor);
    } else {
      const expectedBytes = Number(stats.size);
      if (!Number.isSafeInteger(expectedBytes)) {
        throw new Error(`${label} has an unsupported byte length`);
      }
      content = Buffer.allocUnsafe(expectedBytes);
      let offset = 0;
      while (offset < content.byteLength) {
        const bytesRead = readSync(
          descriptor,
          content,
          offset,
          content.byteLength - offset,
          offset,
        );
        if (bytesRead === 0) throw new Error(`${label} changed while it was being read`);
        offset += bytesRead;
      }
      const overflow = Buffer.allocUnsafe(1);
      if (readSync(descriptor, overflow, 0, 1, expectedBytes) !== 0) {
        throw new Error(`${label} changed while it was being read`);
      }
    }
    const after = fstatSync(descriptor, { bigint: true });
    if (
      after.dev !== stats.dev
      || after.ino !== stats.ino
      || after.size !== stats.size
      || after.mtimeNs !== stats.mtimeNs
      || after.ctimeNs !== stats.ctimeNs
      || after.nlink !== stats.nlink
      || content.byteLength !== Number(stats.size)
    ) {
      throw new Error(`${label} changed while it was being read`);
    }
    return {
      bytes: Number(stats.size),
      changedAtNs: stats.ctimeNs.toString(),
      modifiedAtMs: Number(stats.mtimeMs),
      sha256: createHash('sha256').update(content).digest('hex'),
      device: stats.dev.toString(),
      inode: stats.ino.toString(),
      linkCount: Number(stats.nlink),
      mode: Number(stats.mode) & 0o777,
      content,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(`${label} must be a regular file without symlinks: ${resolve(directory.logicalPath, leaf)}`);
    }
    throw error;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/** Change a pinned regular file's mode without following a replacement symlink. */
export function setPinnedRegularFileMode(
  directory: PinnedDirectory,
  leaf: string,
  label: string,
  mode: number,
  expectedIdentity?: FilesystemIdentity,
): boolean {
  const operationPath = pinnedLeafPath(directory, leaf);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(operationPath, LEAF_READ_FLAGS);
    const stats = fstatSync(descriptor, { bigint: true });
    if (!stats.isFile()) {
      throw new Error(
        `${label} must be a regular file without symlinks: ${resolve(directory.logicalPath, leaf)}`,
      );
    }
    const actualIdentity = {
      device: stats.dev.toString(),
      inode: stats.ino.toString(),
    };
    if (expectedIdentity) assertFilesystemIdentity(actualIdentity, expectedIdentity, label);
    const currentMode = Number(stats.mode) & 0o777;
    if (currentMode === mode) return false;
    fchmodSync(descriptor, mode);
    fsyncSync(descriptor);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(
        `${label} must be a regular file without symlinks: ${resolve(directory.logicalPath, leaf)}`,
      );
    }
    throw error;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

export function assertExactLinkCount(
  actual: Pick<InspectedPinnedFile, 'linkCount'>,
  expected: number,
  label: string,
): void {
  if (actual.linkCount !== expected) {
    throw new Error(
      `${label} has an unrecorded hard-link alias; expected ${expected} links, found ${actual.linkCount}`,
    );
  }
}

export function assertPinnedDirectoryAtLogicalPath(
  directory: PinnedDirectory,
  label: string,
): void {
  let current: PinnedDirectory | undefined;
  try {
    current = pinAbsoluteDirectory(directory.logicalPath, label);
    assertFilesystemIdentity(current.identity, directory.identity, label);
  } finally {
    closePinnedDirectory(current);
  }
}

export function assertFilesystemIdentity(
  actual: FilesystemIdentity,
  expected: FilesystemIdentity,
  label: string,
): void {
  if (actual.device !== expected.device || actual.inode !== expected.inode) {
    throw new Error(`${label} changed identity; refusing pathname-based recovery`);
  }
}

export function closePinnedDirectory(directory: PinnedDirectory | undefined): void {
  if (directory) closeSync(directory.descriptor);
}
