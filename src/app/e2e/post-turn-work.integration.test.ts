import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { GatewayApiRuntime } from '../../channels/api/gateway-runtime.js';
import { principalFromApiKeyToken } from '../../channels/backplane/http/auth.js';
import { createPostgresPool } from '../../persistence/postgres.js';
import {
  PGVECTOR_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { createIcpCertificationFixture } from './icp-certification/fixture.js';
import { startIdlePurityRuntimeHarness } from './idle-purity-certification/runtime-harness.js';

/**
 * What an ordinary turn leaves behind in the production agent process
 * (`src/app/agent/main.ts`), against a real gateway server and Postgres.
 *
 * psfn-framework-qph02: the turn that queues the work also requests the claim
 * pass that runs it. While that pass ran inside the turn's async scopes, every
 * job was refused its session reads and lost an attempt to each following
 * turn, so a steady conversation lost its memory extraction for good.
 */

const TIMEOUT_MS = 120_000;
const FINISHED_AT_ONCE = ['auto_compaction', 'intention_post_turn_hooks', 'memory_extraction']
  .map(kind => ({ kind, state: 'succeeded', attempt_count: 0 }));

let postgres: PostgresTestHarness | null = null;

beforeAll(async () => {
  postgres = await startPostgresTestHarness({ image: PGVECTOR_POSTGRES_TEST_IMAGE });
}, TIMEOUT_MS);

afterAll(async () => {
  await postgres?.stop();
}, TIMEOUT_MS);

it('finishes the background work of each turn at once and books it to that turn (qph02)', async () => {
  if (!postgres) throw new Error('Postgres test harness is unavailable');
  const { databaseUrl } = await postgres.createDatabase();
  const fixture = createIcpCertificationFixture({ databaseUrl, topology: 'single_companion' });
  const runtime = await startIdlePurityRuntimeHarness({ databaseUrl, fixture });
  const [companion] = fixture.companions;
  const pool = createPostgresPool(databaseUrl, {
    max: 1,
    schema: companion.postgresSchema,
    role: companion.postgresRole,
  });
  try {
    const api = new GatewayApiRuntime(runtime.gateway, {});
    const expected: typeof FINISHED_AT_ONCE = [];
    for (const text of ['Good morning.', 'The beans are up.']) {
      const result = await api.handleChatCompletion({
        request: { model: 'companion', messages: [{ role: 'user', content: text }] },
        principal: principalFromApiKeyToken('post-turn-work-operator-key-4b7e19c2'),
        headers: {},
      });
      expect(result.ok).toBe(true);
      expected.push(...FINISHED_AT_ONCE);
      // The scheduler's own claim pass comes once a minute.
      await vi.waitFor(async () => {
        const { rows } = await pool.query(`
          SELECT kind, state, attempt_count FROM agent_background_work_jobs ORDER BY created_at_ms, kind
        `);
        expect(rows).toEqual(expected);
      }, { timeout: 10_000, interval: 100 });
    }
    // The second turn is the first with enough conversation to extract from.
    // Its usage row is written beside the model's answer.
    await vi.waitFor(async () => {
      const { rows: extractionCharges } = await pool.query(`
        SELECT job.state, usage.charge_lane
        FROM model_usage_events usage
        JOIN agent_background_work_jobs job
          ON job.kind = 'memory_extraction' AND job.source_turn_id = usage.turn_id
        WHERE usage.purpose = 'extraction'
      `);
      expect(extractionCharges).toEqual([{ state: 'succeeded', charge_lane: 'maintenance' }]);
    }, { timeout: 10_000, interval: 100 });
  } finally {
    await pool.end();
    await runtime.stop();
    fixture.cleanup();
  }
}, TIMEOUT_MS);
