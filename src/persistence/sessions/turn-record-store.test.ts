import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TurnRecord } from '../../shared/contracts/runtime.js';
import { clearDiagnosticLogRingBufferForTests, getRecentDiagnosticLogRecords } from '../../shared/logger.js';
import {
  createInMemoryTurnRecordStore,
  InMemoryTurnRecordRows,
  readCapturedTurnRecords,
  withoutChat,
} from '../../test-support/in-memory-turn-record-rows.js';
import { recordedTurn, turnIdOf, withHandoff, withRetiredAppraisal } from '../../test-support/recorded-turns.js';
import { createTurnRecordStore, type TurnRecordStoreOptions } from './turn-record-store.js';
import type { TurnRecordChat, TurnRecordStorePort } from './turn-record-store-port.js';
import { appendTurnRecordWithRotation, turnRecordsDir } from './turn-records.js';

const CHANNEL = 'api:records';
const OTHER = 'api:other';
let sessionsDir: string;

beforeEach(() => {
  sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-record-store-'));
  clearDiagnosticLogRingBufferForTests();
});

afterEach(() => {
  rmSync(sessionsDir, { recursive: true, force: true });
});

function activeFile(channelId = CHANNEL): string {
  return join(turnRecordsDir(sessionsDir), `${encodeURIComponent(channelId)}.jsonl`);
}

/** The turn with this number in the channel these tests are mostly about. */
function recordOf(index: number, overrides: Partial<TurnRecord> = {}): TurnRecord {
  return recordedTurn(index, { channelId: CHANNEL, ...overrides });
}

/** Writes a record as a release does that knows only the files. */
function writeToFileOnly(record: TurnRecord, segmentMaxBytes = 1 << 26): void {
  appendTurnRecordWithRotation(sessionsDir, record, segmentMaxBytes);
}

/** A store whose rows must do: its files cannot be read. */
function openStoreThatReadsNothing(options: TurnRecordStoreOptions = {}): TurnRecordStorePort {
  return createInMemoryTurnRecordStore(sessionsDir, {
    reading: {
      read: () => { throw new Error('a record file was read'); },
      close: () => undefined,
    },
    ...options,
  });
}

/** Whether a turn is on record, by both questions that tell. */
async function verdictOn(
  store: TurnRecordStorePort,
  turnId: string,
  channelId = CHANNEL,
): Promise<string> {
  const one = await store.lookupTurnRecord(channelId, turnId);
  const owners = await store.lookupTurnRecordOwners(new Map([[channelId, [turnId]]]));
  const owner = owners.get(channelId)!.get(turnId)!;
  expect(owner.kind).toBe(one.kind);
  if (one.kind === 'unique' && owner.kind === 'unique') {
    expect(owner.record).toBe(one.record.record.sessionId ?? channelId);
  }
  return one.kind;
}

async function openWork(store: TurnRecordStorePort, channelIds: readonly string[] = [CHANNEL]): Promise<TurnRecord[]> {
  const open: TurnRecord[] = [];
  for await (const record of store.streamTurnRecordsForRecovery(channelIds)) open.push(record);
  return open;
}

function loggedMessages(): string[] {
  return getRecentDiagnosticLogRecords().map(({ message }) => message);
}

