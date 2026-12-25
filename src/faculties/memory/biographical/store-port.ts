import { randomUUID } from 'node:crypto';

import type { SensitivityLevel } from '../../../system/trust/types.js';
import type { BiographicalCandidatePolicy } from '../../../system/config/biographical-candidate-policy.js';
import { hasExactKeys, isCanonicalIsoTimestamp } from '../../../shared/utils/types.js';
import type {
  BiographicalClaim,
  BiographicalClaimBasis,
  BiographicalClaimKind,
  BiographicalClaimSource,
  BiographicalClaimStatus,
  BiographicalClaimValue,
  BiographicalCandidateRationale,
  BiographicalCandidateRecord,
  BiographicalCandidateReceiptAuthority,
  BiographicalCandidateReceiptDecision,
  BiographicalCandidateReceiptReason,
  BiographicalCandidateSocialContext,
  BiographicalCandidateStage,
  BiographicalCollectionDepth,
  BiographicalPortabilityScope,
  BiographicalSensitivityGrant,
  BiographicalSubjectRef,
} from './types.js';
import {
  BIOGRAPHICAL_CLAIM_NORMALIZER_VERSION,
  BIOGRAPHICAL_CLAIM_SCHEMA_VERSION,
  BIOGRAPHICAL_GRANT_DECISION_REVISION,
  BIOGRAPHICAL_GRANT_SCHEMA_VERSION,
} from './types.js';
import {
  BiographicalClaimValidationError,
  assertClaimValidityRule,
  assertKnownClaimKind,
  assertRelatedSubjectShape,
  canonicalizeClaimValue,
  isValidSensitivityLevel,
} from './claim-kinds.js';
import {
  applyLoweringGrant,
  assembleCanonicalClaim,
  assertClaimBasis,
  assertClaimStatus,
  assertCollectionDepth,
  assertConfidence,
  assertGrantInput,
  assertLifecycleTransition,
  assertParticipantSet,
  assertPortabilityScope,
  assertSources,
  assertSubjectRef,
  assertValidInterval,
  computeAutomaticSensitivity,
  computeClaimDigest,
  computeSourceSetDigest,
} from './kernel.js';
import type {
  BiographyStage,
  BiographyStageCursor,
  BiographyStageCursorWriteInput,
} from './stage-cursor.js';
import type {
  BiographicalRebuildEnqueueInput,
  BiographicalRebuildEnqueueOptions,
  BiographicalRebuildEnqueueResult,
  BiographicalRebuildListOptions,
  BiographicalRebuildRequest,
} from './rebuild-contracts.js';
import type {
  BiographicalReviewAuditInput,
  BiographicalReviewAuditRecord,
} from './review-audit.js';

/**
 * Deep persistence module for the biographical profile projection. Both the
 * in-memory and Postgres adapters implement this port and share the
 * deterministic candidate/grant preparation helpers below, so persistence
 * parity is structural rather than per-adapter.
 *
 * The kernel ticket stores claims, sources, grants, lifecycle, temporal
 * validity, depth decisions, and append-only supersession. It does not render,
 * extract, or reach prompts.
 */

export interface BiographicalClaimWriteInput {
  readonly id?: string;
  readonly subject: BiographicalSubjectRef;
  readonly relatedSubject?: BiographicalSubjectRef;
  /** Exact canonical participant set for an n-ary group claim (o61vb.15). */
  readonly participants?: readonly BiographicalSubjectRef[];
  /** Reviewed portability. Defaults to `origin_only`: portability is granted, never assumed. */
  readonly portabilityScope?: BiographicalPortabilityScope;
  readonly kind: BiographicalClaimKind;
  readonly value: BiographicalClaimValue;
  readonly basis: BiographicalClaimBasis;
  readonly proposedSensitivity?: SensitivityLevel;
  readonly confidence: number;
  readonly sources: readonly BiographicalClaimSource[];
  readonly validFrom?: string;
  readonly validTo?: string;
  readonly depthDecision?: BiographicalCollectionDepth;
  /** Defaults to `candidate`. */
  readonly status?: BiographicalClaimStatus;
  /** Set by {@link BiographicalProfileStorePort.supersedeClaim}. */
  readonly supersedesClaimId?: string;
  readonly now?: Date;
}

