import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

it('answers the next message while a job of the last answer is still running', async () => {
  if (!postgres) throw new Error('Postgres test harness is unavailable');
  const { databaseUrl } = await postgres.createDatabase();
  const fixture = createIcpCertificationFixture({ databaseUrl, topology: 'single_companion' });
  // A hosted provider serves a turn and a job side by side. On a single slot
  // the turn would take the job's place at the model, and the job would wait.
  const providersPath = join(fixture.systemDataDir, 'providers.json');
  const registry = JSON.parse(readFileSync(providersPath, 'utf8')) as { providers: object[] };
  registry.providers = registry.providers.map(provider => ({ ...provider, capacity: 2 }));
  writeFileSync(providersPath, JSON.stringify(registry));
  const extraction = Promise.withResolvers<void>();
  let extractionsStarted = 0;
  const replies: string[] = [];
  const statuses: string[] = [];
  const runtime = await startIdlePurityRuntimeHarness({
    databaseUrl,
    fixture,
    beforeExtraction: async () => {
      extractionsStarted += 1;
      await extraction.promise;
    },
    discordAdapter: {
      id: 'recording-discord',
      outbound: {
        textChunkLimit: Number.MAX_SAFE_INTEGER,
        sendText: async (_context, text) => { replies.push(text); },
      },
      availability: {
        setAvailability: async (state) => {
          statuses.push(state);
          return 'applied';
        },
      },
    },
  });
  const [companion] = fixture.companions;
  const pool = createPostgresPool(databaseUrl, {
    max: 1,
    schema: companion.postgresSchema,
    role: companion.postgresRole,
  });
  const say = async (id: string, content: string): Promise<void> => {
    const answered = replies.length + 1;
    runtime.gateway.notifyChannelMessage('discord', 'discord.message', {
      message: {
        id,
        channelId: 'discord:garden-bench',
        channelType: 'discord',
        authorId: 'gardener-1',
        authorName: 'Gardener',
        content,
        timestamp: new Date().toISOString(),
        isDirectMessage: true,
        routing: { source: 'discord', responseMode: 'respond' },
      },
    });
    await vi.waitFor(() => expect(replies).toHaveLength(answered), { timeout: 10_000, interval: 50 });
  };
  const readJobs = async () => (await pool.query(`
    SELECT kind, state, attempt_count FROM agent_background_work_jobs ORDER BY created_at_ms, kind
  `)).rows;
  /** Every change of her availability and every queued message leaves a trace here. */
  const readDoor = async () => (await pool.query(`
    SELECT state, revision,
      (SELECT is_called FROM companion_protected_message_queue_sequence_seq) AS ever_queued
    FROM companion_availability_state
  `)).rows;
  try {
    const openDoor = await readDoor();
    expect(openDoor).toMatchObject([{ state: 'available', ever_queued: false }]);
    await say('bench-1', 'Good morning.');
    await say('bench-2', 'The beans are up.');
    await vi.waitFor(() => expect(extractionsStarted).toBe(1), { timeout: 10_000, interval: 50 });

    await say('bench-3', 'Shall we water them?');

    expect(await readJobs()).toContainEqual({ kind: 'memory_extraction', state: 'running', attempt_count: 0 });
    extraction.resolve();
    await vi.waitFor(async () => {
      // Each turn asks for a compaction and the newest request replaces a waiting one.
      const jobs = (await readJobs()).filter(job => job.kind !== 'auto_compaction');
      expect(jobs).toEqual([1, 2, 3].flatMap(() => (
        FINISHED_AT_ONCE.filter(job => job.kind !== 'auto_compaction')
      )));
    }, { timeout: 10_000, interval: 100 });
    // No job closed the door, not even for a moment.
    expect(await readDoor()).toEqual(openDoor);
    expect(statuses).toEqual(['available']);
  } finally {
    extraction.resolve();
    await pool.end();
    await runtime.stop();
    fixture.cleanup();
  }
}, TIMEOUT_MS);
