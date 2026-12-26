import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GatewayClientSessionIntegrityRuntime,
  type SessionIntegritySyncRequest,
} from '../../boundary/gateway/client/session-integrity-runtime.js';
import { buildCompactionSourceHashTag } from '../../core/session/compaction-audit.js';
import { createCompactionBoundaryStore } from '../../core/session/manager/compaction-boundary-store.js';
import type { CompactionSummary, JournalEntry, SessionEntry } from '../../core/session/types.js';
import type { TurnID } from '../../shared/contracts/runtime.js';
import type { SessionIntegrityFailureEvent } from '../../shared/contracts/session-integrity.js';
import { randomSource } from '../../test-support/random-source.js';
import {
  buildCompactionJournalEntry,
  buildExtractionMarkerJournalEntry,
  buildMessageJournalEntry,
  buildTurnTombstoneJournalEntry,
  journalToCompactionSummary,
  journalToSessionEntry,
  journalToTurnTombstoneEntry,
  parseJournalText,
  resolveJournalIntegrityChainCandidates,
  signJournalEntry,
  verifyJournalEntryIntegrity,
  wrapUnverifiedHistory,
} from '../journals/journal-utils.js';
import { createFilesystemSessionArchivePort } from '../journals/journal/port.js';
import type { JournalIntegrityVerificationResult } from '../journals/journal/types.js';
import { SessionStore } from './store.js';
import { makeRolledFilePath } from './store/channel-filenames.js';

const CHANNEL = 'api:long-talk';
const ROOT_FILE = '20260715_api-long-talk_user_000001.jsonl';
const KEYRING = { activeVersion: 'v1', keys: { v1: 'long-talk-test-key' } };
const OPEN_END = Number.MAX_SAFE_INTEGER;
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'psfn-long-talk-'));
  dirs.push(dir);
  return dir;
}

function turnIdFor(turn: number): TurnID {
  return `01900000-0000-7000-8000-${String(turn).padStart(12, '0')}` as TurnID;
}

function messageLine(id: number, turn = id, content = `line ${id}`): JournalEntry {
  const role = id % 2 === 0 ? 'assistant' : 'user';
  return buildMessageJournalEntry(id, {
    channelId: CHANNEL,
    role,
    content,
    timestamp: id * 1_000,
    metadata: JSON.stringify({
      turn: { schemaVersion: 1, turnId: turnIdFor(turn), requestId: `req-${turn}`, role },
    }),
  });
}

function tombstoneLine(id: number, turn: number, action: 'redact' | 'restore'): JournalEntry {
  return buildTurnTombstoneJournalEntry(id, CHANNEL, {
    turnId: turnIdFor(turn),
    action,
    timestamp: id * 1_000,
  });
}

function signAll(entries: readonly JournalEntry[]): JournalEntry[] {
  let previousHmac: string | null = null;
  return entries.map((entry) => {
    const signed = signJournalEntry(entry, KEYRING, previousHmac);
    previousHmac = signed._hmac ?? null;
    return signed;
  });
}

