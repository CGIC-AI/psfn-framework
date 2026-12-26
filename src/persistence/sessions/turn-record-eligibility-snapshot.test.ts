import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildSessionMetadataWithoutTurnRecord,
  buildSessionMetadataWithTurn,
  resolveSessionEntryTurnContext,
} from '../../core/session/turn-provenance.js';
import type { SessionEntry } from '../../core/session/types.js';
import { createTurnId } from '../../core/turns/id.js';
import type { TurnID, TurnRecord } from '../../shared/contracts/runtime.js';
import { openSessionStore } from '../../test-support/in-memory-turn-record-rows.js';
import { recordedTurn, turnIdOf } from '../../test-support/recorded-turns.js';
import type { SessionStore } from './store.js';
import {
  selectEligibleTurnRecordSnapshotEntries,
  type SourceTurnRecordEligibilityKind,
} from './turn-record-eligibility-snapshot.js';

const SESSION = 'api:eligibility';
const SOURCE_TURN_ID = createTurnId();

function entry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    id: 7, channelId: SESSION, role: 'assistant', content: 'sent on her own', timestamp: 1_000, ...overrides,
  };
}

const withoutTurnRecord = entry({ metadata: buildSessionMetadataWithoutTurnRecord(undefined) });

async function select(
  entries: readonly SessionEntry[],
  kind: Exclude<SourceTurnRecordEligibilityKind, 'eligible'>,
): Promise<readonly SessionEntry[]> {
  return await selectEligibleTurnRecordSnapshotEntries({
    entries,
    requiredTurnIds: [SOURCE_TURN_ID],
    lookupEligibility: async turnIdsBySource => (
      new Map([...turnIdsBySource].map(([channelId, turnIds]) => (
        [channelId, new Map(turnIds.map(turnId => [turnId, kind]))]
      )))
    ),
  });
}

describe('entries that never had a turn of their own', () => {
  it('exposes the companion\'s message when its writer states that no record will exist', async () => {
    await expect(select([withoutTurnRecord], 'missing')).resolves.toEqual([withoutTurnRecord]);
  });

  it('still withholds a message without a record when its writer states nothing', async () => {
    await expect(select([entry()], 'missing')).resolves.toEqual([]);
  });

  it('does not take the statement for anyone else\'s message', async () => {
    await expect(select([{ ...withoutTurnRecord, role: 'user' }], 'missing')).resolves.toEqual([]);
  });

  it('still refuses a tombstoned, duplicated or foreign record', async () => {
    await expect(select([withoutTurnRecord], 'ineligible'))
      .rejects.toThrow('duplicated, tombstoned, or belongs to another session');
  });

  it('lets a real claim on the same turn decide, in either order', async () => {
    const claim = entry({
      id: 8,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: resolveSessionEntryTurnContext(withoutTurnRecord).turnId,
        requestId: 'request-8',
        role: 'assistant',
      }),
    });
    await expect(select([withoutTurnRecord, claim], 'missing')).resolves.toEqual([]);
    await expect(select([claim, withoutTurnRecord], 'missing')).resolves.toEqual([]);
  });
});

describe('a window of several turns', () => {
  let dir: string;
  let store: SessionStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-turn-record-window-'));
    store = openSessionStore(dir, {
      turnRecordEligibilityFence: {
        withTurnRecordEligibilityFence: async (_key, operation) => operation(),
        withTurnRecordEligibilityFences: async (_keys, operation) => operation(),
      },
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function messageOf(turnId: TurnID, overrides: Partial<SessionEntry> = {}): SessionEntry {
    return entry({
      role: 'user',
      content: `message of ${turnId}`,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId, requestId: `request-${turnId}`, role: 'user', actorKind: 'human',
      }),
      ...overrides,
    });
  }

  /** Puts a message of the turn into the chat, and its record beside it. */
  async function haveTurn(index: number, overrides: Partial<TurnRecord> = {}): Promise<void> {
    const { id: _, ...message } = messageOf(turnIdOf(index));
    store.append(message);
    await store.appendTurnRecord(recordedTurn(index, { channelId: SESSION, ...overrides }));
  }

  async function select(
    required: readonly TurnID[],
    more: readonly SessionEntry[] = [],
  ): Promise<readonly SessionEntry[]> {
    return await store.withStableTurnRecordEligibilitySnapshot(
      SESSION,
      required,
      () => [...store.getRecent(SESSION, 100), ...more],
      async selected => selected,
    );
  }

  it('omits only the turn without a record, and looks in each source channel', async () => {
    const elsewhere = 'api:elsewhere';
    await haveTurn(1);
    await store.appendTurnRecord(recordedTurn(2, { channelId: elsewhere, sessionId: SESSION }));

    const entries = await select([turnIdOf(1)], [
      messageOf(turnIdOf(2), { id: 12, originChannelId: elsewhere }),
      messageOf(turnIdOf(3), { id: 13, originChannelId: elsewhere }),
    ]);

    expect(entries.map(({ id }) => id)).toEqual([1, 12]);
  });

  it.each([
    ['duplicated', () => haveTurn(3)],
    ['tombstoned', () => store.redactTurn(SESSION, turnIdOf(3), { actor: 'operator:test', reason: 'test' })],
    ['foreign', () => haveTurn(6, { sessionId: 'api:other-session' })],
  ])('is refused for one %s record among eligible ones', async (_defect, haveDefect) => {
    for (const index of [1, 2, 3, 4, 5]) await haveTurn(index);
    const turnIds = [1, 2, 3, 4, 5].map(turnIdOf);
    await expect(select(turnIds)).resolves.toHaveLength(5);
    await haveDefect();

    await expect(select(turnIds, [messageOf(turnIdOf(3), { id: 100 })]))
      .rejects.toThrow('duplicated, tombstoned, or belongs to another session');
  });
});