describe('whether a turn is on record', () => {
  it('is told by the one line that names it', async () => {
    writeToFileOnly(recordOf(1, { sessionId: 'session:logical' }));
    const store = createInMemoryTurnRecordStore(sessionsDir);

    expect(await verdictOn(store, turnIdOf(1))).toBe('unique');
    expect(await verdictOn(store, turnIdOf(1).toUpperCase())).toBe('unique');
    expect(await verdictOn(store, turnIdOf(2))).toBe('missing');
    expect(await verdictOn(store, turnIdOf(1), OTHER)).toBe('missing');
    await expect(store.lookupTurnRecord(CHANNEL, 'no turn id')).rejects.toThrow('turnId');
  });

  it('is undecided when two lines name it, in whichever files', async () => {
    writeToFileOnly(recordOf(1));
    writeToFileOnly(recordOf(2));
    writeToFileOnly(recordOf(1), 8); // Finds the file full and begins another.
    const store = createInMemoryTurnRecordStore(sessionsDir);

    expect(await verdictOn(store, turnIdOf(1))).toBe('duplicated');
    expect(await verdictOn(store, turnIdOf(2))).toBe('unique');
  });

  it('is undecided when a damaged line names it', async () => {
    writeToFileOnly(recordOf(1));
    appendFileSync(activeFile(), `${JSON.stringify({ schemaVersion: 1, turnId: turnIdOf(2), broken: true })}\n`);
    const store = createInMemoryTurnRecordStore(sessionsDir);

    expect(await verdictOn(store, turnIdOf(2))).toBe('duplicated');
    expect(await verdictOn(store, turnIdOf(1))).toBe('unique');
    expect(loggedMessages()).toContain('turn_record_line_quarantined');
  });

  it('is undecided for every turn of a channel with a line that names none', async () => {
    writeToFileOnly(recordOf(1));
    writeToFileOnly(recordOf(1, { channelId: OTHER }));
    appendFileSync(activeFile(), 'this is no json\n');
    const store = createInMemoryTurnRecordStore(sessionsDir);

    expect(await verdictOn(store, turnIdOf(1))).toBe('duplicated');
    expect(await verdictOn(store, turnIdOf(2))).toBe('duplicated');
    expect(await verdictOn(store, turnIdOf(1), OTHER)).toBe('unique');
  });

  it('is answered for a whole window with one question', async () => {
    for (const index of [1, 2, 3]) writeToFileOnly(recordOf(index));
    writeToFileOnly(recordOf(4, { channelId: OTHER }));
    const rows = new InMemoryTurnRecordRows();
    const store = createInMemoryTurnRecordStore(sessionsDir, { rows });
    await store.awaitCovered([CHANNEL, OTHER]);
    const claims = vi.spyOn(rows, 'claims');

    const owners = await store.lookupTurnRecordOwners(new Map([
      [CHANNEL, [turnIdOf(1), turnIdOf(3), turnIdOf(4)]],
      [OTHER, [turnIdOf(4)]],
    ]));

    expect(claims).toHaveBeenCalledOnce();
    expect([...owners.get(CHANNEL)!.values()].map(({ kind }) => kind)).toEqual(['unique', 'unique', 'missing']);
    expect(owners.get(OTHER)!.get(turnIdOf(4))).toEqual({ kind: 'unique', record: OTHER });
  });
});

