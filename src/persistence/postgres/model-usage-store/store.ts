import type { Pool } from 'pg';
import {
  createPostgresPool,
  ensurePostgresSchemaWithAdvisoryLock,
} from '../../postgres.js';
import {
  POSTGRES_MODEL_USAGE_MIGRATION_ADVISORY_LOCK,
  POSTGRES_MODEL_USAGE_MIGRATIONS,
} from '../migrations.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import type {
  FleetModelUsageQuery,
  FleetModelUsageSummary,
  FleetModelUsageSummaryQueryPort,
  IcpConversationCostAccountingPort,
  IcpConversationCostProjection,
  IcpConversationCostProjectionQuery,
  IcpConversationCostReservationInput,
  IcpConversationCostReservationResult,
  ModelUsageBudgetQueryPort,
  ModelUsageBudgetPricingRate,
  ModelUsageBudgetScope,
  ModelUsageBudgetSpendSnapshot,
  ModelUsageData,
  ModelUsageEventInput,
  ModelUsageExportData,
  ModelUsageExportPort,
  ModelUsageForReconciliation,
  ModelUsagePart,
  ModelUsageQuery,
  ModelUsageQueryPort,
  ModelUsageReconciliationQuery,
  ModelUsageReconciliationQueryPort,
  ModelUsageRecorder,
} from '../../../shared/telemetry/model-usage.js';
import { sleep } from '../../../shared/utils/timing.js';
import { isRecord } from '../../../shared/utils/types.js';
import {
  requirePostgresStoreReadinessRetry,
  startPostgresStoreReadiness,
  type PostgresStoreReadinessHandle,
  type PostgresStoreReadinessRetryPolicy,
} from '../runtime-readiness.js';
import { assertModelUsageLedgerReadable } from '../model-usage-access.js';
import { PostgresModelUsageCapture } from './capture.js';
import { optionalText } from './common.js';
import { PostgresModelUsageQueries } from './queries.js';
import { UnwrittenModelUsage } from './unwritten.js';
import { PostgresModelBudgetOperatorAlertStore } from '../model-budget-operator-alert-store.js';
import type {
  ModelBudgetOperatorAlertClaim,
  ModelBudgetOperatorAlertIdentity,
  ModelBudgetOperatorAlertStorePort,
} from '../../../shared/contracts/model-budget-alert.js';
import type { ModelBudgetAlertDeliveryEvent } from '../../../shared/contracts/runtime.js';

const LONGEST_WAIT_FOR_A_SETTLEMENT_MS = 1_000;

export type ModelUsageStoreScope =
  | { companionId: string; fleetAggregation?: never }
  | { companionId?: never; fleetAggregation: true };

export interface ModelUsageStoreConnectionOptions {
  access: 'migration_authority' | 'read_only';
  schema?: string;
  role?: string;
  /**
   * Bounded startup retry budget for this instance's readiness proof
   * (psfn-framework-6c6cq). Absent, the proof runs exactly once — the
   * historical behavior, kept for the gateway's migration authority, whose
   * failure is `required` and already refuses Ready loudly.
   */
  readinessRetry?: PostgresStoreReadinessRetryPolicy;
}

function resolveStoreCompanionId(scope: unknown): string | undefined {
  if (!isRecord(scope)) {
    throw new Error('PostgresModelUsageStore scope must be an object');
  }
  const keys = Object.keys(scope);
  if (keys.some(key => key !== 'companionId' && key !== 'fleetAggregation')) {
    throw new Error('PostgresModelUsageStore scope contains unsupported fields');
  }
  const hasCompanion = Object.prototype.hasOwnProperty.call(scope, 'companionId');
  const hasFleet = Object.prototype.hasOwnProperty.call(scope, 'fleetAggregation');
  if (hasCompanion === hasFleet) {
    throw new Error(
      'PostgresModelUsageStore scope requires exactly one of companionId or fleetAggregation',
    );
  }
  if (hasCompanion) {
    const companionId = optionalText(
      typeof scope.companionId === 'string' ? scope.companionId : undefined,
    );
    if (!companionId) {
      throw new Error('PostgresModelUsageStore companionId must be non-empty');
    }
    return companionId;
  }
  if (scope.fleetAggregation !== true) {
    throw new Error('PostgresModelUsageStore fleetAggregation must be true');
  }
  return undefined;
}

export class PostgresModelUsageStore implements ModelUsageRecorder, ModelUsageQueryPort, ModelUsageBudgetQueryPort, FleetModelUsageSummaryQueryPort, ModelUsageExportPort, ModelUsageReconciliationQueryPort, IcpConversationCostAccountingPort, ModelBudgetOperatorAlertStorePort {
  private readonly readiness: PostgresStoreReadinessHandle;
  private readonly companionId?: string;
  private readonly capture: PostgresModelUsageCapture;
  private readonly queries: PostgresModelUsageQueries;
  private readonly modelBudgetAlerts: PostgresModelBudgetOperatorAlertStore;
  /**
   * Settles with the write of a row that has begun; a row waiting for its next
   * try is one of them. Beside it the conversation the row belongs to.
   */
  private readonly openBookings = new Map<Promise<void>, string | undefined>();
  private reportLostBooking: (() => void) | undefined;
  private lostSinceLastWritten = false;

