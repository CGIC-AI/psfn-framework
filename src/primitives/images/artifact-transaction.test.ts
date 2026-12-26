import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  closePinnedDirectory,
  fsyncPinnedDirectory,
  pinnedLeafPath,
  renamePinnedDirectoryNoReplace,
  writePinnedFileExclusive,
} from '../../persistence/pinned-filesystem.js';
import {
  GENERATED_IMAGE_META_SUFFIX,
  completeImageArtifact,
  persistImageArtifactTransaction,
  type ImageArtifactTransactionFilesystem,
} from './artifact-transaction.js';

function transactionFilesystem(
  overrides: Partial<ImageArtifactTransactionFilesystem> = {},
): ImageArtifactTransactionFilesystem {
  return {
    writeFile: writePinnedFileExclusive,
    fsyncDirectory: fsyncPinnedDirectory,
    renameDirectory: renamePinnedDirectoryNoReplace,
    closeDirectory: closePinnedDirectory,
    ...overrides,
  };
}

describe('persistImageArtifactTransaction', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const path of tempDirs.splice(0)) {
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('publishes a complete attempt directory without clobbering existing bytes', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-transaction-'));
    tempDirs.push(storageRoot);
    const dateDirectory = '2026-10-23';
    const storageDir = join(storageRoot, dateDirectory);
    const existingImage = join(storageDir, 'collision.png');
    const existingSidecar = `${existingImage}${GENERATED_IMAGE_META_SUFFIX}`;
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(existingImage, 'existing-image');
    writeFileSync(existingSidecar, 'existing-sidecar');

    const published = await persistImageArtifactTransaction({
      storageRoot,
      dateDirectory,
      drafts: [{
        fileName: 'collision.png',
        bytes: Buffer.from('new-image'),
        metadata: { source: 'new' },
        complete: localPath => localPath,
      }],
    });

    expect(readFileSync(existingImage, 'utf8')).toBe('existing-image');
    expect(readFileSync(existingSidecar, 'utf8')).toBe('existing-sidecar');
    expect(readFileSync(published[0]!, 'utf8')).toBe('new-image');
    expect(readFileSync(`${published[0]!}${GENERATED_IMAGE_META_SUFFIX}`, 'utf8'))
      .toContain('"source": "new"');
    expect(readdirSync(storageRoot)).toEqual([dateDirectory]);
    expect(readdirSync(storageDir)).toHaveLength(3);
  });

  it('rejects a symlinked date directory without writing outside storage', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-symlink-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'psfn-image-symlink-outside-'));
    tempDirs.push(storageRoot, outside);
    const dateDirectory = '2026-10-23';
    symlinkSync(outside, join(storageRoot, dateDirectory), 'dir');

    await expect(persistImageArtifactTransaction({
      storageRoot,
      dateDirectory,
      drafts: [{
        fileName: 'escape.png',
        bytes: Buffer.from('new-image'),
        metadata: { source: 'new' },
        complete: localPath => localPath,
      }],
    })).rejects.toThrow('without symlinks');

    expect(readdirSync(storageRoot)).toEqual([dateDirectory]);
    expect(readdirSync(outside)).toEqual([]);

    rmSync(join(storageRoot, dateDirectory));
    mkdirSync(join(storageRoot, dateDirectory));
    const recovered = await persistImageArtifactTransaction({
      storageRoot,
      dateDirectory,
      drafts: [{
        fileName: 'recovered.png',
        bytes: Buffer.from('recovered-image'),
        metadata: { source: 'recovered' },
        complete: localPath => localPath,
      }],
    });
    expect(readFileSync(recovered[0]!, 'utf8')).toBe('recovered-image');
  });

  it('makes the whole attempt visible through one directory rename, never a subset', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-visibility-'));
    tempDirs.push(storageRoot);
    const dateDirectory = '2026-10-23';
    const storageDir = join(storageRoot, dateDirectory);
    const observations: string[][] = [];
    const observe = (): void => {
      const attempts = readdirSync(storageDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));
      observations.push(attempts.flatMap(entry => (
        readdirSync(join(storageDir, entry.name)).sort()
      )));
    };

    const filesystem = transactionFilesystem({
      renameDirectory: (source, sourceLeaf, destination, destinationLeaf) => {
        observe();
        renamePinnedDirectoryNoReplace(source, sourceLeaf, destination, destinationLeaf);
        observe();
      },
    });

    await persistImageArtifactTransaction({
      storageRoot,
      dateDirectory,
      drafts: [
        {
          fileName: 'one.png',
          bytes: Buffer.from('one'),
          metadata: { index: 1 },
          complete: localPath => localPath,
        },
        {
          fileName: 'two.png',
          bytes: Buffer.from('two'),
          metadata: { index: 2 },
          complete: localPath => localPath,
        },
      ],
    }, filesystem);

    expect(observations).toEqual([
      [],
      [
        `one.png${GENERATED_IMAGE_META_SUFFIX}`,
        'one.png',
        `two.png${GENERATED_IMAGE_META_SUFFIX}`,
        'two.png',
      ].sort(),
    ]);

    await expect(persistImageArtifactTransaction({
      storageRoot,
      dateDirectory,
      drafts: [
        {
          fileName: 'safe.png',
          bytes: Buffer.from('safe'),
          metadata: { index: 1 },
          complete: localPath => localPath,
        },
        {
          fileName: `${'x'.repeat(300)}.png`,
          bytes: Buffer.from('never-visible'),
          metadata: { index: 2 },
          complete: localPath => localPath,
        },
      ],
    }, filesystem)).rejects.toThrow();
    observe();
    expect(observations).toHaveLength(3);
    expect(observations[2]).toEqual(observations[1]);
  });

  it('never replaces a destination directory created in the publication race window', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-publish-race-'));
    tempDirs.push(storageRoot);
    const dateDirectory = '2026-10-23';
    mkdirSync(join(storageRoot, dateDirectory));
    let attackerInode: number | undefined;
    let destinationPath: string | undefined;
    const filesystem = transactionFilesystem({
      renameDirectory: (source, sourceLeaf, destination, destinationLeaf) => {
        const pinnedDestination = pinnedLeafPath(destination, destinationLeaf);
        destinationPath = join(destination.logicalPath, destinationLeaf);
        mkdirSync(pinnedDestination);
        attackerInode = statSync(pinnedDestination).ino;
        renamePinnedDirectoryNoReplace(source, sourceLeaf, destination, destinationLeaf);
      },
    });

    await expect(persistImageArtifactTransaction({
      storageRoot,
      dateDirectory,
      drafts: [{
        fileName: 'race.png',
        bytes: Buffer.from('must-not-replace'),
        metadata: { source: 'race' },
        complete: localPath => localPath,
      }],
    }, filesystem)).rejects.toThrow();

    expect(destinationPath).toBeDefined();
    expect(statSync(destinationPath!).ino).toBe(attackerInode);
    expect(readdirSync(destinationPath!)).toEqual([]);
  });

  it('removes a staged leaf when writing fails after exclusive creation', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-write-failure-'));
    tempDirs.push(storageRoot);
    let writes = 0;
    const filesystem = transactionFilesystem({
      writeFile: (directory, leaf, data, options) => {
        writePinnedFileExclusive(directory, leaf, data, options);
        writes += 1;
        if (writes === 1) throw new Error('injected post-create write failure');
      },
    });

    await expect(persistImageArtifactTransaction({
      storageRoot,
      dateDirectory: '2026-10-23',
      drafts: [{
        fileName: 'failed.png',
        bytes: Buffer.from('created-before-failure'),
        metadata: { source: 'failure' },
        complete: localPath => localPath,
      }],
    }, filesystem)).rejects.toThrow('injected post-create write failure');

    expect(readdirSync(storageRoot)).toEqual([]);
  });

  it.each([
    { label: 'source root', failingFsync: 2 },
    { label: 'destination date', failingFsync: 3 },
  ])('rolls back when the $label durability fence fails', async ({ failingFsync }) => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-fsync-failure-'));
    tempDirs.push(storageRoot);
    let fsyncs = 0;
    const filesystem = transactionFilesystem({
      fsyncDirectory: directory => {
        fsyncs += 1;
        if (fsyncs === failingFsync) throw new Error('injected directory fsync failure');
        fsyncPinnedDirectory(directory);
      },
    });

    await expect(persistImageArtifactTransaction({
      storageRoot,
      dateDirectory: '2026-10-23',
      drafts: [{
        fileName: 'failed.png',
        bytes: Buffer.from('not-durable'),
        metadata: { source: 'failure' },
        complete: localPath => localPath,
      }],
    }, filesystem)).rejects.toThrow('injected directory fsync failure');

    expect(readdirSync(storageRoot)).toEqual([]);
  });

  it('durably flushes both parents after rolling back a published attempt', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-rollback-fsync-'));
    tempDirs.push(storageRoot);
    const flushedAfterFailure: string[] = [];
    let fsyncs = 0;
    let failureInjected = false;
    const filesystem = transactionFilesystem({
      fsyncDirectory: directory => {
        fsyncs += 1;
        if (fsyncs === 3) {
          failureInjected = true;
          throw new Error('injected post-publish fsync failure');
        }
        fsyncPinnedDirectory(directory);
        if (failureInjected) flushedAfterFailure.push(directory.logicalPath);
      },
    });

    await expect(persistImageArtifactTransaction({
      storageRoot,
      dateDirectory: '2026-10-23',
      drafts: [{
        fileName: 'failed.png',
        bytes: Buffer.from('must-not-resurrect'),
        metadata: { source: 'failure' },
        complete: localPath => localPath,
      }],
    }, filesystem)).rejects.toThrow('injected post-publish fsync failure');

    expect(flushedAfterFailure).toEqual(expect.arrayContaining([
      join(storageRoot, '2026-10-23'),
      storageRoot,
    ]));
    expect(readdirSync(storageRoot)).toEqual([]);
  });

  it('rolls back a committed attempt when descriptor close reports failure', async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-close-failure-'));
    tempDirs.push(storageRoot);
    let failed = false;
    const filesystem = transactionFilesystem({
      closeDirectory: directory => {
        closePinnedDirectory(directory);
        if (!failed && directory?.logicalPath.includes('/attempt-')) {
          failed = true;
          throw new Error('injected descriptor close failure');
        }
      },
    });

    await expect(persistImageArtifactTransaction({
      storageRoot,
      dateDirectory: '2026-10-23',
      drafts: [{
        fileName: 'failed.png',
        bytes: Buffer.from('must-be-rolled-back'),
        metadata: { source: 'failure' },
        complete: localPath => localPath,
      }],
    }, filesystem)).rejects.toThrow('descriptor cleanup failed after publication');

    expect(readdirSync(storageRoot)).toEqual([]);
  });
});

