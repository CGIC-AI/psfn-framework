import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { materializeContainedFileSync } from './contained-file.js';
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
