import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPostgresPool, runPostgresMigrations } from '../../../persistence/postgres.js';
import { POSTGRES_AUTOMATA_MIGRATIONS } from '../../../persistence/postgres/migrations.js';
import { POSTGRES_VECTOR_EXTENSION_MIGRATION } from '../../../persistence/postgres/vector-extension-migration.js';
import {
  planPostgresTenantAccess,
  provisionPostgresTenantAccess,
} from '../../../persistence/postgres/tenancy.js';
import { runBackupCycle } from '../../../persistence/backups/service.js';
import { restorePostgresSchemaSlice } from '../../../persistence/backups/fleet-restore.js';
import {
  PGVECTOR_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { countReceivedRows } from '../../../test-support/received-rows.js';
import { recordStatements } from '../../../test-support/recorded-statements.js';
import {
  ProductionAutomataPermanentReferenceCustody,
  ProductionAutomataRetentionProofSource,
} from '../production-retention-authority.js';
import type { AutomataRunRecord } from '../registry-contract.js';
import { AutomataRetentionCoordinator } from '../retention-coordinator.js';
import { InMemoryAutomataRetentionStore } from '../retention-store.js';
import type { AutomataRunRegistry } from '../run-registry.js';
import type { AutomataSessionClassification } from '../session-classification.js';
import { AUTOMATA_TERMINAL_HANDOFF_SOURCE } from '../terminal-lifecycle.js';
import type { AutomataBusEvent, AutomataBusRelationKind } from './contract.js';
import { createAutomataBusReviewerOutcomeAdapter } from './production-reviewer-adapters.js';
import type { AutomataBusProductionRuntime } from './production-runtime.js';
import {
  CanonicalAutomataBusWriter,
  createAutomataTerminalLifecycleAdapter,
  createProductionAutomataBusWorkerAccess,
} from './production-worker-adapter.js';
import {
  AUTOMATA_BUS_POSTGRES_RELATIONS,
  AUTOMATA_BUS_POSTGRES_ROLLBACK_STATEMENTS,
  AUTOMATA_BUS_POSTGRES_SCHEMA_STATEMENTS,
} from './postgres-schema.js';
import { PostgresAutomataBusStore } from './postgres-store.js';
import { PostgresAutomataBusRuntimeStore, assertAutomataBusPostgresReady } from './runtime-store.js';
import { buildAutomataBusWorkerScope } from './worker-access.js';

const INTEGRATION_TIMEOUT_MS = 120_000;

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: PGVECTOR_POSTGRES_TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  await harness?.stop();
}, INTEGRATION_TIMEOUT_MS);

/** Statements sent and rows received while the operation runs. */
type MeasureTraffic = (
  operation: () => Promise<unknown>,
) => Promise<{ statements: string[]; rows: number }>;

async function withStore<T>(
  operation: (
    store: PostgresAutomataBusStore,
    pool: Pool,
    traffic: MeasureTraffic,
  ) => Promise<T>,
): Promise<T> {
  if (!harness) throw new Error('Automata Bus Postgres integration harness is unavailable');
  const database = await harness.createDatabase();
  const pool = createPostgresPool(database.databaseUrl, {
    applicationName: 'automata-bus-store-integration',
    allowExitOnIdle: true,
    max: 8,
  });
  const statements = recordStatements(pool);
  const receivedRows = countReceivedRows(pool);
  try {
    await runPostgresMigrations(pool, POSTGRES_AUTOMATA_MIGRATIONS);
    return await operation(new PostgresAutomataBusStore(pool), pool, async (measured) => {
      const sent = statements.length;
      const received = receivedRows();
      await measured();
      return { statements: statements.slice(sent), rows: receivedRows() - received };
    });
  } finally {
    await pool.end();
  }
}

async function withIndependentStores<T>(
  operation: (
    first: PostgresAutomataBusStore,
    second: PostgresAutomataBusStore,
    firstPool: Pool,
  ) => Promise<T>,
): Promise<T> {
  if (!harness) throw new Error('Automata Bus Postgres integration harness is unavailable');
  const database = await harness.createDatabase();
  const firstPool = createPostgresPool(database.databaseUrl, {
    applicationName: 'automata-bus-writer-a',
    allowExitOnIdle: true,
    max: 2,
  });
  const secondPool = createPostgresPool(database.databaseUrl, {
    applicationName: 'automata-bus-writer-b',
    allowExitOnIdle: true,
    max: 2,
  });
  try {
    await runPostgresMigrations(firstPool, POSTGRES_AUTOMATA_MIGRATIONS);
    return await operation(
      new PostgresAutomataBusStore(firstPool),
      new PostgresAutomataBusStore(secondPool),
      firstPool,
    );
  } finally {
    await Promise.all([firstPool.end(), secondPool.end()]);
  }
}

async function installVectorExtension(databaseUrl: string): Promise<void> {
  const owner = createPostgresPool(databaseUrl, {
    applicationName: 'automata-bus-vector-extension-provisioning',
    allowExitOnIdle: true,
    max: 1,
  });
  try {
    await owner.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions');
  } finally {
    await owner.end();
  }
}

function seededRelationCount(relation: typeof AUTOMATA_BUS_POSTGRES_RELATIONS[number]): string {
  return relation === 'automata_bus_events' || relation === 'automata_bus_current_findings'
    ? '1'
    : '0';
}

function finding(overrides: Partial<AutomataBusEvent> = {}): AutomataBusEvent {
  return {
    schemaVersion: 1,
    eventId: 'finding-1',
    companionId: 'companion-a',
    sequence: 1,
    occurredAt: '2026-08-11T12:00:00.000Z',
    mustUnderstand: [],
    context: {
      automatonClass: 'memory-extraction',
      runId: 'run-1',
      taskId: 'task-1',
      sessionIds: ['session-1'],
      artifactRefs: ['artifact:report'],
    },
    type: 'finding',
    body: {
      claim: 'The report uses deterministic section ordering.',
      provenance: 'computed',
      evidence: [{
        kind: 'artifact',
        reference: 'artifact:report',
        summary: 'Rendered report snapshot',
      }],
      verification: { status: 'pending' },
    },
    ...overrides,
  } as AutomataBusEvent;
}

function relation(
  eventId: string,
  sequence: number,
  targetEventId: string,
  kind: AutomataBusRelationKind,
): AutomataBusEvent {
  const { body } = finding();
  return {
    ...finding({ eventId, sequence, mustUnderstand: ['finding-relations-v1'] }),
    type: 'relation',
    body: {
      targetEventId,
      relation: kind,
      reason: 'A later inspection gave a different answer.',
      ...(kind === 'retracts' ? {} : { replacement: body }),
    },
  } as AutomataBusEvent;
}

