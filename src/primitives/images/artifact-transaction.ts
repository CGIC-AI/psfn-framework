import { randomUUID } from 'node:crypto';
import {
  renameSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import {
  assertExactLinkCount,
  assertPinnedDirectoryAtLogicalPath,
  closePinnedDirectory,
  fsyncPinnedDirectory,
  inspectPinnedRegularFile,
  pinAbsoluteDirectory,
  pinRelativeDirectory,
  pinnedLeafExists,
  pinnedLeafPath,
  writePinnedFileExclusive,
  type PinnedDirectory,
} from '../../persistence/pinned-filesystem.js';

export const GENERATED_IMAGE_META_SUFFIX = '.image-meta.json';

export interface ImageArtifactDraft<TResult> {
  fileName: string;
  bytes: Uint8Array;
  metadata: Readonly<Record<string, unknown>>
    | ((localPath: string) => Readonly<Record<string, unknown>>);
  complete: (localPath: string) => TResult;
}

function closePinnedOwned(
  directory: PinnedDirectory | undefined,
  errors: unknown[],
): void {
  try {
    closePinnedDirectory(directory);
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

/**
 * Publish an attempt as one atomic directory rename. Hidden staging paths are
 * never gallery-visible, and every filesystem operation is rooted in a pinned
 * no-follow directory descriptor.
 */
export async function persistImageArtifactTransaction<TResult>(params: {
  storageRoot: string;
  dateDirectory: string;
  drafts: readonly ImageArtifactDraft<TResult>[];
  /** Deterministic visibility observations for transaction conformance tests. */
  visibilityHooks?: Readonly<{
    beforePublish?: () => void;
    afterPublish?: () => void;
  }>;
}): Promise<TResult[]> {
  if (
    !params.dateDirectory
    || basename(params.dateDirectory) !== params.dateDirectory
    || params.dateDirectory === '.'
    || params.dateDirectory === '..'
  ) {
    throw new Error('Image artifact transaction date directory is invalid');
  }
  const fileNames = new Set<string>();
  for (const draft of params.drafts) {
    if (
      !draft.fileName
      || basename(draft.fileName) !== draft.fileName
      || draft.fileName === '.'
      || draft.fileName === '..'
      || fileNames.has(draft.fileName)
    ) {
      throw new Error('Image artifact transaction filename is invalid or duplicated');
    }
    fileNames.add(draft.fileName);
  }

  const attemptId = randomUUID();
  const stagingName = `.image-stage-${attemptId}`;
  const publishedName = `attempt-${attemptId}`;
  const stagedLeaves: string[] = [];
  const cleanupErrors: unknown[] = [];
  let operationError: unknown;
  let results: TResult[] | undefined;
  let root: PinnedDirectory | undefined;
  let date: PinnedDirectory | undefined;
  let attempt: PinnedDirectory | undefined;
  let attemptParent: PinnedDirectory | undefined;
  let attemptEntryName = stagingName;
  let dateCreated = false;
  let successFenced = false;
  try {
    root = pinAbsoluteDirectory(params.storageRoot, 'Generated image storage root', {
      create: true,
      mode: 0o700,
    });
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
      writePinnedFileExclusive(attempt, draft.fileName, draft.bytes);
      stagedLeaves.push(draft.fileName);
      writePinnedFileExclusive(attempt, sidecarName, serializedMetadata[index]!, {
        encoding: 'utf8',
      });
      stagedLeaves.push(sidecarName);
    }
    fsyncPinnedDirectory(attempt);

    assertPinnedDirectoryAtLogicalPath(root, 'Generated image storage root');
    assertPinnedDirectoryAtLogicalPath(date, 'Image artifact date directory');
    assertPinnedDirectoryAtLogicalPath(attempt, 'Image artifact staging directory');
    if (pinnedLeafExists(date, publishedName)) {
      throw new Error('Image artifact attempt destination already exists');
    }
    params.visibilityHooks?.beforePublish?.();
    renameSync(
      pinnedLeafPath(root, stagingName),
      pinnedLeafPath(date, publishedName),
    );
    attempt = {
      ...attempt,
      logicalPath: join(date.logicalPath, publishedName),
    };
    attemptParent = date;
    attemptEntryName = publishedName;
    assertPinnedDirectoryAtLogicalPath(attempt, 'Published image artifact attempt directory');
    fsyncPinnedDirectory(date);
    params.visibilityHooks?.afterPublish?.();
    // Atomic rename plus parent-directory fsync is the durable success fence.
    // Descriptor-close errors after this point do not turn a committed attempt
    // into a reported failure with artifacts left behind.
    successFenced = true;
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
    if (dateCreated && date && root) {
      try {
        assertPinnedDirectoryAtLogicalPath(date, 'Image artifact date directory');
        rmdirSync(pinnedLeafPath(root, params.dateDirectory));
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
  } finally {
    closePinnedOwned(attempt, cleanupErrors);
    closePinnedOwned(date, cleanupErrors);
    closePinnedOwned(root, cleanupErrors);
    if (successFenced) cleanupErrors.length = 0;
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
    throw new AggregateError(cleanupErrors, 'Image artifact directory cleanup failed');
  }
  return results ?? [];
}
