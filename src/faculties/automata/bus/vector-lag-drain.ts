import {
  emitHealthEvent,
  processObserverId,
  type HealthEventPublisher,
  type HealthEventSource,
} from '../../../shared/contracts/health-event.js';
import { createComponentLogger } from '../../../shared/logger.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import type { AutomataBusLagDrainOwnerPolicy } from '../registry-contract.js';
import { requireAutomataBusNonEmptyString } from './postgres-query-sql.js';
import type { AutomataBusSqlPool } from './postgres-store.js';
import {
  parseAutomataBusIndexSourceRow,
  type AutomataBusIndexSourceRow,
} from './production-reindex.js';
import type { AutomataBusProductionRuntime } from './production-runtime.js';

const log = createComponentLogger('automata.bus.lag-drain');

const AUTOMATA_BUS_LAG_DRAIN_OPERATION_ID = 'automata-bus-lag-drain';

/**
 * Take the oldest due finding, but only while the index is current under the
 * live model. Moving `last_failed_at` forward is the claim: it leaves the row
 * out of every other drain for its backoff, so nothing is held open across the
 * embedding call, and a drain that dies there costs a delay, not an attempt.
 */
const CLAIM_DUE_SQL = `
  WITH due AS MATERIALIZED (
    SELECT lag.event_id, finding.sequence, finding.audiences, finding.sensitivity, finding.event_json
    FROM automata_bus_vector_lag lag
    JOIN automata_bus_vector_state state
      ON state.companion_id = lag.companion_id
      AND state.provider = lag.provider
      AND state.model = lag.model
      AND state.dimensions = lag.dimensions
    JOIN automata_bus_current_findings finding
      ON finding.companion_id = lag.companion_id
      AND finding.event_id = lag.event_id
    WHERE lag.companion_id = $1
      AND lag.provider = $2
      AND lag.model = $3
      AND lag.dimensions = $4
      AND lag.stage <> 'model-identity'
      AND state.reindex_state = 'current'
      AND lag.attempts < $5
      AND lag.last_failed_at <= clock_timestamp() - make_interval(secs => (
        LEAST($6::float8 * power(2::float8, LEAST(lag.attempts - 1, 62)), $7::float8) / 1000
      ))
    ORDER BY lag.first_failed_at ASC, lag.event_id ASC
    LIMIT 1
    FOR UPDATE OF lag SKIP LOCKED
  )
  UPDATE automata_bus_vector_lag claimed
  SET last_failed_at = clock_timestamp()
  FROM due
  WHERE claimed.companion_id = $1
    AND claimed.event_id = due.event_id
  RETURNING claimed.companion_id, due.event_id, due.sequence, due.audiences,
    due.sensitivity, due.event_json
`;

interface ExhaustedLagRow {
  exhausted: number;
  digest: string | null;
}

export interface AutomataBusLagDrainPort {
  drain(signal: AbortSignal): Promise<void>;
}

interface AutomataBusLagDrainOptions {
  pool: AutomataBusSqlPool;
  runtime: {
    indexing: Pick<AutomataBusProductionRuntime['indexing'], 'indexCurrentFinding'>;
    vector: Pick<AutomataBusProductionRuntime['vector'], 'settleClearedLag'>;
    describeComposition: AutomataBusProductionRuntime['describeComposition'];
  };
  companionId: string;
  policy: AutomataBusLagDrainOwnerPolicy;
  health: { publisher: HealthEventPublisher; source: HealthEventSource };
}

/** Retries findings a transient embedding or database failure left out of the vector index. */
export class AutomataBusLagDrain implements AutomataBusLagDrainPort {
  private readonly companionId: string;
  /** Digest of the exhausted set last reported; a restarted process reports it once more. */
  private reportedExhausted: string | null = null;

  constructor(private readonly options: AutomataBusLagDrainOptions) {
    this.companionId = requireAutomataBusNonEmptyString(options.companionId, 'companionId');
  }