  constructor(
    private readonly pool: Pool,
    options: ModelUsageStoreScope,
    connection: Pick<ModelUsageStoreConnectionOptions, 'access' | 'readinessRetry'> = {
      access: 'migration_authority',
    },
    alertPool: Pool = pool,
  ) {
    const access: unknown = connection.access;
    if (access !== 'migration_authority' && access !== 'read_only') {
      throw new Error('PostgresModelUsageStore connection access is unsupported');
    }
    this.companionId = resolveStoreCompanionId(options);
    this.readiness = startPostgresStoreReadiness(
      options.fleetAggregation === true
        ? 'model_usage_accounting'
        : 'model_usage_diagnostics',
      access === 'read_only'
        ? () => assertModelUsageLedgerReadable(pool)
        : () => ensurePostgresSchemaWithAdvisoryLock(
            pool,
            POSTGRES_MODEL_USAGE_MIGRATIONS,
            POSTGRES_MODEL_USAGE_MIGRATION_ADVISORY_LOCK,
          ),
      connection.readinessRetry ? { retry: connection.readinessRetry } : {},
    );
    const waitUntilReady = (): Promise<void> => this.waitUntilReady();
    const unwritten = new UnwrittenModelUsage();
    this.capture = new PostgresModelUsageCapture(pool, this.companionId, waitUntilReady, unwritten);
    this.queries = new PostgresModelUsageQueries(pool, this.companionId, waitUntilReady, unwritten);
    this.modelBudgetAlerts = new PostgresModelBudgetOperatorAlertStore(alertPool, waitUntilReady);
  }

  static connect(
    databaseUrl: string,
    options: ModelUsageStoreScope,
    connection: ModelUsageStoreConnectionOptions = { access: 'migration_authority' },
  ): PostgresModelUsageStore {
    const authority = {
      allowExitOnIdle: true,
      ...(connection.schema ? { schema: connection.schema } : {}),
      ...(connection.role ? { role: connection.role } : {}),
      ...(connection.access === 'read_only' ? { readOnly: true } : {}),
    };
    const pool = createPostgresPool(databaseUrl, { ...authority, applicationName: 'psfn-model-usage' });
    // The claim of an alert keeps its client and its lock until the alert is sent, which can take seconds. Budget
    // checks and bookings of every model call share three clients, so the claims get their own.
    const alertPool = connection.access === 'read_only'
      ? pool
      : createPostgresPool(databaseUrl, {
        ...authority,
        applicationName: 'model-usage-operator-alert',
        lane: 'operator-alert',
        max: 2,
      });
    return new PostgresModelUsageStore(pool, options, connection, alertPool);
  }

  async waitUntilReady(): Promise<void> {
    await this.readiness.waitUntilReady();
  }

  async getIcpConversationCostProjection(
    query: IcpConversationCostProjectionQuery,
  ): Promise<IcpConversationCostProjection> {
    return await this.capture.getIcpConversationCostProjection(query);
  }

  async reserveIcpConversationCost(
    input: IcpConversationCostReservationInput,
  ): Promise<IcpConversationCostReservationResult> {
    // Until its row is written a call of this conversation counts with its worst
    // case. That is never too little, but near the limit it would refuse the next
    // call for money nobody spent.
    const settling = [...this.openBookings]
      .filter(([, conversationId]) => conversationId === input.correlation.conversationId)
      .map(([booking]) => booking);
    if (settling.length > 0) {
      await Promise.race([Promise.all(settling), sleep(LONGEST_WAIT_FOR_A_SETTLEMENT_MS)]);
    }
    return await this.capture.reserveIcpConversationCost(input);
  }

  /**
   * Resolves when the row is durable and rejects when it is lost, after several
   * tries. Nobody has to wait for that: what was spent counts from here on.
   */
  async recordUsageEvent(input: ModelUsageEventInput): Promise<void> {
    const ended = Promise.withResolvers<void>();
    this.openBookings.set(ended.promise, input.attribution.conversationId);
    try {
      await this.capture.recordUsageEvent(input);
    } catch (error) {
      this.lostSinceLastWritten = true;
      this.reportLostBooking?.();
      throw error;
    } finally {
      this.openBookings.delete(ended.promise);
      ended.resolve();
    }
    if (this.lostSinceLastWritten) {
      this.lostSinceLastWritten = false;
      this.reportLostBooking?.();
    }
  }

  /**
   * Raises the alert about a lost row, and once more when the ledger takes rows
   * again: the database that lost the row can have lost the alert with it. The
   * log line that names the row is the caller's.
   */
  onBookingLost(report: () => void): void {
    this.reportLostBooking = report;
  }

  /**
   * Waits until every row whose booking has begun is written or given up, at
   * most as long as asked for. Answers how many are still open then.
   */
  async finishOpenBookings(longestWaitMs?: number): Promise<number> {
    const open = [...this.openBookings.keys()];
    if (open.length === 0) return 0;
    const written = Promise.all(open);
    await (longestWaitMs === undefined ? written : Promise.race([written, sleep(longestWaitMs)]));
    return open.filter(booking => this.openBookings.has(booking)).length;
  }

