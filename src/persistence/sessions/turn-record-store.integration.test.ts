import { appendFileSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSessionMetadataWithTurn } from '../../core/session/turn-provenance.js';
import type { TurnRecord } from '../../shared/contracts/runtime.js';
import {
  createInMemoryTurnRecordStore,
  InMemoryTurnRecordRows,
  readTurnRecordsHere,
  withoutChat,
} from '../../test-support/in-memory-turn-record-rows.js';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { recordedTurn, turnIdOf, withHandoff, withRetiredAppraisal } from '../../test-support/recorded-turns.js';
import { createPostgresPool, withPostgresClient } from '../postgres.js';
import { PostgresBackgroundWorkStore } from '../postgres/background-work-store.js';
import { POSTGRES_TRANSCRIPT_MIGRATIONS } from '../postgres/session-migrations.js';
import { createDefaultPostgresSessionAdapters } from './postgres-adapters.js';
import {
  deleteTurnRecordRows,
  eraseWithdrawnTurnRecordTexts,
  hasTurnRecordRows,
  PostgresTurnRecordRows,
} from './postgres-turn-record-rows.js';
import { SessionStore } from './store.js';
import type { TurnRecordReading } from './turn-record-catch-up.js';
import { createTurnRecordStore } from './turn-record-store.js';
import type { TurnRecordStorePort } from './turn-record-store-port.js';
import { appendTurnRecordWithRotation, turnRecordsDir } from './turn-records.js';

const TIMEOUT_MS = 120_000;
const CHANNEL = 'api:recorded';
const CHANNELS = [CHANNEL, 'api:other', 'api:damaged', 'api:never'];

let harness: PostgresTestHarness;
let databaseUrl: string;
let sessionsDir: string;
let work: PostgresBackgroundWorkStore;
const pools: Pool[] = [];

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
}, TIMEOUT_MS);

beforeEach(async () => {
  ({ databaseUrl } = await harness.createDatabase());
  sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-record-store-'));
  work = await PostgresBackgroundWorkStore.connect(databaseUrl);
}, TIMEOUT_MS);

afterEach(async () => {
  await work.close();
  for (const pool of pools.splice(0)) await pool.end();
  rmSync(sessionsDir, { recursive: true, force: true });
});

afterAll(async () => {
  await harness.stop();
}, TIMEOUT_MS);

function writeToFileOnly(record: TurnRecord, segmentMaxBytes = 1 << 26): void {
  appendTurnRecordWithRotation(sessionsDir, record, segmentMaxBytes);
}

/** A companion process: the chat, and the record store with a reading that can be watched. */
async function openCompanion(): Promise<{
  pool: Pool;
  chat: SessionStore;
  records: TurnRecordStorePort;
  read: ReturnType<typeof vi.fn<TurnRecordReading['read']>>;
  settled: () => Promise<void>;
}> {
  const pool = createPostgresPool(databaseUrl, { allowExitOnIdle: true, max: 4 });
  pools.push(pool);
  const adapters = await createDefaultPostgresSessionAdapters(databaseUrl, { pool, sessionsDir });
  const settled = () => adapters.exactSessionProjection.flushPendingWrites();
  const reading = readTurnRecordsHere(sessionsDir);
  const read = vi.fn<TurnRecordReading['read']>((...args) => reading.read(...args));
  const records = createTurnRecordStore(sessionsDir, {
    rows: new PostgresTurnRecordRows(pool, settled),
    reading: { read, close: () => undefined },
  });
  const chat = new SessionStore(sessionsDir, {
    transcriptProjection: adapters.transcriptProjection,
    turnRecordStore: records,
    turnRecordEligibilityFence: adapters.turnRecordEligibilityFence,
  });
  return { pool, chat, records, read, settled };
}

/** Everything a store can be asked about these channels. */
async function everyAnswer(store: TurnRecordStorePort): Promise<unknown> {
  const turnIds = Array.from({ length: 12 }, (_, index) => turnIdOf(index));
  const open: TurnRecord[] = [];
  for await (const record of store.streamTurnRecordsForRecovery(CHANNELS)) open.push(record);
  return {
    owners: await store.lookupTurnRecordOwners(new Map(CHANNELS.map(channelId => [channelId, turnIds]))),
    ofTurn: await Promise.all(CHANNELS.flatMap(channelId => (
      turnIds.map(turnId => store.lookupTurnRecord(channelId, turnId))
    ))),
    newest: await Promise.all(CHANNELS.map(channelId => store.readTurnRecordsBackwards(channelId, 3))),
    older: await Promise.all(CHANNELS.map(channelId => (
      store.readTurnRecordsBackwards(channelId, 20, { segment: 2, offset: 1 })
    ))),
    open,
  };
}

