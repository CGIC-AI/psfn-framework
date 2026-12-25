import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { loadAutomataPolicySeedDefaults } from '../../../system/config/automata-policy-config.js';
import {
  createAutomataBusTestDatabase,
  startAutomataBusPostgresProcess,
  TEST_AUTOMATA_EMBEDDING_IDENTITY,
  type AutomataBusPostgresProcess,
} from '../../../operator/garden/services/automata-bus-postgres-process.test-support.js';
import {
  PGVECTOR_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import type { AutomataOwnerPolicy } from '../registry-contract.js';
import { runGovernedAutomataClass } from './class-lifecycle.js';

const INTEGRATION_TIMEOUT_MS = 120_000;
const COMPANION_ID = '11111111-1111-4111-8111-111111111111';
const LAG_DRAIN = { batchLimit: 10, retryBaseMs: 60_000, retryMaxMs: 240_000, maxAttempts: 4 };

let harness: PostgresTestHarness;

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: PGVECTOR_POSTGRES_TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  await harness.stop();
}, INTEGRATION_TIMEOUT_MS);

function policy(lagDrain: Partial<typeof LAG_DRAIN> = {}): AutomataOwnerPolicy {
  const seed = loadAutomataPolicySeedDefaults();
  return { ...seed, bus: { ...seed.bus, lagDrain: { ...LAG_DRAIN, ...lagDrain } } };
}

const VECTOR = () => new Float32Array(TEST_AUTOMATA_EMBEDDING_IDENTITY.dimensions).fill(1);