export interface BiographicalClaimListOptions {
  readonly subject?: BiographicalSubjectRef;
  /** Matches a claim whose subject is any of these exact subjects. */
  readonly subjects?: readonly BiographicalSubjectRef[];
  readonly relatedSubject?: BiographicalSubjectRef;
  /**
   * Matches a claim whose subject OR relatedSubject is this canonical identity.
   * Contact- and companion-centered biography views need every claim one person
   * is part of, on either side of a dyad, and filtering a bounded page after the
   * fact would silently drop authorized rows. Identity only: the subject version
   * is deliberately not part of the match, because a canonical person keeps one
   * biography across merges rather than one per stored subject revision.
   */
  readonly anySubjectIdentity?:
    | { readonly kind: 'companion'; readonly companionId: string }
    | { readonly kind: 'contact'; readonly contactId: string };
  readonly kind?: BiographicalClaimKind;
  readonly status?: BiographicalClaimStatus;
  /** Include terminal (superseded/revoked) history rows. Defaults to false. */
  readonly includeTerminal?: boolean;
  /** Skip this many matching rows in the stable claim ordering. Defaults to zero. */
  readonly offset?: number;
  readonly limit?: number;
}

export interface BiographicalSupersessionInput {
  /** Existing claim to supersede. Must not already be terminal. */
  readonly supersededClaimId: string;
  readonly subject: BiographicalSubjectRef;
  readonly relatedSubject?: BiographicalSubjectRef;
  readonly participants?: readonly BiographicalSubjectRef[];
  readonly kind: BiographicalClaimKind;
  readonly value: BiographicalClaimValue;
  readonly basis: BiographicalClaimBasis;
  readonly proposedSensitivity?: SensitivityLevel;
  readonly confidence: number;
  readonly sources: readonly BiographicalClaimSource[];
  readonly validFrom?: string;
  readonly validTo?: string;
  readonly depthDecision?: BiographicalCollectionDepth;
  readonly now?: Date;
}

export interface BiographicalSupersessionResult {
  readonly superseded: BiographicalClaim;
  readonly superseding: BiographicalClaim;
}

export interface BiographicalTransitionInput {
  readonly claimId: string;
  readonly to: BiographicalClaimStatus;
  readonly now?: Date;
}

export interface BiographicalPortabilityInput {
  readonly claimId: string;
  readonly portabilityScope: BiographicalPortabilityScope;
  readonly now?: Date;
}

export interface BiographicalCandidateReceiptInput {
  readonly authority: BiographicalCandidateReceiptAuthority;
  readonly decision: BiographicalCandidateReceiptDecision;
  readonly actorAuthorityRef: string;
  readonly reason?: BiographicalCandidateReceiptReason;
}

export interface BiographicalCandidateWriteInput {
  /**
   * Neither lifecycle status nor portability is a synthesizer's to propose: a
   * staged candidate is always `candidate` + `origin_only` until a reviewer
   * decides otherwise.
   */
  readonly claim: Omit<BiographicalClaimWriteInput, 'status' | 'portabilityScope'>
    & { readonly status?: never; readonly portabilityScope?: never };
  readonly automataRunId: string;
  readonly automataAuthorityRef: string;
  readonly policy: BiographicalCandidatePolicy;
  readonly supersedesCandidateId?: string;
  readonly socialContext?: BiographicalCandidateSocialContext;
  readonly rationale?: BiographicalCandidateRationale;
}

/**
 * Bounded candidate listing. Every filter is an exact canonical value; there is
 * no free-text search, so a listing can never widen beyond the staged rows the
 * caller already has authority over.
 */
export interface BiographicalCandidateListOptions {
  readonly stages?: readonly BiographicalCandidateStage[];
  readonly claimDigest?: string;
  /**
   * Exact claim identity. A claim digest is content-scoped and can be shared by
   * several rows, so review surfaces that need the staging records of *these*
   * claims filter on the claim ids instead. A claim has at most one.
   */
  readonly claimIds?: readonly string[];
  readonly automataRunId?: string;
  readonly limit: number;
  readonly offset?: number;
}

