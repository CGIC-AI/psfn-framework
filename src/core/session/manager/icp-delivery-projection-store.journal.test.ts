import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMessageJournalEntry, signJournalEntry } from '../../../persistence/journals/journal-utils.js';
import { createFilesystemSessionArchivePort } from '../../../persistence/journals/journal/port.js';
import { L0_SESSION_FILE_MAX_BYTES, SessionStore } from '../../../persistence/sessions/store.js';
import { fileCalls } from '../../../test-support/recorded-file-calls.js';
import { parseTurnId } from '../../turns/id.js';
import {
  serializeIcpDeliveryObservation,
  type IcpDeliveryObservation,
} from '../icp-delivery-recovery.js';
import { CHANNEL, correlation, recoveryResponse } from '../icp-recovery.test-fixtures.js';
import type { JournalEntry, SessionEntry } from '../types.js';
import { createIcpDeliveryProjectionStore } from './icp-delivery-projection-store.js';

vi.mock('node:fs', async (importOriginal) => {
  const { recordFileCalls } = await import('../../../test-support/recorded-file-calls.js');
  return recordFileCalls(await importOriginal<typeof import('node:fs')>());
});

const KEYRING = { activeVersion: 'v1', keys: { v1: 'invented-test-session-secret' } };
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function openStore(directory: string): SessionStore {
  return new SessionStore(directory, { integrityKeyring: KEYRING });
}

function newDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'psfn-icp-projection-'));
  directories.push(directory);
  return directory;
}

type Status = IcpDeliveryObservation['status'];

function observation(sourceMessageId: string, status: Status, turnCompleted = false): string {
  return serializeIcpDeliveryObservation({
    channelId: CHANNEL,
    sourceMessageId,
    status,
    ...(status === 'delivered' ? { gatewayMessageId: `gateway-${sourceMessageId}` } : {}),
    ...(status === 'failed' ? { error: 'peer unavailable' } : {}),
    ...(turnCompleted ? { turnCompleted } : {}),
    recoveryResponse: {
      ...recoveryResponse,
      metadata: {
        ...recoveryResponse.metadata,
        turnId: parseTurnId(recoveryResponse.metadata.turnId)!,
        icpCorrelation: { ...correlation, messageId: sourceMessageId },
      },
    },
  });
}

let clock = 1_700_000_000_000;
function append(store: SessionStore, role: SessionEntry['role'], content: string, metadata?: object): number {
  clock += 1_000;
  return store.append({
    channelId: CHANNEL,
    role,
    content,
    timestamp: clock,
    ...(metadata ? { metadata: JSON.stringify(metadata) } : {}),
  });
}

function pendingMark(sourceMessageId: string): object {
  return { icpDelivery: { schemaVersion: 1, status: 'pending' }, turn: { sourceMessageId } };
}

function appendReply(store: SessionStore, sourceMessageId: string): number {
  return append(store, 'assistant', `reply to ${sourceMessageId}`, pendingMark(sourceMessageId));
}

/** A conversation of answered messages as the runtime leaves it: five lines for each, all signed. */
function writeAnsweredMessages(count: number): string {
  const lines: JournalEntry[] = [];
  const add = (role: SessionEntry['role'], content: string, metadata?: object): void => {
    lines.push(signJournalEntry(buildMessageJournalEntry(lines.length + 1, {
      channelId: CHANNEL,
      role,
      content,
      timestamp: 1_600_000_000_000 + lines.length * 1_000,
      ...(metadata ? { metadata: JSON.stringify(metadata) } : {}),
    }), KEYRING, lines.at(-1)?._hmac ?? null));
  };
  for (let index = 0; index < count; index += 1) {
    const sourceMessageId = `companion-source-${String(index)}`;
    add('user', `message ${String(index)}`);
    add('assistant', `reply to ${sourceMessageId}`, pendingMark(sourceMessageId));
    add('system', observation(sourceMessageId, 'prepared'));
    add('system', observation(sourceMessageId, 'delivered'));
    add('system', observation(sourceMessageId, 'delivered', true));
  }
  const directory = newDirectory();
  const port = createFilesystemSessionArchivePort();
  port.writeJournalFile(port.createArchive(directory, CHANNEL, { timestamp: lines[0]!.timestamp }), lines);
  return directory;
}