describe('completeImageArtifact', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const path of tempDirs.splice(0)) {
      rmSync(path, { recursive: true, force: true });
    }
  });

  it('never writes through a folder that was swapped for a link', () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-complete-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'psfn-image-complete-outside-'));
    tempDirs.push(storageRoot, outside);
    const description = join(outside, `lighthouse.png${GENERATED_IMAGE_META_SUFFIX}`);
    writeFileSync(description, '{"schemaVersion":1}');
    symlinkSync(outside, join(storageRoot, 'attempt'), 'dir');

    expect(() => completeImageArtifact({
      storageRoot,
      localPath: join(storageRoot, 'attempt', 'lighthouse.png'),
      metadata: { toolCallId: 'call-lighthouse' },
    })).toThrow('without symlinks');

    expect(readdirSync(outside)).toHaveLength(1);
    expect(readFileSync(description, 'utf8')).toBe('{"schemaVersion":1}');
  });

  it('does not repeat the wording of a description it cannot read', () => {
    const storageRoot = mkdtempSync(join(tmpdir(), 'psfn-image-complete-broken-'));
    tempDirs.push(storageRoot);
    mkdirSync(join(storageRoot, 'attempt'));
    const localPath = join(storageRoot, 'attempt', 'lighthouse.png');
    writeFileSync(`${localPath}${GENERATED_IMAGE_META_SUFFIX}`, 'a lighthouse at dusk');

    expect(() => completeImageArtifact({ storageRoot, localPath, metadata: {} }))
      .toThrow(/^Stored image description is not open for completion$/u);
  });
});