export interface BiographicalCandidateTransitionInput {
  readonly candidateId: string;
  readonly expectedRevision: number;
  readonly to: BiographicalCandidateStage;
  readonly receipts: readonly BiographicalCandidateReceiptInput[];
  /** Required only for companion-only autoactivation; must match the creation policy digest. */
  readonly policy?: BiographicalCandidatePolicy;
  /**
   * Portability the activating reviewer grants. Honored only on the transition
   * to `active` and defaulted to `origin_only`, so a candidate can never carry
   * portability forward from an earlier stage.
   */
  readonly portabilityScope?: BiographicalPortabilityScope;
  readonly now?: Date;
}

export interface BiographicalGrantWriteInput {
  readonly claimDigest: string;
  readonly sourceSetDigest: string;
  readonly grantedSensitivity: SensitivityLevel;
  readonly authorizingActor: BiographicalSensitivityGrant['authorizingActor'];
  readonly authorityBasis: string;
  readonly reason: string;
  readonly expiresAt?: string;
  readonly now?: Date;
}

export interface BiographicalGrantRevokeInput {
  readonly reason: string;
  readonly now?: Date;
}

/**
 * Prepared claim: validated, canonicalized, digested, with automatic
 * sensitivity. Effective sensitivity is finalized once applicable grants are
 * known. Carries everything needed to persist except the id (assigned by the
 * adapter when omitted).
 */
export interface PreparedBiographicalClaim {
  readonly id: string;
  readonly subject: BiographicalSubjectRef;
  readonly relatedSubject?: BiographicalSubjectRef;
  readonly participants?: readonly BiographicalSubjectRef[];
  readonly kind: BiographicalClaimKind;
  readonly value: BiographicalClaimValue;
  readonly basis: BiographicalClaimBasis;
  readonly status: BiographicalClaimStatus;
  readonly portabilityScope: BiographicalPortabilityScope;
  readonly sources: readonly BiographicalClaimSource[];
  readonly proposedSensitivity: SensitivityLevel;
  readonly confidence: number;
  readonly claimDigest: string;
  readonly sourceSetDigest: string;
  readonly automaticSensitivity: SensitivityLevel;
  readonly synthesizedAt: string;
  readonly lastSourceValidatedAt: string;
  readonly lastEvidenceAt: string;
  readonly validFrom?: string;
  readonly validTo?: string;
  readonly supersedesClaimId?: string;
  readonly depthDecision?: BiographicalCollectionDepth;
}

/**
 * Apply a reviewed portability decision to one claim.
 *
 * Tightening to `origin_only` is always allowed and never fails: an operator or
 * a lifecycle event must always be able to stop a claim travelling, instantly.
 * Widening is the guarded direction — only an active claim whose live effective
 * sensitivity and bound subjects support the scope may become portable, so a
 * claim that drifted above `personal`, or was never activated, cannot be
 * granted portability at all.
 */
export function applyClaimPortability(
  claim: BiographicalClaim,
  scope: BiographicalPortabilityScope,
  now: Date,
): BiographicalClaim {
  if (scope === 'origin_only') {
    return { ...claim, portabilityScope: 'origin_only', lastSourceValidatedAt: now.toISOString() };
  }
  if (claim.status !== 'active') {
    throw new BiographicalClaimValidationError(
      `only an active claim may be made portable (status ${claim.status})`,
    );
  }
  return {
    ...claim,
    portabilityScope: assertPortabilityScope({
      claim,
      scope,
      effectiveSensitivity: claim.effectiveSensitivity,
    }),
    lastSourceValidatedAt: now.toISOString(),
  };
}

function canonicalNow(now: Date): string {
  return now.toISOString();
}

/**
 * Validate and canonicalize a write input into a prepared claim with computed
 * digests and automatic sensitivity. Throws {@link BiographicalClaimValidationError}
 * (or grant/lifecycle errors) on any malformed input. Both adapters call this
 * so the stored shape is identical.
 */