describe('recording a turn', () => {
  it('leaves nothing to read from its file', async () => {
    const store = openStoreThatReadsNothing();
    await store.appendTurnRecord(recordOf(1), withoutChat);
    await store.appendTurnRecord(recordOf(2), withoutChat);

    expect(await verdictOn(store, turnIdOf(1))).toBe('unique');
    expect((await store.readTurnRecordsBackwards(CHANNEL, 5)).map(line => [line.turnId, line.userText, line.assistantText]))
      .toEqual([[turnIdOf(2), 'question 2', 'answer 2'], [turnIdOf(1), 'question 1', 'answer 1']]);
  });

  it('gives several turns at once their rows, one behind the other', async () => {
    const store = openStoreThatReadsNothing({ segmentMaxBytes: 1_500 });
    await Promise.all([1, 2, 3, 4, 5].map(index => store.appendTurnRecord(recordOf(index), withoutChat)));

    const places = (await store.readTurnRecordsBackwards(CHANNEL, 9)).map(({ place, turnId }) => [place.segment, turnId]);
    expect(places.map(([, turnId]) => turnId)).toEqual([5, 4, 3, 2, 1].map(turnIdOf));
    expect(places[0]![0]).toBeGreaterThan(1);
  });

  it('does not wait for a reading of the files', async () => {
    writeToFileOnly(recordOf(1));
    let isReading = false;
    const store = createInMemoryTurnRecordStore(sessionsDir, {
      reading: {
        async *read() {
          isReading = true;
          await new Promise(() => undefined);
          yield* [];
        },
        close: () => undefined,
      },
    });
    void store.awaitCovered([CHANNEL]);
    await vi.waitFor(() => { expect(isReading).toBe(true); });

    await store.appendTurnRecord(recordOf(2), withoutChat);
    await store.appendTurnRecord(recordOf(2, { channelId: OTHER }), withoutChat);

    expect(await verdictOn(store, turnIdOf(2), OTHER)).toBe('unique');
  });

  it('keeps a turn whose row could not be written: the next question finds it in the file', async () => {
    const rows = new InMemoryTurnRecordRows();
    const store = createInMemoryTurnRecordStore(sessionsDir, { rows });
    await store.appendTurnRecord(recordOf(1), withoutChat);
    vi.spyOn(rows, 'append').mockRejectedValueOnce(new Error('the database is away'));

    await store.appendTurnRecord(recordOf(2), withoutChat);
    await store.appendTurnRecord(recordOf(3), withoutChat);

    expect(loggedMessages()).toContain('turn record row was not written; the next question has it read from the file');
    for (const index of [1, 2, 3]) expect(await verdictOn(store, turnIdOf(index))).toBe('unique');
  });

  it('loses only the turn whose line was cut off', async () => {
    const store = createInMemoryTurnRecordStore(sessionsDir);
    await store.appendTurnRecord(recordOf(1), withoutChat);
    await store.appendTurnRecord(recordOf(2), withoutChat);
    truncateSync(activeFile(), statSync(activeFile()).size - 20);
    await store.appendTurnRecord(recordOf(3), withoutChat);
    await store.appendTurnRecord(recordOf(4), withoutChat);

    for (const index of [1, 3, 4]) expect(await verdictOn(store, turnIdOf(index))).toBe('unique');
    expect(await verdictOn(store, turnIdOf(2))).toBe('duplicated');
  });

  it('finds what a release wrote meanwhile that knows only the files', async () => {
    const store = createInMemoryTurnRecordStore(sessionsDir);
    await store.appendTurnRecord(recordOf(1), withoutChat);
    writeToFileOnly(recordOf(2));
    await store.appendTurnRecord(recordOf(3), withoutChat);
    writeToFileOnly(recordOf(1));

    expect(await verdictOn(store, turnIdOf(2))).toBe('unique');
    expect(await verdictOn(store, turnIdOf(3))).toBe('unique');
    expect(await verdictOn(store, turnIdOf(1))).toBe('duplicated');
  });

  it('finds what another process recorded with its own row', async () => {
    const rows = new InMemoryTurnRecordRows();
    const here = openStoreThatReadsNothing({ rows });
    const there = openStoreThatReadsNothing({ rows });
    await here.appendTurnRecord(recordOf(1), withoutChat);
    await there.appendTurnRecord(recordOf(2), withoutChat);
    await here.appendTurnRecord(recordOf(3), withoutChat);

    for (const store of [here, there]) {
      for (const index of [1, 2, 3]) expect(await verdictOn(store, turnIdOf(index))).toBe('unique');
    }
  });

  it('keeps no text of a message that was taken out of the chat while its row was written', async () => {
    const store = openStoreThatReadsNothing();
    const record = recordOf(1);
    record.userMessage.sessionEntryId = 1;
    record.assistantMessage!.sessionEntryId = 2;
    const chat: TurnRecordChat = { channelId: CHANNEL, texts: new Map([[1, 'question 1, as it was said'], [2, 'answer 1']]) };
    const readChat = vi.fn(() => chat).mockReturnValueOnce(chat).mockReturnValue({ ...chat, texts: new Map() });

    await store.appendTurnRecord(record, readChat);

    const [line] = await store.readTurnRecordsBackwards(CHANNEL, 1);
    expect(line).toMatchObject({ turnId: turnIdOf(1), userText: null, assistantText: null });
  });

  it('needs no database, but asking does', async () => {
    const store = createTurnRecordStore(sessionsDir);
    await store.appendTurnRecord(recordOf(1), withoutChat);

    await expect(store.lookupTurnRecord(CHANNEL, turnIdOf(1)))
      .rejects.toThrow('Recorded turns are read from the companion database, and this store has none');
    expect(await readCapturedTurnRecords(createInMemoryTurnRecordStore(sessionsDir), CHANNEL, 5)).toEqual([recordOf(1)]);
  });
});

