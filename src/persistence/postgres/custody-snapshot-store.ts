// ── Postgres per-turn custody snapshot store (psfn-framework-ccgdz.1) ──
//
// Durable home for the disclosure lineage the turn runtime already folds, so
// "which sources were admitted into the context that produced this egress?"
// survives the turn. Keyed by the lineage's own `generationContextRef`
// (`turn:<turnId>`) — no new identifier.
//
// The canonical record is the JSONB document; every read re-validates it
// through `validateCustodySnapshot`, which re-derives the closed vocabularies
// and identifier shapes, so a row edited in the database is a load failure and
// never a quiet custody claim.
//
// FIRST WRITE WINS. A recovered or replayed turn re-folds the same generation
// context at a new instant. Overwriting would replace the fold that actually
// produced the delivered reply with a later reconstruction, and throwing would
// turn a recovery into a turn failure. So the existing row is kept and the
// caller is handed `'duplicate'` (identical content) or `'diverged'` (different
// content) to surface — never swallowed, never overwritten.

import type { Pool, QueryResultRow } from 'pg';

import {
  contextSourceManifestContentDigest,
  validateContextSourceManifest,
  type ContextSourceManifest,
  type ContextSourceManifestRecordOutcome,
} from '../../core/cogsec/disclosure/context-source-manifest.js';
import {
  custodySnapshotContentDigest,
  validateCustodySnapshot,
  type CustodySnapshot,
  type CustodySnapshotRecordOutcome,
  type CustodySnapshotStorePort,
} from '../../core/cogsec/disclosure/custody-snapshot.js';
import { createComponentLogger } from '../../shared/logger.js';
import { createPostgresPool, ensurePostgresSchema, executeQuery, queryOne } from '../postgres.js';
import { runWithPostgresDeadline } from './deadline.js';
import { POSTGRES_CUSTODY_SNAPSHOT_MIGRATIONS } from './migrations.js';

const log = createComponentLogger('CustodySnapshots');

interface CustodySnapshotRow extends QueryResultRow {
  snapshot_json: unknown;
  content_sha256: string;
}

interface ContextManifestRow extends QueryResultRow {
  manifest_json: unknown;
  content_sha256: string;
}

const HOURS_PER_DAY = 24;
const MINUTES_PER_HOUR = 60;
const SECONDS_PER_MINUTE = 60;
const MILLISECONDS_PER_SECOND = 1000;
const MILLISECONDS_PER_DAY =
  HOURS_PER_DAY * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND;

/** After this a clean-up gives its database connection back and leaves the rows to the next day. */
const CLEAN_UP_MS = 30_000;

/**
 * The retention bound is operator-owned only. Booting a custody store without
 * a declared bound is the failure this refuses: an audit trail that grows
 * without an operator-declared horizon is not a bound, and a built-in default
 * would silently become one.
 */
function requireCustodySnapshotRetentionDays(value: number | undefined): number {
  if (value === undefined || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      'Custody snapshot store requires settings.json custodySnapshotRetentionDays',
    );
  }
  return value;
}

export class PostgresCustodySnapshotStore implements CustodySnapshotStorePort {
  private lastPrunedDayBucket: number | null = null;

  private constructor(
    private readonly pool: Pool,
    private readonly ownsPool: boolean,
    private readonly retentionMs: number,
    private readonly now: () => number,
  ) {}