  async getUsageData<P extends ModelUsagePart>(
    query: ModelUsageQuery,
    parts: readonly P[],
  ): Promise<ModelUsageData<P>> {
    return await this.queries.getUsageData(query, parts);
  }

  async getUsageForReconciliation(
    query: ModelUsageReconciliationQuery,
  ): Promise<ModelUsageForReconciliation> {
    return await this.queries.getUsageForReconciliation(query);
  }

  async exportUsageEvents(query: ModelUsageQuery = {}): Promise<ModelUsageExportData> {
    return await this.queries.exportUsageEvents(query);
  }

  async getFleetModelUsageSummary(
    query: FleetModelUsageQuery,
    companionIds: readonly string[],
    nowMs = Date.now(),
  ): Promise<FleetModelUsageSummary> {
    return await this.queries.getFleetModelUsageSummary(query, companionIds, nowMs);
  }

  async getModelBudgetSpend(
    nowMs = Date.now(),
    scope?: ModelUsageBudgetScope,
    pricing: readonly ModelUsageBudgetPricingRate[] = [],
  ): Promise<ModelUsageBudgetSpendSnapshot> {
    return await this.queries.getModelBudgetSpend(nowMs, scope, pricing);
  }

  async claimModelBudgetOperatorAlert(
    identity: ModelBudgetOperatorAlertIdentity,
  ): Promise<ModelBudgetOperatorAlertClaim | null> {
    return await this.modelBudgetAlerts.claimModelBudgetOperatorAlert(identity);
  }

  async listModelBudgetOperatorAlertEvidence(
    identity: ModelBudgetOperatorAlertIdentity,
  ): Promise<ModelBudgetAlertDeliveryEvent[]> {
    return await this.modelBudgetAlerts.listModelBudgetOperatorAlertEvidence(identity);
  }
}

/**
 * Whether this process's role may open the fleet ledger as its migration
 * authority, and so book model usage: the canonical first companion's role
 * (or a deployment without a declared role). A follower holds exactly ledger
 * SELECT (see `assertExactModelUsageFollowerAccess`); its usage is booked by
 * the gateway.
 */
export function isModelUsageLedgerAuthority(
  config: Pick<SubstrateConfig, 'companionFleet' | 'postgresRole'>,
): boolean {
  const primaryRole = config.companionFleet?.companions.at(0)?.postgresRole.trim();
  const currentRole = config.postgresRole?.trim();
  return !primaryRole || !currentRole || currentRole === primaryRole; // ubs:ignore — compares topology role identifiers, not secrets
}

export function createPostgresModelUsageStoreFromConfig(
  config: Pick<
    SubstrateConfig,
    | 'persistenceBackend'
    | 'postgresDatabaseUrl'
    | 'companionId'
    | 'companionFleet'
    | 'multiCompanion'
    | 'postgresSchema'
    | 'postgresRole'
    | 'postgresStoreReadinessRetryAttempts'
    | 'postgresStoreReadinessRetryBackoffMs'
  >,
  scope?: ModelUsageStoreScope,
  access: ModelUsageStoreConnectionOptions['access'] = 'migration_authority',
): PostgresModelUsageStore | null {
  if (config.persistenceBackend !== 'postgres') {
    return null;
  }
  const databaseUrl = config.postgresDatabaseUrl?.trim();
  if (!databaseUrl) return null;
  const primary = config.companionFleet?.companions.at(0);
  const primarySchema = primary?.postgresSchema.trim();
  const primaryRole = primary?.postgresRole.trim();
  const currentRole = config.postgresRole?.trim();
  if (config.multiCompanion === true && (!primarySchema || !primaryRole)) {
    throw new Error('Multi-companion model usage persistence requires canonical fleet topology');
  }
  if (access === 'migration_authority' && !isModelUsageLedgerAuthority(config)) {
    throw new Error(
      'Model usage migration authority must be the primary/canonical companion role',
    );
  }
  const connectionRole = access === 'read_only' ? currentRole ?? primaryRole : primaryRole;
  // 6c6cq: the read-only diagnostic reader is the instance that quietly lost a
  // first-boot credential race and left Garden Ready with blank cost
  // telemetry, so it is the one that gets the operator-declared retry budget.
  // The migration authority keeps a single attempt: its failure is `required`
  // and already refuses Ready.
  const connection: ModelUsageStoreConnectionOptions = {
    access,
    ...(primarySchema ? { schema: primarySchema } : {}),
    ...(connectionRole ? { role: connectionRole } : {}),
    ...(access === 'read_only'
      ? { readinessRetry: requirePostgresStoreReadinessRetry(config) }
      : {}),
  };
  if (scope) return PostgresModelUsageStore.connect(databaseUrl, scope, connection);
  const companionId = optionalText(config.companionId);
  if (!companionId) {
    throw new Error('PostgreSQL model usage persistence requires a configured companionId');
  }
  return PostgresModelUsageStore.connect(databaseUrl, { companionId }, connection);
}