function toText(lines: readonly string[]): string {
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function readLines(filePath: string): string[] {
  return readFileSync(filePath, 'utf8').split('\n').filter(line => line.length > 0);
}

/** A conversation whose last summary covers 100 lines and leaves the newest 30 open, however long it is. */
function writeLongTalk(lineCount: number): string {
  const dir = newDir();
  const coveredUpTo = lineCount - 30;
  const summaryLines = new Map([
    [Math.floor(lineCount / 4), Math.floor(lineCount / 4) - 20],
    [Math.floor(lineCount / 2), Math.floor(lineCount / 2) - 20],
    [coveredUpTo + 5, coveredUpTo],
  ]);
  const covered = Array.from({ length: 100 }, (_, index) => coveredUpTo - 99 + index)
    .map(id => journalToSessionEntry(messageLine(id))!);
  const entries = Array.from({ length: lineCount }, (_, index) => {
    const id = index + 1;
    const covers = summaryLines.get(id);
    if (covers === undefined) return messageLine(id);
    const tag = covers === coveredUpTo ? `\n${buildCompactionSourceHashTag(covered)}` : '';
    return buildCompactionJournalEntry(id, CHANNEL, `summary up to ${covers}${tag}`, covers, id * 1_000);
  });
  writeFileSync(join(dir, ROOT_FILE), toText(signAll(entries).map(entry => JSON.stringify(entry))), 'utf8');
  return dir;
}

/** The store as an agent has it: every check is a request, and finished checks are remembered. */
function openCountingStore(dir: string, duringFirstCheck: () => void = () => {}) {
  const counts = { checks: 0 };
  let isFirstCheck = true;
  const requestSync: SessionIntegritySyncRequest = <T>(method: string, params: Record<string, unknown>) => {
    const { entry, previousHmac } = params as { entry: JournalEntry; previousHmac: string | null };
    if (method === 'session.hmac.sign') return { entry: signJournalEntry(entry, KEYRING, previousHmac) } as T;
    counts.checks += 1;
    if (isFirstCheck) {
      isFirstCheck = false;
      duringFirstCheck();
    }
    return verifyJournalEntryIntegrity(entry, KEYRING, previousHmac) as T;
  };
  const archivePort = createFilesystemSessionArchivePort();
  const wholeFiles = vi.spyOn(archivePort, 'readJournalFile');
  const scans = vi.spyOn(archivePort, 'readJournalMatchingEntriesBackward');
  const incidents: SessionIntegrityFailureEvent[] = [];
  const store = new SessionStore(dir, {
    integrityProvider: new GatewayClientSessionIntegrityRuntime({ endpoint: null, rpcTimeoutMs: 1_000 })
      .createProvider(requestSync),
    sessionArchivePort: archivePort,
    integrityObserver: { recordIntegrityFailure: event => { incidents.push(event); } },
  });
  /** What `read` returned and what it cost: checks, whole files read, files searched. */
  const measure = <T>(read: () => T) => {
    counts.checks = 0;
    wholeFiles.mockClear();
    scans.mockClear();
    const result = read();
    return {
      result,
      cost: { checks: counts.checks, wholeFiles: wholeFiles.mock.calls.length, scans: scans.mock.calls.length },
    };
  };
  return { store, incidents, measure };
}

describe('reading a range of a long conversation', () => {
  it.each([
    ['is open at its end', OPEN_END],
    ['ends exactly at the newest line', 5_000],
  ])('reads the newest lines without going back to the first one when the range %s', (_case, endId) => {
    const { store, measure } = openCountingStore(writeLongTalk(5_000));

    const { result, cost } = measure(() => store.getEntriesInRange(CHANNEL, 4_971, endId));

    expect(result.map(entry => entry.id)).toEqual(
      Array.from({ length: 30 }, (_, index) => 4_971 + index).filter(id => id !== 4_975),
    );
    // The line before the range shows that no line of it is missing. The one search is for redactions.
    expect(cost).toEqual({ checks: 31, wholeFiles: 0, scans: 1 });
  });

  it('returns a line that another process writes during the read', () => {
    const dir = writeLongTalk(200);
    const other = openCountingStore(dir).store;
    const { store } = openCountingStore(dir, () => {
      other.append({ channelId: CHANNEL, role: 'user', content: 'from elsewhere', timestamp: 500_000 });
    });

    expect(store.getEntriesInRange(CHANNEL, 171, OPEN_END).at(-1)?.content).toBe('from elsewhere');
  });
});

/** The reading steps of one message. */
function readForMessage(store: SessionStore) {
  const talk = createCompactionBoundaryStore(store);
  return { recent: talk.getRecent(CHANNEL, 500), summaries: talk.getCompactionSummaries(CHANNEL) };
}

describe('reading a long conversation for one message', () => {
  it('costs hardly more for 5,000 than for 500 lines after a start', () => {
    const [short, long] = [500, 5_000].map((lineCount) => {
      const { store, measure } = openCountingStore(writeLongTalk(lineCount));
      const { result, cost } = measure(() => readForMessage(store));
      expect(result.recent.map(entry => entry.id)).toEqual(
        Array.from({ length: 30 }, (_, index) => lineCount - 29 + index).filter(id => id !== lineCount - 25),
      );
      expect(result.summaries.map(summary => summary.coveredUpTo)).toEqual([
        Math.floor(lineCount / 4) - 20,
        Math.floor(lineCount / 2) - 20,
        lineCount - 30,
      ]);
      // The latest summary is offered as addressable only when the lines it covers were read and matched.
      expect(result.summaries.at(-1)?.summary).toContain('within="latest_compaction_source"');
      return cost;
    });

    // One search for summaries, one for redactions.
    for (const cost of [short, long]) expect(cost).toMatchObject({ wholeFiles: 0, scans: 2 });
    // The 30 open lines, the 100 lines of the latest summary, the three summaries, and the line before each piece.
    expect(short!.checks).toBeLessThanOrEqual(30 + 100 + 3 + 5);
    // Above 256 KiB the 100 lines have to be found first, and every step of that is checked.
    expect(long!.checks).toBeLessThanOrEqual(short!.checks + 50);
  });

  it.each([
    { lineCount: 500, checks: 2 },
    { lineCount: 5_000, checks: 2 + 10 },
  ])('needs at most $checks checks for two new lines behind $lineCount', ({ lineCount, checks }) => {
    const { store, measure } = openCountingStore(writeLongTalk(lineCount));
    readForMessage(store);

    for (let turn = 0; turn < 3; turn += 1) {
      store.append({ channelId: CHANNEL, role: 'user', content: `question ${turn}`, timestamp: 9_000_000 + turn });
      store.append({ channelId: CHANNEL, role: 'assistant', content: `answer ${turn}`, timestamp: 9_000_001 + turn });
      const { result, cost } = measure(() => readForMessage(store));
      expect(result.recent.at(-1)?.content).toBe(`answer ${turn}`);
      expect(result.summaries).toHaveLength(3);
      expect(cost).toMatchObject({ wholeFiles: 0, scans: 0 });
      expect(cost.checks).toBeLessThanOrEqual(checks);
    }
  });
});

// ── The same results as reading everything ──

interface FullRead {
  messages: SessionEntry[];
  summaries: CompactionSummary[];
}

/** The plain way: read every line, check every line, drop what is redacted. */
function readEverything(filePaths: readonly string[]): FullRead {
  let candidates: Array<string | null> = [null];
  let noticeShown = false;
  const redacted = new Set<string>();
  const messages: SessionEntry[] = [];
  const summaries: CompactionSummary[] = [];
  for (const entry of filePaths.flatMap(path => parseJournalText(readFileSync(path, 'utf8')).entries)) {
    const results = candidates.map(previousHmac => ({
      previousHmac,
      check: verifyJournalEntryIntegrity(entry, KEYRING, previousHmac),
    }));
    const passed = results.find(({ check }) => check.verified);
    candidates = [...new Set((passed ? [passed] : results).flatMap(({ check, previousHmac }) => (
      resolveJournalIntegrityChainCandidates(check, previousHmac)
    )))];
    const fence = (text: string, reason: JournalIntegrityVerificationResult['reason']): string => {
      if (passed) return text;
      const wrapped = wrapUnverifiedHistory(text, reason, { continuation: noticeShown });
      noticeShown = true;
      return wrapped;
    };
    if (passed) noticeShown = false;
    const message = journalToSessionEntry(entry);
    if (message) messages.push({ ...message, content: fence(message.content, results[0]!.check.reason) });
    const summary = journalToCompactionSummary(entry);
    if (summary) summaries.push({ ...summary, summary: fence(summary.summary, results[0]!.check.reason) });
    const tombstone = journalToTurnTombstoneEntry(entry);
    if (tombstone?.action === 'redact') redacted.add(tombstone.targetId);
    if (tombstone?.action === 'restore') redacted.delete(tombstone.targetId);
  }
  return {
    messages: messages.filter(message => (
      !redacted.has((JSON.parse(message.metadata!) as { turn: { turnId: string } }).turn.turnId)
    )),
    summaries,
  };
}

/** Messages in small turns with summaries, markers, redactions and restores between them. */
function randomTalk(random: (below: number) => number): JournalEntry[] {
  const lineCount = 8 + random(40);
  // Above 256 KiB a reader looks for its place in the file instead of starting at the end.
  const padding = random(3) === 0 ? 'x'.repeat(16 * 1_024) : '';
  const redactedTurns: number[] = [];
  return signAll(Array.from({ length: lineCount }, (_, index) => {
    const id = index + 1;
    const turn = Math.ceil(id / 3);
    const kind = random(20);
    if (id > 3 && kind === 0) {
      return buildCompactionJournalEntry(id, CHANNEL, `summary ${id}`, random(id), id * 1_000);
    }
    if (kind === 1) return buildExtractionMarkerJournalEntry(id, CHANNEL, random(id), id * 1_000);
    if (id > 3 && kind === 2) {
      const target = 1 + random(turn);
      redactedTurns.push(target);
      return tombstoneLine(id, target, 'redact');
    }
    if (redactedTurns.length > 0 && kind === 3) {
      return tombstoneLine(id, redactedTurns[random(redactedTurns.length)]!, 'restore');
    }
    return messageLine(id, turn, `line ${id} ${padding}`);
  }));
}

function changeContent(line: string): string {
  const entry = JSON.parse(line) as JournalEntry;
  if (entry.type === 'message') return JSON.stringify({ ...entry, content: `changed ${entry.id}` });
  if (entry.type === 'compaction') return JSON.stringify({ ...entry, summary: `changed ${entry.id}` });
  return JSON.stringify({ ...entry, timestamp: entry.timestamp + 1 });
}

function splitIntoFiles(dir: string, lines: readonly string[], random: (below: number) => number): string[] {
  const root = join(dir, ROOT_FILE);
  const cuts = Array.from({ length: random(3) }, () => 1 + random(lines.length - 1)).sort((a, b) => a - b);
  const bounds = [0, ...new Set(cuts), lines.length];
  const filePaths = bounds.slice(1).map((end, index) => {
    const filePath = index === 0 ? root : makeRolledFilePath(root, index + 1);
    writeFileSync(filePath, toText(lines.slice(bounds[index], end)), 'utf8');
    return filePath;
  });
  if (random(4) === 0) {
    // What a file change leaves until the first line is written to the new file.
    const empty = makeRolledFilePath(root, filePaths.length + 1);
    writeFileSync(empty, '', 'utf8');
    filePaths.push(empty);
  }
  return filePaths;
}

function expectSameAsReadingEverything(store: SessionStore, filePaths: readonly string[], ranges: readonly (readonly [number, number])[]): void {
  const expected = readEverything(filePaths);
  for (const [startId, endId] of ranges) {
    expect(store.getEntriesInRange(CHANNEL, startId, endId), `lines ${startId} to ${endId}`)
      .toEqual(expected.messages.filter(message => message.id >= startId && message.id <= endId));
  }
  expect(store.getCompactionSummaries(CHANNEL)).toEqual(expected.summaries);
}

describe('bounded reads of a conversation against reading everything', () => {
  it('fills a page across a withdrawn turn of many lines', () => {
    const entries = signAll([
      ...Array.from({ length: 30 }, (_, index) => messageLine(index + 1)),
      ...Array.from({ length: 150 }, (_, index) => messageLine(31 + index, 31)),
      ...Array.from({ length: 10 }, (_, index) => messageLine(181 + index)),
      tombstoneLine(191, 31, 'redact'),
    ]);
    const dir = newDir();
    writeFileSync(join(dir, ROOT_FILE), toText(entries.map(entry => JSON.stringify(entry))), 'utf8');
    const { store } = openCountingStore(dir);

    const expected = [...Array.from({ length: 14 }, (_, index) => 17 + index), 181, 182, 183, 184, 185, 186, 187, 188, 189, 190];
    expect(store.getEntriesBefore(CHANNEL, 191, 24).map(entry => entry.id)).toEqual(expected);
  });

  it('returns the same lines and summaries for random conversations', () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const random = randomSource(seed);
      const lines = randomTalk(random).map(entry => JSON.stringify(entry));
      const dir = newDir();
      const filePaths = splitIntoFiles(dir, lines, random);
      const { store, incidents } = openCountingStore(dir);
      const ranges = Array.from({ length: 12 }, () => {
        const startId = 1 + random(lines.length + 1);
        return [startId, random(2) === 0 ? OPEN_END : startId + random(lines.length)] as const;
      });
      expectSameAsReadingEverything(store, filePaths, ranges);
      expect(incidents).toEqual([]);
    }
  });

  it.each([
    ['changed', changeContent],
    ['broken', (line: string) => line.slice(0, -9)],
  ])('returns the same lines and summaries with a %s line at every position', (_label, damage) => {
    const entries = signAll(Array.from({ length: 24 }, (_, index) => {
      const id = index + 1;
      if (id === 9) return buildCompactionJournalEntry(id, CHANNEL, 'first summary', 5, id * 1_000);
      if (id === 17) return buildCompactionJournalEntry(id, CHANNEL, 'second summary', 12, id * 1_000);
      if (id === 14) return buildExtractionMarkerJournalEntry(id, CHANNEL, 10, id * 1_000);
      return messageLine(id);
    }));
    const intact = entries.map(entry => JSON.stringify(entry));
    for (const firstFileLines of [entries.length, 11]) {
      for (let damaged = 0; damaged < entries.length; damaged += 1) {
        const dir = newDir();
        const root = join(dir, ROOT_FILE);
        const filePaths = firstFileLines === entries.length ? [root] : [root, makeRolledFilePath(root, 2)];
        const writeFiles = (lines: readonly string[]) => {
          writeFileSync(root, toText(lines.slice(0, firstFileLines)), 'utf8');
          if (filePaths[1]) writeFileSync(filePaths[1], toText(lines.slice(firstFileLines)), 'utf8');
        };
        // The conversation is known before the line is damaged.
        writeFiles(intact);
        openCountingStore(dir);
        writeFiles(intact.map((line, index) => (index === damaged ? damage(line) : line)));

        for (const [startId, endId] of [[13, OPEN_END], [20, OPEN_END], [13, 20], [1, 12], [6, 6]] as const) {
          const { store, incidents } = openCountingStore(dir);
          expectSameAsReadingEverything(store, filePaths, [[startId, endId]]);
          if (damage !== changeContent) continue;
          // What is returned is reported, and so is the line at which a read without an end stops.
          const id = damaged + 1;
          const firstRead = endId === OPEN_END ? startId - 1 : startId;
          if ((id >= firstRead && id <= endId) || entries[damaged]!.type === 'compaction') {
            expect(incidents, `line ${id}, lines ${startId} to ${endId}`).toEqual([
              expect.objectContaining({ failedEntryCount: 1, firstFailedEntryId: id }),
            ]);
          }
        }
      }
    }
  });

  it('reports a broken line also when only the summaries are read', () => {
    const dir = writeLongTalk(200);
    const filePath = join(dir, ROOT_FILE);
    writeFileSync(filePath, toText(readLines(filePath).map((line, index) => (
      index === 119 ? line.slice(0, -9) : line
    ))), 'utf8');
    const { store, incidents } = openCountingStore(dir);

    expect(store.getCompactionSummaries(CHANNEL)).toEqual(readEverything([filePath]).summaries);
    // It takes the line behind it down.
    expect(incidents).toEqual([expect.objectContaining({ failedEntryCount: 1, firstFailedEntryId: 121 })]);
  });

  // Lines copied together check out against each other, and so does what is written after them.
  it.each([
    [1, 'ends'], [2, 'ends'], [25, 'ends'],
    [1, 'goes on'], [2, 'goes on'], [25, 'goes on'],
  ])('hides nothing when %i old lines are pasted at the end and the conversation %s', (pastedCount, then) => {
    const lines = signAll(Array.from({ length: 40 }, (_, index) => messageLine(index + 1)))
      .map(entry => JSON.stringify(entry));
    for (const lastPasted of [3, 20, 21, 30, 39]) {
      const dir = newDir();
      const filePath = join(dir, ROOT_FILE);
      writeFileSync(filePath, toText([
        ...lines,
        ...lines.slice(Math.max(0, lastPasted - pastedCount), lastPasted),
      ]), 'utf8');
      if (then === 'goes on') {
        const { id: _id, ...next } = journalToSessionEntry(messageLine(41))!;
        openCountingStore(dir).store.append(next);
      }
      const { store, incidents } = openCountingStore(dir);

      const read = store.getEntriesInRange(CHANNEL, 21, OPEN_END);
      expect(read).toEqual(readEverything([filePath]).messages.filter(message => message.id >= 21));
      expect(read.map(message => message.id)).toEqual(expect.arrayContaining([38, 39, 40]));
      expect(incidents).toHaveLength(1);
    }
  });

  /** Above 256 KiB a reader looks for its place in the file, and pasted lines may lead it elsewhere. */
  function writeLargeTalk(paste: (lines: readonly string[]) => readonly string[]) {
    const dir = newDir();
    const filePath = join(dir, ROOT_FILE);
    const lines = signAll(Array.from({ length: 60 }, (_, index) => (
      messageLine(index + 1, index + 1, 'x'.repeat(10_000))
    )));
    writeFileSync(filePath, toText(paste(lines.map(entry => JSON.stringify(entry)))), 'utf8');
    return { dir, filePath };
  }

  it('shows and reports lines pasted into a large file as reading everything does', async () => {
    const { dir, filePath } = writeLargeTalk(lines => [
      ...lines.slice(0, 31), lines[44]!, ...lines.slice(31, 50), lines[13]!, ...lines.slice(50),
    ]);
    const { messages } = readEverything([filePath]);
    const page = messages.filter(message => message.id < 33).slice(-3);
    const range = messages.filter(message => message.id >= 30 && message.id <= 32);
    expect([page, range].map(read => read.map(message => message.id))).toEqual([[31, 32, 14], [30, 31, 32]]);

    for (const [read, expected] of [
      [(store: SessionStore) => store.getEntriesBefore(CHANNEL, 33, 3), page],
      [(store: SessionStore) => store.getEntriesBeforeAsync(CHANNEL, 33, 3), page],
      [(store: SessionStore) => store.getEntriesInRange(CHANNEL, 30, 32), range],
    ] as const) {
      const { store, incidents } = openCountingStore(dir);
      expect(await read(store)).toEqual(expected);
      expect(incidents).toEqual([expect.objectContaining({ failedEntryCount: 4, firstFailedEntryId: 14 })]);
    }
  });

  it('finds the genuine page of a large file before old lines pasted at its end', async () => {
    const { dir } = writeLargeTalk(lines => [...lines, ...lines.slice(50, 57)]);

    for (const read of [
      (store: SessionStore) => store.getEntriesBefore(CHANNEL, 53, 3),
      (store: SessionStore) => store.getEntriesBeforeAsync(CHANNEL, 53, 3),
    ]) {
      const { store, incidents } = openCountingStore(dir);
      expect((await read(store)).map(message => message.id)).toEqual([50, 51, 52]);
      expect(incidents).toEqual([]);
    }
  });

  // Nothing may be signed against such a line, and only the full load knows that.
  it.each([
    ['a damaged signature', { _hmac: 'abc' }],
    ['no key version', { _hmacKeyVersion: undefined }],
  ])('fences and reports a summary written behind a line with %s', (_label, damage) => {
    const lines = signAll(Array.from({ length: 40 }, (_, index) => (
      index === 9 ? buildCompactionJournalEntry(10, CHANNEL, 'first summary', 5, 10_000) : messageLine(index + 1)
    ))).map((entry, index) => JSON.stringify(index === 39 ? { ...entry, ...damage } : entry));
    for (const fileCount of [1, 2]) {
      const dir = newDir();
      const root = join(dir, ROOT_FILE);
      const filePaths = [root, makeRolledFilePath(root, 2)].slice(0, fileCount);
      writeFileSync(root, toText(lines), 'utf8');
      if (filePaths[1]) writeFileSync(filePaths[1], '', 'utf8');
      openCountingStore(dir).store.insertCompaction(CHANNEL, 'second summary', 30);
      expect(readLines(filePaths.at(-1)!).at(-1)).toContain('second summary');

      const { store, incidents } = openCountingStore(dir);
      const summaries = store.getCompactionSummaries(CHANNEL);
      expect(summaries).toEqual(readEverything(filePaths).summaries);
      expect(summaries.map(summary => summary.summary.startsWith('<unverified_history'))).toEqual([false, true]);
      expect(incidents).toEqual([expect.objectContaining({ failedEntryCount: 2, firstFailedEntryId: 40 })]);
    }
  });

  it('reads a conversation without signatures as before', () => {
    const dir = newDir();
    const writer = new SessionStore(dir);
    for (let id = 1; id <= 12; id += 1) {
      writer.append({ channelId: CHANNEL, role: 'user', content: `line ${id}`, timestamp: id });
    }
    writer.insertCompaction(CHANNEL, 'summary', 8);
    const store = new SessionStore(dir);

    expect(store.getEntriesInRange(CHANNEL, 9, OPEN_END).map(entry => entry.id)).toEqual([9, 10, 11, 12]);
    expect(store.getCompactionSummaries(CHANNEL)).toEqual([
      expect.objectContaining({ id: 13, summary: 'summary', coveredUpTo: 8 }),
    ]);
  });
});