async function withProcess(
  operation: (context: {
    process: AutomataBusPostgresProcess;
    databaseUrl: string;
    embed: ReturnType<typeof vi.fn<(text: string) => Promise<Float32Array>>>;
    emit: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
  lagDrain: Partial<typeof LAG_DRAIN> = {},
): Promise<void> {
  const databaseUrl = await createAutomataBusTestDatabase(harness);
  const embed = vi.fn<(text: string) => Promise<Float32Array>>(async () => VECTOR());
  const emit = vi.fn().mockResolvedValue(undefined);
  const process = await startAutomataBusPostgresProcess({
    databaseUrl,
    companionId: COMPANION_ID,
    policy: policy(lagDrain),
    embed,
    healthPublisher: { emit },
  });
  try {
    await operation({ process, databaseUrl, embed, emit });
  } finally {
    await process.close();
  }
}

/** Append one finding the way production does: a governed run's terminal handoff. */
async function appendFinding(process: AutomataBusPostgresProcess, name: string): Promise<void> {
  await runGovernedAutomataClass({
    runtime: process.lifecycle,
    spec: {
      automatonClass: 'scheduler.free_time',
      runId: `run-${name}`,
      workerId: 'free-time',
      taskId: 'free-time-task',
      taskLabel: 'Free time',
      taskSummary: 'One bounded free-time run.',
      sessionIds: ['session-free-time'],
    },
    briefingQuery: 'free time',
    work: async () => ({
      value: null,
      outcome: 'completed',
      resultKind: 'final',
      summary: `Finding ${name}.`,
    }),
  });
}

async function appendLagging(
  process: AutomataBusPostgresProcess,
  embed: ReturnType<typeof vi.fn<(text: string) => Promise<Float32Array>>>,
  name: string,
): Promise<void> {
  embed.mockRejectedValueOnce(new Error('embedding provider unavailable'));
  await appendFinding(process, name);
}

interface LagRow {
  run_id: string;
  stage: string;
  attempts: number;
  last_failed_at: Date;
}

async function lagRows(process: AutomataBusPostgresProcess): Promise<LagRow[]> {
  const rows = await process.pool.query<LagRow>(`
    SELECT finding.event_json #>> '{context,runId}' AS run_id, lag.stage, lag.attempts, lag.last_failed_at
    FROM automata_bus_vector_lag lag
    JOIN automata_bus_current_findings finding USING (companion_id, event_id)
    ORDER BY lag.first_failed_at
  `);
  return rows.rows;
}

async function ageLag(process: AutomataBusPostgresProcess, ageMs: number, attempts?: number): Promise<void> {
  await process.pool.query(`
    UPDATE automata_bus_vector_lag
    SET last_failed_at = clock_timestamp() - make_interval(secs => $1::float8 / 1000),
        attempts = COALESCE($2::int, attempts)
  `, [ageMs, attempts ?? null]);
}

async function busHealth(process: AutomataBusPostgresProcess) {
  return (await process.snapshot()).bus.health;
}

const live = () => new AbortController().signal;

describe('AutomataBusLagDrain (Postgres)', () => {
  it('clears transient embedding and vector-write failures in one due pass', async () => {
    await withProcess(async ({ process, embed, emit }) => {
      await appendLagging(process, embed, 'embedding-outage');
      await process.pool.query(`
        CREATE FUNCTION refuse_vector_write() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'vector storage unavailable'; END $$
      `);
      await process.pool.query(`
        CREATE TRIGGER refuse_vector_write BEFORE INSERT ON automata_bus_finding_vectors
        FOR EACH ROW EXECUTE FUNCTION refuse_vector_write()
      `);
      await appendFinding(process, 'storage-outage');
      await process.pool.query('DROP TRIGGER refuse_vector_write ON automata_bus_finding_vectors');

      expect(await lagRows(process)).toMatchObject([
        { run_id: 'run-embedding-outage', stage: 'embedding', attempts: 1 },
        { run_id: 'run-storage-outage', stage: 'vector', attempts: 1 },
      ]);
      expect(await busHealth(process)).toMatchObject({ freshness: 'stale', pendingIndexCount: 2 });

      // Not due yet: the live failure was a moment ago.
      embed.mockClear();
      await process.lagDrain.drain(live());
      expect(embed).not.toHaveBeenCalled();

      await ageLag(process, LAG_DRAIN.retryBaseMs);
      await process.lagDrain.drain(live());
      expect(await busHealth(process)).toMatchObject({
        condition: 'healthy',
        freshness: 'fresh',
        indexState: 'ready',
        reindexState: 'current',
        pendingIndexCount: 0,
        degradationReasons: [],
      });
      expect(emit).not.toHaveBeenCalled();
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('doubles the wait per failed attempt up to the cap', async () => {
    await withProcess(async ({ process, embed }) => {
      await appendLagging(process, embed, 'backoff');
      embed.mockRejectedValue(new Error('embedding provider unavailable'));
      const attempts = async () => (await lagRows(process))[0]?.attempts;

      await ageLag(process, LAG_DRAIN.retryBaseMs);
      await process.lagDrain.drain(live());
      expect(await attempts()).toBe(2);

      await ageLag(process, LAG_DRAIN.retryBaseMs * 2 - 10_000);
      await process.lagDrain.drain(live());
      expect(await attempts()).toBe(2);
      await ageLag(process, LAG_DRAIN.retryBaseMs * 2);
      await process.lagDrain.drain(live());
      expect(await attempts()).toBe(3);

      // Attempt 40 would wait for millennia without the cap.
      await ageLag(process, LAG_DRAIN.retryMaxMs - 10_000, 40);
      await process.lagDrain.drain(live());
      expect(await attempts()).toBe(40);
      await ageLag(process, LAG_DRAIN.retryMaxMs);
      await process.lagDrain.drain(live());
      expect(await attempts()).toBe(41);
    }, { maxAttempts: 100 });
  }, INTEGRATION_TIMEOUT_MS);

  it('stops at the attempt cap, says so once, and leaves the row to an operator reindex', async () => {
    await withProcess(async ({ process, embed, emit }) => {
      await appendLagging(process, embed, 'poison');
      await ageLag(process, LAG_DRAIN.retryMaxMs, LAG_DRAIN.maxAttempts - 1);
      embed.mockRejectedValueOnce(new Error('embedding provider unavailable'));
      await process.lagDrain.drain(live());
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith('runtime.health.event', {
        event: expect.objectContaining({
          code: 'automata_bus_index_retry_exhausted',
          evidence: { failureCount: 1 },
        }),
      });

      embed.mockClear();
      await ageLag(process, LAG_DRAIN.retryMaxMs * 10);
      await process.lagDrain.drain(live());
      await process.lagDrain.drain(live());
      expect(emit).toHaveBeenCalledTimes(1);
      expect(embed).not.toHaveBeenCalled();
      expect(await busHealth(process)).toMatchObject({ freshness: 'stale', pendingIndexCount: 1 });

      await process.reindex.reindex({ companionId: COMPANION_ID });
      expect(await busHealth(process)).toMatchObject({ freshness: 'fresh', pendingIndexCount: 0 });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('leaves every row alone when the live model is not the stored one', async () => {
    await withProcess(async ({ process, databaseUrl, embed }) => {
      await appendLagging(process, embed, 'old-model');
      const swapped = await startAutomataBusPostgresProcess({
        databaseUrl,
        companionId: COMPANION_ID,
        policy: policy(),
        embeddingIdentity: { ...TEST_AUTOMATA_EMBEDDING_IDENTITY, model: 'example-embedding-next' },
        embed,
      });
      try {
        await ageLag(swapped, LAG_DRAIN.retryMaxMs);
        const transient = await lagRows(swapped);
        embed.mockClear();
        await swapped.lagDrain.drain(live());
        expect(await lagRows(swapped)).toEqual(transient);

        // A live append under the new model records the mismatch itself.
        await appendFinding(swapped, 'new-model');
        await ageLag(swapped, LAG_DRAIN.retryMaxMs);
        const before = await lagRows(swapped);
        expect(before).toMatchObject([{ stage: 'embedding' }, { stage: 'model-identity' }]);
        await swapped.lagDrain.drain(live());
        await process.lagDrain.drain(live());
        expect(await lagRows(swapped)).toEqual(before);
        expect(embed).not.toHaveBeenCalled();

        // Even if the state caught up, a recorded mismatch is the reindex's to clear.
        await swapped.pool.query(`
          UPDATE automata_bus_vector_state
          SET model = 'example-embedding-next', reindex_state = 'current'
        `);
        await swapped.lagDrain.drain(live());
        expect(await lagRows(swapped)).toEqual(before);
        expect(embed).not.toHaveBeenCalled();
      } finally {
        await swapped.close();
      }
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('stands aside while a reindex runs and resumes when it is over', async () => {
    await withProcess(async ({ process, embed }) => {
      await appendLagging(process, embed, 'during-reindex');
      await ageLag(process, LAG_DRAIN.retryBaseMs);
      const before = await lagRows(process);
      const scope = {
        companionId: COMPANION_ID,
        modelIdentity: process.runtime.describeComposition().embeddingIdentity,
      };
      const lease = await process.runtime.vector.beginReindex(scope);
      embed.mockClear();
      await process.lagDrain.drain(live());
      expect(embed).not.toHaveBeenCalled();
      expect(await lagRows(process)).toEqual(before);

      await process.runtime.vector.failReindex({ ...scope, ...lease });
      await process.reindex.reindex({ companionId: COMPANION_ID });
      expect(await busHealth(process)).toMatchObject({ freshness: 'fresh', pendingIndexCount: 0 });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('shares the work between concurrent drains', async () => {
    await withProcess(async ({ process, databaseUrl, embed }) => {
      for (const name of ['a', 'b', 'c', 'd']) await appendLagging(process, embed, name);
      await ageLag(process, LAG_DRAIN.retryBaseMs);
      const peer = await startAutomataBusPostgresProcess({
        databaseUrl,
        companionId: COMPANION_ID,
        policy: policy(),
        embed,
      });
      try {
        const claims: string[] = [];
        embed.mockImplementation(async (text) => {
          claims.push(text);
          await new Promise(resolve => { setTimeout(resolve, 20); });
          return VECTOR();
        });
        await Promise.all([process.lagDrain.drain(live()), peer.lagDrain.drain(live())]);
        expect(claims).toHaveLength(4);
        expect(new Set(claims).size).toBe(4);
        expect(await busHealth(process)).toMatchObject({ freshness: 'fresh', pendingIndexCount: 0 });
      } finally {
        await peer.close();
      }
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('takes the oldest rows first, stops at the batch limit, and stops between rows on abort', async () => {
    await withProcess(async ({ process, embed }) => {
      for (const name of ['first', 'second', 'third', 'fourth']) await appendLagging(process, embed, name);
      await ageLag(process, LAG_DRAIN.retryBaseMs);
      await process.lagDrain.drain(live());
      expect((await lagRows(process)).map(row => row.run_id)).toEqual(['run-third', 'run-fourth']);

      const controller = new AbortController();
      embed.mockImplementationOnce(async () => {
        // The claim holds no connection while the provider works.
        expect(process.pool.idleCount).toBe(process.pool.totalCount);
        controller.abort();
        return VECTOR();
      });
      await process.lagDrain.drain(controller.signal);
      expect((await lagRows(process)).map(row => row.run_id)).toEqual(['run-fourth']);
    }, { batchLimit: 2 });
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps a retry that finishes under a reindex started meanwhile', async () => {
    await withProcess(async ({ process, embed }) => {
      await appendLagging(process, embed, 'overlap');
      await ageLag(process, LAG_DRAIN.retryBaseMs);
      const scope = {
        companionId: COMPANION_ID,
        modelIdentity: process.runtime.describeComposition().embeddingIdentity,
      };
      let lease: Awaited<ReturnType<typeof process.runtime.vector.beginReindex>> | undefined;
      embed.mockImplementationOnce(async () => {
        lease = await process.runtime.vector.beginReindex(scope);
        return VECTOR();
      });
      await process.lagDrain.drain(live());
      expect(await busHealth(process)).toMatchObject({ reindexState: 'running', pendingIndexCount: 0 });

      // The reindex indexed nothing itself; the newer vector must survive it.
      await process.runtime.vector.completeReindex({ ...scope, ...lease!, eventIds: [] });
      const vectors = await process.pool.query('SELECT event_id FROM automata_bus_finding_vectors');
      expect(vectors.rows).toHaveLength(1);
      expect(await busHealth(process)).toMatchObject({ freshness: 'fresh', pendingIndexCount: 0 });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('restores a ready index when superseding removed the only lagging finding', async () => {
    await withProcess(async ({ process, embed }) => {
      await appendLagging(process, embed, 'only');
      await process.pool.query('DELETE FROM automata_bus_current_findings');
      expect(await busHealth(process)).toMatchObject({ freshness: 'stale', pendingIndexCount: 0 });
      await process.lagDrain.drain(live());
      expect(await busHealth(process)).toMatchObject({ freshness: 'fresh', indexState: 'ready' });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('counts a retry that throws, so unreadable events reach the cap and free the queue', async () => {
    await withProcess(async ({ process, embed, emit }) => {
      for (const name of ['unreadable-a', 'unreadable-b', 'readable']) await appendLagging(process, embed, name);
      await process.pool.query(`
        UPDATE automata_bus_current_findings
        SET event_json = jsonb_set(event_json, '{mustUnderstand}', '["example-future-feature"]')
        WHERE event_json #>> '{context,runId}' LIKE 'run-unreadable-%'
      `);
      embed.mockClear();
      for (let attempts = 2; attempts <= LAG_DRAIN.maxAttempts; attempts += 1) {
        expect(emit).not.toHaveBeenCalled();
        await ageLag(process, LAG_DRAIN.retryMaxMs);
        await process.lagDrain.drain(live());
        expect(await lagRows(process)).toMatchObject([
          { run_id: 'run-unreadable-a', attempts },
          { run_id: 'run-unreadable-b', attempts },
          { run_id: 'run-readable', attempts: 1 },
        ]);
      }
      expect(embed).not.toHaveBeenCalled();

      for (let pass = 0; pass < 2; pass += 1) {
        await ageLag(process, LAG_DRAIN.retryMaxMs);
        await process.lagDrain.drain(live());
      }
      expect((await lagRows(process)).map(row => row.attempts)).toEqual([
        LAG_DRAIN.maxAttempts,
        LAG_DRAIN.maxAttempts,
      ]);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith('runtime.health.event', {
        event: expect.objectContaining({
          code: 'automata_bus_index_retry_exhausted',
          evidence: { failureCount: 2 },
        }),
      });
    }, { batchLimit: 2 });
  }, INTEGRATION_TIMEOUT_MS);

  it('caps a retry whose index bookkeeping keeps failing and keeps reporting it', async () => {
    await withProcess(async ({ process, embed, emit }) => {
      await appendLagging(process, embed, 'unrecorded');
      await process.pool.query(`
        CREATE FUNCTION refuse_lag_clear() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'lag storage unavailable'; END $$
      `);
      await process.pool.query(`
        CREATE TRIGGER refuse_lag_clear BEFORE DELETE ON automata_bus_vector_lag
        FOR EACH ROW EXECUTE FUNCTION refuse_lag_clear()
      `);
      for (let pass = 0; pass <= LAG_DRAIN.maxAttempts; pass += 1) {
        await ageLag(process, LAG_DRAIN.retryMaxMs);
        await process.lagDrain.drain(live());
      }
      expect(await lagRows(process)).toMatchObject([{ attempts: LAG_DRAIN.maxAttempts }]);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(await busHealth(process)).toMatchObject({ freshness: 'stale', pendingIndexCount: 1 });

      await process.pool.query('DROP TRIGGER refuse_lag_clear ON automata_bus_vector_lag');
      await process.reindex.reindex({ companionId: COMPANION_ID });
      expect(await busHealth(process)).toMatchObject({ freshness: 'fresh', pendingIndexCount: 0 });
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('carries on past a finding superseded while it was being embedded', async () => {
    await withProcess(async ({ process, embed }) => {
      await appendLagging(process, embed, 'superseded');
      await appendLagging(process, embed, 'survivor');
      await ageLag(process, LAG_DRAIN.retryBaseMs);
      embed.mockImplementationOnce(async () => {
        await process.pool.query(`
          DELETE FROM automata_bus_current_findings
          WHERE event_json #>> '{context,runId}' = 'run-superseded'
        `);
        return VECTOR();
      });
      await process.lagDrain.drain(live());
      expect(await busHealth(process)).toMatchObject({ freshness: 'fresh', pendingIndexCount: 0 });
    });
  }, INTEGRATION_TIMEOUT_MS);
});