  static async connect(
    databaseUrl: string,
    retentionDays: number | undefined,
    options: { schema?: string; role?: string; now?: () => number } = {},
  ): Promise<PostgresCustodySnapshotStore> {
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'custody-snapshots',
      allowExitOnIdle: true,
      schema: options.schema,
      role: options.role,
    });
    await ensurePostgresSchema(pool, POSTGRES_CUSTODY_SNAPSHOT_MIGRATIONS);
    // Retention is applied on the first write of each UTC day rather than at
    // connect: a store that is never written to has nothing to prune, and
    // startup must not depend on a bulk delete completing.
    return new PostgresCustodySnapshotStore(
      pool,
      true,
      requireCustodySnapshotRetentionDays(retentionDays) * MILLISECONDS_PER_DAY,
      options.now ?? Date.now,
    );
  }

  /** Test/embedding entry point: the caller owns the pool lifecycle. */
  static async fromPool(
    pool: Pool,
    retentionDays: number | undefined,
    options: { now?: () => number } = {},
  ): Promise<PostgresCustodySnapshotStore> {
    await ensurePostgresSchema(pool, POSTGRES_CUSTODY_SNAPSHOT_MIGRATIONS);
    return new PostgresCustodySnapshotStore(
      pool,
      false,
      requireCustodySnapshotRetentionDays(retentionDays) * MILLISECONDS_PER_DAY,
      options.now ?? Date.now,
    );
  }

  async record(snapshot: CustodySnapshot): Promise<CustodySnapshotRecordOutcome> {
    const validated = validateCustodySnapshot(snapshot);
    const contentSha256 = custodySnapshotContentDigest(validated);
    this.pruneExpiredOncePerDay();
    const inserted = await queryOne<CustodySnapshotRow>(this.pool, `
      INSERT INTO custody_snapshots (
        generation_context_ref, turn_id, request_sha256, classification,
        effective_sensitivity, source_count, has_unclassified_source,
        classifier_version, classified_at_ms, content_sha256, snapshot_json
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
      ON CONFLICT (generation_context_ref) DO NOTHING
      RETURNING snapshot_json, content_sha256
    `, [
      validated.generationContextRef,
      validated.turnId,
      validated.requestId.digest,
      validated.classification,
      validated.effectiveSensitivity,
      validated.sourceCount,
      validated.hasUnclassifiedSource,
      validated.classifierVersion,
      validated.classifiedAtMs,
      contentSha256,
      JSON.stringify(validated),
    ]);
    if (inserted) return 'recorded';
    const existing = await queryOne<CustodySnapshotRow>(
      this.pool,
      'SELECT snapshot_json, content_sha256 FROM custody_snapshots WHERE generation_context_ref = $1',
      [validated.generationContextRef],
    );
    if (!existing) {
      // The row was pruned between the insert attempt and this read. Retention
      // never silently eats a fresh write, so this is a real failure.
      throw new Error(
        `Custody snapshot ${validated.generationContextRef} vanished during recording`,
      );
    }
    return existing.content_sha256 === contentSha256 ? 'duplicate' : 'diverged';
  }

  async getByGenerationContextRef(ref: string): Promise<CustodySnapshot | null> {
    if (ref.trim().length === 0) {
      throw new Error('Custody snapshot store requires a non-empty generation context ref');
    }
    const row = await queryOne<CustodySnapshotRow>(
      this.pool,
      'SELECT snapshot_json, content_sha256 FROM custody_snapshots WHERE generation_context_ref = $1',
      [ref],
    );
    return row ? validateCustodySnapshot(row.snapshot_json) : null;
  }

  /**
   * Record this turn's context source manifest (psfn-framework-ccgdz.4).
   *
   * Same key, same retention horizon, same first-write-wins rule as the
   * snapshot: the manifest that stands is the one describing the prompt that
   * actually produced the reply. A second, different manifest for one
   * generation context is reported as `diverged`, never written over the first.
   */
  async recordContextManifest(
    manifest: ContextSourceManifest,
  ): Promise<ContextSourceManifestRecordOutcome> {
    const validated = validateContextSourceManifest(manifest);
    const contentSha256 = contextSourceManifestContentDigest(validated);
    this.pruneExpiredOncePerDay();
    const inserted = await queryOne<ContextManifestRow>(this.pool, `
      INSERT INTO custody_context_manifests (
        generation_context_ref, turn_id, block_count, sourced_block_count,
        source_count, recorded_at_ms, content_sha256, manifest_json
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
      ON CONFLICT (generation_context_ref) DO NOTHING
      RETURNING manifest_json, content_sha256
    `, [
      validated.generationContextRef,
      validated.turnId,
      validated.blocks.length,
      validated.sourcedBlockCount,
      validated.sourceCount,
      this.now(),
      contentSha256,
      JSON.stringify(validated),
    ]);
    if (inserted) return 'recorded';
    const existing = await queryOne<ContextManifestRow>(
      this.pool,
      'SELECT manifest_json, content_sha256 FROM custody_context_manifests WHERE generation_context_ref = $1',
      [validated.generationContextRef],
    );
    if (!existing) {
      throw new Error(
        `Context source manifest ${validated.generationContextRef} vanished during recording`,
      );
    }
    return existing.content_sha256 === contentSha256 ? 'duplicate' : 'diverged';
  }

  async getContextManifestByGenerationContextRef(
    ref: string,
  ): Promise<ContextSourceManifest | null> {
    if (ref.trim().length === 0) {
      throw new Error('Context source manifest store requires a non-empty generation context ref');
    }
    const row = await queryOne<ContextManifestRow>(
      this.pool,
      'SELECT manifest_json, content_sha256 FROM custody_context_manifests WHERE generation_context_ref = $1',
      [ref],
    );
    return row ? validateContextSourceManifest(row.manifest_json) : null;
  }

  /**
   * Apply the operator-owned retention bound. Time-based rather than a row cap
   * so a busy hour cannot silently truncate an older audit trail (design §5).
   */
  async pruneExpired(): Promise<number> {
    const nowMs = this.now();
    this.lastPrunedDayBucket = Math.floor(nowMs / MILLISECONDS_PER_DAY);
    const horizonMs = nowMs - this.retentionMs;
    const result = await executeQuery(
      this.pool,
      'DELETE FROM custody_snapshots WHERE classified_at_ms < $1',
      [horizonMs],
    );
    // The manifest shares the snapshot's horizon: a turn's two custody records
    // must expire together, or an audit would find one half of a chain.
    await executeQuery(
      this.pool,
      'DELETE FROM custody_context_manifests WHERE recorded_at_ms < $1',
      [horizonMs],
    );
    return result.rowCount ?? 0;
  }

  /**
   * Retention is a horizon, not a per-write sweep: pruning once per UTC day is
   * enough to hold the bound. The first write of a day only starts it: a turn
   * waits for that write, and a failed clean-up must not make it look lost. The
   * bucket is a unit conversion, not a tuning value.
   */
  private pruneExpiredOncePerDay(): void {
    const dayBucket = Math.floor(this.now() / MILLISECONDS_PER_DAY);
    if (this.lastPrunedDayBucket === dayBucket) return;
    void runWithPostgresDeadline(CLEAN_UP_MS, () => this.pruneExpired()).catch((error: unknown) => {
      log.error('Clean-up of expired custody records failed', { error });
    });
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }
}
