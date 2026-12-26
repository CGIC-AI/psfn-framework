import { appendFileSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSessionMetadataWithTurn } from '../../core/session/turn-provenance.js';
import type { TurnRecord } from '../../shared/contracts/runtime.js';
import { createInMemoryTurnRecordStore, openSessionStore } from '../../test-support/in-memory-turn-record-rows.js';
import { recordedTurn, turnIdOf } from '../../test-support/recorded-turns.js';
import type { SessionStore } from './store.js';
import type { TurnRecordPage } from './turn-record-store-port.js';
import { turnRecordsDir } from './turn-records.js';

const CHANNEL = 'api:pages';
let sessionsDir: string;

beforeEach(() => {
  sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-record-pages-'));
});

afterEach(() => {
  rmSync(sessionsDir, { recursive: true, force: true });
});

/** A store that begins another record file as soon as one holds this many bytes. */
function openStore(segmentMaxBytes: number): SessionStore {
  return openSessionStore(sessionsDir, {
    turnRecordStore: createInMemoryTurnRecordStore(sessionsDir, { segmentMaxBytes }),
  });
}

async function recordTurns(store: SessionStore, ...indexes: number[]): Promise<void> {
  for (const index of indexes) {
    const record: TurnRecord = recordedTurn(index, { channelId: CHANNEL });
    store.append({
      channelId: CHANNEL,
      role: 'user',
      content: record.userMessage.content,
      timestamp: record.startedAt,
      metadata: buildSessionMetadataWithTurn(undefined, {
        turnId: record.turnId, requestId: record.requestId, role: 'user', actorKind: 'human',
      }),
    });
    await store.appendTurnRecord(record);
  }
}

function turnsOf(page: TurnRecordPage): string[] {
  return page.records.map(record => record.turnId);
}

describe('the recorded turns of a source channel, page by page', () => {
  it('go back to the first one, each once, while more are recorded and files get full', async () => {
    const store = openStore(1_000);
    await recordTurns(store, 1, 2, 3, 4, 5);
    const newest = await store.readSourceTurnRecordPage(CHANNEL, 2);
    await recordTurns(store, 6, 7);
    const middle = await store.readSourceTurnRecordPage(CHANNEL, 2, newest.nextCursor);
    const oldest = await store.readSourceTurnRecordPage(CHANNEL, 2, middle.nextCursor);

    expect([newest, middle, oldest].map(turnsOf)).toEqual([
      [turnIdOf(4), turnIdOf(5)],
      [turnIdOf(2), turnIdOf(3)],
      [turnIdOf(1)],
    ]);
    expect([newest, middle, oldest].map(page => page.exhausted)).toEqual([false, false, true]);
    expect(oldest.nextCursor).toBeUndefined();
  });

  it('go on behind turns that are withdrawn or damaged', async () => {
    const store = openStore(1 << 26);
    await recordTurns(store, 1, 2);
    appendFileSync(join(turnRecordsDir(sessionsDir), `${encodeURIComponent(CHANNEL)}.jsonl`), '{"turnId":\n');
    await recordTurns(store, 3);
    await store.redactTurn(CHANNEL, turnIdOf(2));

    const pages: TurnRecordPage[] = [];
    do pages.push(await store.readSourceTurnRecordPage(CHANNEL, 1, pages.at(-1)?.nextCursor));
    while (pages.at(-1)!.nextCursor);

    expect(pages.map(turnsOf)).toEqual([[turnIdOf(3)], [], [], [turnIdOf(1)]]);
  });

  it('are refused as long as a file is missing between others', async () => {
    const store = openStore(8);
    await recordTurns(store, 1, 2, 3);
    const { nextCursor } = await store.readSourceTurnRecordPage(CHANNEL, 1);
    unlinkSync(join(turnRecordsDir(sessionsDir), `${encodeURIComponent(CHANNEL)}.00001.jsonl`));

    await expect(store.readSourceTurnRecordPage(CHANNEL, 1)).rejects.toThrow('Turn record files are missing');
    await expect(store.readSourceTurnRecordPage(CHANNEL, 1, nextCursor)).rejects.toThrow('Turn record files are missing');
  });
});
