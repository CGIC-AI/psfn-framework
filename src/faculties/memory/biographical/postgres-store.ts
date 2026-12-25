import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { normalizeBiographicalCandidatePolicy } from '../../../system/config/biographical-candidate-policy.js';

import {
  ensurePostgresSchemaWithAdvisoryLock,
  withPostgresClient,
} from '../../../persistence/postgres.js';
import {
  POSTGRES_BIOGRAPHICAL_PROFILE_MIGRATION_ADVISORY_LOCK,
  POSTGRES_BIOGRAPHICAL_PROFILE_MIGRATIONS,
} from '../../../persistence/postgres/biographical-profile-migrations.js';
import {
  deserializeClaim,
  finalizeBiographicalClaim,
  assertCompatibleSupersession,
  prepareBiographicalClaim,
  prepareBiographicalGrant,
  reevaluateClaimEffective,
  serializeClaim,
  type BiographicalClaimListOptions,
  type BiographicalCandidateListOptions,
  type BiographicalCandidateTransitionInput,
  type BiographicalCandidateWriteInput,
  type BiographicalClaimWriteInput,
  type BiographicalGrantRevokeInput,
  type BiographicalGrantWriteInput,
  type BiographicalProfileStorePort,
  type BiographicalSupersessionInput,
  type BiographicalSupersessionResult,
  type BiographicalTransitionInput,
  type PreparedBiographicalClaim,
  applyClaimPortability,
  assertClaimTransition,
  type BiographicalPortabilityInput,
} from './store-port.js';
import {
  assertCandidateClaimBinding,
  assertCandidateListLimit,
  assertCandidateStages,
  deserializeCandidate,
  prepareBiographicalCandidate,
  serializeCandidate,
  transitionBiographicalCandidate,
} from './candidate-state.js';
import {
  assertGrantRecord,
  BiographicalLifecycleError,
} from './kernel.js';
import type {
  BiographicalClaim,
  BiographicalCandidateRecord,
  BiographicalClaimStatus,
  BiographicalSensitivityGrant,
  BiographicalSubjectRef,
} from './types.js';
import {
  assertBiographyStage,
  assertStageCursorKey,
  deserializeStageCursor,
  type BiographyStage,
  type BiographyStageCursor,
  type BiographyStageCursorWriteInput,
} from './stage-cursor.js';
import {
  deserializeBiographicalRebuildRequest,
  prepareBiographicalRebuilds,
  settleBiographicalRebuilds,
} from './lifecycle.js';
import type {
  BiographicalRebuildEnqueueInput,
  BiographicalRebuildEnqueueOptions,
  BiographicalRebuildEnqueueResult,
  BiographicalRebuildListOptions,
  BiographicalRebuildRequest,
} from './rebuild-contracts.js';
import {
  deserializeBiographicalReviewAudit,
  prepareBiographicalReviewAudit,
  type BiographicalReviewAuditInput,
  type BiographicalReviewAuditRecord,
} from './review-audit.js';

interface ClaimRow {
  claim_json: string;
}

interface CandidateRow {
  id: string;
  claim_id: string;
  claim_digest: string;
  source_set_digest: string;
  stage: string;
  revision: string | number;
  automata_run_id: string;
  policy_digest: string;
  candidate_json: unknown;
}

interface GrantRow {
  grant_json: string;
}

interface RebuildRow {
  rebuild_json: unknown;
}

interface ReviewAuditRow {
  audit_json: unknown;
}

interface StageCursorRow {
  stage: string;
  cursor_key: string;
  observed_digest: string;
  observed_at: string | Date;
  source_scan: unknown;
}

function deserializeCandidateRow(row: CandidateRow): BiographicalCandidateRecord {
  const candidate = deserializeCandidate(row.candidate_json);
  if (
    row.id !== candidate.id
    || row.claim_id !== candidate.claimId
    || row.claim_digest !== candidate.claimDigest
    || row.source_set_digest !== candidate.sourceSetDigest
    || row.stage !== candidate.stage
    || Number(row.revision) !== candidate.revision
    || row.automata_run_id !== candidate.automataRunId
    || row.policy_digest !== candidate.policyDigest
  ) {
    throw new Error('stored biography candidate columns contradict its canonical envelope');
  }
  return candidate;
}

function subjectColumns(subject: BiographicalSubjectRef): {
  subjectKind: string;
  subjectId: string;
  subjectVersion: number;
} {
  return subject.kind === 'companion'
    ? {
      subjectKind: 'companion',
      subjectId: subject.companionId,
      subjectVersion: subject.subjectVersion,
    }
    : {
      subjectKind: 'contact',
      subjectId: subject.contactId,
      subjectVersion: subject.subjectVersion,
    };
}

/**
 * Postgres adapter for {@link BiographicalProfileStorePort}. All deterministic
 * validation/canonicalization/digest/sensitivity behavior is shared with the
 * in-memory adapter through the store-port helpers; this class is SQL storage.
 * The factory runs the idempotent {@link POSTGRES_BIOGRAPHICAL_PROFILE_MIGRATIONS}.
 */
