import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { ensureIntentionSchema } from '../../persistence/postgres/intention-schema.js';
import { createBehavioralPatternStorePort } from './behavioral-pattern-store-port.js';
import { createConcernStorePort } from './concern-store-port.js';
import { createPendingFollowUpStorePort } from './pending-follow-up-store-port.js';
import { PostgresPendingFollowUpStore } from './postgres-adapters/appraisal-trace-adapter.js';
import { PostgresActiveConcernStore } from './postgres-adapters/concerns-adapter.js';
import { createIntentionPostgresPool } from './postgres-adapters/connection.js';
import { PostgresBehavioralPatternTracker } from './postgres-adapters/intention-record-adapter.js';
import { PostgresWeightedThoughtStore } from './postgres-adapters/weighted-thoughts-adapter.js';
import { createWeightedThoughtStorePort } from './weighted-thought-store-port.js';
import { PostgresSocialDesireStore } from './postgres-adapters/social-desire-adapter.js';
import { createSocialDesireStorePort } from './social-desire-store-port.js';
import type { PostgresIntentionPortOptions, PostgresIntentionPorts } from './postgres-adapters/types.js';

export type { PostgresIntentionPortOptions, PostgresIntentionPorts } from './postgres-adapters/types.js';

function createPostgresIntentionRuntimeState(
  pool: Pool,
  options: PostgresIntentionPortOptions = {},
): {
  concernBackend: PostgresActiveConcernStore;
  pendingFollowUpBackend: PostgresPendingFollowUpStore;
  behavioralBackend: PostgresBehavioralPatternTracker;
  weightedThoughtBackend: PostgresWeightedThoughtStore;
  socialDesireBackend: PostgresSocialDesireStore;
  ports: PostgresIntentionPorts;
} {
  const now = options.now ?? (() => new Date());
  const idFactory = options.idFactory ?? randomUUID;
  const concernBackend = new PostgresActiveConcernStore(pool, now, idFactory);
  const pendingFollowUpBackend = new PostgresPendingFollowUpStore(pool, now, idFactory);
  const behavioralBackend = new PostgresBehavioralPatternTracker(pool, now, idFactory, {
    promotionHook: options.promotionHook ?? null,
    minimumSamplesForPromotion: options.minimumSamplesForPromotion,
    minimumAverageOutcomeForPromotion: options.minimumAverageOutcomeForPromotion,
  });
  const weightedThoughtBackend = new PostgresWeightedThoughtStore(pool);
  const socialDesireBackend = new PostgresSocialDesireStore(pool);
  const concernStore = createConcernStorePort(concernBackend);
  const pendingFollowUpStore = createPendingFollowUpStorePort(pendingFollowUpBackend);
  const behavioralPatternTracker = createBehavioralPatternStorePort(behavioralBackend);
  const weightedThoughtStore = createWeightedThoughtStorePort(weightedThoughtBackend);
  const socialDesireStore = createSocialDesireStorePort(socialDesireBackend);

  return {
    concernBackend,
    pendingFollowUpBackend,
    behavioralBackend,
    weightedThoughtBackend,
    socialDesireBackend,
    ports: {
      concernProvider: {
        getActiveConcerns: (contactId?: string) => concernBackend.snapshotActiveConcerns(contactId),
      },
      pendingFollowUpProvider: {
        getPendingFollowUps: (contactId?: string) => pendingFollowUpBackend.snapshotPendingFollowUps(contactId),
        quarantinePendingFollowUp: async input => await pendingFollowUpBackend.quarantine(input),
      },
      behavioralPatternProvider: {
        getBehavioralNotes: (contactId?: string, limit?: number) => (
          behavioralBackend.snapshotBehavioralNotes(contactId, limit)
        ),
      },
      concernStore,
      pendingFollowUpStore,
      behavioralPatternTracker,
      weightedThoughtStore,
      socialDesireStore,
    },
  };
}

export function createPostgresIntentionPortsFromPool(
  pool: Pool,
  options: PostgresIntentionPortOptions = {},
): PostgresIntentionPorts {
  return createPostgresIntentionRuntimeState(pool, options).ports;
}

export async function createPostgresIntentionPorts(
  databaseUrl: string,
  options: PostgresIntentionPortOptions = {},
): Promise<PostgresIntentionPorts> {
  const pool = options.pool ?? createIntentionPostgresPool(databaseUrl, {
    applicationName: options.applicationName,
    schema: options.schema,
    role: options.role,
  });
  await ensureIntentionSchema(pool);
  const state = createPostgresIntentionRuntimeState(pool, options);
  await Promise.all([
    state.concernBackend.hydrateCache(),
    state.pendingFollowUpBackend.hydrateCache(),
    state.behavioralBackend.hydrateCache(),
    state.weightedThoughtBackend.hydrateCache(),
    state.socialDesireBackend.hydrateCache(),
  ]);
  return state.ports;
}