const VISIBILITY = {
  companionId: 'companion-a',
  audiences: ['eligible-automata', 'operator'],
  sensitivity: 'personal',
} as const;

async function appendNext(store: PostgresAutomataBusStore, eventId: string): Promise<unknown> {
  return await store.appendAllocated({
    ...VISIBILITY,
    eventId,
    createEvent: sequence => finding({ eventId, sequence }),
  });
}

/** Writes events past the store, as another release would. */
async function insertStoredEvents(
  pool: Pool,
  events: ReadonlyArray<Omit<AutomataBusEvent, 'schemaVersion' | 'mustUnderstand'> & {
    schemaVersion: number;
    mustUnderstand?: string[] | undefined;
  }>,
  runColumn: string | null = null,
): Promise<void> {
  await pool.query(`
    WITH stored AS (
      INSERT INTO automata_bus_events (
        companion_id, event_id, sequence, schema_version, occurred_at, event_type,
        automaton_class, run_id, task_id, audiences, sensitivity, event_json
      )
      SELECT event ->> 'companionId', event ->> 'eventId', (event ->> 'sequence')::bigint,
             (event ->> 'schemaVersion')::integer, (event ->> 'occurredAt')::timestamptz,
             event ->> 'type', event #>> '{context,automatonClass}',
             COALESCE($4, event #>> '{context,runId}'), event #>> '{context,taskId}', $2::text[], $3, event
      FROM jsonb_array_elements($1::jsonb) event
      RETURNING companion_id, event_id, sequence, audiences, sensitivity, event_json
    )
    INSERT INTO automata_bus_current_findings
      (companion_id, event_id, sequence, audiences, sensitivity, event_json)
    SELECT * FROM stored
  `, [JSON.stringify(events), VISIBILITY.audiences, VISIBILITY.sensitivity, runColumn]);
}

function storedFindings(count: number): AutomataBusEvent[] {
  return Array.from({ length: count }, (_, index) => finding({
    eventId: `stored-${index + 1}`,
    sequence: index + 1,
  }));
}

function writerRun(): AutomataRunRecord {
  return {
    companionId: 'companion-a',
    runId: 'run-1',
    automatonClass: 'memory.extraction',
    workerId: 'worker-1',
    workerGeneration: 1,
    taskId: 'task-1',
    taskLabel: 'Concurrent writer certification',
    taskSummary: 'Certify canonical sequence allocation across processes.',
    sessionIds: ['session-1'],
    artifacts: [],
    status: 'running',
    statusReason: 'started',
    promotionState: 'not_requested',
    foldState: 'not_required',
    createdAtMs: 1_700_000_000_000,
    startedAtMs: 1_700_000_000_001,
    retentionDeadlineMs: 1_700_086_400_000,
  };
}

function nonIndexingRuntime(): AutomataBusProductionRuntime {
  return {
    canonical: { getCurrentByEventIds: async () => [] },
    indexing: {
      indexCurrentFinding: async () => {
        throw new Error('Concurrent writer test must not index a missing projection');
      },
    },
  } as unknown as AutomataBusProductionRuntime;
}

/** A finished reviewer's outcome as the reviewer stores it. */
function reviewOutcome(
  eventId: string,
  sequence: number,
  outcome: Record<string, unknown> | string,
): AutomataBusEvent {
  const { body } = finding() as Extract<AutomataBusEvent, { type: 'finding' }>;
  const intact = { clusterId: 'cluster-other', status: 'no-change', eventIds: [], evidenceRefs: [] };
  return finding({
    eventId,
    sequence,
    body: {
      ...body,
      claim: typeof outcome === 'string' ? outcome : JSON.stringify({ ...intact, ...outcome }),
      source: 'automata-bus-review-outcome',
    },
  } as Partial<AutomataBusEvent>);
}

/** The production readers of the ledger, asking as or for one finished run. */
function ledgerReaders(pool: Pool, companionId = 'companion-a') {
  const run: AutomataRunRecord = {
    ...writerRun(),
    companionId,
    runId: 'run-asked',
    status: 'completed',
  };
  const registry = {
    getRun: (runId: string) => (runId === run.runId ? run : null),
    listClasses: () => [],
    listRetainedRunsForRuntime: () => [run],
  } as unknown as AutomataRunRegistry;
  const store = new PostgresAutomataBusRuntimeStore(pool, companionId, registry);
  const writer = new CanonicalAutomataBusWriter({ companionId, store, runtime: nonIndexingRuntime() });
  const access = createProductionAutomataBusWorkerAccess({
    companionId, registry, store, writer, runtime: nonIndexingRuntime(),
    bounds: {} as Parameters<typeof createProductionAutomataBusWorkerAccess>[0]['bounds'],
  });
  const scope = buildAutomataBusWorkerScope(access, run);
  const lifecycle = createAutomataTerminalLifecycleAdapter({ companionId, registry, store, writer });
  const outcomes = createAutomataBusReviewerOutcomeAdapter({ companionId, registry, store, writer });
  const authority = { companionId, registry, runs: { loadExact: async () => null }, bus: store };
  const proofs = new ProductionAutomataRetentionProofSource(authority);
  const session: AutomataSessionClassification = {
    schemaVersion: 1,
    companionId,
    sessionId: run.sessionIds[0]!,
    ownership: 'automata',
    runId: run.runId,
    automatonClass: run.automatonClass,
    workerGeneration: run.workerGeneration,
    classifiedAtMs: run.createdAtMs,
    retentionDeadlineMs: run.retentionDeadlineMs,
  };
  return {
    inspectRun: async () => await access.port.inspect({ scope, runId: run.runId }),
    inspectEvent: async (eventId: string) => await access.port.inspect({ scope, eventId }),
    inspectForParent: async () => await lifecycle.inspectRun(run),
    proveRetention: async () => await proofs.loadProof(session),
    /** The sessions a retention pass begins to purge. */
    purgedSessions: async () => {
      const retention = new InMemoryAutomataRetentionStore();
      await retention.recordClassification(session);
      const purged: string[] = [];
      await new AutomataRetentionCoordinator({
        store: retention,
        proofs,
        custody: new ProductionAutomataPermanentReferenceCustody(authority),
        purge: {
          purgeExactSession: async ({ sessionId }) => {
            purged.push(sessionId);
            throw new Error('This test has no session to remove');
          },
        },
      }).run({ companionId, nowMs: run.retentionDeadlineMs, limit: 1 });
      return purged;
    },
    attemptedClusters: async (...clusterIds: string[]) => await outcomes.findAttemptedClusters({
      scope: { companionId, audience: 'operator', maxSensitivity: 'confidential' },
      clusterIds,
    }),
  };
}

