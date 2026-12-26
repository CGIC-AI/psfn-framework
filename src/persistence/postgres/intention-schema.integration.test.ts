import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresIntentionPorts } from '../../core/intention/postgres-adapters.js';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../test-support/recorded-statements.js';
import {
  createPostgresPool,
  ensurePostgresSchemaExists,
  PostgresPoolOwner,
  runWithPostgresPoolOwner,
} from '../postgres.js';
import { PostgresEmoSimProactivityStateStore } from './emosim-proactivity-state-store.js';
import { PostgresIcpFeltImpulseFunnelStore } from './icp-felt-impulse-funnel-store.js';
import { PostgresIcpInitiationCandidateStore } from './icp-initiation-candidate-store.js';
import { POSTGRES_INTENTION_MIGRATIONS } from './migrations.js';
import { PostgresSocialImpulseOutreachStore } from './social-impulse-outreach-store.js';

const SCHEMA = 'companion_a';

/** Every store whose tables the intention chain creates. */
const OPEN_STORE: Record<string, (databaseUrl: string) => Promise<unknown>> = {
  intentions: url => createPostgresIntentionPorts(url, { schema: SCHEMA }),
  'initiation candidates': url => PostgresIcpInitiationCandidateStore.connect(url, { schema: SCHEMA }),
  'felt impulses': url => PostgresIcpFeltImpulseFunnelStore.connect(url, { schema: SCHEMA }),
  'social impulses': url => PostgresSocialImpulseOutreachStore.connect(url, { schema: SCHEMA }),
  'emosim proactivity': url => PostgresEmoSimProactivityStateStore.connect(url, { schema: SCHEMA }),
};

describe('the intention chain at a start', () => {
  let harness: PostgresTestHarness;
  beforeAll(async () => {
    harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
  });
  afterAll(async () => { await harness.stop(); });

  async function chainStatementsSent(
    open: ReadonlyArray<(databaseUrl: string) => Promise<unknown>>,
  ): Promise<number> {
    const { databaseUrl } = await harness.createDatabase();
    const chain = new Set<string>(POSTGRES_INTENTION_MIGRATIONS);
    const owner = new PostgresPoolOwner('test');
    try {
      return await runWithPostgresPoolOwner(owner, async () => {
        const pool = createPostgresPool(databaseUrl, { schema: SCHEMA });
        const statements = recordStatements(pool);
        await ensurePostgresSchemaExists(pool, SCHEMA);
        for (const openStore of open) await openStore(databaseUrl);
        return statements.filter(statement => chain.has(statement)).length;
      });
    } finally {
      await owner.close();
    }
  }

  it('runs once for all stores that share a pool', async () => {
    await expect(chainStatementsSent(Object.values(OPEN_STORE)))
      .resolves.toBe(POSTGRES_INTENTION_MIGRATIONS.length);
  });

  it.each(Object.entries(OPEN_STORE))('runs for the store of the %s when it is opened alone', async (_name, openStore) => {
    await expect(chainStatementsSent([openStore]))
      .resolves.toBe(POSTGRES_INTENTION_MIGRATIONS.length);
  });
});