  async drain(signal: AbortSignal): Promise<void> {
    let retried = 0;
    let indexed = 0;
    while (retried < this.options.policy.batchLimit && !signal.aborted) {
      const row = await this.claimDue();
      if (!row) break;
      retried += 1;
      try {
        const audience = Array.isArray(row.audiences) && row.audiences.includes('eligible-automata')
          ? 'eligible-automata'
          : 'operator';
        const finding = parseAutomataBusIndexSourceRow(row, this.companionId, audience);
        const result = await this.options.runtime.indexing.indexCurrentFinding(finding);
        if (result.status === 'indexed') indexed += 1;
      } catch (error) {
        await this.recordThrownRetry(row.event_id, error);
      }
    }
    const { runtime } = this.options;
    await runtime.vector.settleClearedLag(runtime.describeComposition().embeddingIdentity);
    if (retried > 0) log.info('Automata Bus index lag drained', { retried, indexed });
    await this.reportExhausted();
  }

  private liveIdentity(): readonly [string, string, number] {
    const { provider, model, dimensions } = this.options.runtime.describeComposition().embeddingIdentity;
    return [provider, model, dimensions];
  }

  private async claimDue(): Promise<AutomataBusIndexSourceRow | undefined> {
    const { maxAttempts, retryBaseMs, retryMaxMs } = this.options.policy;
    const claimed = await this.options.pool.query<AutomataBusIndexSourceRow>(CLAIM_DUE_SQL, [
      this.companionId,
      ...this.liveIdentity(),
      maxAttempts,
      retryBaseMs,
      retryMaxMs,
    ]);
    return claimed.rows[0];
  }

  /**
   * A retry that throws, such as on an event this build cannot read, never
   * reached `markLagging`. Count it here, so it backs off and reaches the
   * attempt cap like any other failure instead of coming due forever.
   * Superseding a finding removes its lag row: a retry that loses that race
   * has nothing left to count.
   */
  private async recordThrownRetry(eventId: unknown, error: unknown): Promise<void> {
    const counted = await this.options.pool.query<{ attempts: number }>(`
      UPDATE automata_bus_vector_lag
      SET attempts = attempts + 1, last_failed_at = clock_timestamp()
      WHERE companion_id = $1 AND event_id = $2
      RETURNING attempts
    `, [this.companionId, eventId]);
    const attempts = counted.rows[0]?.attempts;
    if (attempts === undefined) return;
    log.error('Automata Bus index retry threw', { eventId, attempts, error: toErrorMessage(error) });
  }

  /** Say once, per change, which findings the drain has stopped retrying. */
  private async reportExhausted(): Promise<void> {
    const result = await this.options.pool.query<ExhaustedLagRow>(`
      SELECT COUNT(*)::int AS exhausted, md5(string_agg(event_id, ',' ORDER BY event_id)) AS digest
      FROM automata_bus_vector_lag
      WHERE companion_id = $1
        AND provider = $2
        AND model = $3
        AND dimensions = $4
        AND stage <> 'model-identity'
        AND attempts >= $5
    `, [this.companionId, ...this.liveIdentity(), this.options.policy.maxAttempts]);
    const count = result.rows[0]?.exhausted ?? 0;
    const digest = result.rows[0]?.digest ?? null;
    if (digest === this.reportedExhausted) return;
    this.reportedExhausted = digest;
    if (count === 0) {
      log.info('Automata Bus findings that had exhausted their index retries have cleared');
      return;
    }
    log.warn('Automata Bus findings exhausted their index retries and need an operator reindex', {
      count,
      maxAttempts: this.options.policy.maxAttempts,
    });
    const { publisher, source } = this.options.health;
    void emitHealthEvent(publisher, {
      owner: source.owner,
      severity: 'degraded',
      code: 'automata_bus_index_retry_exhausted',
      provenance: {
        process: source.process,
        component: 'automata',
        observerId: processObserverId(),
      },
      evidence: { failureCount: count },
      observedAtMs: Date.now(),
    }).catch((error: unknown) => {
      log.error('Automata Bus index retry exhaustion health event emission failed', {
        error: toErrorMessage(error),
      });
    });
  }
}

/** Register the drain on a scheduler's bundled maintenance cadence. */
export function automataBusLagDrainOperation(drain: AutomataBusLagDrainPort) {
  return {
    id: AUTOMATA_BUS_LAG_DRAIN_OPERATION_ID,
    name: 'Automata Bus Index Retry',
    description: 'Retries findings that a transient failure left out of the Automata Bus search index.',
    handler: async (run: { signal: AbortSignal }): Promise<void> => {
      await drain.drain(run.signal);
    },
  };
}
