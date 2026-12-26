import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JournalEntry, SessionEntry } from '../../core/session/types.js';
import { fileCalls } from '../../test-support/recorded-file-calls.js';
import { buildMessageJournalEntry, signJournalEntry } from '../journals/journal-utils.js';
import { createFilesystemSessionArchivePort } from '../journals/journal/port.js';
import { L0_SESSION_FILE_MAX_BYTES, SessionStore } from './store.js';
import { makeRolledFilePath } from './store/channel-filenames.js';

vi.mock('node:fs', async (importOriginal) => {
  const { recordFileCalls } = await import('../../test-support/recorded-file-calls.js');
  return recordFileCalls(await importOriginal<typeof import('node:fs')>());
});

const CHANNEL = 'api:read-cost';
const KEYRING = { activeVersion: 'v1', keys: { v1: 'invented-test-session-secret' } };
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A signed conversation of questions and answers, in files of 200 lines each. */
function openLongTalk(lineCount: number, port = createFilesystemSessionArchivePort()): SessionStore {
  const directory = mkdtempSync(join(tmpdir(), 'psfn-read-cost-'));
  directories.push(directory);
  const lines: JournalEntry[] = [];
  for (let id = 1; id <= lineCount; id += 1) {
    lines.push(signJournalEntry(buildMessageJournalEntry(id, {
      channelId: CHANNEL,
      role: id % 2 === 0 ? 'assistant' : 'user',
      content: `line ${String(id)}`,
      timestamp: id * 1_000,
      discordMessageId: `message-${String(id)}`,
    }), KEYRING, lines.at(-1)?._hmac ?? null));
  }
  const firstPath = port.resolveArchivePath(port.createArchive(directory, CHANNEL, { timestamp: 1_000 }));
  for (let part = 0; part * 200 < lineCount; part += 1) {
    const path = part === 0 ? firstPath : makeRolledFilePath(firstPath, part + 1);
    port.writeJournalFile(port.openArchive(CHANNEL, path), lines.slice(part * 200, (part + 1) * 200));
  }
  const store = new SessionStore(directory, { integrityKeyring: KEYRING, sessionArchivePort: port });
  // The one search for redactions, which a worker does after a start.
  store.getRecent(CHANNEL, 1);
  return store;
}

/** What `read` returned, how many conversation files it opened and how many JSON texts it parsed. */
function measure<T>(read: () => T): { result: T; cost: { opened: number; parsed: number } } {
  fileCalls.clear();
  const parse = vi.spyOn(JSON, 'parse');
  const result = read();
  const cost = {
    opened: fileCalls.opened.filter(path => path.endsWith('.jsonl')).length,
    parsed: parse.mock.calls.length,
  };
  parse.mockRestore();
  return { result, cost };
}

const isQuestion = (entry: SessionEntry): boolean => entry.role === 'user';

describe('what a look at the newest lines costs', () => {
  it.each<[string, (store: SessionStore, newest: number) => SessionEntry[], number]>([
    ['the newest messages', store => store.getRecent(CHANNEL, 24), 24],
    ['a page before the newest line', (store, newest) => store.getEntriesBefore(CHANNEL, newest, 24), 24],
    ['the first page of a search', store => store.getEntriesBefore(CHANNEL, Number.MAX_SAFE_INTEGER, 24), 24],
    ['a range that ends at the newest line', (store, newest) => store.getEntriesInRange(CHANNEL, newest - 23, newest), 24],
    ['the newest questions', store => store.findLatestEntries(CHANNEL, isQuestion, 24), 24],
    ['a message that is stored', (store, newest) => (
      store.findLatestEntries(CHANNEL, entry => entry.discordMessageId === `message-${String(newest - 9)}`)
    ), 1],
  ])('is the same in a ten times longer conversation: %s', (_name, look, length) => {
    const [short, long] = [500, 5_000].map((lineCount) => {
      const store = openLongTalk(lineCount);
      const { result, cost } = measure(() => look(store, lineCount));
      expect(result).toHaveLength(length);
      return cost;
    });
    expect(long).toEqual(short);
  });

  it('is the same after a message without text, which leaves the list without a preview', () => {
    const [short, long] = [500, 5_000].map((lineCount) => {
      const store = openLongTalk(lineCount);
      store.append({ channelId: CHANNEL, role: 'user', content: '', timestamp: 10_000_000 });
      const { result, cost } = measure(() => store.getRecent(CHANNEL, 24));
      expect(result.at(-1)?.content).toBe('');
      return cost;
    });
    expect(long).toEqual(short);
  });

  it('is the same after the message that began a new file', () => {
    const [short, long] = [500, 5_000].map((lineCount) => {
      const port = createFilesystemSessionArchivePort();
      const store = openLongTalk(lineCount, port);
      vi.spyOn(port, 'archiveByteLength').mockReturnValueOnce(L0_SESSION_FILE_MAX_BYTES);
      store.append({ channelId: CHANNEL, role: 'user', content: 'first in its file', timestamp: 10_000_000 });
      const { result, cost } = measure(() => store.getRecent(CHANNEL, 24));
      expect(result).toHaveLength(24);
      return cost;
    });
    expect(long).toEqual(short);
  });
});
