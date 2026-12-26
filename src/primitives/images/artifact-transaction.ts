import { randomUUID } from 'node:crypto';
import {
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  assertExactLinkCount,
  assertFilesystemIdentity,
  assertPinnedDirectoryAtLogicalPath,
  closePinnedDirectory,
  fsyncPinnedDirectory,
  inspectPinnedRegularFile,
  pinAbsoluteDirectory,
  pinRelativeDirectory,
  pinnedLeafExists,
  pinnedLeafPath,
  readPinnedRegularFile,
  relativeDirectoryPath,
  renamePinnedDirectoryNoReplace,
  writePinnedFileAtomic,
  writePinnedFileExclusive,
  type PinnedDirectory,
} from '../../persistence/pinned-filesystem.js';
import { isRecord } from '../../shared/utils/types.js';
import { DEFAULT_REMOTE_IMAGE_MAX_BYTES } from './inline-image.js';

export const GENERATED_IMAGE_META_SUFFIX = '.image-meta.json';

export interface ImageArtifactDraft<TResult> {
  fileName: string;
  bytes: Uint8Array;
  metadata: Readonly<Record<string, unknown>>
    | ((localPath: string) => Readonly<Record<string, unknown>>);
  complete: (localPath: string) => TResult;
}

export interface ImageArtifactTransactionFilesystem {
  writeFile: (
    directory: PinnedDirectory,
    leaf: string,
    data: string | NodeJS.ArrayBufferView,
    options?: { encoding?: BufferEncoding; mode?: number },
  ) => void;
  fsyncDirectory: (directory: PinnedDirectory) => void;
  renameDirectory: (
    source: PinnedDirectory,
    sourceLeaf: string,
    destination: PinnedDirectory,
    destinationLeaf: string,
  ) => void;
  closeDirectory: (directory: PinnedDirectory | undefined) => void;
}

const DEFAULT_FILESYSTEM: ImageArtifactTransactionFilesystem = {
  writeFile: writePinnedFileExclusive,
  fsyncDirectory: fsyncPinnedDirectory,
  renameDirectory: renamePinnedDirectoryNoReplace,
  closeDirectory: closePinnedDirectory,
};

function closePinnedOwned(
  directory: PinnedDirectory | undefined,
  errors: unknown[],
  filesystem: ImageArtifactTransactionFilesystem,
): void {
  try {
    filesystem.closeDirectory(directory);
  } catch (error) {
    errors.push(error);
  }
}

function removePinnedAttempt(
  attempt: PinnedDirectory,
  parent: PinnedDirectory,
  entryName: string,
  leaves: readonly string[],
  errors: unknown[],
): void {
  for (const leaf of [...leaves].reverse()) {
    try {
      if (!pinnedLeafExists(attempt, leaf)) continue;
      const inspected = inspectPinnedRegularFile(attempt, leaf, 'Staged image artifact');
      assertExactLinkCount(inspected, 1, 'Staged image artifact');
      unlinkSync(pinnedLeafPath(attempt, leaf));
    } catch (error) {
      // A component rejected by the filesystem as too long cannot have been
      // created by the preceding O_EXCL write. Keep rolling back the leaves
      // that may actually exist without masking the original write failure.
      if ((error as NodeJS.ErrnoException).code === 'ENAMETOOLONG') continue;
      errors.push(error);
    }
  }
  try {
    assertPinnedDirectoryAtLogicalPath(attempt, 'Image artifact attempt directory');
    rmdirSync(pinnedLeafPath(parent, entryName));
  } catch (error) {
    errors.push(error);
  }
}

