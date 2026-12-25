import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from '../../../persistence/sessions/store.js';
import { parseTurnId } from '../../turns/id.js';
import {
  serializeIcpDeliveryObservation,
  type IcpDeliveryObservation,
} from '../icp-delivery-recovery.js';
import { CHANNEL, correlation, recoveryResponse } from '../icp-recovery.test-fixtures.js';
import type { SessionEntry } from '../types.js';
import { createIcpDeliveryProjectionStore } from './icp-delivery-projection-store.js';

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

function observation(sourceMessageId: string, status: Status): string {
  return serializeIcpDeliveryObservation({
    channelId: CHANNEL,
    sourceMessageId,
    status,
    ...(status === 'delivered' ? { gatewayMessageId: `gateway-${sourceMessageId}` } : {}),
    ...(status === 'failed' ? { error: 'peer unavailable' } : {}),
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

function appendReply(store: SessionStore, sourceMessageId: string): number {
  return append(store, 'assistant', `reply to ${sourceMessageId}`, {
    icpDelivery: { schemaVersion: 1, status: 'pending' },
    turn: { sourceMessageId },
  });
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

  it('scans the journal at most twice per read, however many replies are pending', () => {
    const store = openStore(newDirectory());
    const lastId = seedMixedHistory(store);
    const scan = vi.spyOn(store, 'findLatestEntries');
    const projected = createIcpDeliveryProjectionStore(store);
    const scansOf = (read: () => unknown): number => {
      scan.mockClear();
      read();
      return scan.mock.calls.length;
    };

    expect(scansOf(() => projected.getRecent(CHANNEL, 5_000))).toBe(2);
    expect(scansOf(() => projected.getEntriesInRange(CHANNEL, 1, lastId))).toBe(2);
    expect(scansOf(() => projected.getEntriesBefore(CHANNEL, lastId, 5_000))).toBe(2);

    // A reply near the tail is settled by the newest observations alone.
    const reply = appendReply(store, 'companion-source-latest');
    append(store, 'system', observation('companion-source-latest', 'delivered'));
    const tail = projected.getEntriesInRange(CHANNEL, reply, reply + 1);
    expect(tail.map(entry => entry.id)).toEqual([reply, reply + 1]);
    expect(scansOf(() => projected.getEntriesInRange(CHANNEL, reply, reply + 1))).toBe(1);
  });

  it('fails closed when the newest observation was made unreadable on disk', () => {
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

    expect(() => createIcpDeliveryProjectionStore(openStore(directory)).getEntriesBefore(CHANNEL, 2, 10))
      .toThrow('ICP delivery observation is malformed JSON');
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
