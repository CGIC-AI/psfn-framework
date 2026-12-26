import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionEntry } from '../../core/session/types.js';
import { createFilesystemSessionArchivePort } from '../journals/journal/port.js';
import { L0_SESSION_FILE_MAX_BYTES, SessionStore } from './store.js';

/** What was forced onto the disk: the content of each file, by inode, and the names each folder had. */
const disk = vi.hoisted(() => ({
  forced: [] as string[],
  contents: new Map<number, string>(),
  names: new Map<string, Map<string, number>>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const paths = new Map<number, string>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const descriptor = actual.openSync(...args);
      paths.set(descriptor, String(args[0]));
      return descriptor;
    },
    fsyncSync: (descriptor: number) => {
      const path = paths.get(descriptor)!;
      const stats = actual.fstatSync(descriptor);
      disk.forced.push(path);
      if (stats.isDirectory()) {
        disk.names.set(path, new Map(actual.readdirSync(path)
          .map(name => [name, actual.statSync(`${path}/${name}`).ino])));
      } else {
        disk.contents.set(stats.ino, actual.readFileSync(path, 'utf8'));
      }
    },
  };
});

const CHANNEL = 'api:flushed-talk';
const LIST = '_channel_index.json';
const KEYRING = { activeVersion: 'v1', keys: { v1: 'invented-test-session-secret' } };
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'psfn-flush-'));
  disk.forced.length = 0;
  disk.contents.clear();
  disk.names.clear();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function openStore(directory: string) {
  const port = createFilesystemSessionArchivePort();
  const byteLength = vi.spyOn(port, 'archiveByteLength');
  const store = new SessionStore(directory, { integrityKeyring: KEYRING, sessionArchivePort: port });
  let id = 0;
  const say = (role: SessionEntry['role']): void => {
    id += 1;
    store.append({ channelId: CHANNEL, role, content: `line ${String(id)}`, timestamp: id * 1_000 });
  };
  return {
    store,
    talk: (turns: number) => {
      for (let turn = 0; turn < turns; turn += 1) {
        say('user');
        say('assistant');
      }
    },
    /** The next line finds the newest file full and begins another one. */
    beginAnotherFile: () => {
      byteLength.mockReturnValueOnce(L0_SESSION_FILE_MAX_BYTES);
      say('user');
      say('assistant');
    },
  };
}

function conversationFiles(directory: string): string[] {
  return readdirSync(directory).filter(name => name.endsWith('.jsonl')).sort();
}

/** The folder as it is found when the power went right after the last flush, with this left of the list. */
function afterPowerCut(directory: string, list: string | null): string {
  const found = join(root, `found-${String(readdirSync(root).length)}`);
  mkdirSync(found);
  for (const [name, inode] of disk.names.get(directory) ?? []) {
    if (name.endsWith('.jsonl')) writeFileSync(join(found, name), disk.contents.get(inode) ?? '');
  }
  if (list !== null) writeFileSync(join(found, LIST), list);
  return found;
}

describe('forcing a conversation onto the disk', () => {
  it('keeps every line of it over a power cut, whatever is left of the list of conversations', () => {
    const directory = join(root, 'sessions');
    const { store, talk, beginAnotherFile } = openStore(directory);
    talk(3);
    const lists: Array<string | null> = [null, '', readFileSync(join(directory, LIST), 'utf8')];
    const expectAllKept = (fileCount: number): void => {
      store.flushSessionJournal(CHANNEL);
      const lines = store.getRecent(CHANNEL, 100);
      for (const list of lists) {
        const found = afterPowerCut(directory, list);
        expect(conversationFiles(found)).toHaveLength(fileCount);
        expect(openStore(found).store.getRecent(CHANNEL, 100)).toEqual(lines);
      }
    };

    expectAllKept(1);
    // Lines that nobody forced, and after them a new file.
    talk(2);
    beginAnotherFile();
    expectAllKept(2);
    talk(1);
    beginAnotherFile();
    beginAnotherFile();
    expectAllKept(4);
    // A file put in the place of another, as a repair does it.
    const newest = join(directory, conversationFiles(directory).at(-1)!);
    copyFileSync(newest, `${newest}.repaired`);
    renameSync(`${newest}.repaired`, newest);
    talk(1);
    expectAllKept(4);
  });

  it.each([1, 4])('forces the newest file only, of a conversation in %i more', (more) => {
    const directory = join(root, 'sessions');
    const { store, talk, beginAnotherFile } = openStore(directory);
    talk(1);
    for (let file = 0; file < more; file += 1) beginAnotherFile();
    store.flushSessionJournal(CHANNEL);

    disk.forced.length = 0;
    talk(1);
    store.flushSessionJournal(CHANNEL);

    expect(disk.forced.map(path => basename(path))).toEqual([conversationFiles(directory).at(-1)]);
  });
});
