import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AutomataBusEvent } from '../../../faculties/automata/bus/contract.js';
import { AUTOMATA_BUS_POSTGRES_SCHEMA_STATEMENTS } from '../../../faculties/automata/bus/postgres-schema.js';
import { PostgresAutomataBusStore } from '../../../faculties/automata/bus/postgres-store.js';
import { createPostgresPool, runPostgresMigrations } from '../../../persistence/postgres.js';
import { POSTGRES_VECTOR_EXTENSION_MIGRATION } from '../../../persistence/postgres/vector-extension-migration.js';
import {
  PGVECTOR_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { PostgresAdminAutomataBusReadAdapter } from './automata-bus-read-adapter.js';

const COMPANION_ID = 'companion-a';

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: PGVECTOR_POSTGRES_TEST_IMAGE });
});

afterAll(async () => {
  await harness?.stop();
});

function finding(eventId: string, sequence: number): Extract<AutomataBusEvent, { type: 'finding' }> {
  return {
    schemaVersion: 1,
    eventId,
    companionId: COMPANION_ID,
    sequence,
    occurredAt: '2026-09-20T00:00:00.000Z',
    mustUnderstand: [],
    context: {
      automatonClass: 'subagent.bounded',
      runId: 'run-asked',
      taskId: 'task-1',
      sessionIds: [],
      artifactRefs: [],
    },
    type: 'finding',
    body: {
      claim: `The ${eventId} claim.`,
      provenance: 'computed',
      evidence: [{ kind: 'command', reference: 'test:run', summary: 'Checked by a test.' }],
      verification: { status: 'pending' },
    },
  };
}

describe('PostgresAdminAutomataBusReadAdapter (Postgres)', () => {
  it('reads only the events of a run for its page, with and without table statistics', async () => {
    if (!harness) throw new Error('Postgres harness unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'automata-bus-page-integration',
      allowExitOnIdle: true,
      max: 1, // A backend reports only its own reads.
    });
    try {
      await runPostgresMigrations(pool, [
        POSTGRES_VECTOR_EXTENSION_MIGRATION,
        ...AUTOMATA_BUS_POSTGRES_SCHEMA_STATEMENTS,
        'ALTER TABLE automata_bus_events SET (autovacuum_enabled = false)',
        'ALTER TABLE automata_bus_current_findings SET (autovacuum_enabled = false)',
      ]);
      const store = new PostgresAutomataBusStore(pool);
      const { body } = finding('replaced', 1);
      const correction: AutomataBusEvent = {
        ...finding('correction', 4),
        mustUnderstand: ['finding-relations-v1'],
        type: 'relation',
        body: { targetEventId: 'replaced', relation: 'corrects', reason: 'A later check.', replacement: body },
      };
      for (const [event, audience] of [
        [finding('replaced', 1), 'operator'],
        [finding('kept', 2), 'operator'],
        [finding('not-for-the-operator', 3), 'eligible-automata'],
        [correction, 'operator'],
      ] as const) {
        await store.append({
          companionId: COMPANION_ID, event, audiences: [audience], sensitivity: 'personal',
        });
      }
      // A thousand findings of other runs.
      await pool.query(`
        WITH other AS (
          INSERT INTO automata_bus_events
          SELECT copy.*
          FROM automata_bus_events kept, generate_series(1, 1000) n,
            jsonb_populate_record(kept, jsonb_build_object(
              'event_id', 'other-' || n, 'sequence', 4 + n, 'run_id', 'run-' || n,
              'event_json', jsonb_set(kept.event_json, '{context,runId}', to_jsonb('run-' || n))
                || jsonb_build_object('eventId', 'other-' || n, 'sequence', 4 + n)
            )) copy
          WHERE kept.event_id = 'kept'
          RETURNING companion_id, event_id, sequence, audiences, sensitivity, event_json
        )
        INSERT INTO automata_bus_current_findings
          (companion_id, event_id, sequence, audiences, sensitivity, event_json)
        SELECT * FROM other
      `);
      const adapter = new PostgresAdminAutomataBusReadAdapter({
        pool,
        vector: {
          readState: async () => ({
            indexState: 'ready',
            reindexState: 'current',
            modelIdentity: null,
            indexingLag: { pendingCount: 0 },
          }),
        },
        companionId: COMPANION_ID,
        maxPageLimit: 20,
      });
      const rowsRead = async (): Promise<{ ledger: number; findings: number }> => {
        await pool.query('SELECT pg_stat_force_next_flush()');
        const { rows } = await pool.query<{ ledger: number; findings: number }>(`
          SELECT SUM(read) FILTER (WHERE relname = 'automata_bus_events')::integer AS ledger,
                 SUM(read) FILTER (WHERE relname = 'automata_bus_current_findings')::integer AS findings
          FROM (SELECT relname, idx_tup_fetch + seq_tup_read AS read FROM pg_stat_user_tables) tables
        `);
        return rows[0]!;
      };

      for (const analysed of [false, true]) {
        if (analysed) await pool.query('ANALYZE automata_bus_events, automata_bus_current_findings');
        const before = await rowsRead();
        const page = await adapter.readPage({
          companionId: COMPANION_ID, offset: 0, limit: 10, runId: 'run-asked',
        });
        const after = await rowsRead();

        expect(page).toMatchObject({
          events: [correction, finding('kept', 2), finding('replaced', 1)],
          currentFindings: [{ eventId: 'correction', body }, { eventId: 'kept' }],
          dispositions: [{ targetEventId: 'replaced', relation: 'corrects', byEventId: 'correction' }],
          hasMore: false,
        });
        // The time of the newest event is asked of the whole ledger. Nothing else
        // reads more than a few rows for each of the run's four events.
        expect(after.ledger - before.ledger).toBeLessThan(1_004 + 20);
        expect(after.findings - before.findings).toBeLessThan(20);
      }
    } finally {
      await pool.end();
    }
  });
});