async function rowsOf(pool: Pool): Promise<unknown[]> {
  const { rows } = await pool.query('SELECT * FROM session_turn_records ORDER BY source_channel_id, segment, row_offset');
  return rows;
}

/** What was said in a turn and its record, all of it numbered like the turn. */
function sayTurn(chat: SessionStore, index: number, texts: { question?: string; answer?: string } = {}): TurnRecord {
  const record = recordedTurn(index, { sessionId: CHANNEL });
  const say = (role: 'user' | 'assistant', content: string): number => chat.append({
    channelId: CHANNEL,
    role,
    content,
    timestamp: record.startedAt,
    metadata: buildSessionMetadataWithTurn(undefined, {
      turnId: record.turnId,
      requestId: record.requestId,
      role,
      actorKind: role === 'user' ? 'human' : 'machine_intelligence',
    }),
  });
  const question = say('user', record.userMessage.content);
  const answer = say('assistant', record.assistantMessage!.content);
  return {
    ...record,
    userMessage: { ...record.userMessage, content: texts.question ?? record.userMessage.content, sessionEntryId: question },
    assistantMessage: {
      ...record.assistantMessage!,
      content: texts.answer ?? record.assistantMessage!.content,
      sessionEntryId: answer,
    },
  };
}

async function textsInRows(pool: Pool): Promise<unknown[]> {
  const { rows } = await pool.query('SELECT user_text AS u, assistant_text AS a FROM session_turn_records ORDER BY row_offset');
  return rows.map(({ u, a }: { u: unknown; a: unknown }) => [u, a]);
}

/** Resolves when a transaction of this database waits for another one. */
async function untilSomebodyWaits(pool: Pool): Promise<void> {
  let waiting = 0;
  while (waiting === 0) {
    const { rows } = await pool.query<{ waiting: number }>(`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `);
    waiting = rows[0]!.waiting;
  }
}

