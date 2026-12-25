import { appendFileSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildSessionMetadataWithTurn } from '../../core/session/turn-provenance.js';
import type { SessionEntry } from '../../core/session/types.js';
import { createTurnId, type TurnID } from '../../core/turns/id.js';
import type { TurnRecord } from '../../shared/contracts/runtime.js';
import { SessionStore } from './store.js';
import { createFilesystemTurnRecordStorePort } from './turn-records.js';
import type { TurnRecordStorePort } from './turn-record-store-port.js';

const { io } = vi.hoisted(() => ({ io: { bytes: 0 } }));

// The scan reads the real file; only the number of bytes it takes is observed.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  type ReadCallback = (error: NodeJS.ErrnoException | null, bytesRead: number, buffer: Buffer) => void;
  return {
    ...actual,
    read: (
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
      callback: ReadCallback,
    ) => {
      actual.read(fd, buffer, offset, length, position, (error, bytesRead, target) => {
        io.bytes += bytesRead;
        callback(error, bytesRead, target);
      });
    },
  };
});

const CHANNEL = 'api:window-scan';
const START = 1_700_000_000_000;

function turnRecord(turnId: TurnID, overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    schemaVersion: 1,
    turnId,
    requestId: `request-${turnId}`,
    channelId: CHANNEL,
    sessionId: CHANNEL,
    channelType: 'api',
    startedAt: START,
    completedAt: START + 1,
    status: 'completed',
    userMessage: { role: 'user', content: 'x'.repeat(32 * 1024), timestamp: START },
    toolCalls: [],
    extractedMemoryIds: [],
    concernDeltaRefs: [],
    contactDeltaRefs: [],
    versionPointers: { model: 'test-model', promptVersions: {} },
    ...overrides,
  };
}

