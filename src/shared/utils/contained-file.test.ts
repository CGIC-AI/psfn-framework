import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { materializeContainedFileSync, openContainedFile, sameContent, sameFile } from './contained-file.js';
import { measurePlantedFifoRejection } from '../../test-support/planted-fifo.js';

describe('materializeContainedFileSync', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('rejects a path swapped to an outside symlink immediately before open', () => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-contained-file-'));
    roots.push(root);
    const allowed = join(root, 'allowed');
    const outside = join(root, 'outside');
    mkdirSync(allowed);
    mkdirSync(outside);
    const candidate = join(allowed, 'image.png');
    const secret = join(outside, 'secret.png');
    writeFileSync(candidate, 'safe');
    writeFileSync(secret, 'peer-secret');

    expect(() => materializeContainedFileSync({
      path: candidate,
      root: allowed,
      readMaxBytes: 1_000,
      beforeOpen: () => {
        unlinkSync(candidate);
        symlinkSync(secret, candidate);
      },
    })).toThrow();
  });

  it('returns immutable bytes read from the validated descriptor', () => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-contained-file-'));
    roots.push(root);
    const allowed = join(root, 'allowed');
    mkdirSync(allowed);
    const candidate = join(allowed, 'image.png');
    writeFileSync(candidate, 'safe-bytes');

    const result = materializeContainedFileSync({
      path: candidate,
      root: allowed,
      readMaxBytes: 1_000,
    });
    writeFileSync(candidate, 'changed-later');

    expect(result.bytes?.toString('utf8')).toBe('safe-bytes');
  });

  it('only validates a file whose bytes nobody asked for', () => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-contained-file-'));
    roots.push(root);
    const candidate = join(root, 'image.png');
    writeFileSync(candidate, 'safe-bytes');

    expect(materializeContainedFileSync({ path: candidate, root })).toMatchObject({
      canonicalPath: candidate,
      stats: { size: 10 },
      bytes: null,
    });
  });

  it('rejects a parent directory swapped to an outside symlink before open', () => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-contained-parent-swap-'));
    const outside = mkdtempSync(join(tmpdir(), 'psfn-contained-parent-outside-'));
    roots.push(root, outside);
    const parent = join(root, 'parent');
    const movedParent = join(root, 'moved-parent');
    mkdirSync(parent);
    writeFileSync(join(parent, 'image.png'), 'safe');
    writeFileSync(join(outside, 'image.png'), 'outside-secret');

    expect(() => materializeContainedFileSync({
      path: join(parent, 'image.png'),
      root,
      readMaxBytes: 1_000,
      beforeOpen: () => {
        renameSync(parent, movedParent);
        symlinkSync(outside, parent, 'dir');
      },
    })).toThrow('outside its authenticated root');
  });

  it('rejects a contained hard-link alias when exclusive inode ownership is required', () => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-contained-hardlink-'));
    roots.push(root);
    const original = join(root, 'original.png');
    const alias = join(root, 'alias.png');
    writeFileSync(original, 'shared-inode');
    linkSync(original, alias);

    expect(() => materializeContainedFileSync({
      path: alias,
      root,
      readMaxBytes: 1_000,
      requireSingleLink: true,
    })).toThrow('hard-link alias');
  });

  it('rejects a planted FIFO without blocking the opener', () => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-contained-file-'));
    roots.push(root);
    const allowed = join(root, 'allowed');
    mkdirSync(allowed);
    const { error, elapsedMs } = measurePlantedFifoRejection(join(allowed, 'image.png'), () => materializeContainedFileSync({
      path: join(allowed, 'image.png'),
      root: allowed,
      readMaxBytes: 1_000,
    }));
    expect(String(error)).toMatch(/must be a regular file/u);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});

describe('sameContent and sameFile', () => {
  const file = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5, nlink: 1 } as Stats;

  it.each([{ dev: 9 }, { ino: 9 }, { size: 9 }, { mtimeMs: 9 }])('tell another or a rewritten file apart: %o', (change) => {
    expect(sameContent(file, { ...file, ...change } as Stats)).toBe(false);
    expect(sameFile(file, { ...file, ...change } as Stats)).toBe(false);
  });

  it.each([{ ctimeMs: 9 }, { nlink: 9 }])('disagree about a file that only changed around its content: %o', (change) => {
    expect(sameContent(file, { ...file, ...change } as Stats)).toBe(true);
    expect(sameFile(file, { ...file, ...change } as Stats)).toBe(false);
  });
});

describe('openContainedFile', () => {
  let root: string;
  let allowed: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'psfn-contained-open-'));
    allowed = join(root, 'allowed');
    mkdirSync(allowed);
    writeFileSync(join(allowed, 'model.glb'), 'inside');
    writeFileSync(join(root, 'secret.glb'), 'outside');
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('hands over the validated file itself, open', async () => {
    const opened = await openContainedFile({ path: join(allowed, 'model.glb'), root: allowed });
    // The name may point elsewhere by now. The handle still reads the file that was checked.
    unlinkSync(join(allowed, 'model.glb'));
    symlinkSync(join(root, 'secret.glb'), join(allowed, 'model.glb'));
    try {
      expect(opened.stats.size).toBe(6);
      expect(await opened.handle.readFile('utf8')).toBe('inside');
    } finally {
      await opened.handle.close();
    }
  });

  it('refuses a link, a path that leads outside and a folder', async () => {
    symlinkSync(join(root, 'secret.glb'), join(allowed, 'link.glb'));
    symlinkSync(root, join(allowed, 'up'), 'dir');
    await expect(openContainedFile({ path: join(allowed, 'link.glb'), root: allowed })).rejects.toThrow('ELOOP');
    await expect(openContainedFile({ path: join(allowed, 'up', 'secret.glb'), root: allowed }))
      .rejects.toThrow('outside its authenticated root');
    await expect(openContainedFile({ path: allowed, root })).rejects.toThrow('must be a regular file');
  });
});
