import type { Pool } from 'pg';

import type { AutomataClassLifecycleRuntime } from '../../../faculties/automata/bus/class-lifecycle.js';
import type { AutomataBusEvent } from '../../../faculties/automata/bus/contract.js';
import {
  createAutomataBusProductionRuntime,
  type AutomataBusProductionRuntime,
} from '../../../faculties/automata/bus/production-runtime.js';
import {
  automataBusWorkerBoundsFromOwnerPolicy,
  CanonicalAutomataBusWriter,
  createAutomataTerminalLifecycleAdapter,
  createProductionAutomataBusWorkerAccess,
} from '../../../faculties/automata/bus/production-worker-adapter.js';
import { createProductionAutomataBusReindexService } from '../../../faculties/automata/bus/production-reindex.js';
import type { AutomataBusEmbeddingIdentity } from '../../../faculties/automata/bus/query-ports.js';
import type { AutomataBusReindexService } from '../../../faculties/automata/bus/reindex-service.js';
import { PostgresAutomataBusRuntimeStore } from '../../../faculties/automata/bus/runtime-store.js';
import { AutomataBusLagDrain } from '../../../faculties/automata/bus/vector-lag-drain.js';
import type { AutomataOwnerPolicy } from '../../../faculties/automata/registry-contract.js';
import {
  AutomataRunRegistry,
  type AutomataRunRedeliveryOracle,
} from '../../../faculties/automata/run-registry.js';
import { PostgresAdminAutomataBusReadAdapter } from './automata-bus-read-adapter.js';
import {
  AdminAutomataDataService,
  type AdminAutomataSnapshot,
} from './automata-service.js';
import { createPostgresPool, runPostgresMigrations } from '../../../persistence/postgres.js';
import { PostgresAutomataRunStore } from '../../../persistence/postgres/automata-run-store.js';
import { POSTGRES_AUTOMATA_MIGRATIONS } from '../../../persistence/postgres/migrations.js';
import { POSTGRES_VECTOR_EXTENSION_MIGRATION } from '../../../persistence/postgres/vector-extension-migration.js';
import {
  resolveHealthEventOwner,
  type HealthEventPublisher,
} from '../../../shared/contracts/health-event.js';
import { loadAutomataPolicySeedDefaults } from '../../../system/config/automata-policy-config.js';
import { SENSITIVITY_LEVELS } from '../../../system/trust/types.js';
import { NO_AUTOMATA_REDELIVERY } from '../../../test-support/automata-run-redelivery.js';
import type { PostgresTestHarness } from '../../../test-support/postgres-test-harness.js';

export const TEST_AUTOMATA_EMBEDDING_IDENTITY: AutomataBusEmbeddingIdentity = {
  provider: 'example-provider',
  model: 'example-embedding',
  dimensions: 8,
};

/** Every companion-scoped Automata runtime object, wired as a composition root wires it. */
export interface AutomataBusPostgresProcess {
  policy: AutomataOwnerPolicy;
  registry: AutomataRunRegistry;
  pool: Pool;
  runtime: AutomataBusProductionRuntime;
  lifecycle: AutomataClassLifecycleRuntime;
  lagDrain: AutomataBusLagDrain;
  reindex: AutomataBusReindexService;
  snapshot(): Promise<AdminAutomataSnapshot>;
  history(): Promise<AutomataBusEvent[]>;
  close(): Promise<void>;
}

/** A fresh database with the vector extension and the Automata schema. */
export async function createAutomataBusTestDatabase(harness: PostgresTestHarness): Promise<string> {
  const { databaseUrl } = await harness.createDatabase();
  const owner = createPostgresPool(databaseUrl, {
    applicationName: 'automata-bus-test-migrations',
    allowExitOnIdle: true,
    max: 1,
  });
  try {
    await runPostgresMigrations(owner, [
      POSTGRES_VECTOR_EXTENSION_MIGRATION,
      ...POSTGRES_AUTOMATA_MIGRATIONS,
    ]);
  } finally {
    await owner.end();
  }
  return databaseUrl;
}

/** Start one process over a durable database: a second call is a restart. */
export async function startAutomataBusPostgresProcess(input: {
  databaseUrl: string;
  companionId: string;
  policy?: AutomataOwnerPolicy;
  redelivery?: AutomataRunRedeliveryOracle;
  embeddingIdentity?: AutomataBusEmbeddingIdentity;
  embed?: (text: string) => Promise<Float32Array>;
  healthPublisher?: HealthEventPublisher;
}): Promise<AutomataBusPostgresProcess> {
  const { databaseUrl, companionId } = input;
  const policy = input.policy ?? loadAutomataPolicySeedDefaults();
  const embeddingIdentity = input.embeddingIdentity ?? TEST_AUTOMATA_EMBEDDING_IDENTITY;
  const embed = input.embed
    ?? (async () => new Float32Array(embeddingIdentity.dimensions).fill(1));
  const runStore = await PostgresAutomataRunStore.connect(databaseUrl, companionId);
  const registry = await AutomataRunRegistry.hydrate({
    redelivery: input.redelivery ?? NO_AUTOMATA_REDELIVERY,
    companionId,
    policy,
    store: runStore,
  });
  const pool = createPostgresPool(databaseUrl, {
    applicationName: 'automata-bus-test-process',
    allowExitOnIdle: true,
    max: 4,
  });
  const store = new PostgresAutomataBusRuntimeStore(pool, companionId, registry);
  const runtime = createAutomataBusProductionRuntime({
    pool,
    store,
    companionId,
    embeddingProvider: {
      dims: embeddingIdentity.dimensions,
      embed,
      embedBatch: async texts => await Promise.all(texts.map(embed)),
    },
    embeddingIdentity,
    policy: policy.bus.query,
    reindexLeaseDurationMs: policy.bus.reindex.leaseDurationMs,
  });
  const writer = new CanonicalAutomataBusWriter({ companionId, store, runtime });
  const reads = new PostgresAdminAutomataBusReadAdapter({
    pool,
    vector: runtime.vector,
    companionId,
    maxPageLimit: policy.operatorMutationLimit,
  });
  const garden = new AdminAutomataDataService({
    registry,
    companionId,
    readPolicy: { defaultPageLimit: policy.recentRunLimit, maxPageLimit: policy.operatorMutationLimit },
    coveragePolicy: policy.bus.health,
    bus: reads,
  });
  return {
    policy,
    registry,
    pool,
    runtime,
    lifecycle: {
      registry,
      workerAccess: createProductionAutomataBusWorkerAccess({
        companionId,
        registry,
        store,
        runtime,
        writer,
        bounds: automataBusWorkerBoundsFromOwnerPolicy({
          query: policy.bus.query,
          recentRunLimit: policy.recentRunLimit,
        }),
      }),
      terminal: createAutomataTerminalLifecycleAdapter({ companionId, registry, store, writer }),
    },
    lagDrain: new AutomataBusLagDrain({
      pool,
      runtime,
      companionId,
      policy: policy.bus.lagDrain,
      health: {
        publisher: input.healthPublisher ?? { emit: async () => undefined },
        source: { owner: resolveHealthEventOwner(companionId), process: 'agent' },
      },
    }),
    reindex: createProductionAutomataBusReindexService({
      pool,
      runtime,
      companionId,
      maxFindings: policy.operatorMutationLimit,
    }),
    snapshot: async () => await garden.getSnapshot(),
    history: async () => await store.readHistory({
      companionId,
      audience: 'operator',
      maxSensitivity: SENSITIVITY_LEVELS.at(-1)!,
    }),
    close: async () => {
      await store.close();
      await registry.close();
    },
  };
}