interface AutomataBusStateFixture {
  events: AutomataBusEvent[];
  projection: {
    effectiveFindings: Array<{ eventId: string; claim: string }>;
    dispositions: Array<{
      targetEventId: string;
      relation: 'corrects' | 'retracts' | 'supersedes';
      byEventId: string;
    }>;
  };
}

function stateFixture(name: 'correction-chain' | 'retraction'): AutomataBusStateFixture {
  return JSON.parse(readFileSync(
    new URL(`./conformance/v1/state/${name}.json`, import.meta.url),
    'utf8',
  )) as AutomataBusStateFixture;
}

describe('PostgresAutomataBusStore real Postgres', () => {
  it('allocates monotonic unique sequences across independent canonical writers', async () => {
    await withIndependentStores(async (firstStore, secondStore, firstPool) => {
      await firstPool.query(`
        CREATE FUNCTION delay_automata_bus_race_insert() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_sleep(0.2);
          RETURN NEW;
        END
        $$
      `);
      await firstPool.query(`
        CREATE TRIGGER delay_automata_bus_race_insert_trigger
        BEFORE INSERT ON automata_bus_events
        FOR EACH ROW EXECUTE FUNCTION delay_automata_bus_race_insert()
      `);
      const runtime = nonIndexingRuntime();
      const firstWriter = new CanonicalAutomataBusWriter({
        companionId: 'companion-a',
        store: firstStore,
        runtime,
      });
      const secondWriter = new CanonicalAutomataBusWriter({
        companionId: 'companion-a',
        store: secondStore,
        runtime,
      });
      const append = (eventId: string, occurredAt: string) => ({
        eventId,
        occurredAt,
        run: writerRun(),
        type: 'finding' as const,
        body: {
          claim: `Concurrent finding ${eventId}.`,
          provenance: 'computed' as const,
          evidence: [{
            kind: 'command' as const,
            reference: `test:${eventId}`,
            summary: 'Independent canonical writer invocation.',
          }],
          verification: { status: 'pending' as const },
        },
        audiences: ['eligible-automata'] as const,
        sensitivity: 'personal' as const,
      });

      const results = await Promise.all([
        firstWriter.append(append('race-a', '2026-08-11T12:00:00.000Z')),
        secondWriter.append(append('race-b', '2026-08-11T12:01:00.000Z')),
      ]);

      expect(results.every(result => result.inserted)).toBe(true);
      expect(results.map(result => result.event.sequence).sort()).toEqual([1, 2]);
      await expect(firstStore.readHistory({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toMatchObject([
        { sequence: 1 },
        { sequence: 2 },
      ]);
    });
  });

  it('makes concurrent duplicate appends atomic and idempotent', async () => {
    await withStore(async (store) => {
      const input = {
        companionId: 'companion-a',
        event: finding(),
        audiences: ['eligible-automata'] as const,
        sensitivity: 'personal' as const,
      };

      const results = await Promise.all(Array.from({ length: 8 }, async () => store.append(input)));

      expect(results.filter(result => result.inserted)).toHaveLength(1);
      await expect(store.readHistory({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toEqual([finding()]);
      await expect(store.readCurrentState({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toMatchObject({
        history: [finding()],
        effectiveFindings: [{ eventId: 'finding-1' }],
      });
    });
  });

  it('appends with the same statements and rows however long the ledger is', async () => {
    const appendWork = async (stored: number) => await withStore(async (store, pool, traffic) => {
      await insertStoredEvents(pool, storedFindings(stored));
      return {
        firstOfTheProcess: await traffic(async () => await appendNext(store, 'first')),
        second: await traffic(async () => await appendNext(store, 'second')),
        explicit: await traffic(async () => await store.append({
          ...VISIBILITY,
          event: finding({ eventId: 'explicit', sequence: stored + 3 }),
        })),
        relation: await traffic(async () => await store.append({
          ...VISIBILITY,
          event: relation('relation', stored + 4, 'stored-1', 'retracts'),
        })),
      };
    });

    const short = await appendWork(10);
    expect(await appendWork(1_000)).toEqual(short);
    // The companion lock already orders the writers. A lock on a stored event
    // would only rewrite its page.
    expect(Object.values(short).flatMap(work => work.statements))
      .not.toContainEqual(expect.stringMatching(/FOR UPDATE/u));
  });

  it.each([
    ['needs an unknown feature', { mustUnderstand: ['future-feature-v1'] }, /unsupported must-understand features: future-feature-v1/u],
    ['has a newer generation', { schemaVersion: 2 }, /schema generation 2 is newer than 1/u],
  ])('refuses to write behind an event that %s', async (_case, newer, refusal) => {
    await withStore(async (running, pool) => {
      await appendNext(running, 'first');
      // A newer release writes while this one runs, and ends with an event both understand.
      await insertStoredEvents(pool, [
        { ...finding({ eventId: 'newer', sequence: 2 }), ...newer },
        finding({ eventId: 'plain', sequence: 3 }),
      ]);

      const restarted = new PostgresAutomataBusStore(pool);
      for (const store of [running, running, restarted, restarted]) {
        await expect(appendNext(store, 'next')).rejects.toThrow(refusal);
      }
      expect((await pool.query('SELECT event_id FROM automata_bus_events ORDER BY sequence')).rows)
        .toEqual([{ event_id: 'first' }, { event_id: 'newer' }, { event_id: 'plain' }]);
    });
  });

  it('writes behind an event without a list of features, which the contract reads as an empty one', async () => {
    await withStore(async (running, pool) => {
      await appendNext(running, 'first');
      await insertStoredEvents(pool, [
        { ...finding({ eventId: 'no-list', sequence: 2 }), mustUnderstand: undefined },
      ]);

      await expect(appendNext(running, 'by-running')).resolves.toMatchObject({ inserted: true });
      await expect(appendNext(new PostgresAutomataBusStore(pool), 'by-restarted'))
        .resolves.toMatchObject({ inserted: true });
    });
  });

  it('refuses behind a newer release also after the ledger was put back to an earlier state', async () => {
    await withStore(async (running, pool) => {
      for (const eventId of ['kept', 'lost-1', 'lost-2', 'lost-3']) await appendNext(running, eventId);
      await pool.query(`
        ALTER TABLE automata_bus_events DISABLE TRIGGER USER;
        DELETE FROM automata_bus_current_findings WHERE event_id <> 'kept';
        DELETE FROM automata_bus_events WHERE event_id <> 'kept';
        ALTER TABLE automata_bus_events ENABLE TRIGGER USER;
      `);
      await insertStoredEvents(pool, [
        { ...finding({ eventId: 'newer', sequence: 2 }), mustUnderstand: ['future-feature-v1'] },
      ]);

      await expect(appendNext(running, 'next')).rejects.toThrow(/future-feature-v1/u);
    });
  });

  it('refuses an append that breaks the order or the lineage of the ledger', async () => {
    await withStore(async (store) => {
      for (const event of [
        finding({ eventId: 'withdrawn', sequence: 1 }),
        finding({ eventId: 'outdated', sequence: 2 }),
        finding({ eventId: 'current', sequence: 3 }),
        relation('withdrawal', 4, 'withdrawn', 'retracts'),
        relation('correction', 5, 'outdated', 'corrects'),
      ]) await store.append({ ...VISIBILITY, event });
      const notCurrent = (eventId: string) => (
        `events[5]: relation target ${eventId} is not an earlier current lineage end`
      );
      const order = 'events[5]: sequence must increase across companion history';

      for (const [event, issues] of [
        [finding({ eventId: 'late', sequence: 5 }), order],
        [relation('no-target', 6, 'missing', 'retracts'), notCurrent('missing')],
        [relation('to-itself', 6, 'to-itself', 'corrects'), notCurrent('to-itself')],
        [relation('withdrawn-again', 6, 'withdrawn', 'retracts'), notCurrent('withdrawn')],
        [relation('corrected-again', 6, 'outdated', 'supersedes'), notCurrent('outdated')],
        [relation('to-a-withdrawal', 6, 'withdrawal', 'corrects'), notCurrent('withdrawal')],
        [relation('late-and-no-target', 4, 'missing', 'corrects'), `${order}; ${notCurrent('missing')}`],
      ] as const) {
        await expect(store.append({ ...VISIBILITY, event }))
          .rejects.toThrow(new Error(`Automata Bus append rejected: ${issues}`));
      }
      for (const visibility of [
        { ...VISIBILITY, sensitivity: 'intimate' },
        { ...VISIBILITY, audiences: ['eligible-automata'] },
      ] as const) {
        await expect(store.append({ ...visibility, event: relation('other-scope', 6, 'current', 'corrects') }))
          .rejects.toThrow('Automata Bus relation visibility must exactly match its target');
      }
      await expect(store.append({
        ...VISIBILITY, event: relation('second-correction', 6, 'correction', 'supersedes'),
      })).resolves.toMatchObject({ inserted: true });
    });
  });

  it('answers for one run, event or cluster with the same rows however long the ledger is', async () => {
    const readWork = async (stored: number) => await withStore(async (_store, pool, traffic) => {
      const context = { ...finding().context, runId: 'run-asked' };
      // The other events belong to other runs, or are outcomes of other clusters.
      await insertStoredEvents(pool, [
        ...storedFindings(stored),
        ...Array.from({ length: stored }, (_, index) => (
          reviewOutcome(`outcome-${index + 1}`, stored + index + 1, { clusterId: `cluster-${index + 1}` })
        )),
        finding({ eventId: 'of-the-run', sequence: 2 * stored + 1, context }),
        { ...relation('answer-to-another-run', 2 * stored + 2, 'stored-1', 'corrects'), context },
      ]);
      const read = ledgerReaders(pool);
      const answers: Record<string, unknown> = {};
      const work: Record<string, unknown> = {};
      for (const [name, ask] of Object.entries({
        inspectRun: read.inspectRun,
        inspectEvent: async () => await read.inspectEvent('stored-2'),
        inspectForParent: read.inspectForParent,
        proveRetention: read.proveRetention,
        attemptedClusters: async () => await read.attemptedClusters('cluster-3', 'cluster-unknown'),
      })) work[name] = await traffic(async () => { answers[name] = await ask(); });
      expect(answers).toMatchObject({
        inspectRun: { events: [{ eventId: 'of-the-run' }, { eventId: 'answer-to-another-run' }] },
        inspectEvent: { events: [finding({ eventId: 'stored-2', sequence: 2 })] },
        inspectForParent: { findingRefs: ['of-the-run'] },
        proveRetention: { runId: 'run-asked', runStatus: 'completed' },
        attemptedClusters: { handledIds: ['cluster-3'], failedIds: [] },
      });
      return work;
    });

    expect(await readWork(1_000)).toEqual(await readWork(10));
  });

  it('purges no session while the ledger files an event under another run than its own', async () => {
    await withStore(async (_store, pool) => {
      const { purgedSessions } = ledgerReaders(pool);
      const context = { ...finding().context, runId: 'run-asked' };
      const { body } = finding() as Extract<AutomataBusEvent, { type: 'finding' }>;
      await insertStoredEvents(pool, [finding({
        eventId: 'handoff',
        context,
        body: {
          ...body,
          source: AUTOMATA_TERMINAL_HANDOFF_SOURCE,
          verification: { status: 'verified', by: 'reviewer', evidenceRefs: ['artifact:report'] },
        },
      } as Partial<AutomataBusEvent>)]);
      expect(await purgedSessions()).toEqual(['session-1']);

      // This finding still waits for its review, but the run's proof cannot find it.
      await insertStoredEvents(pool, [finding({ eventId: 'misfiled', sequence: 2, context })], 'run-other');
      expect(await purgedSessions()).toEqual([]);
    });
  });

  it('offers a cluster again whose reviews all failed, the longest waiting first', async () => {
    await withStore(async (_store, pool) => {
      await insertStoredEvents(pool, [
        reviewOutcome('a-1', 1, { clusterId: 'cluster-a', status: 'failed' }),
        reviewOutcome('b-1', 2, { clusterId: 'cluster-b', status: 'failed' }),
        reviewOutcome('c-1', 3, { clusterId: 'cluster-c', status: 'failed' }),
        reviewOutcome('a-2', 4, { clusterId: 'cluster-a', status: 'failed' }),
        reviewOutcome('c-2', 5, { clusterId: 'cluster-c', status: 'applied' }),
      ]);
      await expect(ledgerReaders(pool).attemptedClusters('cluster-a', 'cluster-b', 'cluster-c'))
        .resolves.toEqual({ handledIds: ['cluster-c'], failedIds: ['cluster-b', 'cluster-a'] });
    });
  });

  it('stops the reviewer at a damaged outcome of any cluster and at an event of a newer release', async () => {
    const odd = finding({ eventId: 'odd', sequence: 2 });
    const cases: ReadonlyArray<readonly [Parameters<typeof insertStoredEvents>[1][number], RegExp]> = [
      [reviewOutcome('odd', 2, '{"clusterId":'), /outcome odd has invalid JSON/u],
      [reviewOutcome('odd', 2, 'null'), /outcome odd is invalid/u],
      [reviewOutcome('odd', 2, '["cluster-asked"]'), /outcome odd is invalid/u],
      [reviewOutcome('odd', 2, { status: 'done' }), /outcome odd is invalid/u],
      [reviewOutcome('odd', 2, { eventIds: 'event-1' }), /outcome odd references are invalid/u],
      [reviewOutcome('odd', 2, { evidenceRefs: undefined }), /outcome odd references are invalid/u],
      [{ ...odd, schemaVersion: 2 }, /schema generation 2 is newer than 1/u],
      [
        { ...odd, mustUnderstand: ['future-feature-v1'] },
        /unsupported must-understand features: future-feature-v1/u,
      ],
    ];
    await withStore(async (_store, pool) => {
      for (const [index, [event, refusal]] of cases.entries()) {
        const companionId = `companion-${String(index)}`;
        const read = ledgerReaders(pool, companionId);
        const intact = reviewOutcome('intact', 1, { clusterId: 'cluster-asked' });
        await insertStoredEvents(pool, [{ ...intact, companionId }]);
        await expect(read.attemptedClusters('cluster-asked', 'cluster-other'))
          .resolves.toEqual({ handledIds: ['cluster-asked'], failedIds: [] });
        await insertStoredEvents(pool, [{ ...event, companionId }]);
        await expect(read.attemptedClusters('cluster-asked')).rejects.toThrow(refusal);
      }
    });
  });

  it('rolls back a conflicting replay and accepts the next valid append', async () => {
    await withStore(async (store) => {
      const original = finding();
      await store.append({
        companionId: 'companion-a',
        event: original,
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      });

      await expect(store.append({
        companionId: 'companion-a',
        event: finding({
          body: {
            claim: 'Different content under the same event ID.',
            provenance: 'computed',
            evidence: [{
              kind: 'artifact',
              reference: 'artifact:report',
              summary: 'Conflicting snapshot',
            }],
            verification: { status: 'pending' },
          },
        } as Partial<AutomataBusEvent>),
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      })).rejects.toThrow(/reused with different content/u);

      const recovery = finding({
        eventId: 'finding-2',
        sequence: 2,
        occurredAt: '2026-08-11T12:01:00.000Z',
      });
      await expect(store.append({
        companionId: 'companion-a',
        event: recovery,
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      })).resolves.toMatchObject({ inserted: true });
      await expect(store.readHistory({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toEqual([original, recovery]);
    });
  });

  it('rolls back ledger insertion when current-state materialization fails', async () => {
    await withStore(async (store, pool) => {
      const original = finding();
      await store.append({
        companionId: 'companion-a',
        event: original,
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      });
      await pool.query(`
        CREATE FUNCTION reject_automata_projection() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.event_id = 'projection-failure' THEN
            RAISE EXCEPTION 'injected projection failure';
          END IF;
          RETURN NEW;
        END
        $$
      `);
      await pool.query(`
        CREATE TRIGGER reject_automata_projection_trigger
        BEFORE INSERT ON automata_bus_current_findings
        FOR EACH ROW EXECUTE FUNCTION reject_automata_projection()
      `);
      const blocked = finding({
        eventId: 'projection-failure',
        sequence: 2,
        occurredAt: '2026-08-11T12:01:00.000Z',
      });

      await expect(store.append({
        companionId: 'companion-a',
        event: blocked,
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      })).rejects.toThrow(/injected projection failure/u);
      await expect(store.readHistory({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toEqual([original]);

      await pool.query('DROP TRIGGER reject_automata_projection_trigger ON automata_bus_current_findings');
      await pool.query('DROP FUNCTION reject_automata_projection()');
      await expect(store.append({
        companionId: 'companion-a',
        event: blocked,
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      })).resolves.toMatchObject({ inserted: true });
    });
  });

  it.each(['correction-chain', 'retraction'] as const)(
    'matches the pinned %s current-state fixture',
    async (fixtureName) => {
      await withStore(async (store) => {
        const fixture = stateFixture(fixtureName);
        for (const event of fixture.events) {
          await store.append({
            companionId: event.companionId,
            event,
            audiences: ['eligible-automata'],
            sensitivity: 'personal',
          });
        }

        const state = await store.readCurrentState({
          companionId: 'companion-a',
          audience: 'eligible-automata',
          maxSensitivity: 'personal',
        });

        expect(state.effectiveFindings.map(entry => ({
          eventId: entry.eventId,
          claim: entry.body.claim,
        }))).toEqual(fixture.projection.effectiveFindings);
        expect(state.dispositions).toEqual(fixture.projection.dispositions);
      });
    },
  );

  it('reconstructs after restart and fails closed on projection drift', async () => {
    await withStore(async (store, pool) => {
      const event = finding();
      await store.append({
        companionId: 'companion-a',
        event,
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      });
      const restarted = new PostgresAutomataBusStore(pool);

      await expect(restarted.readCurrentState({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toMatchObject({
        history: [event],
        effectiveFindings: [{ eventId: 'finding-1' }],
      });

      await pool.query(
        'DELETE FROM automata_bus_current_findings WHERE companion_id = $1 AND event_id = $2',
        ['companion-a', 'finding-1'],
      );
      await expect(restarted.readCurrentState({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).rejects.toThrow(/projection does not match immutable history/u);
    });
  });

  it('isolates companion, audience, and sensitivity scopes in SQL-backed reads', async () => {
    await withStore(async (store) => {
      await store.append({
        companionId: 'companion-a',
        event: finding({ eventId: 'automata-public' }),
        audiences: ['eligible-automata'],
        sensitivity: 'public',
      });
      await store.append({
        companionId: 'companion-a',
        event: finding({
          eventId: 'operator-personal',
          sequence: 2,
          occurredAt: '2026-08-11T12:01:00.000Z',
        }),
        audiences: ['operator'],
        sensitivity: 'personal',
      });
      await store.append({
        companionId: 'companion-a',
        event: finding({
          eventId: 'automata-confidential',
          sequence: 3,
          occurredAt: '2026-08-11T12:02:00.000Z',
        }),
        audiences: ['eligible-automata'],
        sensitivity: 'confidential',
      });
      await store.append({
        companionId: 'companion-b',
        event: finding({ companionId: 'companion-b', eventId: 'other-companion' }),
        audiences: ['eligible-automata'],
        sensitivity: 'public',
      });

      await expect(store.readHistory({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toEqual([finding({ eventId: 'automata-public' })]);
      await expect(store.readHistory({
        companionId: 'companion-a',
        audience: 'operator',
        maxSensitivity: 'personal',
      })).resolves.toEqual([finding({
        eventId: 'operator-personal',
        sequence: 2,
        occurredAt: '2026-08-11T12:01:00.000Z',
      })]);
      await expect(store.readCurrentFindingsByEventIds({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
        eventIds: [
          'automata-public',
          'operator-personal',
          'automata-confidential',
          'other-companion',
        ],
      })).resolves.toEqual([{
        effectiveFinding: expect.objectContaining({ eventId: 'automata-public' }),
        audiences: ['eligible-automata'],
        sensitivity: 'public',
      }]);

      const scope = {
        companionId: 'companion-a', audience: 'eligible-automata', maxSensitivity: 'personal',
      } as const;
      await expect(store.readRunHistory({ ...scope, runId: 'run-1' }))
        .resolves.toEqual([finding({ eventId: 'automata-public' })]);
      await expect(store.readVisibleEventById({ ...scope, eventId: 'automata-public' }))
        .resolves.toEqual(finding({ eventId: 'automata-public' }));
      for (const eventId of ['operator-personal', 'automata-confidential', 'other-companion']) {
        await expect(store.readVisibleEventById({ ...scope, eventId })).resolves.toBeNull();
      }
    });
  });

  it('keeps identical event identities isolated across tenant schemas', async () => {
    if (!harness) throw new Error('Automata Bus Postgres integration harness is unavailable');
    const database = await harness.createDatabase();
    const owner = createPostgresPool(database.databaseUrl, { max: 1 });
    let tenantA: Pool | undefined;
    let tenantB: Pool | undefined;
    try {
      await owner.query('CREATE SCHEMA automata_tenant_a');
      await owner.query('CREATE SCHEMA automata_tenant_b');
      tenantA = createPostgresPool(database.databaseUrl, {
        applicationName: 'automata-bus-tenant-a',
        schema: 'automata_tenant_a',
        max: 2,
      });
      tenantB = createPostgresPool(database.databaseUrl, {
        applicationName: 'automata-bus-tenant-b',
        schema: 'automata_tenant_b',
        max: 2,
      });
      const migrations = [
        POSTGRES_VECTOR_EXTENSION_MIGRATION,
        ...AUTOMATA_BUS_POSTGRES_SCHEMA_STATEMENTS,
      ];
      await runPostgresMigrations(tenantA, migrations);
      await runPostgresMigrations(tenantB, migrations);
      const storeA = new PostgresAutomataBusStore(tenantA);
      const storeB = new PostgresAutomataBusStore(tenantB);
      const eventA = finding();
      const eventB = finding({
        body: {
          claim: 'Tenant B has an independent finding under the same event ID.',
          provenance: 'computed',
          evidence: [{
            kind: 'artifact',
            reference: 'artifact:report',
            summary: 'Tenant B report snapshot',
          }],
          verification: { status: 'pending' },
        },
      } as Partial<AutomataBusEvent>);
      await storeA.append({
        companionId: 'companion-a',
        event: eventA,
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      });
      await storeB.append({
        companionId: 'companion-a',
        event: eventB,
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      });

      await expect(storeA.readHistory({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toEqual([eventA]);
      await expect(storeB.readHistory({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toEqual([eventB]);
    } finally {
      await tenantA?.end();
      await tenantB?.end();
      await owner.end();
    }
  });

  it('rejects invalid ledger identity and disclosure labels in Postgres itself', async () => {
    await withStore(async (_store, pool) => {
      const insert = (input: {
        eventId: string;
        sequence: number;
        audiences?: string[];
        sensitivity?: string;
      }) => {
        const event = finding({ eventId: input.eventId, sequence: input.sequence });
        return pool.query(`
          INSERT INTO automata_bus_events (
            companion_id, event_id, sequence, schema_version, occurred_at,
            event_type, automaton_class, run_id, task_id, audiences, sensitivity, event_json
          ) VALUES ($1, $2, $3, 1, $4, 'finding', 'task-worker', 'run-1', 'task-1', $5, $6, $7)
        `, [event.companionId, event.eventId, event.sequence, event.occurredAt,
          input.audiences ?? ['eligible-automata'], input.sensitivity ?? 'personal', event]);
      };
      await insert({ eventId: 'original', sequence: 1 });
      await expect(insert({ eventId: 'original', sequence: 2 }))
        .rejects.toMatchObject({ code: '23505', constraint: 'automata_bus_events_pkey' });
      await expect(insert({ eventId: 'duplicate-sequence', sequence: 1 }))
        .rejects.toMatchObject({ code: '23505', constraint: 'automata_bus_events_companion_id_sequence_key' });
      for (const audiences of [[], ['unknown-audience']]) {
        await expect(insert({ eventId: 'invalid-audience', sequence: 2, audiences }))
          .rejects.toMatchObject({ code: '23514', constraint: 'automata_bus_events_audiences_check' });
      }
      await expect(insert({ eventId: 'invalid-sensitivity', sequence: 2, sensitivity: 'unknown' }))
        .rejects.toMatchObject({ code: '23514', constraint: 'automata_bus_events_sensitivity_check' });
      // The same next identity remains usable after each rejected write.
      await insert({ eventId: 'next', sequence: 2, audiences: ['operator'], sensitivity: 'confidential' });
      expect((await pool.query('SELECT event_id FROM automata_bus_events ORDER BY sequence')).rows)
        .toEqual([{ event_id: 'original' }, { event_id: 'next' }]);
    });
  });

  it('enforces projection/vector foreign keys, dimensions, and dependent cleanup', async () => {
    await withStore(async (store, pool) => {
      await store.append({
        companionId: 'companion-a', event: finding(), audiences: ['eligible-automata'], sensitivity: 'personal',
      });
      await expect(pool.query("UPDATE automata_bus_current_findings SET audiences = ARRAY['unknown-audience']"))
        .rejects.toMatchObject({ code: '23514', constraint: 'automata_bus_current_findings_audiences_check' });
      await expect(pool.query("UPDATE automata_bus_current_findings SET sensitivity = 'unknown'"))
        .rejects.toMatchObject({ code: '23514', constraint: 'automata_bus_current_findings_sensitivity_check' });
      await expect(pool.query(`
        INSERT INTO automata_bus_current_findings
          (companion_id, event_id, sequence, audiences, sensitivity, event_json)
        VALUES ('companion-a', 'absent-event', 2, ARRAY['eligible-automata'], 'personal', $1)
      `, [finding({ eventId: 'absent-event', sequence: 2 })]))
        .rejects.toMatchObject({ code: '23503' });
      const insertVector = (eventId: string, dimensions: number) => pool.query(`
        INSERT INTO automata_bus_finding_vectors
          (companion_id, event_id, provider, model, dimensions, embedding)
        VALUES ('companion-a', $1, 'test', 'test-vector', $2, '[1,0,0]')
      `, [eventId, dimensions]);
      await expect(insertVector('finding-1', 2)).rejects.toMatchObject({ code: '23514' });
      await expect(insertVector('absent-event', 3)).rejects.toMatchObject({ code: '23503' });
      await insertVector('finding-1', 3);
      await pool.query(`
        INSERT INTO automata_bus_vector_lag
          (companion_id, event_id, stage, provider, model, dimensions)
        VALUES ('companion-a', 'finding-1', 'embedding', 'test', 'test-vector', 3)
      `);
      expect((await pool.query('SELECT mutation_fence FROM automata_bus_finding_vectors')).rows)
        .toEqual([{ mutation_fence: '0' }]);
      expect((await pool.query('SELECT mutation_fence FROM automata_bus_vector_lag')).rows)
        .toEqual([{ mutation_fence: '0' }]);
      await pool.query("DELETE FROM automata_bus_current_findings WHERE event_id = 'finding-1'");
      expect((await pool.query('SELECT event_id FROM automata_bus_finding_vectors')).rows).toEqual([]);
      expect((await pool.query('SELECT event_id FROM automata_bus_vector_lag')).rows).toEqual([]);
      expect((await pool.query('SELECT event_id FROM automata_bus_events')).rows)
        .toEqual([{ event_id: 'finding-1' }]);
    });
  });

  it('requires a complete fenced lease only while reindexing is running', async () => {
    await withStore(async (_store, pool) => {
      await pool.query(`
        INSERT INTO automata_bus_vector_state
          (companion_id, provider, model, dimensions, index_state, reindex_state)
        VALUES ('companion-a', 'test', 'test-vector', 3, 'ready', 'current')
      `);
      expect((await pool.query('SELECT mutation_fence FROM automata_bus_vector_state')).rows)
        .toEqual([{ mutation_fence: '0' }]);
      await expect(pool.query("UPDATE automata_bus_vector_state SET reindex_state = 'unknown'"))
        .rejects.toMatchObject({ code: '23514' });
      await expect(pool.query("UPDATE automata_bus_vector_state SET reindex_state = 'running'"))
        .rejects.toMatchObject({ code: '23514', constraint: 'automata_bus_vector_reindex_lease_check' });
      await pool.query(`
        UPDATE automata_bus_vector_state SET reindex_state = 'running',
          reindex_lease_token = '11111111-1111-4111-8111-111111111111',
          reindex_lease_until = CURRENT_TIMESTAMP + INTERVAL '1 minute',
          reindex_snapshot_sequence = 1, reindex_snapshot_mutation_fence = 0
      `);
      for (const column of [
        'reindex_lease_token', 'reindex_lease_until',
        'reindex_snapshot_sequence', 'reindex_snapshot_mutation_fence',
      ]) {
        await expect(pool.query(`UPDATE automata_bus_vector_state SET ${column} = NULL`))
          .rejects.toMatchObject({ code: '23514', constraint: 'automata_bus_vector_reindex_lease_check' });
      }
      await expect(pool.query('UPDATE automata_bus_vector_state SET mutation_fence = -1'))
        .rejects.toMatchObject({ code: '23514' });
      await expect(pool.query("UPDATE automata_bus_vector_state SET reindex_state = 'current'"))
        .rejects.toMatchObject({ code: '23514', constraint: 'automata_bus_vector_reindex_lease_check' });
      await pool.query(`
        UPDATE automata_bus_vector_state SET reindex_state = 'current',
          reindex_lease_token = NULL, reindex_lease_until = NULL,
          reindex_snapshot_sequence = NULL, reindex_snapshot_mutation_fence = NULL
      `);
      expect((await pool.query('SELECT reindex_state FROM automata_bus_vector_state')).rows)
        .toEqual([{ reindex_state: 'current' }]);
    });
  });

  it('proves exported readiness and rollback requirements against Postgres', async () => {
    await withStore(async (_store, pool) => {
      await expect(assertAutomataBusPostgresReady(pool)).resolves.toBeUndefined();
      for (const relation of AUTOMATA_BUS_POSTGRES_RELATIONS) {
        await expect(pool.query<{ relation: string | null }>(
          'SELECT to_regclass($1)::text AS relation',
          [relation],
        )).resolves.toMatchObject({ rows: [{ relation }] });
      }

      for (const statement of AUTOMATA_BUS_POSTGRES_ROLLBACK_STATEMENTS) {
        await pool.query(statement);
      }
      for (const relation of AUTOMATA_BUS_POSTGRES_RELATIONS) {
        await expect(pool.query<{ relation: string | null }>(
          'SELECT to_regclass($1)::text AS relation',
          [relation],
        )).resolves.toMatchObject({ rows: [{ relation: null }] });
      }
      expect((await pool.query(
        "SELECT to_regprocedure('reject_automata_bus_event_mutation()')::text AS function",
      )).rows).toEqual([{ function: null }]);
      await expect(assertAutomataBusPostgresReady(pool)).rejects.toThrow(/required access/u);
    });
  });

  it('denies update, delete, and truncate against immutable event history', async () => {
    await withStore(async (store, pool) => {
      await store.append({
        companionId: 'companion-a',
        event: finding(),
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      });

      await expect(pool.query(
        "UPDATE automata_bus_events SET task_id = 'mutated' WHERE event_id = 'finding-1'",
      )).rejects.toThrow(/append-only/u);
      await expect(pool.query(
        "DELETE FROM automata_bus_events WHERE event_id = 'finding-1'",
      )).rejects.toThrow(/append-only/u);
      await expect(pool.query('TRUNCATE automata_bus_events CASCADE'))
        .rejects.toThrow(/append-only/u);
      await expect(store.readHistory({
        companionId: 'companion-a',
        audience: 'eligible-automata',
        maxSensitivity: 'personal',
      })).resolves.toEqual([finding()]);
    });
  });

  it('certifies Automata Bus history, projection, and immutable guards after backup restore', async () => {
    if (!harness) throw new Error('Automata Bus Postgres integration harness is unavailable');
    const database = await harness.createDatabase();
    const schema = 'automata_restore_scope';
    const owner = createPostgresPool(database.databaseUrl, { max: 1 });
    await owner.query(`CREATE SCHEMA ${schema}`);
    await owner.end();
    const source = createPostgresPool(database.databaseUrl, {
      applicationName: 'automata-bus-backup-source',
      schema,
      max: 2,
    });
    const root = mkdtempSync(join(tmpdir(), 'psfn-automata-bus-backup-'));
    const sessionsDir = join(root, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    try {
      await runPostgresMigrations(source, [
        POSTGRES_VECTOR_EXTENSION_MIGRATION,
        ...AUTOMATA_BUS_POSTGRES_SCHEMA_STATEMENTS,
      ]);
      const store = new PostgresAutomataBusStore(source);
      await store.append({
        companionId: 'companion-a',
        event: finding(),
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      });
      const backup = await runBackupCycle({
        postgres: {
          databaseUrl: database.databaseUrl,
          schema,
          pgDumpBinary: harness.clientBinaries.pgDumpBinary,
          pgRestoreBinary: harness.clientBinaries.pgRestoreBinary,
        },
        sessionsDir,
        backupRootDir: join(root, 'backups'),
        maxRotatingBackups: 1,
        maxWeeklyBackups: 0,
        maxMonthlyBackups: 0,
        now: () => Date.UTC(2026, 7, 11, 12, 0, 0),
      });
      if (!backup.postgresDumpPath) throw new Error('Automata Bus backup did not create a dump');
      const restored = await harness.createDatabase();
      // Schema-slice dumps reference the provisioned extension but intentionally
      // do not own it. Restore into the same production prerequisite shape.
      await installVectorExtension(restored.databaseUrl);
      await restorePostgresSchemaSlice({
        dumpPath: backup.postgresDumpPath,
        schema,
        postgres: {
          databaseUrl: restored.databaseUrl,
          psqlBinary: harness.clientBinaries.psqlBinary,
          pgRestoreBinary: harness.clientBinaries.pgRestoreBinary,
        },
      });
      const restoredPool = createPostgresPool(restored.databaseUrl, {
        applicationName: 'automata-bus-backup-restored',
        schema,
        max: 1,
      });
      try {
        await expect(assertAutomataBusPostgresReady(restoredPool)).resolves.toBeUndefined();
        for (const relation of AUTOMATA_BUS_POSTGRES_RELATIONS) {
          await expect(restoredPool.query(`SELECT COUNT(*)::text AS count FROM ${relation}`))
            .resolves.toMatchObject({ rows: [{ count: seededRelationCount(relation) }] });
        }
        await expect(restoredPool.query('DELETE FROM automata_bus_events'))
          .rejects.toThrow(/append-only/u);
      } finally {
        await restoredPool.end();
      }
    } finally {
      await source.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('grants the backup role read-only access to every Automata Bus relation', async () => {
    if (!harness) throw new Error('Automata Bus Postgres integration harness is unavailable');
    const database = await harness.createDatabase();
    const schema = 'automata_backup_scope';
    const backupRole = 'automata_bus_backup';
    const backupPassword = 'automata-backup-test-password';
    const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
    const owner = createPostgresPool(database.databaseUrl, { max: 1 });
    const tenant = planPostgresTenantAccess({ schema });
    let runtime: Pool | undefined;
    let backup: Pool | undefined;
    try {
      await admin.query(
        `CREATE ROLE ${backupRole} LOGIN NOINHERIT PASSWORD '${backupPassword}'`,
      );
      await provisionPostgresTenantAccess(owner, {
        plan: tenant,
        runtimeLoginRole: 'postgres',
        backupRole,
      });
      // Deployment provisioning owns extension installation; the restricted
      // runtime migration validates it and must never need CREATE EXTENSION.
      await owner.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions');
      runtime = createPostgresPool(database.databaseUrl, {
        applicationName: 'automata-bus-runtime-role',
        schema,
        role: tenant.role,
        max: 1,
      });
      await runPostgresMigrations(runtime, POSTGRES_AUTOMATA_MIGRATIONS, { schema });
      const runtimeStore = new PostgresAutomataBusStore(runtime);
      await runtimeStore.append({
        companionId: 'companion-a',
        event: finding(),
        audiences: ['eligible-automata'],
        sensitivity: 'personal',
      });
      await expect(assertAutomataBusPostgresReady(runtime)).resolves.toBeUndefined();
      await expect(runtime.query(
        "UPDATE automata_bus_events SET task_id = 'mutated' WHERE event_id = 'finding-1'",
      )).rejects.toThrow(/append-only/u);
      await expect(runtime.query('DELETE FROM automata_bus_events'))
        .rejects.toThrow(/append-only/u);
      await expect(runtime.query('TRUNCATE automata_bus_events CASCADE'))
        .rejects.toThrow(/append-only/u);
      const backupUrl = new URL(database.databaseUrl);
      backupUrl.username = backupRole;
      backupUrl.password = backupPassword;
      backup = createPostgresPool(backupUrl.toString(), {
        applicationName: 'automata-bus-backup-reader',
        schema,
        max: 1,
      });

      for (const relation of AUTOMATA_BUS_POSTGRES_RELATIONS) {
        await expect(backup.query(`SELECT COUNT(*)::text AS count FROM ${relation}`))
          .resolves.toMatchObject({ rows: [{ count: seededRelationCount(relation) }] });
      }
      await expect(backup.query('INSERT INTO automata_bus_events DEFAULT VALUES'))
        .rejects.toThrow(/permission denied/u);
    } finally {
      await backup?.end();
      await runtime?.end();
      await owner.end();
      await admin.end();
    }
  });
});
