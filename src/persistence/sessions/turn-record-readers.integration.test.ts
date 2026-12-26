import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildSessionMetadataWithTurn } from '../../core/session/turn-provenance.js';
import { createTurnId } from '../../core/turns/id.js';
import type { TurnID, TurnRecord } from '../../shared/contracts/runtime.js';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../test-support/recorded-statements.js';
import { createPostgresPool } from '../postgres.js';
import { PostgresBackgroundWorkStore } from '../postgres/background-work-store.js';
import { createDefaultPostgresSessionAdapters } from './postgres-adapters.js';
import { SessionStore } from './store.js';

const { opened } = vi.hoisted(() => ({ opened: [] as string[] }));

// The record files are read for real; only which of them is opened, and by whom, is observed.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const seen = <T extends (...args: never[]) => unknown>(open: T): T => ((...args: Parameters<T>) => {
    const path = String(args[0]);
    if (/_turn_records\/[^/]+\.jsonl$/.test(path)) opened.push(path);
    return open(...args);
  }) as T;
  return {
    ...actual,
    open: seen(actual.open),
    openSync: seen(actual.openSync),
    readFileSync: seen(actual.readFileSync),
    createReadStream: seen(actual.createReadStream),
  };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    fork: ((...args: Parameters<typeof actual.fork>) => {
      const path = String(args[0]);
      if (path.includes('turn-record-')) opened.push(path);
      return actual.fork(...args);
    }) as typeof actual.fork,
  };
});

const TIMEOUT_MS = 120_000;
const CHANNEL = 'api:readers';
const START = 1_700_000_000_000;

let harness: PostgresTestHarness;
const tempDirs: string[] = [];
const pools: Pool[] = [];

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
}, TIMEOUT_MS);

afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.end();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(async () => {
  await harness.stop();
}, TIMEOUT_MS);

async function openStore(
  databaseUrl: string,
  sessionsDir: string,
): Promise<{ store: SessionStore; statements: string[]; settled: () => Promise<void> }> {
  const pool = createPostgresPool(databaseUrl, { allowExitOnIdle: true, max: 4 });
  pools.push(pool);
  const statements = recordStatements(pool);
  const adapters = await createDefaultPostgresSessionAdapters(databaseUrl, { pool, sessionsDir });
  const store = new SessionStore(sessionsDir, {
    transcriptProjection: adapters.transcriptProjection,
    turnRecordStore: adapters.turnRecordStore,
    turnRecordEligibilityFence: adapters.turnRecordEligibilityFence,
  });
  return { store, statements, settled: () => adapters.exactSessionProjection.flushPendingWrites() };
}

/** One whole turn: what was said on both sides, and its record. */
async function recordTurn(store: SessionStore, index: number): Promise<TurnID> {
  const turnId = createTurnId();
  const requestId = `request-${turnId}`;
  const say = (role: 'user' | 'assistant', content: string): number => store.append({
    channelId: CHANNEL,
    role,
    content,
    timestamp: START + index,
    metadata: buildSessionMetadataWithTurn(undefined, {
      turnId,
      requestId,
      role,
      actorKind: role === 'user' ? 'human' : 'machine_intelligence',
    }),
  });
  const question = `question ${String(index)}`;
  const answer = `answer ${String(index)}`;
  const record: TurnRecord = {
    schemaVersion: 1,
    turnId,
    requestId,
    sessionId: CHANNEL,
    channelId: CHANNEL,
    channelType: 'api',
    startedAt: START + index,
    completedAt: START + index + 1,
    status: 'completed',
    userMessage: {
      role: 'user', content: question, timestamp: START + index, sessionEntryId: say('user', question),
    },
    assistantMessage: {
      role: 'assistant', content: answer, timestamp: START + index, sessionEntryId: say('assistant', answer),
    },
    toolCalls: [{ toolName: 'read_notes', isError: false, resultText: 'x'.repeat(2_000) }],
    extractedMemoryIds: [],
    concernDeltaRefs: [],
    contactDeltaRefs: [],
    versionPointers: { model: 'test-model' },
    provenanceRefs: [],
  };
  await store.appendTurnRecord(record);
  return turnId;
}