export function prepareBiographicalClaim(
  input: BiographicalClaimWriteInput,
  options: { defaultStatus?: BiographicalClaimStatus } = {},
): PreparedBiographicalClaim {
  const now = input.now ?? new Date();
  const nowIso = canonicalNow(now);
  assertKnownClaimKind(input.kind);
  const subject = assertSubjectRef(input.subject, 'subject');
  const relatedSubject =
    input.relatedSubject !== undefined
      ? assertSubjectRef(input.relatedSubject, 'relatedSubject')
      : undefined;
  const participants = input.participants !== undefined
    ? assertParticipantSet(input.participants, 'participants', relatedSubject)
    : undefined;
  const value = canonicalizeClaimValue(input.kind, input.value);
  assertRelatedSubjectShape(input.kind, value, relatedSubject, subject, participants);
  const basis = assertClaimBasis(input.basis);
  const status = assertClaimStatus(input.status ?? options.defaultStatus ?? 'candidate');
  const sources = assertSources(input.sources);
  const confidence = assertConfidence(input.confidence);
  const interval = assertValidInterval({ validFrom: input.validFrom, validTo: input.validTo });
  assertClaimValidityRule(input.kind, interval);
  const depthDecision = assertCollectionDepth(input.depthDecision);
  if (
    input.proposedSensitivity !== undefined
    && !isValidSensitivityLevel(input.proposedSensitivity)
  ) {
    throw new BiographicalClaimValidationError(
      'proposedSensitivity must be a supported sensitivity level',
    );
  }
  const proposedSensitivity = input.proposedSensitivity ?? 'personal';
  const { sensitivity: automaticSensitivity } = computeAutomaticSensitivity({
    kind: input.kind,
    proposedSensitivity,
    sources,
    now,
  });
  const claimDigest = computeClaimDigest({
    schemaVersion: BIOGRAPHICAL_CLAIM_SCHEMA_VERSION,
    normalizerVersion: BIOGRAPHICAL_CLAIM_NORMALIZER_VERSION,
    subject,
    ...(relatedSubject !== undefined ? { relatedSubject } : {}),
    ...(participants !== undefined ? { participants } : {}),
    kind: input.kind,
    value,
  });
  const sourceSetDigest = computeSourceSetDigest(sources);
  // Portability is checked against the automatic sensitivity here; the read-time
  // projection re-checks it against the live effective sensitivity, so drift
  // that raises a claim above `personal` withholds it without a write.
  const portabilityScope = assertPortabilityScope({
    claim: {
      subject,
      ...(relatedSubject !== undefined ? { relatedSubject } : {}),
      ...(participants !== undefined ? { participants } : {}),
    },
    scope: input.portabilityScope ?? 'origin_only',
    effectiveSensitivity: automaticSensitivity,
  });
  return {
    id: input.id ?? randomUUID(),
    subject,
    ...(relatedSubject !== undefined ? { relatedSubject } : {}),
    ...(participants !== undefined ? { participants } : {}),
    kind: input.kind,
    value,
    basis,
    status,
    portabilityScope,
    sources,
    confidence,
    proposedSensitivity,
    claimDigest,
    sourceSetDigest,
    automaticSensitivity,
    synthesizedAt: nowIso,
    lastSourceValidatedAt: nowIso,
    // Source revisions are opaque identifiers, not evidence timestamps. Until
    // the source contract carries an explicit observed-at field, admission time
    // is the only truthful recency statement the kernel can make.
    lastEvidenceAt: nowIso,
    ...(interval.validFrom !== undefined ? { validFrom: interval.validFrom } : {}),
    ...(interval.validTo !== undefined ? { validTo: interval.validTo } : {}),
    ...(input.supersedesClaimId !== undefined
      ? { supersedesClaimId: input.supersedesClaimId }
      : {}),
    ...(depthDecision !== 'recognition' ? { depthDecision } : {}),
  };
}

/**
 * Apply known grants to a prepared claim, producing the final stored claim with
 * the effective-sensitivity cache and applied-grant id. Both adapters call this.
 */
