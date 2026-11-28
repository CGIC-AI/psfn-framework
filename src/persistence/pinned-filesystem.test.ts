import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { measurePlantedFifoRejection } from '../test-support/planted-fifo.js';
import {
  closePinnedDirectory,
  pinAbsoluteDirectory,
  readPinnedRegularFile,
  setPinnedRegularFileMode,
  statPinnedRegularFile,
} from './pinned-filesystem.js';

describe('pinned regular-file leaves', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['stat', (directory: ReturnType<typeof pinAbsoluteDirectory>) => statPinnedRegularFile(directory, 'x.png', 'Image')],
    ['read', (directory: ReturnType<typeof pinAbsoluteDirectory>) => readPinnedRegularFile(directory, 'x.png', 'Image')],
    ['chmod', (directory: ReturnType<typeof pinAbsoluteDirectory>) => setPinnedRegularFileMode(directory, 'x.png', 'Image', 0o600)],
  ])('rejects a planted FIFO without blocking on %s', (_operation, operate) => {
    const root = mkdtempSync(join(tmpdir(), 'psfn-pinned-fifo-'));
    roots.push(root);
    const directory = pinAbsoluteDirectory(root, 'Image directory');
    try {
      const { error, elapsedMs } = measurePlantedFifoRejection(join(root, 'x.png'), () => operate(directory));
      expect(String(error)).toMatch(/must be a regular file/u);
      expect(elapsedMs).toBeLessThan(1_000);
    } finally {
      closePinnedDirectory(directory);
    }
  });
});
