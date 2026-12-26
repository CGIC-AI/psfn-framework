import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JournalEntry, SessionEntry } from '../../core/session/types.js';
import { backfillLegacyTurnId } from '../../core/turns/id.js';
import { createFilesystemSessionArchivePort } from '../journals/journal/port.js';
import { createKeyringIntegrityProvider } from './store-primitives.js';
import { makeRolledFilePath } from './store/channel-filenames.js';
import { SessionJournalRuntime } from './store/journal-runtime.js';
import { SessionStore } from './store.js';

const CHANNEL = 'api:rolled-reads';
const KEYRING = { activeVersion: 'v1', keys: { v1: 'invented-test-session-secret' } };
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function newDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'psfn-rolled-reads-'));
  directories.push(directory);
  return directory;
}

function openStore(directory: string, signed: boolean): SessionStore {
  return new SessionStore(directory, signed ? { integrityKeyring: KEYRING } : {});
}

function journalLines(directory: string): { path: string; lines: string[] } {
  const name = readdirSync(directory).find(file => file.endsWith('.jsonl') && !file.startsWith('_'))!;
  const path = join(directory, name);
  return { path, lines: readFileSync(path, 'utf8').trim().split('\n') };
}

/** The same signed rows twice: in one file, and rolled into segments cut after the given row counts. */
function writeTwins(
  signed: boolean,
  cuts: readonly number[],
  tamper: { id: number; change: (entry: JournalEntry, first: JournalEntry) => JournalEntry } | null = null,
): { single: string; rolled: string } {
  const single = newDirectory();
  const writer = openStore(single, signed);
  for (let turn = 1; turn <= 12; turn += 1) {
    writer.append({
      channelId: CHANNEL,
      role: 'user',
      content: `question ${String(turn)}`,
      timestamp: turn * 1_000,
      discordMessageId: `message-${String(turn)}`,
    });
    writer.append({ channelId: CHANNEL, role: 'assistant', content: `answer ${String(turn)}`, timestamp: turn * 1_000 + 500 });
  }
  const { path, lines: written } = journalLines(single);
  const first = JSON.parse(written[0]!) as JournalEntry;
  const lines = written.map((line) => {
    const entry = JSON.parse(line) as JournalEntry;
    return tamper && entry.id === tamper.id ? JSON.stringify(tamper.change(entry, first)) : line;
  });
  writeFileSync(path, `${lines.join('\n')}\n`);
  rmSync(join(single, '_channel_index.json'));

  const rolled = newDirectory();
  const firstPath = join(rolled, path.slice(single.length + 1));
  [0, ...cuts].forEach((start, index) => {
    const segment = lines.slice(start, cuts[index] ?? lines.length);
    writeFileSync(
      index === 0 ? firstPath : makeRolledFilePath(firstPath, index + 1),
      segment.length > 0 ? `${segment.join('\n')}\n` : '',
    );
  });
  return { single, rolled };
}

const isQuestion = (entry: SessionEntry): boolean => entry.role === 'user';

describe.each([
  { signed: true, cuts: [8, 16] },
  { signed: false, cuts: [8, 16] },
  { signed: true, cuts: [2, 4, 23] },
])('reads of a rolled journal (signed: $signed, cut after $cuts)', ({ signed, cuts }) => {
  it('finds the latest matching entries in every segment', () => {
    const { single, rolled } = writeTwins(signed, cuts);
    const find = (directory: string, limit: number, stopBeforeTimestamp?: number) => openStore(directory, signed)
      .findLatestEntries(CHANNEL, isQuestion, limit, stopBeforeTimestamp === undefined ? {} : { stopBeforeTimestamp });

    for (let limit = 1; limit <= 13; limit += 1) {
      const found = find(rolled, limit);
      expect(found).toEqual(find(single, limit));
      expect(found).toHaveLength(Math.min(limit, 12));
      expect(found.every(entry => entry.content.startsWith('question '))).toBe(true);
    }
    for (const stop of [1, 3_000, 5_000, 9_500, 20_000]) {
      expect(find(rolled, 12, stop)).toEqual(find(single, 12, stop));
    }
    expect(openStore(rolled, signed).findLatestEntries(
      CHANNEL,
      entry => entry.discordMessageId === 'message-1',
    ).map(entry => entry.content)).toEqual(['question 1']);
  });

  it('pages back through every segment, synchronously and asynchronously', async () => {
    const { single, rolled } = writeTwins(signed, cuts);
    for (const limit of [1, 3, 24]) {
      for (let beforeId = 1; beforeId <= 26; beforeId += 1) {
        const expected = openStore(single, signed).getEntriesBefore(CHANNEL, beforeId, limit);
        expect(expected).toHaveLength(Math.min(limit, beforeId - 1, 24));
        const store = openStore(rolled, signed);
        expect(store.getEntriesBefore(CHANNEL, beforeId, limit)).toEqual(expected);
        expect(await store.getEntriesBeforeAsync(CHANNEL, beforeId, limit)).toEqual(expected);
      }
    }
  });
});