function fenceRollbackParents(
  date: PinnedDirectory,
  root: PinnedDirectory,
  dateCreated: boolean,
  dateDirectory: string,
  filesystem: ImageArtifactTransactionFilesystem,
  errors: unknown[],
): void {
  let dateAttached = false;
  try {
    assertPinnedDirectoryAtLogicalPath(date, 'Image artifact date directory');
    dateAttached = true;
  } catch (error) {
    errors.push(error);
  }
  try {
    filesystem.fsyncDirectory(date);
  } catch (error) {
    errors.push(error);
  }
  if (dateCreated && dateAttached) {
    try {
      rmdirSync(pinnedLeafPath(root, dateDirectory));
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    filesystem.fsyncDirectory(root);
  } catch (error) {
    errors.push(error);
  }
}

/**
 * Publish an attempt as one atomic directory rename. Hidden staging paths are
 * never gallery-visible, and every filesystem operation is rooted in a pinned
 * no-follow directory descriptor.
 */
export async function persistImageArtifactTransaction<TResult>(
  params: {
    storageRoot: string;
    dateDirectory: string;
    drafts: readonly ImageArtifactDraft<TResult>[];
  },
  filesystem: ImageArtifactTransactionFilesystem = DEFAULT_FILESYSTEM,
): Promise<TResult[]> {
  if (
    !params.dateDirectory
    || basename(params.dateDirectory) !== params.dateDirectory
    || params.dateDirectory === '.'
    || params.dateDirectory === '..'
  ) {
    throw new Error('Image artifact transaction date directory is invalid');
  }
  const fileNames = new Set<string>();
  const stagedLeaves: string[] = [];
  for (const draft of params.drafts) {
    if (
      !draft.fileName
      || basename(draft.fileName) !== draft.fileName
      || draft.fileName === '.'
      || draft.fileName === '..'
      || fileNames.has(draft.fileName)
      || stagedLeaves.includes(draft.fileName)
    ) {
      throw new Error('Image artifact transaction filename is invalid or duplicated');
    }
    fileNames.add(draft.fileName);
    const sidecarName = `${draft.fileName}${GENERATED_IMAGE_META_SUFFIX}`;
    if (basename(sidecarName) !== sidecarName || fileNames.has(sidecarName) || stagedLeaves.includes(sidecarName)) {
      throw new Error('Image artifact transaction sidecar filename is invalid or duplicated');
    }
    // Record the complete rollback set before any leaf can be created. A
    // write/fsync/close failure after O_EXCL creation must not hide the leaf
    // from cleanup merely because the write helper never returned.
    stagedLeaves.push(draft.fileName, sidecarName);
  }

  const attemptId = randomUUID();
  const stagingName = `.image-stage-${attemptId}`;
  const publishedName = `attempt-${attemptId}`;
  const cleanupErrors: unknown[] = [];
  let operationError: unknown;
  let results: TResult[] | undefined;
  let root: PinnedDirectory | undefined;
  let date: PinnedDirectory | undefined;
  let attempt: PinnedDirectory | undefined;
  let attemptParent: PinnedDirectory | undefined;
  let attemptEntryName = stagingName;
  let dateCreated = false;
  let published = false;
  let rootIdentity: PinnedDirectory['identity'] | undefined;
  let dateIdentity: PinnedDirectory['identity'] | undefined;
  let attemptIdentity: PinnedDirectory['identity'] | undefined;
  try {
    root = pinAbsoluteDirectory(params.storageRoot, 'Generated image storage root', {
      create: true,
      mode: 0o700,
    });
    rootIdentity = root.identity;
    attempt = pinRelativeDirectory(root, stagingName, 'Image artifact staging directory', {
      create: true,
      exclusiveLeafCreate: true,
      mode: 0o700,
    });
    if (!attempt) throw new Error('Failed to create image artifact staging directory');
    attemptParent = root;

    const dateExisted = pinnedLeafExists(root, params.dateDirectory);
    date = pinRelativeDirectory(root, params.dateDirectory, 'Image artifact date directory', {
      create: true,
      mode: 0o700,
    });
    if (!date) throw new Error('Failed to create image artifact date directory');
    dateCreated = !dateExisted;
    dateIdentity = date.identity;
    const dateDirectory = date;

    const finalPaths = params.drafts.map(draft => (
      join(dateDirectory.logicalPath, publishedName, draft.fileName)
    ));
    const serializedMetadata = params.drafts.map((draft, index) => {
      const value = typeof draft.metadata === 'function'
        ? draft.metadata(finalPaths[index]!)
        : draft.metadata;
      const serialized = JSON.stringify(value, null, 2);
      if (typeof serialized !== 'string') {
        throw new Error('Image artifact transaction metadata is invalid');
      }
      return `${serialized}\n`;
    });
    results = params.drafts.map((draft, index) => draft.complete(finalPaths[index]!));

    for (const [index, draft] of params.drafts.entries()) {
      const sidecarName = `${draft.fileName}${GENERATED_IMAGE_META_SUFFIX}`;
      filesystem.writeFile(attempt, draft.fileName, draft.bytes);
      filesystem.writeFile(attempt, sidecarName, serializedMetadata[index]!, {
        encoding: 'utf8',
      });
    }
    filesystem.fsyncDirectory(attempt);

    assertPinnedDirectoryAtLogicalPath(root, 'Generated image storage root');
    assertPinnedDirectoryAtLogicalPath(date, 'Image artifact date directory');
    assertPinnedDirectoryAtLogicalPath(attempt, 'Image artifact staging directory');
    if (pinnedLeafExists(date, publishedName)) {
      throw new Error('Image artifact attempt destination already exists');
    }
    filesystem.renameDirectory(root, stagingName, date, publishedName);
    attempt = {
      ...attempt,
      logicalPath: join(date.logicalPath, publishedName),
    };
    attemptIdentity = attempt.identity;
    attemptParent = date;
    attemptEntryName = publishedName;
    published = true;
    assertPinnedDirectoryAtLogicalPath(attempt, 'Published image artifact attempt directory');
    // A cross-directory rename mutates both parents. Flush both directory
    // entries before declaring the complete attempt durable.
    filesystem.fsyncDirectory(root);
    filesystem.fsyncDirectory(date);
  } catch (error) {
    operationError = error;
    if (attempt && attemptParent) {
      removePinnedAttempt(
        attempt,
        attemptParent,
        attemptEntryName,
        stagedLeaves,
        cleanupErrors,
      );
    }
    if (date && root) {
      fenceRollbackParents(
        date,
        root,
        dateCreated,
        params.dateDirectory,
        filesystem,
        cleanupErrors,
      );
    }
  } finally {
    closePinnedOwned(attempt, cleanupErrors, filesystem);
    closePinnedOwned(date, cleanupErrors, filesystem);
    closePinnedOwned(root, cleanupErrors, filesystem);
  }

  // Closing a descriptor is part of the transaction. If it fails after the
  // durable rename, report failure only after attempting to remove the whole
  // published attempt through freshly pinned, identity-checked directories.
  if (
    operationError === undefined &&
    cleanupErrors.length > 0 &&
    published &&
    rootIdentity &&
    dateIdentity &&
    attemptIdentity
  ) {
    let recoveryRoot: PinnedDirectory | undefined;
    let recoveryDate: PinnedDirectory | undefined;
    let recoveryAttempt: PinnedDirectory | undefined;
    try {
      recoveryRoot = pinAbsoluteDirectory(params.storageRoot, 'Generated image rollback storage root');
      assertFilesystemIdentity(recoveryRoot.identity, rootIdentity, 'Generated image rollback storage root');
      recoveryDate = pinRelativeDirectory(
        recoveryRoot,
        params.dateDirectory,
        'Generated image rollback date directory',
      );
      if (!recoveryDate) throw new Error('Generated image rollback date directory is missing');
      assertFilesystemIdentity(recoveryDate.identity, dateIdentity, 'Generated image rollback date directory');
      recoveryAttempt = pinRelativeDirectory(recoveryDate, publishedName, 'Generated image rollback attempt directory');
      if (!recoveryAttempt) throw new Error('Generated image rollback attempt directory is missing');
      assertFilesystemIdentity(recoveryAttempt.identity, attemptIdentity, 'Generated image rollback attempt directory');
      removePinnedAttempt(recoveryAttempt, recoveryDate, publishedName, stagedLeaves, cleanupErrors);
      fenceRollbackParents(
        recoveryDate,
        recoveryRoot,
        dateCreated,
        params.dateDirectory,
        filesystem,
        cleanupErrors,
      );
    } catch (rollbackError) {
      cleanupErrors.push(rollbackError);
    } finally {
      closePinnedOwned(recoveryAttempt, cleanupErrors, filesystem);
      closePinnedOwned(recoveryDate, cleanupErrors, filesystem);
      closePinnedOwned(recoveryRoot, cleanupErrors, filesystem);
    }
  }

  if (operationError !== undefined) {
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [operationError, ...cleanupErrors],
        'Image artifact transaction failed and rollback was incomplete',
      );
    }
    throw operationError;
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      cleanupErrors,
      published
        ? 'Image artifact descriptor cleanup failed after publication; rollback was attempted'
        : 'Image artifact directory cleanup failed',
    );
  }
  return results ?? [];
}