describe('an answer', () => {
  it('is refused when the files never hold still', async () => {
    writeToFileOnly(recordOf(1));
    const rows = new InMemoryTurnRecordRows();
    vi.spyOn(rows, 'takeOver').mockResolvedValue(false); // Somebody else always came first.
    const store = createInMemoryTurnRecordStore(sessionsDir, { rows });

    await expect(store.lookupTurnRecord(CHANNEL, turnIdOf(1))).rejects.toThrow('kept changing');
  });

  it('is asked again when a turn was recorded while it was given', async () => {
    const rows = new InMemoryTurnRecordRows();
    const store = createInMemoryTurnRecordStore(sessionsDir, { rows });
    await store.appendTurnRecord(recordOf(1), withoutChat);
    const ask = rows.linesOfTurn.bind(rows);
    vi.spyOn(rows, 'linesOfTurn').mockImplementationOnce(async (channelId, turnId) => {
      const answer = await ask(channelId, turnId);
      writeToFileOnly(recordOf(1)); // Counted neither in the answer nor in what it says to know.
      return answer;
    });

    expect(await store.lookupTurnRecord(CHANNEL, turnIdOf(1))).toMatchObject({ kind: 'unique' });
    expect(await store.lookupTurnRecord(CHANNEL, turnIdOf(1))).toEqual({ kind: 'duplicated' });
  });

  it('stops waiting when nobody wants it any more', async () => {
    writeToFileOnly(recordOf(1));
    const store = createInMemoryTurnRecordStore(sessionsDir, {
      reading: {
        async *read() {
          await new Promise(() => undefined);
          yield* [];
        },
        close: () => undefined,
      },
    });
    const controller = new AbortController();
    const waiting = store.lookupTurnRecord(CHANNEL, turnIdOf(1), controller.signal);
    controller.abort(new Error('the turn is over'));

    await expect(waiting).rejects.toThrow('the turn is over');
  });

  it('never gives another turn for a captured one when its file was rewritten', async () => {
    const store = createInMemoryTurnRecordStore(sessionsDir);
    await store.appendTurnRecord(recordOf(1), withoutChat);
    const lookup = await store.lookupTurnRecord(CHANNEL, turnIdOf(1));
    if (lookup.kind !== 'unique') throw new Error('not on record');
    writeFileSync(`${activeFile()}.new`, `${JSON.stringify(recordOf(2))}\n`);
    renameSync(`${activeFile()}.new`, activeFile());

    await expect(store.readFullTurnRecord(CHANNEL, lookup.record)).rejects.toThrow('its file was rewritten');
  });
});