it.each([3, 8, 9, 20])('marks tampered row %i of a rolled journal exactly as in a single file', async (tamperedId) => {
  const { single, rolled } = writeTwins(true, [8, 16], {
    id: tamperedId,
    change: entry => ({ ...entry, content: 'tampered' }),
  });
  const all = () => true;
  expect(openStore(rolled, true).findLatestEntries(CHANNEL, all, 24))
    .toEqual(openStore(single, true).findLatestEntries(CHANNEL, all, 24));
  const expected = openStore(single, true).getEntriesBefore(CHANNEL, 25, 24);
  expect(expected.find(entry => entry.id === tamperedId)?.content).toContain('unverified_history');
  expect(openStore(rolled, true).getEntriesBefore(CHANNEL, 25, 24)).toEqual(expected);
  expect(await openStore(rolled, true).getEntriesBeforeAsync(CHANNEL, 25, 24)).toEqual(expected);
});

it('does not accept a copy of the first row at the start of a later segment', () => {
  const { single, rolled } = writeTwins(true, [8, 16], { id: 9, change: (_entry, first) => first });
  const contents = (directory: string) => openStore(directory, true)
    .findLatestEntries(CHANNEL, entry => entry.id === 1, 2)
    .map(entry => entry.content);
  expect(contents(rolled)).toEqual(contents(single));
  expect(contents(rolled).filter(content => content.includes('unverified_history'))).toHaveLength(1);
});

it('keeps a turn redacted in the newest segment out of pages from older ones', async () => {
  const { single, rolled } = writeTwins(true, [8, 16]);
  const target = openStore(rolled, true).getEntriesBefore(CHANNEL, 4, 1)[0]!;
  const turnId = backfillLegacyTurnId(
    `legacy-turn:${target.channelId}:${String(target.id)}:${String(target.timestamp)}:${target.role}`,
  );
  await openStore(single, true).redactTurn(CHANNEL, turnId);
  await openStore(rolled, true).redactTurn(CHANNEL, turnId);

  const expected = openStore(single, true).getEntriesBefore(CHANNEL, 25, 24);
  expect(expected).toHaveLength(23);
  expect(expected.some(entry => entry.id === target.id)).toBe(false);
  expect(openStore(rolled, true).getEntriesBefore(CHANNEL, 25, 24)).toEqual(expected);
  expect(await openStore(rolled, true).getEntriesBeforeAsync(CHANNEL, 25, 24)).toEqual(expected);
  expect(openStore(rolled, true).findLatestEntries(CHANNEL, entry => entry.id === target.id)).toEqual([]);
});

it('reads older segments only while more is wanted', () => {
  const { rolled } = writeTwins(true, [8, 16]);
  const port = createFilesystemSessionArchivePort();
  const matching = vi.spyOn(port, 'readJournalMatchingEntriesBackward');
  const before = vi.spyOn(port, 'readJournalEntriesBefore');
  const runtime = new SessionJournalRuntime(createKeyringIntegrityProvider(KEYRING), port);
  const archives = readdirSync(rolled).filter(file => file.endsWith('.jsonl')).sort()
    .sort((left, right) => left.length - right.length)
    .map(file => runtime.openArchive(CHANNEL, join(rolled, file)));

  expect(runtime.findLatestEntries(archives, isQuestion, 4)).toHaveLength(4);
  expect(runtime.findLatestEntries(archives, isQuestion, 24, 10_000)).toHaveLength(3);
  expect(matching).toHaveBeenCalledTimes(2);
  expect(runtime.readEntriesBefore(archives, 25, 8)).toHaveLength(8);
  expect(before).toHaveBeenCalledTimes(1);
});