export function finalizeBiographicalClaim(
  prepared: PreparedBiographicalClaim,
  grants: readonly BiographicalSensitivityGrant[],
  now: Date,
): BiographicalClaim {
  const result = applyLoweringGrant({
    claimDigest: prepared.claimDigest,
    sourceSetDigest: prepared.sourceSetDigest,
    automaticSensitivity: prepared.automaticSensitivity,
    grants,
    now,
  });
  return assembleCanonicalClaim({
    id: prepared.id,
    subject: prepared.subject,
    ...(prepared.relatedSubject !== undefined ? { relatedSubject: prepared.relatedSubject } : {}),
    ...(prepared.participants !== undefined ? { participants: prepared.participants } : {}),
    kind: prepared.kind,
    value: prepared.value,
    basis: prepared.basis,
    status: prepared.status,
    portabilityScope: prepared.portabilityScope,
    sources: prepared.sources,
    proposedSensitivity: prepared.proposedSensitivity,
    effectiveSensitivity: result.effectiveSensitivity,
    ...(result.appliedGrant !== undefined ? { appliedGrantId: result.appliedGrant.id } : {}),
    confidence: prepared.confidence,
    synthesizedAt: prepared.synthesizedAt,
    lastSourceValidatedAt: prepared.lastSourceValidatedAt,
    lastEvidenceAt: prepared.lastEvidenceAt,
    ...(prepared.validFrom !== undefined ? { validFrom: prepared.validFrom } : {}),
    ...(prepared.validTo !== undefined ? { validTo: prepared.validTo } : {}),
    ...(prepared.supersedesClaimId !== undefined
      ? { supersedesClaimId: prepared.supersedesClaimId }
      : {}),
    ...(prepared.depthDecision !== undefined ? { depthDecision: prepared.depthDecision } : {}),
  });
}

/**
 * Re-evaluate the effective-sensitivity cache of a stored claim against the
 * current grant set. Returns the claim unchanged (new reference) when no grant
 * applies, or a claim with the cache updated. Used after grant record/revoke.
 */
export function reevaluateClaimEffective(
  claim: BiographicalClaim,
  grants: readonly BiographicalSensitivityGrant[],
  now: Date,
): BiographicalClaim {
  // Recompute the automatic floor from live sources + kind floor + proposal
  // exactly as write time did, then apply exact digest-bound lowering grants.
  const { sensitivity: automatic } = computeAutomaticSensitivity({
    kind: claim.kind,
    proposedSensitivity: claim.proposedSensitivity,
    sources: claim.sources,
    now,
  });
  const result = applyLoweringGrant({
    claimDigest: claim.claimDigest,
    sourceSetDigest: claim.sourceSetDigest,
    automaticSensitivity: automatic,
    grants,
    now,
  });
  const effective = result.effectiveSensitivity;
  const appliedGrantId = result.appliedGrant !== undefined ? result.appliedGrant.id : undefined;
  if (
    effective === claim.effectiveSensitivity
    && appliedGrantId === claim.appliedGrantId
  ) {
    return claim;
  }
  const { appliedGrantId: _dropped, ...rest } = claim;
  void _dropped;
  return { ...rest, effectiveSensitivity: effective, ...(appliedGrantId !== undefined ? { appliedGrantId } : {}) };
}

/** Validate and normalize a grant write input, assigning an id and timestamps. */
export function prepareBiographicalGrant(
  input: BiographicalGrantWriteInput,
): { grant: Omit<BiographicalSensitivityGrant, 'id'>; id: string } {
  const validated = assertGrantInput(input);
  const now = input.now ?? new Date();
  const grantedAt = canonicalNow(now);
  if (validated.expiresAt !== undefined && Date.parse(validated.expiresAt) <= Date.parse(grantedAt)) {
    throw new Error('grant expiresAt must be strictly after grantedAt');
  }
  return {
    id: randomUUID(),
    grant: {
      schemaVersion: BIOGRAPHICAL_GRANT_SCHEMA_VERSION,
      policyVersion: BIOGRAPHICAL_GRANT_DECISION_REVISION,
      claimDigest: validated.claimDigest,
      sourceSetDigest: validated.sourceSetDigest,
      grantedSensitivity: validated.grantedSensitivity,
      authorizingActor: validated.authorizingActor,
      authorityBasis: validated.authorityBasis,
      reason: validated.reason,
      grantedAt,
      ...(validated.expiresAt !== undefined ? { expiresAt: validated.expiresAt } : {}),
    },
  };
}

/**
 * Assert a claim may transition to `to`, returning the timestamp of the
 * transition for audit. Throws {@link BiographicalLifecycleError} on invalid
 * transitions or terminal claims.
 */