/** Conversation files opened and JSON texts parsed. */
function costOf(read: () => unknown): { opened: number; parsed: number } {
  fileCalls.clear();
  const parse = vi.spyOn(JSON, 'parse');
  read();
  const cost = {
    opened: fileCalls.opened.filter(path => path.endsWith('.jsonl')).length,
    parsed: parse.mock.calls.length,
  };
  parse.mockRestore();
  return cost;
}

/** The definition of the projection: one independent journal lookup per pending row. */
function isVisible(store: SessionStore, entry: SessionEntry): boolean {
  const metadata = entry.metadata ? JSON.parse(entry.metadata) as {
    icpDelivery?: unknown;
    turn?: { sourceMessageId: string };
  } : {};
  if (entry.role !== 'assistant' || metadata.icpDelivery === undefined) return true;
  const latest = store.findLatestEntries(CHANNEL, candidate => (
    candidate.role === 'system'
    && candidate.content.startsWith('{"schemaVersion":1,"kind":"icp_delivery"')
    && (JSON.parse(candidate.content) as { sourceMessageId: string }).sourceMessageId
      === metadata.turn!.sourceMessageId
  ), 1).at(0);
  return latest !== undefined && (JSON.parse(latest.content) as { status: Status }).status === 'delivered';
}

const HISTORIES: ReadonlyArray<readonly Status[]> = [
  ['prepared', 'delivered'],
  [],
  ['prepared'],
  ['prepared', 'failed'],
  ['prepared', 'failed', 'prepared', 'delivered'],
  ['prepared', 'delivered', 'failed'],
  ['prepared', 'delivered', 'delivered'],
];

function seedMixedHistory(store: SessionStore): number {
  // The oldest replies get their observations only after all later turns, far
  // beyond the 256-row projection page.
  const late: Array<[string, Status]> = [];
  for (let turn = 0; turn < 140; turn += 1) {
    const sourceMessageId = `companion-source-${String(turn)}`;
    append(store, 'user', `message ${String(turn)}`);
    appendReply(store, sourceMessageId);
    const statuses = HISTORIES[turn % HISTORIES.length]!;
    if (turn < 10) late.push(...statuses.map((status): [string, Status] => [sourceMessageId, status]));
    else statuses.forEach(status => append(store, 'system', observation(sourceMessageId, status)));
  }
  late.forEach(([sourceMessageId, status]) => append(store, 'system', observation(sourceMessageId, status)));
  return append(store, 'user', 'latest message');
}