describe('work that was never handed over', () => {
  it('comes by completion, then turn, then channel, however much of it there is', async () => {
    const late = 1_742_000_900_000;
    for (let index = 0; index < 230; index += 1) {
      writeToFileOnly(withHandoff(recordOf(index, { completedAt: late - 10 * Math.floor(index / 2) })));
    }
    writeToFileOnly(withHandoff(recordOf(7, { channelId: OTHER, completedAt: late - 30 })));
    const store = createInMemoryTurnRecordStore(sessionsDir);

    const open = await openWork(store, [CHANNEL, OTHER]);

    expect(open).toHaveLength(231);
    const keys = open.map(record => [record.completedAt, record.turnId, record.channelId]);
    expect(keys).toEqual([...keys].sort((left, right) => (
      Number(left[0]) - Number(right[0])
      || (left[1]! < right[1]! ? -1 : left[1]! > right[1]! ? 1 : 0)
      || (left[2]! < right[2]! ? -1 : 1)
    )));
    expect(open.every(record => record.userMessage.content === '' && record.backgroundWorkHandoff!.jobs.length === 1))
      .toBe(true);
  });

  it('is only what the ledger does not know', async () => {
    writeToFileOnly(withHandoff(recordOf(1)));
    writeToFileOnly(withHandoff(recordOf(2)));
    writeToFileOnly(recordOf(3));
    const store = createInMemoryTurnRecordStore(sessionsDir, {
      rows: new InMemoryTurnRecordRows((sessionId, turnId) => sessionId === CHANNEL && turnId === turnIdOf(1)),
    });

    expect((await openWork(store)).map(record => record.turnId)).toEqual([turnIdOf(2)]);
  });

  it('is not handed over for a turn that is recorded twice, but beside damaged lines', async () => {
    writeToFileOnly(withHandoff(recordOf(1)));
    writeToFileOnly(withHandoff(recordOf(2)));
    writeToFileOnly(withHandoff(recordOf(1)), 8);
    appendFileSync(activeFile(), `${JSON.stringify({ schemaVersion: 1, turnId: turnIdOf(2), broken: true })}\nno json\n`);

    expect((await openWork(createInMemoryTurnRecordStore(sessionsDir))).map(record => record.turnId))
      .toEqual([turnIdOf(2)]);
  });

  it('leaves out a handoff that was changed after it was written, and says so', async () => {
    const poisoned = withHandoff(recordOf(1));
    const [job] = poisoned.backgroundWorkHandoff!.jobs;
    writeToFileOnly({
      ...poisoned,
      backgroundWorkHandoff: { schemaVersion: 1, jobs: [{ ...job!, payloadFingerprint: 'b'.repeat(64) }] },
    });
    writeToFileOnly(withHandoff(recordOf(2)));
    const store = createInMemoryTurnRecordStore(sessionsDir);

    expect((await openWork(store)).map(record => record.turnId)).toEqual([turnIdOf(2)]);
    expect(loggedMessages()).toContain('turn_record_handoff_unusable');
    expect(await verdictOn(store, turnIdOf(1))).toBe('unique');
  });

  it('goes on without an appraisal of the retired form', async () => {
    writeToFileOnly(withRetiredAppraisal(recordOf(1)));

    const [open] = await openWork(createInMemoryTurnRecordStore(sessionsDir));

    expect(open!.backgroundWorkHandoff!.jobs.map(job => job.kind)).toEqual(['memory_extraction']);
    expect(open).toMatchObject({
      recoveryOriginalManifestFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u) as unknown,
    });
  });

  it('is not told as long as a file is missing between others', async () => {
    for (const index of [1, 2, 3]) writeToFileOnly(withHandoff(recordOf(index)), 8);
    const store = createInMemoryTurnRecordStore(sessionsDir);
    expect(await openWork(store)).toHaveLength(3);
    rmSync(activeFile().replace(/\.jsonl$/u, '.00001.jsonl'));

    await expect(openWork(store)).rejects.toMatchObject({
      name: 'TurnRecordRecoveryEvidenceError',
      code: 'ESTRUCTURAL',
    });
  });

  it('stops between two turns when it is no longer wanted', async () => {
    writeToFileOnly(withHandoff(recordOf(1)));
    writeToFileOnly(withHandoff(recordOf(2)));
    const store = createInMemoryTurnRecordStore(sessionsDir);
    const controller = new AbortController();
    const seen: string[] = [];

    await expect((async () => {
      for await (const record of store.streamTurnRecordsForRecovery([CHANNEL], controller.signal)) {
        seen.push(record.turnId);
        controller.abort(new Error('the companion stops'));
      }
    })()).rejects.toThrow('the companion stops');
    expect(seen).toEqual([turnIdOf(1)]);
  });

  it('forgets a channel whose files were purged by a release that does not know the rows', async () => {
    const rows = new InMemoryTurnRecordRows();
    const store = createInMemoryTurnRecordStore(sessionsDir, { rows });
    await store.appendTurnRecord(withHandoff(recordOf(1)), withoutChat);
    await store.appendTurnRecord(withHandoff(recordOf(1, { channelId: OTHER })), withoutChat);
    rmSync(activeFile(OTHER));

    expect((await openWork(store)).map(record => record.channelId)).toEqual([CHANNEL]);
    expect(await rows.coveredChannelIds()).toEqual([CHANNEL]);
  });
});

describe('two processes that read the same files at the same time', () => {
  it('count every line once', async () => {
    for (let index = 0; index < 450; index += 1) writeToFileOnly(recordOf(index));
    const rows = new InMemoryTurnRecordRows();
    const stores = [1, 2].map(() => createInMemoryTurnRecordStore(sessionsDir, { rows }));

    await Promise.all(stores.map(store => store.awaitCovered([CHANNEL])));

    const lines = await stores[0]!.readTurnRecordsBackwards(CHANNEL, 1_000);
    expect(lines.map(line => line.turnId)).toEqual(Array.from({ length: 450 }, (_, index) => turnIdOf(449 - index)));
  });
});