export function assertClaimTransition(
  claim: BiographicalClaim,
  to: BiographicalClaimStatus,
  now: Date,
): string {
  assertLifecycleTransition(claim.status, to);
  void now;
  return canonicalNow(now);
}

/** Serialize/deserialize the full claim envelope to/from persisted JSONB. */
export function serializeClaim(claim: BiographicalClaim): string {
  return JSON.stringify(claim);
}

export function deserializeClaim(stored: unknown): BiographicalClaim {
  let parsed: unknown;
  if (typeof stored === 'string') {
    try {
      parsed = JSON.parse(stored);
    } catch {
      throw new Error('stored claim is not valid JSON');
    }
  } else {
    // JSONB columns come back from pg as already-parsed objects.
    parsed = stored;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('stored claim must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  if (!hasExactKeys(
    record,
    [
      'id',
      'subject',
      'kind',
      'value',
      'basis',
      'status',
      'schemaVersion',
      'normalizerVersion',
      'claimDigest',
      'sourceSetDigest',
      'sources',
      'proposedSensitivity',
      'effectiveSensitivity',
      'confidence',
      'synthesizedAt',
      'lastSourceValidatedAt',
      'lastEvidenceAt',
    ],
    [
      'relatedSubject',
      'participants',
      // Absent on every row written before o61vb.15. An absent scope reads as
      // `origin_only`, so an unreviewed legacy claim is simply not portable.
      'portabilityScope',
      'validFrom',
      'validTo',
      'supersedesClaimId',
      'depthDecision',
      'appliedGrantId',
    ],
  )) {
    throw new Error('stored claim has unknown or missing fields');
  }
  if (record.schemaVersion !== BIOGRAPHICAL_CLAIM_SCHEMA_VERSION) {
    throw new Error('stored claim schemaVersion is not supported');
  }
  if (record.normalizerVersion !== BIOGRAPHICAL_CLAIM_NORMALIZER_VERSION) {
    throw new Error('stored claim normalizerVersion is not supported');
  }
  // Re-validate the canonical fields so a corrupted row fails closed on read.
  const subject = assertSubjectRef(record.subject, 'subject');
  const relatedSubject =
    record.relatedSubject !== undefined
      ? assertSubjectRef(record.relatedSubject, 'relatedSubject')
      : undefined;
  const participants = record.participants !== undefined
    ? assertParticipantSet(record.participants, 'participants', relatedSubject)
    : undefined;
  const kind = record.kind;
  assertKnownClaimKind(kind);
  const claimValue = canonicalizeClaimValue(kind, record.value);
  assertRelatedSubjectShape(kind, claimValue, relatedSubject, subject, participants);
  const basis = assertClaimBasis(record.basis);
  const status = assertClaimStatus(record.status);
  const sources = assertSources(record.sources);
  const confidence = assertConfidence(record.confidence);
  const interval = assertValidInterval({ validFrom: record.validFrom, validTo: record.validTo });
  assertClaimValidityRule(kind, interval);
  for (const field of ['synthesizedAt', 'lastSourceValidatedAt', 'lastEvidenceAt'] as const) {
    const instant = record[field];
    if (typeof instant !== 'string' || !isCanonicalIsoTimestamp(instant)) {
      throw new Error(`stored claim ${field} must be a canonical ISO instant`);
    }
  }
  if (typeof record.id !== 'string' || record.id.trim().length === 0) {
    throw new Error('stored claim id must be a non-empty string');
  }
  if (typeof record.claimDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(record.claimDigest)) {
    throw new Error('stored claim claimDigest must be a 64-hex digest');
  }
  if (typeof record.sourceSetDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(record.sourceSetDigest)) {
    throw new Error('stored claim sourceSetDigest must be a 64-hex digest');
  }
  const recomputedClaimDigest = computeClaimDigest({
    schemaVersion: BIOGRAPHICAL_CLAIM_SCHEMA_VERSION,
    normalizerVersion: BIOGRAPHICAL_CLAIM_NORMALIZER_VERSION,
    subject,
    ...(relatedSubject !== undefined ? { relatedSubject } : {}),
    ...(participants !== undefined ? { participants } : {}),
    kind,
    value: claimValue,
  });
  if (record.claimDigest !== recomputedClaimDigest) {
    throw new Error('stored claim claimDigest does not match canonical content');
  }
  const recomputedSourceSetDigest = computeSourceSetDigest(sources);
  if (record.sourceSetDigest !== recomputedSourceSetDigest) {
    throw new Error('stored claim sourceSetDigest does not match source snapshots');
  }
  for (const field of ['appliedGrantId', 'supersedesClaimId'] as const) {
    if (
      record[field] !== undefined
      && (typeof record[field] !== 'string' || record[field].trim().length === 0)
    ) {
      throw new Error(`stored claim ${field} must be a non-empty string when present`);
    }
  }
  const proposed = record.proposedSensitivity;
  const effective = record.effectiveSensitivity;
  if (typeof proposed !== 'string' || !['public', 'personal', 'intimate', 'confidential'].includes(proposed)) {
    throw new Error('stored claim proposedSensitivity must be a sensitivity level');
  }
  if (typeof effective !== 'string' || !['public', 'personal', 'intimate', 'confidential'].includes(effective)) {
    throw new Error('stored claim effectiveSensitivity must be a sensitivity level');
  }
  return {
    id: record.id,
    subject,
    ...(relatedSubject !== undefined ? { relatedSubject } : {}),
    ...(participants !== undefined ? { participants } : {}),
    kind,
    value: claimValue,
    basis,
    status,
    portabilityScope: assertPortabilityScope({
      claim: {
        subject,
        ...(relatedSubject !== undefined ? { relatedSubject } : {}),
        ...(participants !== undefined ? { participants } : {}),
      },
      scope: (record.portabilityScope as BiographicalPortabilityScope | undefined)
        ?? 'origin_only',
      effectiveSensitivity: effective as SensitivityLevel,
    }),
    schemaVersion: BIOGRAPHICAL_CLAIM_SCHEMA_VERSION,
    normalizerVersion: BIOGRAPHICAL_CLAIM_NORMALIZER_VERSION,
    claimDigest: record.claimDigest,
    sourceSetDigest: record.sourceSetDigest,
    sources,
    proposedSensitivity: proposed as SensitivityLevel,
    effectiveSensitivity: effective as SensitivityLevel,
    ...(typeof record.appliedGrantId === 'string' && record.appliedGrantId.length > 0
      ? { appliedGrantId: record.appliedGrantId }
      : {}),
    confidence,
    synthesizedAt: record.synthesizedAt as string,
    lastSourceValidatedAt: record.lastSourceValidatedAt as string,
    lastEvidenceAt: record.lastEvidenceAt as string,
    ...(interval.validFrom !== undefined ? { validFrom: interval.validFrom } : {}),
    ...(interval.validTo !== undefined ? { validTo: interval.validTo } : {}),
    ...(typeof record.supersedesClaimId === 'string' && record.supersedesClaimId.length > 0
      ? { supersedesClaimId: record.supersedesClaimId }
      : {}),
    ...(record.depthDecision !== undefined && record.depthDecision !== null
      ? { depthDecision: assertCollectionDepth(record.depthDecision) }
      : {}),
  };
}

