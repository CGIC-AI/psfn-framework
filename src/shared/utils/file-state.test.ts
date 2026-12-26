import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileState } from './file-state.js';

describe('readFileState', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-file-state-'));
    path = join(dir, 'state.json');
    writeFileSync(path, 'first');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('stays the same while a file is only read', () => {
    const before = readFileState(path);
    readFileSync(path, 'utf8');
    expect(readFileState(path)).toBe(before);
  });

  it('changes when a file grows, is replaced or goes away', () => {
    const states = [readFileState(path)];

    appendFileSync(path, ' line');
    states.push(readFileState(path));

    // A file of the same size and time, moved into place like every atomic write.
    const { atime, mtime } = statSync(path);
    writeFileSync(`${path}.tmp`, 'other line');
    utimesSync(`${path}.tmp`, atime, mtime);
    renameSync(`${path}.tmp`, path);
    states.push(readFileState(path));

    rmSync(path);
    states.push(readFileState(path));

    expect(new Set(states).size).toBe(4);
  });

  it('reports a path that cannot exist as missing', () => {
    expect(readFileState(join(path, 'below'))).toBe(readFileState(join(dir, 'none')));
  });
});
