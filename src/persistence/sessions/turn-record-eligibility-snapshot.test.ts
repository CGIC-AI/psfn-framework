import { describe, expect, it } from 'vitest';

import {
  buildSessionMetadataWithoutTurnRecord,
  buildSessionMetadataWithTurn,
  resolveSessionEntryTurnContext,
} from '../../core/session/turn-provenance.js';
import type { SessionEntry } from '../../core/session/types.js';
import { createTurnId } from '../../core/turns/id.js';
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
    logicalSessionId: SESSION,
    requiredTurnIds: [SOURCE_TURN_ID],
    lookupEligibility: async (_channelId, _sessionId, turnIds) => (
      new Map(turnIds.map(turnId => [turnId, kind]))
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
