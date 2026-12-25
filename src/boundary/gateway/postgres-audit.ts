import { setTimeout as delay } from 'node:timers/promises';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { isRecord } from '../../shared/utils/types.js';
import type { Pool, QueryResult, QueryResultRow } from 'pg';
import { createPostgresPool, ensurePostgresSchema, executeQuery, queryOne, queryRows } from '../../persistence/postgres.js';
import { POSTGRES_AUDIT_MIGRATIONS } from '../../persistence/postgres/migrations.js';
import type {
  AuditAppendEntry,
  AuditEntry,
  AuditRotationConfig,
  AuditSummaryEntry,
  AuditSummaryHook,
  GatewayAuditStorePort,
} from './audit-port.js';
import type { GatewayPolicyDecision } from './protocol.js';

const log = createComponentLogger('GatewayAudit');

const DEFAULT_ROTATION_CONFIG: AuditRotationConfig = {
  maxSizeBytes: 10 * 1024 * 1024,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  maxCount: 50_000,
};

const SIZE_PRUNE_BATCH = 100;

/**
 * How long rows past the rotation bounds may stay before calls start a clean-up,
 * and the most that one of its statements may take.
 */
const CLEAN_UP_EVERY_MS = 60_000;

type RunCleanUpStatement = <Row extends QueryResultRow>(
  text: string,
  values?: unknown[],
) => Promise<QueryResult<Row>>;

export interface PostgresGatewayAuditStoreOptions {
  pool?: Pool;
  applicationName?: string;
  schema?: string;
  role?: string;
  now?: () => number;
}

interface AuditRow {
  id: number | string;
  timestamp: number | string;
  method: string;
  decision: string;
  paramsJson: string | null;
  durationMs: number | string | null;
  error: string | null;
}