describe('recorded turns in the companion database', () => {
  it('answer what the files say, whatever stands in them', async () => {
    writeToFileOnly(withHandoff(recordedTurn(0, { completedAt: 9 })));
    writeToFileOnly(withHandoff(recordedTurn(1, { sessionId: 'session:logical', completedAt: 8 })), 8);
    writeToFileOnly(withRetiredAppraisal(recordedTurn(2, { completedAt: 7 })));
    writeToFileOnly(withHandoff(recordedTurn(3)));
    writeToFileOnly(withHandoff(recordedTurn(3)), 8);
    const accepted = withHandoff(recordedTurn(4));
    writeToFileOnly(accepted);
    const poisoned = withHandoff(recordedTurn(5));
    writeToFileOnly({
      ...poisoned,
      backgroundWorkHandoff: {
        schemaVersion: 1,
        jobs: [{ ...poisoned.backgroundWorkHandoff!.jobs[0]!, payloadFingerprint: 'b'.repeat(64) }],
      },
    });
    writeToFileOnly(recordedTurn(6, { userMessage: { role: 'user', content: 'a \u0000 and \ud83d alone', timestamp: 1 } }));
    writeToFileOnly(withHandoff(recordedTurn(7, { channelId: 'api:other', completedAt: 8 })));
    writeToFileOnly(recordedTurn(8, { channelId: 'api:damaged' }));
    const active = (channelId: string): string => (
      join(turnRecordsDir(sessionsDir), `${encodeURIComponent(channelId)}.jsonl`)
    );
    appendFileSync(active(CHANNEL), `${JSON.stringify({ schemaVersion: 1, turnId: turnIdOf(9), big: '1e999' })}\n`);
    appendFileSync(active('api:damaged'), 'this is no json\n');
    await work.enqueueBatch(accepted.backgroundWorkHandoff!.jobs as never);
    const { records } = await openCompanion();

    const expected = createInMemoryTurnRecordStore(sessionsDir, {
      rows: new InMemoryTurnRecordRows((_, turnId) => turnId === accepted.turnId),
    });
    expect(await everyAnswer(records)).toEqual(await everyAnswer(expected));

    const next = await openCompanion();
    expect(await everyAnswer(next.records)).toEqual(await everyAnswer(expected));
    expect(next.read).not.toHaveBeenCalled();
  }, TIMEOUT_MS);

  it('are the same rows whether a turn was recorded or read from its file', async () => {
    const { pool, chat, read, settled } = await openCompanion();
    await chat.appendTurnRecord(withHandoff(sayTurn(chat, 1)));
    await chat.appendTurnRecord(sayTurn(chat, 2, { question: 'only the record says it so' }));
    await chat.appendTurnRecord(sayTurn(chat, 3, { answer: 'half \ud83d a pair' }));
    await settled();
    const recorded = await rowsOf(pool);
    const covered = await pool.query('SELECT * FROM session_turn_record_files');
    expect(await textsInRows(pool))
      .toEqual([[true, true], ['only the record says it so', true], [true, 'half \ud83d a pair']]);
    expect(read).not.toHaveBeenCalled();

    await pool.query('TRUNCATE session_turn_records, session_turn_record_files');
    expect(await chat.findTurnRecord(CHANNEL, turnIdOf(3)))
      .toMatchObject({ assistantMessage: { content: 'half \ud83d a pair' } });

    expect(read).toHaveBeenCalledOnce();
    expect(await rowsOf(pool)).toEqual(recorded);
    expect((await pool.query('SELECT * FROM session_turn_record_files')).rows)
      .toEqual(covered.rows.map((file: object) => ({ ...file, tail: expect.stringMatching(/^\d+:[0-9a-f]{64}$/u) as unknown })));
  }, TIMEOUT_MS);

  it('keep no text of a turn or message that was withdrawn', async () => {
    const { pool, chat, settled } = await openCompanion();
    const own = { question: 'asked in the record', answer: 'answered in the record' };
    const turns = [1, 2, 3].map(index => sayTurn(chat, index, own));
    for (const turn of turns) await chat.appendTurnRecord(turn);
    await settled();
    expect(await textsInRows(pool)).toEqual(turns.map(() => [own.question, own.answer]));

    await chat.redactTurn(CHANNEL, turnIdOf(1));
    const event = {
      sourceChannelId: CHANNEL,
      affectedMessageRanges: [],
      actions: [],
      affectedLogicalSessionIds: [],
      sealedForensicPayloadRefs: [],
      sealedForensicPayloadHashes: [],
      tombstonedL0RowCount: 0,
      resultCounters: {},
    };
    await chat.applyCogSecTombstones({
      channelId: CHANNEL,
      caseId: 'cogsec_records',
      eventStore: { getEvent: () => event, updateEvent: () => event },
      forensicArchive: { sealArtifact: () => ({ ref: 'ref', sha256: 'sha' }) },
      messageIds: [turns[1]!.userMessage.sessionEntryId!],
      timestamp: 1_742_000_001_000,
    } as never);
    await settled();

    expect(await textsInRows(pool)).toEqual([[null, null], [null, null], [own.question, own.answer]]);
    const texts = (await chat.getRecentSourceTurnRecords(CHANNEL, 5))
      .map(({ userMessage, assistantMessage }) => [userMessage.content, assistantMessage!.content]);
    expect(texts).toEqual([[expect.not.stringContaining(own.question), own.answer], [own.question, own.answer]]);

    // What the table may no longer say, the one line of the file still does.
    await chat.restoreTurn(CHANNEL, turnIdOf(1));
    const next = await openCompanion();
    expect((await next.chat.getRecentSourceTurnRecords(CHANNEL, 5))[0])
      .toMatchObject({ userMessage: { content: own.question }, assistantMessage: { content: own.answer } });
  }, TIMEOUT_MS);

  it('lose texts that a release took out of the chat which does not know the table', async () => {
    const { pool, chat, settled } = await openCompanion();
    await chat.appendTurnRecord(sayTurn(chat, 1, { question: 'asked in the record' }));
    await settled();
    await pool.query('DELETE FROM session_messages_projection WHERE channel_id = $1', [CHANNEL]);
    expect(await textsInRows(pool)).toEqual([['asked in the record', true]]);

    await openCompanion();

    expect(await textsInRows(pool)).toEqual([[null, true]]);
  }, TIMEOUT_MS);

  it('count once when two processes record in the same channel', async () => {
    const [one, two] = [await openCompanion(), await openCompanion()];
    await Promise.all(Array.from({ length: 40 }, (_, index) => (
      (index % 2 === 0 ? one : two).records.appendTurnRecord(recordedTurn(index), withoutChat)
    )));

    for (const { records } of [one, two]) {
      const lines = await records.readTurnRecordsBackwards(CHANNEL, 100);
      expect(new Set(lines.map(line => line.turnId)).size).toBe(40);
      expect(lines).toHaveLength(40);
    }
    const { rows: [covered] } = await one.pool.query('SELECT covered_bytes FROM session_turn_record_files');
    expect(Number(covered.covered_bytes)).toBe(statSync(join(turnRecordsDir(sessionsDir), 'api%3Arecorded.jsonl')).size);
  }, TIMEOUT_MS);

  it.each(['a start', 'a catch-up'])('let %s wait for the migrations of another process, never those for it', async (which) => {
    const { pool, chat, records, settled } = await openCompanion();
    await chat.appendTurnRecord(sayTurn(chat, 1));
    await settled();
    // A changed file is read again from its beginning.
    utimesSync(join(turnRecordsDir(sessionsDir), 'api%3Arecorded.jsonl'), 1, 1);
    const ofRecords = POSTGRES_TRANSCRIPT_MIGRATIONS.findIndex(statement => statement.includes('session_turn_record'));

    const migrating = await pool.connect();
    try {
      await migrating.query('BEGIN');
      for (const statement of POSTGRES_TRANSCRIPT_MIGRATIONS.slice(0, ofRecords)) await migrating.query(statement);
      const beside = which === 'a start'
        ? withPostgresClient(pool, client => eraseWithdrawnTurnRecordTexts(client))
        : records.lookupTurnRecord(CHANNEL, turnIdOf(1));
      beside.catch(() => undefined);
      await untilSomebodyWaits(pool);
      for (const statement of POSTGRES_TRANSCRIPT_MIGRATIONS.slice(ofRecords)) await migrating.query(statement);
      await migrating.query('COMMIT');
      await beside;
    } finally {
      migrating.release(true);
    }
    expect(await textsInRows(pool)).toEqual([[true, true]]);
  }, TIMEOUT_MS);

  it('are all gone after a purge, also what was being recorded at that moment', async () => {
    const { pool, records } = await openCompanion();
    await records.appendTurnRecord(recordedTurn(1), withoutChat);
    const recording = await pool.connect();
    try {
      await recording.query('BEGIN');
      const beside = createTurnRecordStore(sessionsDir, {
        rows: new PostgresTurnRecordRows(recording as unknown as Pool, async () => undefined),
      });
      await beside.appendTurnRecord(recordedTurn(2), withoutChat);
      const purge = deleteTurnRecordRows(pool, CHANNEL);
      await untilSomebodyWaits(pool);
      await recording.query('COMMIT');
      await purge;
    } finally {
      recording.release(true);
    }
    expect(await hasTurnRecordRows(pool, CHANNEL)).toBe(false);
  }, TIMEOUT_MS);

  it('are read again when the database no longer knows how much of a file they cover', async () => {
    const { pool, records } = await openCompanion();
    for (const index of [1, 2]) await records.appendTurnRecord(recordedTurn(index), withoutChat);
    await pool.query('DELETE FROM session_turn_record_files');

    expect(await records.lookupTurnRecord(CHANNEL, turnIdOf(2))).toMatchObject({ kind: 'unique' });
    expect(await rowsOf(pool)).toHaveLength(2);
  }, TIMEOUT_MS);

  it('are read again only from where an older backup ends', async () => {
    const { pool, records, read } = await openCompanion();
    for (let index = 0; index < 5; index += 1) await records.appendTurnRecord(recordedTurn(index), withoutChat);
    await pool.query('CREATE TABLE backup_files AS TABLE session_turn_record_files');
    await pool.query('CREATE TABLE backup_rows AS TABLE session_turn_records');
    const { rows: [backedUp] } = await pool.query('SELECT covered_bytes FROM backup_files');
    for (let index = 5; index < 8; index += 1) await records.appendTurnRecord(recordedTurn(index), withoutChat);
    const before = await rowsOf(pool);

    await pool.query('TRUNCATE session_turn_records, session_turn_record_files');
    await pool.query('INSERT INTO session_turn_record_files TABLE backup_files');
    await pool.query('INSERT INTO session_turn_records TABLE backup_rows');

    expect(read).not.toHaveBeenCalled();
    expect(await records.lookupTurnRecord(CHANNEL, turnIdOf(6))).toMatchObject({ kind: 'unique' });
    expect(await records.lookupTurnRecord(CHANNEL, turnIdOf(2))).toMatchObject({ kind: 'unique' });
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]![1]).toEqual([
      expect.objectContaining({ coveredBytes: Number(backedUp.covered_bytes) }),
    ]);
    // The rows that came back keep what they knew of their texts.
    expect((await rowsOf(pool)).slice(0, 5)).toEqual(before.slice(0, 5));
    expect(await rowsOf(pool)).toHaveLength(8);
  }, TIMEOUT_MS);
});