function sameSubject(left: BiographicalSubjectRef, right: BiographicalSubjectRef): boolean {
  if (left.kind !== right.kind || left.subjectVersion !== right.subjectVersion) return false;
  return left.kind === 'companion'
    ? right.kind === 'companion' && left.companionId === right.companionId
    : right.kind === 'contact' && left.contactId === right.contactId;
}

/** Supersession may revise only the same canonical subject/kind relationship. */
export function assertCompatibleSupersession(
  prior: BiographicalClaim,
  next: PreparedBiographicalClaim,
): void {
  const relatedMatches = prior.relatedSubject === undefined
    ? next.relatedSubject === undefined
    : next.relatedSubject !== undefined && sameSubject(prior.relatedSubject, next.relatedSubject);
  if (
    prior.kind !== next.kind
    || !sameSubject(prior.subject, next.subject)
    || !relatedMatches
  ) {
    throw new Error('superseding claim must target the same canonical subject and claim kind');
  }
}

export interface BiographicalProfileStorePort {
  writeCandidate(input: BiographicalCandidateWriteInput): Promise<BiographicalCandidateRecord>;
  getCandidate(id: string): Promise<BiographicalCandidateRecord | undefined>;
  listCandidates(
    options: BiographicalCandidateListOptions,
  ): Promise<BiographicalCandidateRecord[]>;
  /**
   * How many candidates currently occupy the fleet-wide pending budget — every
   * candidate whose stage is not terminal (`active`, `rejected`, `superseded`).
   *
   * ADVISORY read only (psfn-framework-a18qq). `writeCandidate` remains the sole
   * authority: it re-counts under the capacity advisory lock inside its own
   * transaction. This exists so synthesis can decline to spend a model call on
   * work the cap is already certain to reject — under a saturated human-review
   * backlog every tick otherwise re-synthesized every changed target, threw at
   * staging, and repeated on the next tick.
   */
  countPendingCandidates(): Promise<number>;
  transitionCandidate(
    input: BiographicalCandidateTransitionInput,
  ): Promise<BiographicalCandidateRecord>;
  writeClaim(input: BiographicalClaimWriteInput): Promise<BiographicalClaim>;
  getClaim(id: string): Promise<BiographicalClaim | undefined>;
  listClaims(options?: BiographicalClaimListOptions): Promise<BiographicalClaim[]>;
  /** Append-only supersession: creates a new claim and marks the prior terminal. */
  supersedeClaim(input: BiographicalSupersessionInput): Promise<BiographicalSupersessionResult>;
  /** Lifecycle transition (candidate→active, active→contested, …). */
  transitionClaim(input: BiographicalTransitionInput): Promise<BiographicalClaim>;
  /**
   * Set one active claim's reviewed portability (o61vb.15). Separate from the
   * lifecycle transition because portability is an audited review decision in
   * its own right: tightening back to `origin_only` is always allowed, and
   * widening is refused whenever the claim's live sensitivity or bound subjects
   * do not support the requested scope.
   */
  setClaimPortability(input: BiographicalPortabilityInput): Promise<BiographicalClaim>;
  recordGrant(input: BiographicalGrantWriteInput): Promise<BiographicalSensitivityGrant>;
  /** All grants for these exact claim digests; callers enforce source-set equality. */
  listGrants(claimDigests: readonly string[]): Promise<BiographicalSensitivityGrant[]>;
  revokeGrant(grantId: string, input: BiographicalGrantRevokeInput): Promise<BiographicalSensitivityGrant>;
  getGrant(grantId: string): Promise<BiographicalSensitivityGrant | undefined>;
  /** One result per rebuild, as if they were enqueued one after the other. */
  enqueueRebuilds(
    rebuilds: readonly BiographicalRebuildEnqueueInput[],
    options: BiographicalRebuildEnqueueOptions,
  ): Promise<BiographicalRebuildEnqueueResult[]>;
  listRebuilds(options: BiographicalRebuildListOptions): Promise<BiographicalRebuildRequest[]>;
  completeRebuild(
    id: string,
    completion: NonNullable<BiographicalRebuildRequest['completion']>,
    now: Date,
  ): Promise<BiographicalRebuildRequest>;
  /**
   * Durable background-stage cursor (o61vb.16). `undefined` means this stage
   * has never processed that key, so the next pass is the first one.
   */
  getStageCursor(stage: BiographyStage, cursorKey: string): Promise<BiographyStageCursor | undefined>;
  writeStageCursor(input: BiographyStageCursorWriteInput): Promise<BiographyStageCursor>;
  recordReviewAudit(input: BiographicalReviewAuditInput): Promise<BiographicalReviewAuditRecord>;
  listReviewAudits(claimId: string, limit: number): Promise<BiographicalReviewAuditRecord[]>;
  /** Serializes one subject+kind admission and rolls every write back on error. */
  runClaimTransaction<T>(
    subject: BiographicalSubjectRef,
    kind: BiographicalClaimKind,
    operation: (store: BiographicalProfileStorePort) => Promise<T>,
  ): Promise<T>;
  runSubjectTransaction<T>(
    subject: BiographicalSubjectRef,
    operation: (store: BiographicalProfileStorePort) => Promise<T>,
  ): Promise<T>;
}