describe('ICP delivery projection over a real session journal', () => {
  it.each(['live', 'reopened'] as const)('matches an independent lookup per pending row on a %s store', (mode) => {
    const directory = newDirectory();
    const writer = openStore(directory);
    const lastId = seedMixedHistory(writer);
    const store = mode === 'live' ? writer : openStore(directory);
    const all = writer.getEntriesInRange(CHANNEL, 1, lastId);
    const visible = all.filter(entry => isVisible(writer, entry));
    const visibleIds = visible.map(entry => entry.id);
    expect(all.length - visible.length).toBeGreaterThan(50);
    const projected = createIcpDeliveryProjectionStore(store);
    const ids = (entries: readonly SessionEntry[]): number[] => entries.map(entry => entry.id);

    for (const limit of [1, 24, 100, 5_000]) {
      expect(ids(projected.getRecent(CHANNEL, limit))).toEqual(visibleIds.slice(-limit));
      expect(ids(projected.getEntriesBefore(CHANNEL, 300, limit)))
        .toEqual(visibleIds.filter(id => id < 300).slice(-limit));
      expect(ids(projected.findLatestEntries(CHANNEL, entry => entry.role === 'assistant', limit)))
        .toEqual(ids(visible.filter(entry => entry.role === 'assistant')).slice(-limit).reverse());
    }
    expect(ids(projected.getEntriesInRange(CHANNEL, 1, 40))).toEqual(visibleIds.filter(id => id <= 40));
    // Compaction stops before the first reply that was not delivered.
    const firstHidden = all.find(entry => !visibleIds.includes(entry.id))!.id;
    const safePrefix = ids(projected.getCompactionBoundarySafePrefix(CHANNEL, visible));
    expect(safePrefix.length).toBeGreaterThan(0);
    expect(safePrefix).toEqual(visibleIds.filter(id => id < firstHidden));
  });

  it('reads each line once for its observations, however many replies are pending', () => {
    const store = openStore(newDirectory());
    const lastId = seedMixedHistory(store);
    const ranges = vi.spyOn(store, 'getEntriesInRange');
    const projected = createIcpDeliveryProjectionStore(store);
    const linesReadBy = (read: () => unknown): number => {
      ranges.mockClear();
      read();
      return ranges.mock.results.reduce((sum, { value }) => sum + (value as SessionEntry[]).length, 0);
    };

    // The page itself, and once more for the observations: line 1 is a question.
    expect(linesReadBy(() => projected.getEntriesInRange(CHANNEL, 1, lastId))).toBe(lastId + lastId - 1);
    expect(linesReadBy(() => projected.getEntriesInRange(CHANNEL, 1, lastId))).toBe(lastId);
    expect(linesReadBy(() => projected.getRecent(CHANNEL, 5_000))).toBe(lastId);

    const reply = appendReply(store, 'companion-source-latest');
    append(store, 'system', observation('companion-source-latest', 'delivered'));
    ranges.mockClear();
    expect(projected.getEntriesInRange(CHANNEL, reply, reply + 1).map(entry => entry.id)).toEqual([reply, reply + 1]);
    expect(ranges).toHaveBeenCalledTimes(1);
  });

  it('costs the same in a ten times longer conversation', () => {
    const [short, long] = [120, 1_200].map((answered) => {
      const store = openStore(writeAnsweredMessages(answered));
      // The one search for redactions, which a worker does after a start.
      store.getRecent(CHANNEL, 1);
      const projected = createIcpDeliveryProjectionStore(store);
      const look = () => projected.getRecent(CHANNEL, 24);
      const costs = [costOf(look), costOf(look)];
      expect(look().at(-4)?.content).toBe(`reply to companion-source-${String(answered - 1)}`);

      append(store, 'user', 'latest message');
      appendReply(store, 'companion-source-latest');
      costs.push(costOf(look));
      expect(look().at(-1)?.content).toBe('latest message');
      for (const status of ['prepared', 'delivered'] as const) {
        append(store, 'system', observation('companion-source-latest', status));
        costs.push(costOf(look));
      }
      expect(look().at(-3)?.content).toBe('reply to companion-source-latest');
      return costs;
    });
    expect(long).toEqual(short);
  });

  it('follows what another process writes and what a repair changes', () => {
    const directory = newDirectory();
    const store = openStore(directory);
    append(store, 'user', 'first message');
    appendReply(store, 'companion-source-1');
    append(store, 'system', observation('companion-source-1', 'delivered'));
    const projected = createIcpDeliveryProjectionStore(store);
    const replies = () => projected.getRecent(CHANNEL, 10)
      .filter(entry => entry.role === 'assistant')
      .map(entry => entry.content);
    expect(replies()).toEqual(['reply to companion-source-1']);

    const other = openStore(directory);
    append(other, 'system', observation('companion-source-1', 'failed'));
    appendReply(other, 'companion-source-2');
    append(other, 'system', observation('companion-source-2', 'delivered'));
    expect(replies()).toEqual(['reply to companion-source-2']);

    append(store, 'system', observation('companion-source-1', 'delivered'));
    expect(replies()).toEqual(['reply to companion-source-1', 'reply to companion-source-2']);

    // A repair takes the last line away and signs nothing anew.
    const name = readdirSync(directory).find(file => file.endsWith('.jsonl'))!;
    const lines = readFileSync(join(directory, name), 'utf8').trimEnd().split('\n');
    writeFileSync(join(directory, name), `${lines.slice(0, -1).join('\n')}\n`);
    expect(replies()).toEqual(['reply to companion-source-2']);
  });

  it('keeps the states through a withdrawn turn and a new file of the conversation', async () => {
    const directory = newDirectory();
    const store = openStore(directory);
    const turnId = '01900000-0000-7000-8000-000000000001';
    append(store, 'user', 'x'.repeat(L0_SESSION_FILE_MAX_BYTES));
    append(store, 'assistant', 'withdrawn reply', {
      icpDelivery: { schemaVersion: 1, status: 'pending' },
      turn: { schemaVersion: 1, turnId, requestId: 'req-1', role: 'assistant', sourceMessageId: 'companion-source-1' },
    });
    append(store, 'system', observation('companion-source-1', 'delivered'));
    appendReply(store, 'companion-source-2');
    const projected = createIcpDeliveryProjectionStore(store);
    const replies = () => projected.getEntriesInRange(CHANNEL, 2, 100)
      .filter(entry => entry.role === 'assistant')
      .map(entry => entry.content);
    expect(replies()).toEqual(['withdrawn reply']);

    // The size is reached and the last line is a reply, so this note begins the next file.
    append(store, 'system', observation('companion-source-2', 'delivered'));
    expect(readdirSync(directory).filter(file => file.endsWith('.jsonl'))).toHaveLength(2);
    expect(replies()).toEqual(['withdrawn reply', 'reply to companion-source-2']);
    await store.redactTurn(CHANNEL, turnId);
    expect(replies()).toEqual(['reply to companion-source-2']);
    await store.restoreTurn(CHANNEL, turnId);
    expect(replies()).toEqual(['withdrawn reply', 'reply to companion-source-2']);
  });

  it.each(['the files', 'memory'])('fails closed when the newest observation was made unreadable on disk, read from %s', async (source) => {
    const directory = newDirectory();
    const writer = openStore(directory);
    appendReply(writer, 'companion-source-1');
    append(writer, 'system', observation('companion-source-1', 'delivered'));
    append(writer, 'system', observation('companion-source-1', 'failed'));
    append(writer, 'user', 'latest message');
    const intact = '\\"status\\":\\"failed\\"';
    let changed = 0;
    for (const name of readdirSync(directory, { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.jsonl')) continue;
      const journal = readFileSync(join(directory, name), 'utf8');
      if (!journal.includes(intact)) continue;
      writeFileSync(join(directory, name), journal.replace(intact, '\\"status\\":failed'));
      changed += 1;
    }
    expect(changed).toBe(1);

    const store = openStore(directory);
    if (source === 'memory') await store.reloadChannelFromDisk(CHANNEL);
    expect(() => createIcpDeliveryProjectionStore(store).getEntriesBefore(CHANNEL, 2, 10))
      .toThrow('ICP delivery observation is malformed JSON');
  });

  it('asks an unreadable observation only about the replies before it', () => {
    const store = openStore(newDirectory());
    appendReply(store, 'companion-source-1');
    append(store, 'system', '{"schemaVersion":1,"kind":"icp_delivery"');
    const later = appendReply(store, 'companion-source-2');
    const projected = createIcpDeliveryProjectionStore(store);
    expect(projected.getEntriesInRange(CHANNEL, later, later)).toEqual([]);
    expect(() => projected.getEntriesInRange(CHANNEL, 1, later)).toThrow('ICP delivery observation is malformed JSON');
    expect(projected.getEntriesInRange(CHANNEL, later, later)).toEqual([]);
  });

  it('fails closed when the newest observation of a message is malformed, or a newer one names no message', () => {
    const malformedStatus = openStore(newDirectory());
    appendReply(malformedStatus, 'companion-source-1');
    append(malformedStatus, 'system', observation('companion-source-1', 'delivered'));
    append(malformedStatus, 'system', observation('companion-source-1', 'delivered')
      .replace('"status":"delivered"', '"status":"unheard-of"'));
    expect(() => createIcpDeliveryProjectionStore(malformedStatus).getRecent(CHANNEL, 10))
      .toThrow('Recorded ICP delivery observation is malformed');

    for (const content of [
      '{"schemaVersion":1,"kind":"icp_delivery"',
      '{"schemaVersion":1,"kind":"icp_delivery","status":"failed"}',
    ]) {
      const anonymous = openStore(newDirectory());
      appendReply(anonymous, 'companion-source-1');
      append(anonymous, 'system', observation('companion-source-1', 'delivered'));
      append(anonymous, 'system', content);
      expect(() => createIcpDeliveryProjectionStore(anonymous).getRecent(CHANNEL, 10))
        .toThrow(/ICP delivery observation is malformed/);

      // A later valid observation settles the message without the unreadable one.
      append(anonymous, 'system', observation('companion-source-1', 'delivered'));
      expect(createIcpDeliveryProjectionStore(anonymous).getRecent(CHANNEL, 10)[0]?.content)
        .toBe('reply to companion-source-1');
    }
  });
});