function normalizePersistedGatewayDecision(decision: string): GatewayPolicyDecision {
  switch (decision) {
    case 'ALLOW':
    case 'DENY':
    case 'AUTONOMOUS_TIER_REQUIRED':
    case 'REQUIRES_HUMAN_APPROVAL':
      return decision;
    // Pre-upgrade NEEDS_APPROVAL rows were eligible for the autonomous-tier
    // auto-clear path, so preserve that historical meaning at the read seam.
    case 'NEEDS_APPROVAL':
      return 'AUTONOMOUS_TIER_REQUIRED';
    default:
      throw new Error(`Unknown persisted gateway policy decision: ${decision}`);
  }
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got: ${value}`);
  }
  return value;
}

function resolveRotationConfig(overrides?: Partial<AuditRotationConfig>): AuditRotationConfig {
  const resolved = { ...DEFAULT_ROTATION_CONFIG, ...overrides };
  return {
    maxSizeBytes: positiveInteger('maxSizeBytes', resolved.maxSizeBytes),
    maxAgeMs: positiveInteger('maxAgeMs', resolved.maxAgeMs),
    maxCount: positiveInteger('maxCount', resolved.maxCount),
  };
}

function normalizeDurationMs(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function summarizeParams(params: Record<string, unknown>): string {
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (key === 'content' && typeof value === 'string' && value.length > 200) {
      summary[key] = `${value.slice(0, 200)}... (${value.length} chars)`;
    } else if (key === 'messages' && Array.isArray(value)) {
      summary[key] = `[${value.length} messages]`;
    } else if (key === 'systemPrompt' && typeof value === 'string') {
      summary[key] = `(${value.length} chars)`;
    } else if (key === 'texts' && Array.isArray(value)) {
      summary[key] = `[${value.length} texts]`;
    } else if (key === 'syncEnvelope' && isRecord(value)) {
      summary[key] = summarizeSyncEnvelope(value);
    } else if (key === 'syncDecision' && isRecord(value)) {
      summary[key] = summarizeSyncDecision(value);
    } else {
      summary[key] = value;
    }
  }
  return JSON.stringify(summary);
}


function summarizeSyncEnvelope(envelope: Record<string, unknown>): Record<string, unknown> {
  const summarized: Record<string, unknown> = {};
  for (const key of [
    'version',
    'syncClass',
    'direction',
    'authority',
    'operation',
    'shardId',
    'sourceId',
    'targetId',
    'requestedAt',
  ]) {
    const value = envelope[key];
    if (value !== undefined) {
      summarized[key] = value;
    }
  }

  const idempotency = envelope.idempotencyKey;
  if (typeof idempotency === 'string') {
    summarized.idempotencyKey = idempotency.length > 96
      ? `${idempotency.slice(0, 96)}... (${idempotency.length} chars)`
      : idempotency;
  }
  return summarized;
}

function summarizeSyncDecision(decision: Record<string, unknown>): Record<string, unknown> {
  const summarized: Record<string, unknown> = {};
  for (const key of ['allowed', 'reason']) {
    const value = decision[key];
    if (value !== undefined) {
      summarized[key] = value;
    }
  }
  return summarized;
}

function mapAuditRow(row: AuditRow): AuditEntry {
  return {
    id: Number(row.id),
    timestamp: Number(row.timestamp),
    method: row.method,
    decision: normalizePersistedGatewayDecision(row.decision),
    paramsJson: row.paramsJson ?? '',
    durationMs: row.durationMs === null ? null : Number(row.durationMs),
    error: row.error,
  };
}

export class PostgresGatewayAuditStore implements GatewayAuditStorePort {
  private readonly rotation: AuditRotationConfig;
  private readonly openSummaries = new Set<Promise<number>>();
  private cleanUpRunning = false;
  private cleanUpStartedAtMs = Number.NEGATIVE_INFINITY;
  private closing = false;

  constructor(
    private readonly pool: Pool,
    rotationConfig?: Partial<AuditRotationConfig>,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.rotation = resolveRotationConfig(rotationConfig);
  }

  async append(entry: AuditAppendEntry): Promise<number> {
    const timestamp = this.now();
    const paramsJson = entry.params ? summarizeParams(entry.params) : null;
    const row = await queryOne<Pick<AuditRow, 'id'>>(
      this.pool,
      `
        INSERT INTO gateway_audit (timestamp, method, decision, params_json, duration_ms, error)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id
      `,
      [timestamp, entry.method, entry.decision, paramsJson, null, null],
    );
    if (!row) {
      throw new Error('Failed to insert audit entry');
    }
    this.cleanUpBesideCalls(timestamp);
    return Number(row.id);
  }

  /** The clean-up reads the whole table: it runs beside the calls, and seldom. */
  private cleanUpBesideCalls(nowMs: number): void {
    if (this.closing || this.cleanUpRunning || nowMs - this.cleanUpStartedAtMs < CLEAN_UP_EVERY_MS) return;
    this.cleanUpRunning = true;
    this.cleanUpStartedAtMs = nowMs;
    void this.enforceRotation(nowMs)
      .catch((error: unknown) => {
        // A stop cuts it off; the next gateway goes on where it ended.
        if (!this.closing) log.error('Gateway audit clean-up failed', { error: toErrorMessage(error) });
      })
      .finally(() => { this.cleanUpRunning = false; });
  }

  async complete(id: number, durationMs: number, error?: string): Promise<void> {
    await executeQuery(
      this.pool,
      `
        UPDATE gateway_audit
        SET duration_ms = $1, error = $2
        WHERE id = $3
      `,
      [durationMs, error ?? null, id],
    );
  }

  recordSummary(entry: AuditSummaryEntry): Promise<number> {
    const summary = this.writeSummary(entry).finally(() => { this.openSummaries.delete(summary); });
    this.openSummaries.add(summary);
    return summary;
  }

  private async writeSummary(entry: AuditSummaryEntry): Promise<number> {
    const id = await this.append(entry);
    await this.complete(id, normalizeDurationMs(entry.durationMs), entry.error);
    return id;
  }

  /** For shutdown: waits at most `graceMs` for the summaries that are still being written. */
  async close(graceMs: number): Promise<void> {
    this.closing = true;
    await Promise.race([
      Promise.allSettled(this.openSummaries),
      delay(graceMs, undefined, { ref: false }),
    ]);
    if (this.openSummaries.size > 0) {
      log.warn('Gateway audit rows left behind at shutdown', { openRows: this.openSummaries.size });
    }
  }

  createSummaryHook(): AuditSummaryHook {
    return async (entry) => {
      await this.recordSummary(entry);
    };
  }

  async getRecent(limit = 50): Promise<AuditEntry[]> {
    const rows = await queryRows<AuditRow>(
      this.pool,
      `
        SELECT id, timestamp, method, decision, params_json AS "paramsJson", duration_ms AS "durationMs", error
        FROM gateway_audit
        ORDER BY timestamp DESC, id DESC
        LIMIT $1
      `,
      [limit],
    );
    return rows.map(mapAuditRow);
  }

  async getByMethod(method: string, limit = 50): Promise<AuditEntry[]> {
    const rows = await queryRows<AuditRow>(
      this.pool,
      `
        SELECT id, timestamp, method, decision, params_json AS "paramsJson", duration_ms AS "durationMs", error
        FROM gateway_audit
        WHERE method = $1
        ORDER BY timestamp DESC, id DESC
        LIMIT $2
      `,
      [method, limit],
    );
    return rows.map(mapAuditRow);
  }

  async getApprovalEvents(limit = 50): Promise<AuditEntry[]> {
    const rows = await queryRows<AuditRow>(
      this.pool,
      `
        SELECT id, timestamp, method, decision, params_json AS "paramsJson", duration_ms AS "durationMs", error
        FROM gateway_audit
        WHERE decision != 'ALLOW'
        ORDER BY timestamp DESC, id DESC
        LIMIT $1
      `,
      [limit],
    );
    return rows.map(mapAuditRow);
  }

  async count(): Promise<number> {
    const row = await queryOne<{ cnt: number | string }>(
      this.pool,
      `SELECT COUNT(*)::INTEGER AS cnt FROM gateway_audit`,
    );
    return row ? Number(row.cnt) : 0;
  }

  /**
   * Has a session of its own, which it closes in the end: its time limits must
   * not reach the next user of the connection. The server gives up a statement
   * that waits for locked rows, the driver one whose server is gone. Without
   * them such a statement would keep the connection, and every later clean-up
   * from starting, for good.
   */
  async enforceRotation(referenceTimeMs: number = this.now()): Promise<void> {
    const client = await this.pool.connect();
    // The statement that runs fails with a lost connection and reports it.
    client.on('error', () => undefined);
    const limit = { query_timeout: CLEAN_UP_EVERY_MS };
    const run: RunCleanUpStatement = async (text, values = []) => {
      if (this.closing) throw new Error('The gateway audit store is closing');
      return await client.query({ ...limit, text, values });
    };
    try {
      await run(`SET statement_timeout = ${CLEAN_UP_EVERY_MS}`);
      await run(
        `DELETE FROM gateway_audit WHERE timestamp < $1`,
        [referenceTimeMs - this.rotation.maxAgeMs],
      );
      await run(
        `
          DELETE FROM gateway_audit
          WHERE id IN (
            SELECT id
            FROM gateway_audit
            ORDER BY timestamp DESC, id DESC
            OFFSET $1
          )
        `,
        [this.rotation.maxCount],
      );
      await this.pruneBySize(run);
    } finally {
      client.release(true);
    }
  }

  private async pruneBySize(run: RunCleanUpStatement): Promise<void> {
    let currentSize = await this.getApproximatePayloadSizeBytes(run);
    while (currentSize > this.rotation.maxSizeBytes) {
      const removableRows = (await this.countRows(run)) - 1;
      if (removableRows <= 0) {
        break;
      }
      const batchSize = Math.min(SIZE_PRUNE_BATCH, removableRows);
      const result = await run(
        `
          DELETE FROM gateway_audit
          WHERE id IN (
            SELECT id
            FROM gateway_audit
            ORDER BY timestamp ASC, id ASC
            LIMIT $1
          )
        `,
        [batchSize],
      );
      if (result.rowCount === 0) {
        break;
      }
      currentSize = await this.getApproximatePayloadSizeBytes(run);
    }
  }

  private async getApproximatePayloadSizeBytes(run: RunCleanUpStatement): Promise<number> {
    const { rows: [row] } = await run<{ bytes: number | string }>(
      `
        SELECT COALESCE(SUM(
          LENGTH(method) +
          LENGTH(decision) +
          COALESCE(LENGTH(params_json), 0) +
          COALESCE(LENGTH(error), 0) +
          24
        ), 0)::BIGINT AS bytes
        FROM gateway_audit
      `,
    );
    return row ? Number(row.bytes) : 0;
  }

  private async countRows(run: RunCleanUpStatement): Promise<number> {
    const { rows: [row] } = await run<{ cnt: number | string }>(
      `SELECT COUNT(*)::INTEGER AS cnt FROM gateway_audit`,
    );
    return row ? Number(row.cnt) : 0;
  }
}

export function createPostgresGatewayAuditStoreFromPool(
  pool: Pool,
  rotationConfig?: Partial<AuditRotationConfig>,
  now?: () => number,
): PostgresGatewayAuditStore {
  return new PostgresGatewayAuditStore(pool, rotationConfig, now);
}

export async function createPostgresGatewayAuditStore(
  databaseUrl: string,
  rotationConfig?: Partial<AuditRotationConfig>,
  options: PostgresGatewayAuditStoreOptions = {},
): Promise<PostgresGatewayAuditStore> {
  const pool = options.pool ?? createPostgresPool(databaseUrl, {
    applicationName: options.applicationName ?? 'psfn-gateway-audit',
    allowExitOnIdle: true,
    ...(options.schema ? { schema: options.schema } : {}),
    ...(options.role ? { role: options.role } : {}),
  });
  await ensurePostgresSchema(pool, POSTGRES_AUDIT_MIGRATIONS);
  return createPostgresGatewayAuditStoreFromPool(pool, rotationConfig, options.now);
}