/**
 * Adds to the description beside a stored picture what whoever stored it could
 * not know. The picture is not touched, and the description is replaced in one
 * step: a crash leaves the earlier one or the complete one.
 *
 * Throws unless the description is there and still without its sensitivity. One
 * that has it belongs to an earlier delivery, whose decision must stay.
 */
export function completeImageArtifact(params: {
  storageRoot: string;
  localPath: string;
  metadata: Readonly<Record<string, unknown>>;
}): void {
  const label = 'Stored image directory';
  const sidecarName = `${basename(params.localPath)}${GENERATED_IMAGE_META_SUFFIX}`;
  let root: PinnedDirectory | undefined;
  let directory: PinnedDirectory | undefined;
  try {
    root = pinAbsoluteDirectory(params.storageRoot, 'Generated image storage root');
    directory = pinRelativeDirectory(
      root,
      relativeDirectoryPath(root, dirname(params.localPath), label),
      label,
    );
    if (!directory) throw new Error(`${label} is missing`);
    const { content } = readPinnedRegularFile(directory, sidecarName, 'Stored image description', {
      maxBytes: DEFAULT_REMOTE_IMAGE_MAX_BYTES,
      requireSingleLink: true,
    });
    const described = parseDescription(content);
    if (described?.schemaVersion !== 1 || 'sensitivityClassification' in described) {
      throw new Error('Stored image description is not open for completion');
    }
    const completed = { ...params.metadata, ...described };
    writePinnedFileAtomic(directory, sidecarName, `${JSON.stringify(completed, null, 2)}\n`);
    assertPinnedDirectoryAtLogicalPath(directory, label);
  } finally {
    closePinnedDirectory(directory);
    closePinnedDirectory(root);
  }
}

/** Null instead of an error of JSON.parse, whose message quotes the wording of the picture. */
function parseDescription(content: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(content.toString('utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