// ── What is remembered between reads ──

describe('what a store remembers of a conversation between reads', () => {
  function openTwoStores() {
    const dir = writeLongTalk(200);
    const own = openCountingStore(dir);
    const other = openCountingStore(dir);
    readForMessage(own.store);
    return { ...own, dir, other: other.store };
  }

  it('sees a line, a summary and a redaction of another process at the next read', async () => {
    const { store, other } = openTwoStores();

    other.append({ channelId: CHANNEL, role: 'user', content: 'from elsewhere', timestamp: 500_000 });
    expect(readForMessage(store).recent.at(-1)?.content).toBe('from elsewhere');

    other.insertCompaction(CHANNEL, 'summary from elsewhere', 180);
    const afterSummary = readForMessage(store);
    expect(afterSummary.summaries).toHaveLength(4);
    expect(afterSummary.recent[0]?.id).toBe(181);

    await other.redactTurn(CHANNEL, turnIdFor(190));
    expect(readForMessage(store).recent.map(entry => entry.id)).not.toContain(190);
    store.append({ channelId: CHANNEL, role: 'user', content: 'own line', timestamp: 500_001 });
    expect(readForMessage(store).recent.map(entry => entry.id)).not.toContain(190);
    await other.restoreTurn(CHANNEL, turnIdFor(190));
    expect(readForMessage(store).recent.map(entry => entry.id)).toContain(190);
  });

  it('finds the first summary of a file that another process writes during the search', () => {
    const dir = writeLongTalk(200);
    const root = join(dir, ROOT_FILE);
    const lines = readLines(root);
    writeFileSync(root, toText(lines.slice(0, 190)), 'utf8');
    writeFileSync(makeRolledFilePath(root, 2), toText(lines.slice(190)), 'utf8');
    const other = openCountingStore(dir).store;
    const { store } = openCountingStore(dir, () => {
      other.insertCompaction(CHANNEL, 'summary from elsewhere', 180);
    });

    const summaries = store.getCompactionSummaries(CHANNEL);
    expect(summaries.map(summary => summary.coveredUpTo)).toEqual([30, 80, 170, 180]);
    expect(store.getCompactionSummaries(CHANNEL)).toEqual(summaries);
  });

  it('keeps a turn out of a range when the line that withdrew it was cut out by hand', () => {
    const dir = newDir();
    const lines = signAll(Array.from({ length: 60 }, (_, index) => (
      index === 30 ? tombstoneLine(31, 25, 'redact') : messageLine(index + 1)
    ))).map(entry => JSON.stringify(entry));
    writeFileSync(join(dir, ROOT_FILE), toText(lines), 'utf8');
    // The first start makes the list of conversations, from which the second one knows the withdrawal.
    openCountingStore(dir);
    const { store } = openCountingStore(dir);
    writeFileSync(join(dir, ROOT_FILE), toText(lines.filter((_, index) => index !== 30)), 'utf8');

    const ids = store.getEntriesInRange(CHANNEL, 23, 33).map(entry => entry.id);

    expect(ids).toEqual([23, 24, 26, 27, 28, 29, 30, 32, 33]);
  });

  it('does not carry what it knows over lines of another process', async () => {
    const { store, other } = openTwoStores();

    await other.redactTurn(CHANNEL, turnIdFor(190));
    other.insertCompaction(CHANNEL, 'summary from elsewhere', 180);
    store.append({ channelId: CHANNEL, role: 'user', content: 'own line', timestamp: 500_000 });

    const read = readForMessage(store);
    expect(read.summaries).toHaveLength(4);
    expect(read.recent[0]?.id).toBe(181);
    expect(read.recent.map(entry => entry.id)).not.toContain(190);
    expect(read.recent.at(-1)?.content).toBe('own line');
    expect(store.isJournalTurnTombstoned(CHANNEL, turnIdFor(190))).toBe(true);
  });

  it('knows its own redaction and restore at once, also right after an own line', async () => {
    const { store } = openTwoStores();
    const appendOwn = () => store.append({
      channelId: CHANNEL, role: 'user', content: 'own line', timestamp: 500_000,
    });
    const isRedacted = () => store.isJournalTurnTombstoned(CHANNEL, turnIdFor(190));
    const readIds = () => readForMessage(store).recent.map(entry => entry.id);

    appendOwn();
    expect(isRedacted()).toBe(false);
    await store.redactTurn(CHANNEL, turnIdFor(190));
    expect(isRedacted()).toBe(true);
    appendOwn();
    expect(isRedacted()).toBe(true);
    expect(readIds()).not.toContain(190);

    await store.restoreTurn(CHANNEL, turnIdFor(190));
    expect(isRedacted()).toBe(false);
    expect(readIds()).toContain(190);
    appendOwn();
    expect(isRedacted()).toBe(false);
    expect(readIds()).toContain(190);
  });

  it('searches again after its own summary, and only for summaries', () => {
    const { store, measure } = openTwoStores();

    store.insertCompaction(CHANNEL, 'own summary', 185);
    const { result, cost } = measure(() => readForMessage(store));
    expect(result.summaries).toHaveLength(4);
    expect(result.recent[0]?.id).toBe(186);
    expect(cost).toMatchObject({ wholeFiles: 0, scans: 1 });
  });

  it('fences a summary that is changed by hand between two messages', () => {
    const { store, dir, incidents } = openTwoStores();
    store.append({ channelId: CHANNEL, role: 'user', content: 'own line', timestamp: 500_000 });
    const filePath = join(dir, ROOT_FILE);
    writeFileSync(filePath, toText(readLines(filePath).map(line => (
      line.includes('summary up to 170') ? line.replace('summary up to 170', 'planted text up to 170') : line
    ))), 'utf8');

    const summaries = store.getCompactionSummaries(CHANNEL);
    expect(summaries).toHaveLength(3);
    expect(summaries[2]?.summary).toContain('<unverified_history>');
    expect(summaries[2]?.summary).toContain('planted text');
    expect(incidents).toEqual([expect.objectContaining({ failedEntryCount: 1, firstFailedEntryId: 175 })]);
    expect(store.getCompactionSummaries(CHANNEL)).toEqual(summaries);
  });

  it('reads on when a half-written line stands at the end', () => {
    const { store, dir } = openTwoStores();
    appendFileSync(join(dir, ROOT_FILE), '{"type":"message","id":201,', 'utf8');

    const read = readForMessage(store);
    expect(read.recent.at(-1)?.id).toBe(200);
    expect(read.summaries).toHaveLength(3);
  });
});