async function everyReader(store: SessionStore, turnIds: readonly TurnID[]): Promise<Record<string, unknown>> {
  const oldest = turnIds[0]!;
  const newest = turnIds.at(-1)!;
  const never = createTurnId();
  const openHandoffs: TurnRecord[] = [];
  for await (const record of store.streamRecoverableBackgroundWorkTurnRecords([CHANNEL])) {
    openHandoffs.push(record);
  }
  const page = await store.readSourceTurnRecordPage(CHANNEL, 3);
  return {
    window: (await store.withStableTurnRecordEligibilitySnapshot(
      CHANNEL, [newest], () => store.getRecent(CHANNEL, 10), async entries => entries,
    )).map(entry => entry.content),
    newest: (await store.lookupSourceTurnRecordEligibility(CHANNEL, CHANNEL, newest)).kind,
    oldest: (await store.lookupSourceTurnRecordEligibility(CHANNEL, CHANNEL, oldest)).kind,
    never: (await store.lookupSourceTurnRecordEligibility(CHANNEL, CHANNEL, never)).kind,
    recovered: (await store.findUniqueSourceTurnRecord(CHANNEL, oldest))?.assistantMessage?.content,
    notRecovered: await store.findUniqueSourceTurnRecord(CHANNEL, never),
    ofAShard: (await store.findTurnRecord(CHANNEL, oldest))?.turnId === oldest,
    notOfAShard: await store.findTurnRecord(CHANNEL, never),
    recentTexts: (await store.getRecentSourceTurnRecords(CHANNEL, 3))
      .map(record => [record.userMessage.content, record.assistantMessage?.content]),
    usage: (await store.getRecentTurnRecordUsage(CHANNEL, 3)).map(turn => turn.toolCalls),
    page: page.records.map(record => record.userMessage.content),
    nextPage: (await store.readSourceTurnRecordPage(CHANNEL, 3, page.nextCursor)).records
      .map(record => record.userMessage.content),
    openHandoffs: openHandoffs.length,
  };
}

/** Records that many turns, then has every reader answer, in the same process and after a start. */
async function readBack(turns: number): Promise<{ askedByReaders: number; askedByAStart: number }> {
  const { databaseUrl } = await harness.createDatabase();
  const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-record-readers-'));
  tempDirs.push(sessionsDir);
  await (await PostgresBackgroundWorkStore.connect(databaseUrl)).close();
  const { store, statements, settled } = await openStore(databaseUrl, sessionsDir);
  const turnIds: TurnID[] = [];
  for (let index = 0; index < turns; index += 1) turnIds.push(await recordTurn(store, index));

  await settled();
  opened.length = 0;
  statements.length = 0;
  const answers = await everyReader(store, turnIds);
  const askedByReaders = statements.length;
  expect(answers).toMatchObject({
    newest: 'eligible',
    oldest: 'eligible',
    never: 'missing',
    recovered: 'answer 0',
    notRecovered: null,
    ofAShard: true,
    notOfAShard: null,
    recentTexts: [3, 2, 1].map(age => [
      `question ${String(turns - age)}`, `answer ${String(turns - age)}`,
    ]),
    openHandoffs: 0,
  });
  expect(answers.window).toHaveLength(10);
  expect(opened).toEqual([]);

  const restarted = await openStore(databaseUrl, sessionsDir);
  expect(await everyReader(restarted.store, turnIds)).toEqual(answers);
  expect(opened).toEqual([]);
  return { askedByReaders, askedByAStart: restarted.statements.length };
}

describe('the readers of recorded turns', () => {
  it('open no record file and ask no more often about 120 turns than about 12, nor does a start', async () => {
    expect(await readBack(120)).toEqual(await readBack(12));
  }, TIMEOUT_MS);
});