export class PostgresBiographicalProfileStore implements BiographicalProfileStorePort {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => Date = () => new Date(),
    private readonly client?: PoolClient,
  ) {}

  private async queryRows<T extends QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<T[]> {
    const result = await (this.client ?? this.pool).query<T>(text, [...values]);
    return result.rows;
  }

  private async queryOne<T extends QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<T | undefined> {
    return (await this.queryRows<T>(text, values))[0];
  }

  private async inTransaction<T>(
    operation: (store: PostgresBiographicalProfileStore, client: PoolClient) => Promise<T>,
  ): Promise<T> {
    if (this.client !== undefined) return await operation(this, this.client);
    return await withPostgresClient(this.pool, async client => await operation(
      new PostgresBiographicalProfileStore(this.pool, this.now, client),
      client,
    ));
  }

  private async readClaim(id: string): Promise<BiographicalClaim> {
    const row = await this.queryOne<ClaimRow>(
      'SELECT claim_json FROM biographical_claims WHERE id = $1',
      [id],
    );
    if (!row) throw new Error(`biographical claim not found: ${id}`);
    return deserializeClaim(row.claim_json);
  }

  private async findGrantsByDigests(
    claimDigest: string,
    sourceSetDigest: string,
  ): Promise<BiographicalSensitivityGrant[]> {
    const rows = await this.queryRows<GrantRow>(
      `SELECT grant_json FROM biographical_grants
       WHERE claim_digest = $1 AND source_set_digest = $2`,
      [claimDigest, sourceSetDigest],
    );
    return rows.map(row => assertGrantRecord(row.grant_json));
  }

  private async projectClaimAtReadTime(claim: BiographicalClaim, now: Date): Promise<BiographicalClaim> {
    const grants = await this.findGrantsByDigests(claim.claimDigest, claim.sourceSetDigest);
    return reevaluateClaimEffective(claim, grants, now);
  }

  /** One grant query for the whole list; one per claim floods the small authority pool. */
  private async projectClaimsAtReadTime(
    claims: readonly BiographicalClaim[],
    now: Date,
  ): Promise<BiographicalClaim[]> {
    if (claims.length === 0) return [];
    const rows = await this.queryRows<GrantRow & { claim_digest: string; source_set_digest: string }>(
      `SELECT claim_digest, source_set_digest, grant_json FROM biographical_grants
       WHERE (claim_digest, source_set_digest) IN (
         SELECT * FROM unnest($1::text[], $2::text[])
       )`,
      [claims.map(claim => claim.claimDigest), claims.map(claim => claim.sourceSetDigest)],
    );
    const pairKey = (claimDigest: string, sourceSetDigest: string): string => (
      JSON.stringify([claimDigest, sourceSetDigest])
    );
    const grantsByPair = new Map<string, BiographicalSensitivityGrant[]>();
    for (const row of rows) {
      const key = pairKey(row.claim_digest, row.source_set_digest);
      const grants = grantsByPair.get(key) ?? [];
      grants.push(assertGrantRecord(row.grant_json));
      grantsByPair.set(key, grants);
    }
    return claims.map(claim => reevaluateClaimEffective(
      claim,
      grantsByPair.get(pairKey(claim.claimDigest, claim.sourceSetDigest)) ?? [],
      now,
    ));
  }

  private async insertClaimRow(claim: BiographicalClaim, now: Date): Promise<void> {
    const { subjectKind, subjectId, subjectVersion } = subjectColumns(claim.subject);
    const nowIso = now.toISOString();
    await (this.client ?? this.pool).query(
      `INSERT INTO biographical_claims
        (id, claim_digest, source_set_digest, schema_version, subject_kind,
         subject_id, subject_version, kind, status, effective_sensitivity,
         supersedes_claim_id, claim_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)`,
      [
        claim.id,
        claim.claimDigest,
        claim.sourceSetDigest,
        claim.schemaVersion,
        subjectKind,
        subjectId,
        subjectVersion,
        claim.kind,
        claim.status,
        claim.effectiveSensitivity,
        claim.supersedesClaimId ?? null,
        serializeClaim(claim),
        nowIso,
        nowIso,
      ],
    );
  }

  async writeCandidate(
    input: BiographicalCandidateWriteInput,
  ): Promise<BiographicalCandidateRecord> {
    if ((input.claim as { readonly status?: unknown }).status !== undefined) {
      throw new Error('biography candidate callers cannot choose claim status');
    }
    const policy = normalizeBiographicalCandidatePolicy(input.policy);
    const now = input.claim.now ?? this.now();
    return await this.inTransaction(async (store, client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('biographical-candidates'), hashtext('capacity'))`,
      );
      const counts = await client.query<{ pending_count: string; run_count: string }>(
        `SELECT
           COUNT(*) FILTER (WHERE stage IN ('automata_synthesis', 'companion_review'))::text AS pending_count,
           COUNT(*) FILTER (
             WHERE automata_run_id = $1
           )::text AS run_count
         FROM biographical_candidates`,
        [input.automataRunId],
      );
      const count = counts.rows[0];
      if (Number(count?.pending_count ?? '0') >= policy.budgets.maxPendingCandidates) {
        throw new Error('biography candidate pending budget exhausted');
      }
      if (
        Number(count?.run_count ?? '0')
        >= policy.budgets.maxCandidatesPerAutomataRun
      ) {
        throw new Error('biography candidate automata run budget exhausted');
      }
      const prepared = prepareBiographicalClaim({
        ...input.claim,
        status: 'candidate',
        now,
      });
      const grants = await store.findGrantsByDigests(
        prepared.claimDigest,
        prepared.sourceSetDigest,
      );
      const claim = finalizeBiographicalClaim(prepared, grants, now);
      const candidate = prepareBiographicalCandidate({
        claim,
        automataRunId: input.automataRunId,
        automataAuthorityRef: input.automataAuthorityRef,
        policy,
        now,
        ...(input.supersedesCandidateId !== undefined
          ? { supersedesCandidateId: input.supersedesCandidateId }
          : {}),
        ...(input.socialContext !== undefined ? { socialContext: input.socialContext } : {}),
        ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      });
      await store.insertClaimRowClient(client, claim, now);
      await client.query(
        `INSERT INTO biographical_candidates
          (id, claim_id, claim_digest, source_set_digest, stage, revision,
           automata_run_id, policy_digest, candidate_json, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
        [
          candidate.id,
          candidate.claimId,
          candidate.claimDigest,
          candidate.sourceSetDigest,
          candidate.stage,
          candidate.revision,
          candidate.automataRunId,
          candidate.policyDigest,
          serializeCandidate(candidate),
          candidate.createdAt,
          candidate.updatedAt,
        ],
      );
      return candidate;
    });
  }

  async getCandidate(id: string): Promise<BiographicalCandidateRecord | undefined> {
    const row = await this.queryOne<CandidateRow>(
      `SELECT id, claim_id, claim_digest, source_set_digest, stage, revision,
              automata_run_id, policy_digest, candidate_json
       FROM biographical_candidates WHERE id = $1`,
      [id],
    );
    if (!row) return undefined;
    const candidate = deserializeCandidateRow(row);
    assertCandidateClaimBinding(candidate, await this.readClaim(candidate.claimId));
    return candidate;
  }

  /**
   * Advisory pending-budget read (a18qq). Deliberately takes NO advisory lock
   * and no transaction: it is a hint for the caller's spend decision, never the
   * admission decision. `writeCandidate` re-counts the identical predicate
   * under `pg_advisory_xact_lock` and is what actually admits or refuses.
   * Counts only active automated pipeline stages (`automata_synthesis`,
   * `companion_review`) so an unreviewed `human_review` backlog cannot halt
   * fleet-wide synthesis.
   */
  async countPendingCandidates(): Promise<number> {
    const row = await this.queryOne<{ pending_count: string }>(
      `SELECT COUNT(*) FILTER (
         WHERE stage IN ('automata_synthesis', 'companion_review')
       )::text AS pending_count
       FROM biographical_candidates`,
    );
    return Number(row?.pending_count ?? '0');
  }

  async listCandidates(
    options: BiographicalCandidateListOptions,
  ): Promise<BiographicalCandidateRecord[]> {
    const limit = assertCandidateListLimit(options.limit);
    const filters: string[] = [];
    const values: unknown[] = [];
    if (options.stages !== undefined) {
      values.push(assertCandidateStages(options.stages));
      filters.push(`stage = ANY($${values.length}::text[])`);
    }
    if (options.claimDigest !== undefined) {
      values.push(options.claimDigest);
      filters.push(`claim_digest = $${values.length}`);
    }
    if (options.claimIds !== undefined) {
      values.push(options.claimIds);
      filters.push(`claim_id = ANY($${values.length}::text[])`);
    }
    if (options.automataRunId !== undefined) {
      values.push(options.automataRunId);
      filters.push(`automata_run_id = $${values.length}`);
    }
    values.push(limit, options.offset ?? 0);
    const rows = await this.queryRows<CandidateRow>(
      `SELECT id, claim_id, claim_digest, source_set_digest, stage, revision,
              automata_run_id, policy_digest, candidate_json
       FROM biographical_candidates
       ${filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : ''}
       ORDER BY created_at ASC, id ASC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    return rows.map(deserializeCandidateRow);
  }

  async transitionCandidate(
    input: BiographicalCandidateTransitionInput,
  ): Promise<BiographicalCandidateRecord> {
    const now = input.now ?? this.now();
    return await this.inTransaction(async (_store, client) => {
      const candidateResult = await client.query<CandidateRow>(
        `SELECT id, claim_id, claim_digest, source_set_digest, stage, revision,
                automata_run_id, policy_digest, candidate_json
         FROM biographical_candidates WHERE id = $1 FOR UPDATE`,
        [input.candidateId],
      );
      const candidateRow = candidateResult.rows[0];
      if (!candidateRow) throw new Error(`biography candidate not found: ${input.candidateId}`);
      const candidate = deserializeCandidateRow(candidateRow);
      const claimResult = await client.query<ClaimRow>(
        'SELECT claim_json FROM biographical_claims WHERE id = $1 FOR UPDATE',
        [candidate.claimId],
      );
      const claimRow = claimResult.rows[0];
      if (!claimRow) throw new Error(`biographical claim not found: ${candidate.claimId}`);
      const claim = deserializeClaim(claimRow.claim_json);
      const updated = transitionBiographicalCandidate({
        candidate,
        claim,
        expectedRevision: input.expectedRevision,
        to: input.to,
        receipts: input.receipts,
        ...(input.policy !== undefined ? { policy: input.policy } : {}),
        now,
      });
      if (updated.stage === 'active') {
        assertClaimTransition(claim, 'active', now);
        const active = applyClaimPortability(
          { ...claim, status: 'active', lastSourceValidatedAt: now.toISOString() },
          input.portabilityScope ?? 'origin_only',
          now,
        );
        const claimUpdate = await client.query(
          `UPDATE biographical_claims
           SET status = 'active', claim_json = $2::jsonb, updated_at = $3
           WHERE id = $1`,
          [active.id, serializeClaim(active), now.toISOString()],
        );
        if (claimUpdate.rowCount !== 1) {
          throw new Error('biography candidate activation did not update exactly one claim');
        }
      }
      const candidateUpdate = await client.query(
        `UPDATE biographical_candidates
         SET stage = $2, revision = $3, candidate_json = $4::jsonb, updated_at = $5
         WHERE id = $1`,
        [updated.id, updated.stage, updated.revision, serializeCandidate(updated), updated.updatedAt],
      );
      if (candidateUpdate.rowCount !== 1) {
        throw new Error('biography candidate transition did not update exactly one candidate');
      }
      return updated;
    });
  }

  private async reevaluateClaimsForDigests(
    claimDigest: string,
    sourceSetDigest: string,
    now: Date,
  ): Promise<void> {
    await this.inTransaction(async (store, client) => {
      const result = await client.query<ClaimRow>(
        `SELECT claim_json FROM biographical_claims
         WHERE claim_digest = $1 AND source_set_digest = $2 FOR UPDATE`,
        [claimDigest, sourceSetDigest],
      );
      const grants = await store.findGrantsByDigests(claimDigest, sourceSetDigest);
      for (const row of result.rows) {
        const claim = deserializeClaim(row.claim_json);
        const updated = reevaluateClaimEffective(claim, grants, now);
        if (updated !== claim) {
          await client.query(
            `UPDATE biographical_claims SET
               status = $2, effective_sensitivity = $3, claim_json = $4::jsonb, updated_at = $5
             WHERE id = $1`,
            [
              updated.id,
              updated.status,
              updated.effectiveSensitivity,
              serializeClaim(updated),
              now.toISOString(),
            ],
          );
        }
      }
    });
  }

  async writeClaim(input: BiographicalClaimWriteInput): Promise<BiographicalClaim> {
    const now = input.now ?? new Date();
    const prepared: PreparedBiographicalClaim = prepareBiographicalClaim(input);
    const grants = await this.findGrantsByDigests(prepared.claimDigest, prepared.sourceSetDigest);
    const claim = finalizeBiographicalClaim(prepared, grants, now);
    await this.insertClaimRow(claim, now);
    return claim;
  }

  async getClaim(id: string): Promise<BiographicalClaim | undefined> {
    const row = await this.queryOne<ClaimRow>(
      'SELECT claim_json FROM biographical_claims WHERE id = $1',
      [id],
    );
    return row
      ? await this.projectClaimAtReadTime(deserializeClaim(row.claim_json), this.now())
      : undefined;
  }

  async listClaims(options: BiographicalClaimListOptions = {}): Promise<BiographicalClaim[]> {
    return await this.listClaimsWithBindings(options);
  }

  private async listClaimsWithBindings(
    options: BiographicalClaimListOptions,
  ): Promise<BiographicalClaim[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (options.subject !== undefined) {
      const { subjectKind, subjectId, subjectVersion } = subjectColumns(options.subject);
      params.push(subjectKind, subjectId, subjectVersion);
      conditions.push(
        `subject_kind = $${params.length - 2}
         AND subject_id = $${params.length - 1}
         AND subject_version = $${params.length}`,
      );
    }
    if (options.subjects !== undefined) {
      const subjects = options.subjects.map(subjectColumns);
      params.push(
        subjects.map(subject => subject.subjectKind),
        subjects.map(subject => subject.subjectId),
        subjects.map(subject => subject.subjectVersion),
      );
      conditions.push(
        `(subject_kind, subject_id, subject_version) IN (
           SELECT * FROM unnest(
             $${params.length - 2}::text[], $${params.length - 1}::text[], $${params.length}::bigint[]
           )
         )`,
      );
    }
    if (options.relatedSubject !== undefined) {
      const { subjectKind, subjectId, subjectVersion } = subjectColumns(options.relatedSubject);
      params.push(subjectKind, subjectId, subjectVersion);
      const idField = options.relatedSubject.kind === 'companion' ? 'companionId' : 'contactId';
      conditions.push(
        `claim_json->'relatedSubject'->>'kind' = $${params.length - 2}
         AND claim_json->'relatedSubject'->>'${idField}' = $${params.length - 1}
         AND (claim_json->'relatedSubject'->>'subjectVersion')::bigint = $${params.length}`,
      );
    }
    if (options.anySubjectIdentity !== undefined) {
      const identity = options.anySubjectIdentity;
      const idField = identity.kind === 'companion' ? 'companionId' : 'contactId';
      params.push(
        identity.kind,
        identity.kind === 'companion' ? identity.companionId : identity.contactId,
      );
      // Identity only, never subject version: one canonical person keeps one
      // biography across merges and stored subject revisions.
      conditions.push(
        `((subject_kind = $${params.length - 1} AND subject_id = $${params.length})
          OR (claim_json->'relatedSubject'->>'kind' = $${params.length - 1}
             AND claim_json->'relatedSubject'->>'${idField}' = $${params.length}))`,
      );
    }
    if (options.kind !== undefined) {
      params.push(options.kind);
      conditions.push(`kind = $${params.length}`);
    }
    if (options.status !== undefined) {
      params.push(options.status);
      conditions.push(`status = $${params.length}`);
    }
    if (options.includeTerminal !== true) {
      conditions.push(`status NOT IN ('superseded', 'revoked')`);
    }
    if (
      options.limit !== undefined
      && (!Number.isSafeInteger(options.limit) || options.limit < 1)
    ) {
      throw new Error('biographical claim list limit must be a positive integer');
    }
    if (
      options.offset !== undefined
      && (!Number.isSafeInteger(options.offset) || options.offset < 0)
    ) {
      throw new Error('biographical claim list offset must be a non-negative integer');
    }
    let paginationClause = '';
    if (options.limit !== undefined) {
      params.push(options.limit);
      paginationClause = `LIMIT $${params.length}`;
    }
    if (options.offset !== undefined) {
      params.push(options.offset);
      paginationClause += ` OFFSET $${params.length}`;
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await this.queryRows<ClaimRow>(
      `SELECT claim_json FROM biographical_claims ${where}
       ORDER BY created_at ASC, id ASC ${paginationClause}`,
      params,
    );
    return await this.projectClaimsAtReadTime(
      rows.map(row => deserializeClaim(row.claim_json)),
      this.now(),
    );
  }

  async supersedeClaim(
    input: BiographicalSupersessionInput,
  ): Promise<BiographicalSupersessionResult> {
    const now = input.now ?? new Date();
    return await this.inTransaction(async (store, client) => {
      const priorRow = await client.query<ClaimRow>(
        'SELECT claim_json FROM biographical_claims WHERE id = $1 FOR UPDATE',
        [input.supersededClaimId],
      );
      const prior = priorRow.rows.at(0);
      if (!prior) throw new Error(`biographical claim not found: ${input.supersededClaimId}`);
      const priorClaim = deserializeClaim(prior.claim_json);
      if (priorClaim.status === 'superseded' || priorClaim.status === 'revoked') {
        throw new BiographicalLifecycleError(
          `claim ${input.supersededClaimId} is already terminal (${priorClaim.status})`,
        );
      }
      const prepared = prepareBiographicalClaim({
        id: randomUUID(),
        subject: input.subject,
        ...(input.relatedSubject !== undefined ? { relatedSubject: input.relatedSubject } : {}),
        kind: input.kind,
        value: input.value,
        basis: input.basis,
        ...(input.proposedSensitivity !== undefined
          ? { proposedSensitivity: input.proposedSensitivity }
          : {}),
        confidence: input.confidence,
        sources: input.sources,
        ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
        ...(input.validTo !== undefined ? { validTo: input.validTo } : {}),
        ...(input.depthDecision !== undefined ? { depthDecision: input.depthDecision } : {}),
        status: 'candidate',
        supersedesClaimId: input.supersededClaimId,
        now,
      });
      assertCompatibleSupersession(priorClaim, prepared);
      const grants = await store.findGrantsByDigests(prepared.claimDigest, prepared.sourceSetDigest);
      const superseding = finalizeBiographicalClaim(prepared, grants, now);
      const superseded: BiographicalClaim = {
        ...priorClaim,
        status: 'superseded' as BiographicalClaimStatus,
        lastSourceValidatedAt: now.toISOString(),
      };
      await client.query(
        `UPDATE biographical_claims SET
           status = $2, claim_json = $3::jsonb, updated_at = $4
         WHERE id = $1`,
        [
          superseded.id,
          superseded.status,
          serializeClaim(superseded),
          now.toISOString(),
        ],
      );
      await store.insertClaimRowClient(client, superseding, now);
      return { superseded, superseding };
    });
  }

  private async insertClaimRowClient(
    client: PoolClient,
    claim: BiographicalClaim,
    now: Date,
  ): Promise<void> {
    const { subjectKind, subjectId, subjectVersion } = subjectColumns(claim.subject);
    const nowIso = now.toISOString();
    await client.query(
      `INSERT INTO biographical_claims
        (id, claim_digest, source_set_digest, schema_version, subject_kind,
         subject_id, subject_version, kind, status, effective_sensitivity,
         supersedes_claim_id, claim_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)`,
      [
        claim.id,
        claim.claimDigest,
        claim.sourceSetDigest,
        claim.schemaVersion,
        subjectKind,
        subjectId,
        subjectVersion,
        claim.kind,
        claim.status,
        claim.effectiveSensitivity,
        claim.supersedesClaimId ?? null,
        serializeClaim(claim),
        nowIso,
        nowIso,
      ],
    );
  }

  async transitionClaim(input: BiographicalTransitionInput): Promise<BiographicalClaim> {
    const now = input.now ?? new Date();
    return await this.inTransaction(async (_store, client) => {
      const row = await client.query<ClaimRow>(
        'SELECT claim_json FROM biographical_claims WHERE id = $1 FOR UPDATE',
        [input.claimId],
      );
      const current = row.rows.at(0);
      if (!current) throw new Error(`biographical claim not found: ${input.claimId}`);
      const claim = deserializeClaim(current.claim_json);
      assertClaimTransition(claim, input.to, now);
      const updated: BiographicalClaim = {
        ...claim,
        status: input.to,
        lastSourceValidatedAt: now.toISOString(),
      };
      await client.query(
        `UPDATE biographical_claims SET
           status = $2, claim_json = $3::jsonb, updated_at = $4
         WHERE id = $1`,
        [updated.id, updated.status, serializeClaim(updated), now.toISOString()],
      );
      return updated;
    });
  }

  async setClaimPortability(input: BiographicalPortabilityInput): Promise<BiographicalClaim> {
    const now = input.now ?? this.now();
    return await this.inTransaction(async (_store, client) => {
      const row = await client.query<ClaimRow>(
        'SELECT claim_json FROM biographical_claims WHERE id = $1 FOR UPDATE',
        [input.claimId],
      );
      const current = row.rows.at(0);
      if (!current) throw new Error(`biographical claim not found: ${input.claimId}`);
      const updated = applyClaimPortability(
        deserializeClaim(current.claim_json),
        input.portabilityScope,
        now,
      );
      await client.query(
        'UPDATE biographical_claims SET claim_json = $2::jsonb, updated_at = $3 WHERE id = $1',
        [updated.id, serializeClaim(updated), now.toISOString()],
      );
      return updated;
    });
  }

  async recordGrant(input: BiographicalGrantWriteInput): Promise<BiographicalSensitivityGrant> {
    const { id, grant } = prepareBiographicalGrant(input);
    const fullGrant: BiographicalSensitivityGrant = { id, ...grant };
    await this.inTransaction(async (store, client) => {
      await client.query(
        `INSERT INTO biographical_grants
          (id, claim_digest, source_set_digest, schema_version, policy_version,
           granted_sensitivity, granted_at, expires_at, revoked_at, grant_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, $9::jsonb)`,
        [
          id,
          grant.claimDigest,
          grant.sourceSetDigest,
          grant.schemaVersion,
          grant.policyVersion,
          grant.grantedSensitivity,
          grant.grantedAt,
          grant.expiresAt ?? null,
          JSON.stringify(fullGrant),
        ],
      );
      await store.reevaluateClaimsForDigests(
        grant.claimDigest,
        grant.sourceSetDigest,
        input.now ?? new Date(),
      );
    });
    return fullGrant;
  }

  async listGrants(claimDigests: readonly string[]): Promise<BiographicalSensitivityGrant[]> {
    if (claimDigests.length === 0) return [];
    const rows = await this.queryRows<GrantRow>(
      'SELECT grant_json FROM biographical_grants WHERE claim_digest = ANY($1::text[])',
      [claimDigests],
    );
    return rows.map(row => assertGrantRecord(row.grant_json));
  }

  async revokeGrant(
    grantId: string,
    input: BiographicalGrantRevokeInput,
  ): Promise<BiographicalSensitivityGrant> {
    const reason = input.reason.trim();
    if (reason.length === 0) throw new Error('revoke reason must be non-empty');
    const now = input.now ?? new Date();
    return await this.inTransaction(async (store, client) => {
      const row = await client.query<{ grant_json: string }>(
        'SELECT grant_json FROM biographical_grants WHERE id = $1 FOR UPDATE',
        [grantId],
      );
      const current = row.rows.at(0);
      if (!current) throw new Error(`biographical grant not found: ${grantId}`);
      const grant = assertGrantRecord(current.grant_json);
      if (grant.revokedAt !== undefined) {
        throw new Error(`biographical grant ${grantId} is already revoked`);
      }
      const next: BiographicalSensitivityGrant = {
        ...grant,
        revokedAt: now.toISOString(),
        revokedReason: reason,
      };
      await client.query(
        `UPDATE biographical_grants SET revoked_at = $2, grant_json = $3::jsonb WHERE id = $1`,
        [grantId, next.revokedAt, JSON.stringify(next)],
      );
      await store.reevaluateClaimsForDigests(next.claimDigest, next.sourceSetDigest, now);
      return next;
    });
  }

  async getGrant(grantId: string): Promise<BiographicalSensitivityGrant | undefined> {
    const row = await this.queryOne<{ grant_json: string }>(
      'SELECT grant_json FROM biographical_grants WHERE id = $1',
      [grantId],
    );
    return row ? assertGrantRecord(row.grant_json) : undefined;
  }

  async enqueueRebuilds(
    rebuilds: readonly BiographicalRebuildEnqueueInput[],
    options: BiographicalRebuildEnqueueOptions,
  ): Promise<BiographicalRebuildEnqueueResult[]> {
    if (rebuilds.length === 0) return [];
    const requests = prepareBiographicalRebuilds(rebuilds, options);
    // A broken claim asks again on every message, so nearly every request is
    // known already or finds the queue full. Neither writes anything: only a
    // request that would get a place takes the lock and is settled again.
    const expected = await this.settleRebuilds(requests, options.maxPending);
    if (!expected.some(({ status }) => status === 'queued')) return expected;
    return await this.inTransaction(async (store, client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('biographical-rebuild-queue'), hashtext('capacity'))`,
      );
      const settled = await store.settleRebuilds(requests, options.maxPending);
      await store.insertRebuilds(settled.flatMap(({ status, request }) => (
        status === 'queued' && request !== undefined ? [request] : []
      )));
      return settled;
    });
  }

  private async settleRebuilds(
    requests: readonly BiographicalRebuildRequest[],
    maxPending: number,
  ): Promise<BiographicalRebuildEnqueueResult[]> {
    const queue = await this.queryOne<{ pending: string; known: Record<string, unknown> | null }>(
      `SELECT
         (SELECT COUNT(*)::text FROM biographical_rebuild_queue
          WHERE status = 'pending') AS pending,
         (SELECT jsonb_object_agg(id, rebuild_json) FROM biographical_rebuild_queue
          WHERE id = ANY($1::text[])) AS known`,
      [requests.map(request => request.id)],
    );
    return settleBiographicalRebuilds({
      requests,
      known: new Map(Object.entries(queue?.known ?? {}).map(
        ([id, stored]) => [id, deserializeBiographicalRebuildRequest(stored)],
      )),
      pending: Number(queue?.pending ?? '0'),
      maxPending,
    });
  }

  private async insertRebuilds(requests: readonly BiographicalRebuildRequest[]): Promise<void> {
    if (requests.length === 0) return;
    const subjects = requests.map(request => subjectColumns(request.subject));
    await (this.client ?? this.pool).query(
      `INSERT INTO biographical_rebuild_queue
        (id, claim_id, subject_kind, subject_id, subject_version, kind, reason,
         status, rebuild_json, queued_at)
       SELECT * FROM unnest(
         $1::text[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[],
         $8::text[], $9::jsonb[], $10::timestamptz[]
       )`,
      [
        requests.map(request => request.id),
        requests.map(request => request.claimId),
        subjects.map(subject => subject.subjectKind),
        subjects.map(subject => subject.subjectId),
        subjects.map(subject => subject.subjectVersion),
        requests.map(request => request.kind),
        requests.map(request => request.reason),
        requests.map(request => request.status),
        requests.map(request => JSON.stringify(request)),
        requests.map(request => request.queuedAt),
      ],
    );
  }

  async listRebuilds(options: BiographicalRebuildListOptions): Promise<BiographicalRebuildRequest[]> {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new Error('biographical rebuild list limit must be a positive integer');
    }
    const params: unknown[] = [options.limit];
    const conditions: string[] = [];
    if (options.status !== undefined) {
      params.push(options.status);
      conditions.push(`status = $${params.length}`);
    }
    if (options.claimIds !== undefined) {
      params.push(options.claimIds);
      conditions.push(`claim_id = ANY($${params.length}::text[])`);
    }
    const whereClause = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;
    const rows = await this.queryRows<RebuildRow>(
      `SELECT rebuild_json FROM (
         SELECT id, queued_at, rebuild_json, ROW_NUMBER() OVER (
           ${options.claimIds === undefined ? '' : 'PARTITION BY claim_id'}
           ORDER BY queued_at ASC, id ASC
         ) AS position
         FROM biographical_rebuild_queue ${whereClause}
       ) AS request
       WHERE position <= $1 ORDER BY queued_at ASC, id ASC`,
      params,
    );
    return rows.map(row => deserializeBiographicalRebuildRequest(row.rebuild_json));
  }

  async completeRebuild(
    id: string,
    completion: NonNullable<BiographicalRebuildRequest['completion']>,
    now: Date,
  ): Promise<BiographicalRebuildRequest> {
    return await this.inTransaction(async (_store, client) => {
      const result = await client.query<RebuildRow>(
        'SELECT rebuild_json FROM biographical_rebuild_queue WHERE id = $1 FOR UPDATE',
        [id],
      );
      const stored = result.rows.at(0)?.rebuild_json;
      if (stored === undefined) throw new Error(`biographical rebuild not found: ${id}`);
      const current = deserializeBiographicalRebuildRequest(stored);
      if (current.status !== 'pending') {
        throw new Error(`biographical rebuild ${id} is already completed`);
      }
      const completed: BiographicalRebuildRequest = {
        ...current,
        status: 'completed',
        completion,
        completedAt: now.toISOString(),
      };
      await client.query(
        `UPDATE biographical_rebuild_queue
         SET status = 'completed', rebuild_json = $2::jsonb, completed_at = $3
         WHERE id = $1`,
        [id, JSON.stringify(completed), completed.completedAt],
      );
      return completed;
    });
  }

  async runClaimTransaction<T>(
    subject: BiographicalSubjectRef,
    kind: BiographicalClaim['kind'],
    operation: (store: BiographicalProfileStorePort) => Promise<T>,
  ): Promise<T> {
    if (this.client !== undefined) return await operation(this);
    const columns = subjectColumns(subject);
    const subjectKey = `${columns.subjectKind}:${columns.subjectId}:${columns.subjectVersion}`;
    return await this.inTransaction(async (store, client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [subjectKey, '*'],
      );
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [subjectKey, kind],
      );
      return await operation(store);
    });
  }

  async getStageCursor(
    stage: BiographyStage,
    cursorKey: string,
  ): Promise<BiographyStageCursor | undefined> {
    const row = await this.queryOne<StageCursorRow>(
      `SELECT stage, cursor_key, observed_digest, observed_at, source_scan
       FROM biographical_stage_cursors WHERE stage = $1 AND cursor_key = $2`,
      [assertBiographyStage(stage), assertStageCursorKey(cursorKey)],
    );
    if (!row) return undefined;
    return deserializeStageCursor({
      stage: row.stage,
      cursorKey: row.cursor_key,
      observedDigest: row.observed_digest,
      observedAt: new Date(row.observed_at).toISOString(),
      ...(row.source_scan === null ? {} : { sourceScan: row.source_scan }),
    });
  }

  async writeStageCursor(
    input: BiographyStageCursorWriteInput,
  ): Promise<BiographyStageCursor> {
    const cursor = deserializeStageCursor({
      ...input,
      observedAt: (input.now ?? this.now()).toISOString(),
    });
    await (this.client ?? this.pool).query(
      `INSERT INTO biographical_stage_cursors (stage, cursor_key, observed_digest, observed_at, source_scan)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (stage, cursor_key)
       DO UPDATE SET observed_digest = EXCLUDED.observed_digest, observed_at = EXCLUDED.observed_at,
         source_scan = EXCLUDED.source_scan`,
      [cursor.stage, cursor.cursorKey, cursor.observedDigest, cursor.observedAt,
        cursor.sourceScan === undefined ? null : JSON.stringify(cursor.sourceScan)],
    );
    return cursor;
  }

  async recordReviewAudit(
    input: BiographicalReviewAuditInput,
  ): Promise<BiographicalReviewAuditRecord> {
    const record = prepareBiographicalReviewAudit(input);
    await (this.client ?? this.pool).query(
      `INSERT INTO biographical_review_audits
        (id, claim_id, claim_digest, source_set_digest, action, decision, reason,
         audit_json, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [
        record.id,
        record.claimId,
        record.claimDigest,
        record.sourceSetDigest,
        record.action,
        record.decision,
        record.reason,
        JSON.stringify(record),
        record.recordedAt,
      ],
    );
    return record;
  }

  async listReviewAudits(
    claimId: string,
    limit: number,
  ): Promise<BiographicalReviewAuditRecord[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('biographical review audit limit must be a positive integer');
    }
    const rows = await this.queryRows<ReviewAuditRow>(
      `SELECT audit_json FROM biographical_review_audits
       WHERE claim_id = $1 ORDER BY recorded_at ASC, id ASC LIMIT $2`,
      [claimId, limit],
    );
    return rows.map(row => deserializeBiographicalReviewAudit(row.audit_json));
  }

  async runSubjectTransaction<T>(
    subject: BiographicalSubjectRef,
    operation: (store: BiographicalProfileStorePort) => Promise<T>,
  ): Promise<T> {
    if (this.client !== undefined) return await operation(this);
    const columns = subjectColumns(subject);
    const subjectKey = `${columns.subjectKind}:${columns.subjectId}:${columns.subjectVersion}`;
    return await this.inTransaction(async (store, client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [subjectKey, '*'],
      );
      return await operation(store);
    });
  }
}

/**
 * Create a {@link PostgresBiographicalProfileStore}, running the idempotent
 * biographical-profile migrations against the pool first. Self-contained so a
 * later tracer can wire it into composition without changing prompt behavior.
 */
export async function createPostgresBiographicalProfileStore(
  pool: Pool,
): Promise<PostgresBiographicalProfileStore> {
  await ensurePostgresSchemaWithAdvisoryLock(
    pool,
    POSTGRES_BIOGRAPHICAL_PROFILE_MIGRATIONS,
    POSTGRES_BIOGRAPHICAL_PROFILE_MIGRATION_ADVISORY_LOCK,
  );
  return new PostgresBiographicalProfileStore(pool);
}