describe('eligibility of a whole window of turns', () => {
  let dir: string;
  let records: TurnRecordStorePort;
  let store: SessionStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-turn-record-window-'));
    records = createFilesystemTurnRecordStorePort(dir, { segmentMaxBytes: 512 * 1024 });
    store = new SessionStore(dir, {
      turnRecordStore: records,
      turnRecordEligibilityFence: {
        withTurnRecordEligibilityFence: async (_key, operation) => operation(),
        withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
      },
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function metadata(turnId: TurnID): string {
    return buildSessionMetadataWithTurn(undefined, {
      turnId,
      requestId: `request-${turnId}`,
      role: 'user',
      actorKind: 'human',
    });
  }

  function say(turnId: TurnID): void {
    store.append({
      channelId: CHANNEL,
      role: 'user',
      content: `message of ${turnId}`,
      timestamp: START,
      metadata: metadata(turnId),
    });
  }

  function recordSegments(): string[] {
    const recordsDir = join(dir, '_turn_records');
    return readdirSync(recordsDir)
      .filter(name => name.endsWith('.jsonl'))
      .sort((left, right) => left.length - right.length)
      .map(name => join(recordsDir, name));
  }

  it('reads the record files once, however many turns the window has', async () => {
    const turnIds = Array.from({ length: 40 }, () => createTurnId());
    for (const turnId of turnIds) {
      say(turnId);
      await store.appendTurnRecord(turnRecord(turnId));
    }
    const segments = recordSegments();
    const storedBytes = segments.reduce((total, path) => total + statSync(path).size, 0);
    expect(segments.length).toBeGreaterThan(1);

    let pulses = 0;
    const pulse = setInterval(() => { pulses += 1; }, 0);
    io.bytes = 0;
    const entries = await store.withStableTurnRecordEligibilitySnapshot(
      CHANNEL,
      [],
      () => store.getRecent(CHANNEL, 100),
      async selected => selected,
    );
    clearInterval(pulse);

    expect(entries).toHaveLength(turnIds.length);
    // The scan, and then each matching row a second time to parse it.
    expect(io.bytes).toBeGreaterThanOrEqual(storedBytes);
    expect(io.bytes).toBeLessThanOrEqual(storedBytes * 2);
    expect(pulses).toBeGreaterThan(1);
  });

  it('omits only the turn without a record, and looks in each source channel', async () => {
    const originChannelId = 'api:window-scan-origin';
    const [own, orphan, elsewhere] = [createTurnId(), createTurnId(), createTurnId()];
    say(own);
    say(orphan);
    await store.appendTurnRecord(turnRecord(own));
    await store.appendTurnRecord(turnRecord(elsewhere, { channelId: originChannelId }));

    const entries = await store.withStableTurnRecordEligibilitySnapshot(
      CHANNEL,
      [own],
      () => {
        const recent = store.getRecent(CHANNEL, 100);
        return [...recent, { ...recent[0]!, id: 3, originChannelId, metadata: metadata(elsewhere) }];
      },
      async selected => selected,
    );

    expect(entries.map(entry => entry.id)).toEqual([1, 3]);
  });

  it.each(['duplicated', 'tombstoned', 'foreign'] as const)(
    'refuses the window for one %s record among eligible ones',
    async (defect) => {
      const turnIds = Array.from({ length: 5 }, () => createTurnId());
      const bad = turnIds[2]!;
      for (const turnId of turnIds) {
        say(turnId);
        await store.appendTurnRecord(turnRecord(turnId, (
          defect === 'foreign' && turnId === bad ? { sessionId: 'api:other-session' } : {}
        )));
      }
      if (defect === 'duplicated') await store.appendTurnRecord(turnRecord(bad));
      if (defect === 'tombstoned') {
        await store.redactTurn(CHANNEL, bad, { actor: 'operator:test', reason: 'test' });
      }
      const window: SessionEntry[] = turnIds.map((turnId, index) => ({
        id: index + 1,
        channelId: CHANNEL,
        role: 'user',
        content: 'synthetic',
        timestamp: START,
        metadata: metadata(turnId),
      }));

      await expect(store.withStableTurnRecordEligibilitySnapshot(
        CHANNEL,
        turnIds,
        () => window,
        async entries => entries,
      )).rejects.toThrow('duplicated, tombstoned, or belongs to another session');
    },
  );

  it.each(['readable', 'undecidable'] as const)(
    'gives every turn the answer of its own lookup in a file with a %s last row',
    async (lastRow) => {
      const [unique, duplicated, acrossSegments, malformed, missing] = [
        createTurnId(), createTurnId(), createTurnId(), createTurnId(), createTurnId(),
      ];
      records.appendTurnRecord(turnRecord(acrossSegments));
      for (let index = 0; index < 20; index += 1) records.appendTurnRecord(turnRecord(createTurnId()));
      for (const turnId of [unique, duplicated, duplicated, acrossSegments, malformed]) {
        records.appendTurnRecord(turnRecord(turnId));
      }
      const [active, ...rotated] = recordSegments();
      expect(rotated.length).toBeGreaterThan(0);
      appendFileSync(active!, `{"turnId":"${malformed}","requestId":}\n`);
      if (lastRow === 'undecidable') appendFileSync(active!, '{"bad" 0}\n');

      const turnIds = [unique, duplicated, acrossSegments, malformed, missing];
      const separately = new Map<string, unknown>();
      for (const turnId of turnIds) {
        separately.set(turnId, await records.lookupTurnRecordIdentity!(CHANNEL, turnId));
      }
      const together = await records.lookupTurnRecordIdentities!(CHANNEL, turnIds, record => record);

      expect(together).toEqual(separately);
      expect([...together.values()].map(({ kind }) => kind)).toEqual(lastRow === 'readable'
        ? ['unique', 'duplicated', 'duplicated', 'duplicated', 'missing']
        : ['duplicated', 'duplicated', 'duplicated', 'duplicated', 'duplicated']);
    },
  );

  it('raises a projection error for a unique record and not for a duplicated one', async () => {
    const [unique, duplicated] = [createTurnId(), createTurnId()];
    for (const turnId of [unique, duplicated, duplicated]) records.appendTurnRecord(turnRecord(turnId));
    const refuse = (): never => { throw new Error('unreadable reference'); };

    await expect(records.lookupTurnRecordIdentities!(CHANNEL, [duplicated], refuse))
      .resolves.toEqual(new Map([[duplicated, { kind: 'duplicated' }]]));
    await expect(records.lookupTurnRecordIdentities!(CHANNEL, [duplicated, unique], refuse))
      .rejects.toThrow('unreadable reference');
  });
});
