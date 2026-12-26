import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scanJsonlFileBackward } from '../persistence/jsonl-segments.js';
import {
  appendJsonLine,
  resolveJsonLinesReadLimits,
  streamJsonLines,
} from '../shared/utils/jsonl.js';
import { recordFileIo } from './recorded-file-io.js';

describe('recordFileIo', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'recorded-file-io-'));
    path = join(dir, 'rows.jsonl');
    writeFileSync(path, '{"row":1}\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['a whole read', () => readFileSync(path), { bytesRead: 10, bytesWritten: 0 }],
    ['a whole read as text', () => readFileSync(path, 'utf8'), { bytesRead: 10, bytesWritten: 0 }],
    ['a read from the end', () => scanJsonlFileBackward(path, { chunkBytes: 64 }, () => true), { bytesRead: 10, bytesWritten: 0 }],
    ['a stream', () => streamJsonLines(path, resolveJsonLinesReadLimits(null), () => undefined), { bytesRead: 10, bytesWritten: 0 }],
    ['a write', () => { writeFileSync(path, 'ü'); }, { bytesRead: 0, bytesWritten: 2 }],
    ['an append', () => { appendJsonLine(path, { row: 2 }); }, { bytesRead: 0, bytesWritten: 10 }],
    ['nothing', () => undefined, { bytesRead: 0, bytesWritten: 0 }],
  ])('counts the bytes of %s once', async (_name, work, expected) => {
    await expect(recordFileIo(work)).resolves.toEqual(expected);
  });

  it('stops counting when the work is done, also when it fails', async () => {
    await expect(recordFileIo(() => { throw new Error('no luck'); })).rejects.toThrow('no luck');
    const io = await recordFileIo(() => undefined);
    appendFileSync(path, 'more');
    expect(io).toEqual({ bytesRead: 0, bytesWritten: 0 });
  });
});
