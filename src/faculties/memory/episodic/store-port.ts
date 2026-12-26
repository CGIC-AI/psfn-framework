import type {
  Episode,
  EpisodeAffect,
  EpisodeArc,
  EpisodeArcKind,
  EpisodeArtifactRef,
  EpisodeMeaning,
  EpisodeProvenanceRef,
} from '../../../shared/contracts/episodic-memory.js';

/**
 * Episode lifecycle status for the candidate-then-consolidate model.
 *
 * - `candidate`: near-real-time synthesis output awaiting the nightly
 *   sleep-cycle pass. Candidates stay fully live for retrieval (they are the
 *   only record of the day until the sleep cycle runs).
 * - `canonical`: confirmed by a sleep cycle, produced by consolidation, or a
 *   legacy episode predating candidate tracking (stored as NULL).
 *
 * Merged/superseded episodes are tracked by their own columns and are never
 * live regardless of lifecycle status.
 */
export type EpisodeLifecycleStatus = 'candidate' | 'canonical';

export interface EpisodeFirstPersonFieldSources {
  /** Persisted rows whose authored affect components are preserved/combined. */
  affectEpisodeIds: readonly string[];
  /** Persisted row whose meaning is copied byte-for-byte, when present. */
  meaningEpisodeId?: string;
}

export type EpisodeCreateInput = Omit<
  Episode,
  'schemaVersion' | 'id' | 'createdAt' | 'updatedAt'
> & {
  id?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Defaults to 'canonical'; near-real-time synthesis passes 'candidate'. */
  lifecycleStatus?: EpisodeLifecycleStatus;
};

export type EpisodeUpdateInput = Omit<
  Episode,
  'schemaVersion' | 'createdAt' | 'updatedAt'
> & {
  updatedAt?: string;
};

export type FirstPersonPreservingEpisodeCreateInput = EpisodeCreateInput & {
  /**
   * Existing rows whose first-person field components are preserved. This
   * control is available only on the preservation port used by consolidation;
   * the store rejects every component absent from these persisted sources.
   */
  firstPersonFieldSources: EpisodeFirstPersonFieldSources;
};

export type FirstPersonPreservingEpisodeUpdateInput = EpisodeUpdateInput & {
  firstPersonFieldSources: EpisodeFirstPersonFieldSources;
};

/**
 * Authorship recorded beside each first-person field at the SQL boundary.
 * `companion_preserved` identifies machine lifecycle output assembled solely
 * from persisted companion-authored components; it is not a new assertion by
 * the companion.
 */
export type EpisodeFieldAuthorship =
  | 'none'
  | 'companion'
  | 'companion_preserved'
  | 'legacy_unknown';

export interface EpisodeFirstPersonAuthorship {
  episodeId: string;
  affect: EpisodeFieldAuthorship;
  meaning: EpisodeFieldAuthorship;
}

/**
 * Full-row create available only through the companion-authored port. Machine
 * create callers use `EpisodeCreateInput`, which is checked as preservation-
 * only by the store.
 */
export type CompanionAuthoredEpisodeCreateInput = EpisodeCreateInput;

/**
 * Narrow first-person patch. Omitted fields are preserved. Meaning deletion
 * remains explicit and cannot be combined with a replacement meaning.
 */
export interface CompanionAuthoredEpisodeUpdateInput {
  id: string;
  affect?: EpisodeAffect;
  meaning?: EpisodeMeaning;
  clearMeaning?: boolean;
  updatedAt?: string;
}

export type EpisodeArcWriteInput = Omit<
  EpisodeArc,
  'schemaVersion' | 'id' | 'createdAt' | 'updatedAt'
> & {
  id?: string;
  createdAt?: string;
  updatedAt?: string;
  /**
   * Who/why for the arc-audit trail. Optional on write (legacy callers);
   * every mutation surface below requires it.
   */
  audit?: EpisodeArcMutationAudit;
};

/**
 * Arc-membership mutations are audited: who (a provenance actor string such
 * as 'arc_formation_pass' or 'consolidation_repoint'), when, and why.
 */
export interface EpisodeArcMutationAudit {
  actor: string;
  reason: string;
}

export type EpisodeArcAuditAction = 'written' | 'repointed' | 'removed';

export interface EpisodeArcAuditEntry {
  id: string;
  arcId: string;
  action: EpisodeArcAuditAction;
  actor: string;
  reason: string;
  detailsJson: Record<string, unknown>;
  createdAt: string;
}

export interface EpisodeArcAuditListOptions {
  arcId?: string;
  limit?: number;
}

export interface EpisodeArcRemoveInput {
  arcId: string;
  actor: string;
  reason: string;
}

export interface EpisodeArcRepointInput {
  /** Episode whose arc memberships move (typically a superseded/merged source). */
  fromEpisodeId: string;
  /** Live episode that takes over the memberships (typically the consolidated target). */
  toEpisodeId: string;
  actor: string;
  reason: string;
}

export interface EpisodeArcRepointResult {
  repointedArcIds: string[];
  /** Arcs retired because re-pointing made them self-loops or duplicates. */
  removedArcIds: string[];
}

export interface RepointThreadMembersInput {
  /** The losing topic thread whose live members move onto the winner. */
  fromThreadId: string;
  /** The winning topic-thread representative (lexicographically-smaller id). */
  toThreadId: string;
  /**
   * Safety bound on a single re-point's write amplification. When the losing
   * thread already carries more than this many live episodes the re-point is
   * skipped fail-safe (the two threads stay distinct) — never an unbounded
   * rewrite.
   */
  maxEpisodes: number;
  /**
   * Restrict the re-point to these specific live members of the losing thread
   * (apq0 legacy extraction: pull ONE episode out of a pre-apq0 session-keyed
   * mega-thread without touching the rest of the bucket). Omitted => every
   * live member of the losing thread moves. An empty array is rejected.
   */
  memberEpisodeIds?: readonly string[];
  /**
   * d5e0p.1: bound on the MERGED thread. When the winning thread's live
   * members plus the moving members would exceed this, nothing moves. The
   * check runs under per-thread transaction locks, so concurrent unions into
   * one winner cannot both pass it. Omitted for single-episode extraction.
   */
  maxMergedEpisodes?: number;
}

export interface RepointThreadMembersResult {
  /** Live episode ids re-pointed onto the winning thread (empty when skipped). */
  updatedEpisodeIds: string[];
  /**
   * True when nothing was moved because the losing thread exceeded
   * maxEpisodes or the merged thread would exceed maxMergedEpisodes.
   */
  skippedOversize: boolean;
}

export type EpisodicProcessingWatermarkStatus = 'active' | 'reconciling' | 'blocked' | 'complete';
export type EpisodicReconciliationStatus = 'pending' | 'clean' | 'needs_review' | 'blocked';

export interface EpisodicProcessingWatermarkScope {
  processor: string;
  sourceRef: string;
  channelId?: string;
  threadId?: string;
  sessionId?: string;
}

export interface EpisodicProcessingWatermark extends EpisodicProcessingWatermarkScope {
  id: string;
  highWaterTurnId?: string;
  highWaterMessageId?: string;
  processedStartedAt?: string;
  processedEndedAt?: string;
  previousWatermarkJson: Record<string, unknown>;
  nextWatermarkJson: Record<string, unknown>;
  status: EpisodicProcessingWatermarkStatus;
  reconciliationStatus: EpisodicReconciliationStatus;
  artifactsJson: Record<string, unknown>;
  lastProcessedAt: string;
  updatedAt: string;
}

export interface EpisodicProcessingWatermarkHealthSummary {
  processor: string;
  latestWatermark: EpisodicProcessingWatermark;
  scopeCount: number;
  blockedScopeCount: number;
}

export type EpisodicProcessingWatermarkWriteInput = EpisodicProcessingWatermarkScope & {
  id?: string;
  highWaterTurnId?: string;
  highWaterMessageId?: string;
  processedStartedAt?: string;
  processedEndedAt?: string;
  previousWatermarkJson?: Record<string, unknown>;
  nextWatermarkJson?: Record<string, unknown>;
  status?: EpisodicProcessingWatermarkStatus;
  reconciliationStatus?: EpisodicReconciliationStatus;
  artifactsJson?: Record<string, unknown>;
  lastProcessedAt?: string;
  updatedAt?: string;
};

export type EpisodeCandidateDecisionStatus =
  | 'pending'
  | 'accepted'
  | 'canonical'
  | 'merged'
  | 'superseded'
  | 'rejected'
  | 'needs_review';

export interface EpisodeCandidateDecision {
  id: string;
  candidateEpisodeId?: string;
  canonicalEpisodeId?: string;
  mergedIntoEpisodeId?: string;
  supersededByEpisodeId?: string;
  sourceWatermarkId?: string;
  status: EpisodeCandidateDecisionStatus;
  channelId?: string;
  threadId?: string;
  sessionId?: string;
  startedAt?: string;
  endedAt?: string;
  overlapScore?: number;
  confidence: number;
  reason?: string;
  candidateJson: unknown;
  artifactRefs: EpisodeArtifactRef[];
  provenanceRefs: EpisodeProvenanceRef[];
  createdAt: string;
  updatedAt: string;
}

export type EpisodeCandidateDecisionWriteInput = Omit<
  EpisodeCandidateDecision,
  'id' | 'createdAt' | 'updatedAt'
> & {
  id?: string;
  createdAt?: string;
  updatedAt?: string;
};

export interface EpisodeCandidateDecisionListOptions {
  sourceWatermarkId?: string;
  canonicalEpisodeId?: string;
  limit?: number;
}

export interface EpisodicMaintenanceDiagnosticsOptions {
  now?: string | Date | number;
}

export interface EpisodicMaintenanceDiagnostics {
  candidateDecisionCount: number;
  decisionCountsByStatus: Record<string, number>;
  canonicalDecisionCount: number;
  duplicateCandidateCount: number;
  duplicateEpisodeRate: number;
  mergeDecisionCount: number;
  supersessionDecisionCount: number;
  rejectedDecisionCount: number;
  reviewDecisionCount: number;
  watermarkCount: number;
  pendingWatermarkCount: number;
  oldestQueueAgeMs: number;
  averageQueueAgeMs: number;
  averageProcessingLatencyMs: number;
  latestProcessedAt?: string;
}

export type EpisodeLineageRelation =
  | 'canonicalizes'
  | 'merges'
  | 'supersedes'
  | 'splits_from'
  | 'derived_from'
  | 'conflicts_with'
  | 'updates';

export interface EpisodeLineage {
  id: string;
  sourceEpisodeId: string;
  targetEpisodeId: string;
  relation: EpisodeLineageRelation;
  confidence: number;
  reason?: string;
  sourceRef?: string;
  provenanceRefs: EpisodeProvenanceRef[];
  lineageJson: Record<string, unknown>;
  createdAt: string;
}

export type EpisodeLineageWriteInput = Omit<EpisodeLineage, 'id' | 'createdAt'> & {
  id?: string;
  createdAt?: string;
};

export type EpisodeMessageClaimStatus = 'active' | 'transferred';

/**
 * A hard claim by an episode on one source message (L0 session entry).
 * At most one ACTIVE claim may exist per claim key across all episodes; the
 * database enforces this with a partial unique index. Transferred claims are
 * retained forever as history — claims are never deleted.
 */
export interface EpisodeMessageClaim {
  episodeId: string;
  claimKey: string;
  turnId?: string;
  channelId?: string;
  sessionId?: string;
  status: EpisodeMessageClaimStatus;
  claimedAt: string;
  transferredToEpisodeId?: string;
  transferredAt?: string;
  reason?: string;
}

export interface EpisodeMessageClaimEntryInput {
  claimKey: string;
  turnId?: string;
  channelId?: string;
}

export interface EpisodeMessageClaimWriteInput {
  episodeId: string;
  sessionId?: string;
  claimedAt?: string;
  claims: readonly EpisodeMessageClaimEntryInput[];
}

export interface EpisodeMessageClaimListOptions {
  episodeId?: string;
  claimKeys?: readonly string[];
  status?: EpisodeMessageClaimStatus;
  limit?: number;
}

export interface EpisodeClaimTransferInput {
  sourceEpisodeIds: readonly string[];
  targetEpisodeId: string;
  reason: string;
  transferredAt?: string;
}

export interface EpisodeClaimTransferResult {
  targetEpisodeId: string;
  supersededEpisodeIds: string[];
  transferredClaims: EpisodeMessageClaim[];
  /** Arc memberships moved from superseded sources onto the target. */
  repointedArcIds: string[];
  /** Arcs retired during re-pointing (self-loops/duplicates); never deleted. */
  removedArcIds: string[];
}

/**
 * Subject-authorization predicate a store applies before pagination
 * (psfn-framework-klvoz). Absent means an unpartitioned read.
 */
export interface EpisodeSubjectFilter {
  /** Trusted viewer contact; admits episodes explicitly attributed to it. */
  viewerContactId: string;
  /** Also admit episodes with no attributed participants (multi-admin D1). */
  includeUnattributed: boolean;
}

export interface EpisodeSubjectFilterOptions {
  subjectFilter?: EpisodeSubjectFilter;
}

export interface EpisodeListOptions extends EpisodeSubjectFilterOptions {
  limit?: number;
  offset?: number;
  /** Sort direction by started_at (defaults to 'asc' for backward compatibility). */
  order?: 'asc' | 'desc';
}

export interface EpisodePageOptions extends EpisodeSubjectFilterOptions {
  threadId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface EpisodePage {
  episodes: Episode[];
  /** Every matching episode that may be shown, not only this page. */
  total: number;
  /** Matching episodes held back by the subject filter. */
  withheld: number;
}

export type EpisodeThreadListOptions = Pick<EpisodePageOptions, 'limit' | 'subjectFilter'>;

/** What a list shows of a topic thread. */
export interface EpisodeThreadOverview {
  threadId: string;
  episodeCount: number;
  startedAt: string;
  endedAt: string;
  latestEpisodeTitle: string;
  /** Participants of the episode whose title is shown: who may see it is checked again in process. */
  latestEpisodeParticipantContactIds: string[];
}

export interface EpisodeEmbeddingProfile {
  documentSchema: string;
  provider: string;
  model: string;
  dimensions: number;
}

type EpisodeEmbeddingTargetReason = 'missing' | 'stale' | 'failed';

export interface EpisodeEmbeddingTarget {
  episode: Episode;
  /** Opaque relational revision selected atomically with the episode body. */
  sourceRevision: string;
  reason: EpisodeEmbeddingTargetReason;
  lastError?: string;
}

export interface EpisodeEmbeddingTargetListInput {
  profile: EpisodeEmbeddingProfile;
  limit: number;
}

export interface EpisodeEmbeddingWriteInput {
  episodeId: string;
  sourceRevision: string;
  profile: EpisodeEmbeddingProfile;
  documentHash: string;
  embedding: Float32Array;
  indexedAt: string;
}

export interface EpisodeEmbeddingFailureInput {
  episodeId: string;
  sourceRevision: string;
  profile: EpisodeEmbeddingProfile;
  error: string;
  attemptedAt: string;
}

export interface EpisodeSemanticSearchInput {
  profile: EpisodeEmbeddingProfile;
  queryEmbedding: Float32Array;
  limit: number;
}

export interface EpisodeSemanticCandidate {
  episodeId: string;
  similarity: number;
}

export interface EpisodeEmbeddingIndexHealth {
  total: number;
  current: number;
  missing: number;
  stale: number;
  failed: number;
}

export type EpisodeEmbeddingIndexAttempt =
  | { episodeId: string; status: 'indexed' }
  | { episodeId: string; status: 'invalid'; error: string }
  | { episodeId: string; status: 'failed'; error: string }
  | { episodeId: string; status: 'changed_during_index' };

export interface EpisodeEmbeddingLiveIndexerPort {
  indexEpisode(episode: Episode): Promise<EpisodeEmbeddingIndexAttempt>;
}

export interface EpisodeEmbeddingIndexerAttachOptions {
  onResult?: (result: EpisodeEmbeddingIndexAttempt) => void;
  onError?: (error: unknown, episode: Episode) => void;
}

interface EpisodeEmbeddingIndexerAttachPort {
  attachEpisodeEmbeddingIndexer(
    indexer: EpisodeEmbeddingLiveIndexerPort,
    options?: EpisodeEmbeddingIndexerAttachOptions,
  ): void;
}

/** Derived vector-state writer used by bounded indexing and repair jobs. */
export interface EpisodeEmbeddingIndexStorePort {
  listEpisodeEmbeddingTargets(
    input: EpisodeEmbeddingTargetListInput,
  ): EpisodicStoreResult<EpisodeEmbeddingTarget[]>;
  writeEpisodeEmbedding(input: EpisodeEmbeddingWriteInput): EpisodicStoreResult<boolean>;
  recordEpisodeEmbeddingFailure(input: EpisodeEmbeddingFailureInput): EpisodicStoreResult<boolean>;
}

interface EpisodeEmbeddingSearchStorePort {
  searchEpisodesByEmbedding(
    input: EpisodeSemanticSearchInput,
  ): EpisodicStoreResult<EpisodeSemanticCandidate[]>;
}

interface EpisodeEmbeddingHealthStorePort {
  getEpisodeEmbeddingIndexHealth(
    profile: EpisodeEmbeddingProfile,
  ): EpisodicStoreResult<EpisodeEmbeddingIndexHealth>;
}

export interface EpisodeEmbeddingStorePort extends
  EpisodeEmbeddingIndexStorePort,
  EpisodeEmbeddingSearchStorePort,
  EpisodeEmbeddingHealthStorePort {}

export interface EpisodeEmbeddingRuntimeStorePort extends
  EpisodeEmbeddingStorePort,
  EpisodeEmbeddingIndexerAttachPort {}

export interface EpisodeTimeSearchOptions extends EpisodeListOptions {
  from?: string;
  to?: string;
  /**
   * Restrict to one lifecycle status. 'canonical' includes legacy episodes
   * stored without an explicit status. Omitted => all live episodes.
   */
  lifecycleStatus?: EpisodeLifecycleStatus;
  /**
   * Real session scope. Since apq0 an episode's thread_id is a topic-thread id
   * (arc connected-component representative), decoupled from the session, so
   * session identity lives in the episode's span refs
   * (`episode_json.spanRefs[].sessionId`), not thread_id. This restricts
   * results to episodes carrying at least one span in the given session (jsonb
   * containment on the episode_json GIN index). Omitted => every session.
   */
  spanSessionId?: string;
  /**
   * Real session scope over several session ids at once: episodes carrying a
   * span in ANY of them. Used for one conversation indexed under several
   * journal sessions (d5e0p.8). Mutually exclusive with `spanSessionId`; an
   * empty list is rejected rather than read as "every session".
   */
  spanSessionIds?: readonly string[];
  /**
   * Order results by start time. Defaults to 'asc' (oldest first). Use 'desc'
   * when a capped query must include the most recent episodes rather than
   * starving them behind an older backlog.
   */
  order?: 'asc' | 'desc';
}

export interface EpisodeArcListOptions extends EpisodeSubjectFilterOptions {
  direction?: 'incoming' | 'outgoing' | 'both';
  arcKind?: EpisodeArcKind;
  limit?: number;
}

/** One episode's arcs page newest first; the batch listing has no offset. */
export interface EpisodeArcPageOptions extends EpisodeArcListOptions {
  offset?: number;
}

export interface EpisodicStoreOptions {
  now?: () => Date;
  idFactory?: () => string;
  /** Optional per-companion Postgres schema; pins the pool's search_path. */
  schema?: string;
  role?: string;
}

export type EpisodicStoreResult<T> = T | Promise<T>;

export interface EpisodicStorePort {
  createEpisode(input: EpisodeCreateInput): EpisodicStoreResult<Episode>;
  updateEpisode(input: EpisodeUpdateInput): EpisodicStoreResult<Episode>;
  /** Folds an episode into a canonical target: it stops appearing in list/search results but remains retrievable by id. */
  markEpisodeMerged(episodeId: string, mergedIntoEpisodeId: string): EpisodicStoreResult<void>;
  /**
   * Sleep-cycle confirmation: promotes a live candidate episode to canonical.
   * Idempotent for already-canonical live episodes; fails closed when the
   * episode does not exist or is no longer live (merged/superseded).
   */
  confirmEpisodeCanonical(episodeId: string): EpisodicStoreResult<void>;
  getEpisode(id: string, options?: EpisodeSubjectFilterOptions): EpisodicStoreResult<Episode | undefined>;
  getEpisodeFirstPersonAuthorship(
    id: string,
  ): EpisodicStoreResult<EpisodeFirstPersonAuthorship | undefined>;
  getEpisodesByIds(
    ids: readonly string[],
    options?: EpisodeSubjectFilterOptions,
  ): EpisodicStoreResult<Episode[]>;
  listEpisodes(options?: EpisodeListOptions): EpisodicStoreResult<Episode[]>;
  searchByTime(options?: EpisodeTimeSearchOptions): EpisodicStoreResult<Episode[]>;
  searchByThread(threadId: string, options?: EpisodeListOptions): EpisodicStoreResult<Episode[]>;
  /** One page, newest episode first. */
  listEpisodePage(options?: EpisodePageOptions): EpisodicStoreResult<EpisodePage>;
  /** Threads by the end of their last episode, latest first. */
  listEpisodeThreads(options?: EpisodeThreadListOptions): EpisodicStoreResult<EpisodeThreadOverview[]>;
  /**
   * Atomically re-point every live episode of the losing topic thread onto the
   * winning thread in a single statement (apq0 thread union). All-or-nothing:
   * a crash cannot leave a thread permanently half-split. Fails safe (moves
   * nothing) when the losing thread exceeds maxEpisodes.
   */
  repointThreadMembers(input: RepointThreadMembersInput): EpisodicStoreResult<RepointThreadMembersResult>;
  writeEpisodeArc(input: EpisodeArcWriteInput): EpisodicStoreResult<EpisodeArc>;
  /**
   * Retires one active arc (an episode "leaves" the arc). The row is kept
   * with status 'superseded' plus an audit entry — never deleted. Fails
   * closed for unknown or already-retired arcs.
   */
  removeEpisodeArc(input: EpisodeArcRemoveInput): EpisodicStoreResult<void>;
  /**
   * Atomically moves every active arc membership of `fromEpisodeId` onto
   * `toEpisodeId` (consolidation supersession must not leave dangling arc
   * members). Re-pointed arcs that become self-loops or duplicates of an
   * existing active arc are retired instead. Every touched arc gets an
   * audit entry. The target episode must exist and be live.
   */
  repointEpisodeArcMemberships(input: EpisodeArcRepointInput): EpisodicStoreResult<EpisodeArcRepointResult>;
  listEpisodeArcAudit(options?: EpisodeArcAuditListOptions): EpisodicStoreResult<EpisodeArcAuditEntry[]>;
  listEpisodeArcsForEpisode(
    episodeId: string,
    options?: EpisodeArcPageOptions,
  ): EpisodicStoreResult<EpisodeArc[]>;
  listEpisodeArcsForEpisodes(
    episodeIds: readonly string[],
    options?: EpisodeArcListOptions,
  ): EpisodicStoreResult<EpisodeArc[]>;
  /**
   * Active arcs whose active endpoint episodes do not yet materialize the same
   * topic-thread assignment (including legacy session-keyed endpoints). This
   * is the durable retry surface for an arc commit followed by a failed thread
   * union; it is intentionally independent of review windows and LLM output.
   */
  listEpisodeArcsNeedingThreadAssignment(
    options?: Pick<EpisodeListOptions, 'limit'>,
  ): EpisodicStoreResult<EpisodeArc[]>;
  getProcessingWatermark(
    scope: EpisodicProcessingWatermarkScope,
  ): EpisodicStoreResult<EpisodicProcessingWatermark | undefined>;
  listProcessingWatermarkHealth(): EpisodicStoreResult<EpisodicProcessingWatermarkHealthSummary[]>;
  upsertProcessingWatermark(
    input: EpisodicProcessingWatermarkWriteInput,
  ): EpisodicStoreResult<EpisodicProcessingWatermark>;
  writeEpisodeCandidateDecision(input: EpisodeCandidateDecisionWriteInput): EpisodicStoreResult<EpisodeCandidateDecision>;
  listEpisodeCandidateDecisions(options?: EpisodeCandidateDecisionListOptions): EpisodicStoreResult<EpisodeCandidateDecision[]>;
  writeEpisodeLineage(input: EpisodeLineageWriteInput): EpisodicStoreResult<EpisodeLineage>;
  /**
   * Claims source messages for an episode. Fails closed if any message is
   * already actively claimed by a different episode; re-claiming for the same
   * episode is idempotent.
   */
  claimEpisodeMessages(input: EpisodeMessageClaimWriteInput): EpisodicStoreResult<EpisodeMessageClaim[]>;
  listEpisodeMessageClaims(options?: EpisodeMessageClaimListOptions): EpisodicStoreResult<EpisodeMessageClaim[]>;
  /**
   * Nightly-consolidation claim restructuring: atomically moves every active
   * claim held by the source candidate episodes onto the consolidated target
   * episode and marks the sources superseded (never deleted). Superseded
   * candidates keep their transferred claim rows as history.
   */
  transferEpisodeMessageClaims(input: EpisodeClaimTransferInput): EpisodicStoreResult<EpisodeClaimTransferResult>;
  getMaintenanceDiagnostics(options?: EpisodicMaintenanceDiagnosticsOptions): EpisodicStoreResult<EpisodicMaintenanceDiagnostics>;
}

/**
 * Capability surface held by companion-authored lanes. General synthesis,
 * consolidation, classifiers, and admin callers receive only
 * `EpisodicStorePort`, which has no method capable of creating first-person
 * affect/meaning.
 */
export interface CompanionAuthoredEpisodicStorePort {
  createCompanionAuthoredEpisode(
    input: CompanionAuthoredEpisodeCreateInput,
  ): EpisodicStoreResult<Episode>;
  updateCompanionAuthoredEpisode(
    input: CompanionAuthoredEpisodeUpdateInput,
  ): EpisodicStoreResult<Episode>;
}

/**
 * Machine lifecycle capability that can preserve first-person components from
 * persisted source rows but cannot originate a value absent from those rows.
 * Keep this port out of classifier and generic store dependencies.
 */
export interface FirstPersonPreservingEpisodicStorePort {
  createEpisodePreservingFirstPersonFields(
    input: FirstPersonPreservingEpisodeCreateInput,
  ): EpisodicStoreResult<Episode>;
  updateEpisodePreservingFirstPersonFields(
    input: FirstPersonPreservingEpisodeUpdateInput,
  ): EpisodicStoreResult<Episode>;
}

export const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const EPISODE_LIFECYCLE_STATUSES = new Set<EpisodeLifecycleStatus>(['candidate', 'canonical']);

export function isCanonicalIsoInstant(value: string): boolean {
  return ISO_INSTANT_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}


export function normalizeEpisodeArcMutationAudit(
  audit: EpisodeArcMutationAudit,
  label: string,
): EpisodeArcMutationAudit {
  return {
    actor: parseRequiredText(audit.actor, `${label}.actor`),
    reason: parseRequiredText(audit.reason, `${label}.reason`),
  };
}

export function parseRequiredText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${field} must be non-empty`);
  }
  return trimmed;
}

export function parseOptionalText(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  return parseRequiredText(value, field);
}

export function normalizeRequiredTextList(values: readonly string[], field: string): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const item = parseRequiredText(value, field);
    if (seen.has(item)) continue;
    seen.add(item);
    normalized.push(item);
  }
  return normalized;
}

export function normalizeUnit(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${field} must be a finite number between 0 and 1`);
  }
  return value;
}

export function normalizeEpisodicDiagnosticsNow(value: string | Date | number | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && isCanonicalIsoInstant(value)) return Date.parse(value);
  return Date.now();
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function parseOptionalInstantMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function summarizeEpisodicMaintenanceDiagnostics(input: {
  decisions: readonly EpisodeCandidateDecision[];
  watermarks: readonly EpisodicProcessingWatermark[];
  now: number;
}): EpisodicMaintenanceDiagnostics {
  const decisionCountsByStatus: Record<string, number> = {};
  let canonicalDecisionCount = 0;
  let duplicateCandidateCount = 0;
  let mergeDecisionCount = 0;
  let supersessionDecisionCount = 0;
  let rejectedDecisionCount = 0;
  let reviewDecisionCount = 0;
  const queueAges: number[] = [];
  const processingLatencies: number[] = [];
  let latestProcessedAt: string | undefined;

  for (const decision of input.decisions) {
    increment(decisionCountsByStatus, decision.status);
    if (decision.status === 'canonical' || decision.status === 'accepted') canonicalDecisionCount += 1;
    if (decision.status === 'merged') {
      duplicateCandidateCount += 1;
      mergeDecisionCount += 1;
    }
    if (decision.status === 'superseded') {
      duplicateCandidateCount += 1;
      supersessionDecisionCount += 1;
    }
    if (decision.status === 'rejected') {
      duplicateCandidateCount += 1;
      rejectedDecisionCount += 1;
    }
    if (decision.status === 'needs_review') {
      reviewDecisionCount += 1;
      queueAges.push(Math.max(0, input.now - Date.parse(decision.createdAt)));
    }
  }

  let pendingWatermarkCount = 0;
  for (const watermark of input.watermarks) {
    if (watermark.status !== 'complete' || watermark.reconciliationStatus !== 'clean') {
      pendingWatermarkCount += 1;
      queueAges.push(Math.max(0, input.now - Date.parse(watermark.updatedAt)));
    }
    const processedEndedAtMs = parseOptionalInstantMs(watermark.processedEndedAt);
    const updatedAtMs = parseOptionalInstantMs(watermark.updatedAt);
    if (processedEndedAtMs !== undefined && updatedAtMs !== undefined) {
      processingLatencies.push(Math.max(0, updatedAtMs - processedEndedAtMs));
    }
    if (!latestProcessedAt || watermark.lastProcessedAt > latestProcessedAt) {
      latestProcessedAt = watermark.lastProcessedAt;
    }
  }

  const queueAgeTotal = queueAges.reduce((sum, age) => sum + age, 0);
  const processingLatencyTotal = processingLatencies.reduce((sum, latency) => sum + latency, 0);
  return {
    candidateDecisionCount: input.decisions.length,
    decisionCountsByStatus,
    canonicalDecisionCount,
    duplicateCandidateCount,
    duplicateEpisodeRate: input.decisions.length > 0
      ? duplicateCandidateCount / input.decisions.length
      : 0,
    mergeDecisionCount,
    supersessionDecisionCount,
    rejectedDecisionCount,
    reviewDecisionCount,
    watermarkCount: input.watermarks.length,
    pendingWatermarkCount,
    oldestQueueAgeMs: queueAges.length > 0 ? Math.max(...queueAges) : 0,
    averageQueueAgeMs: queueAges.length > 0 ? queueAgeTotal / queueAges.length : 0,
    averageProcessingLatencyMs: processingLatencies.length > 0
      ? processingLatencyTotal / processingLatencies.length
      : 0,
    ...(latestProcessedAt ? { latestProcessedAt } : {}),
  };
}

export function normalizeOptionalUnit(value: number | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  return normalizeUnit(value, field);
}

export interface NormalizedEpisodeMessageClaimWriteInput {
  episodeId: string;
  sessionId?: string;
  claimedAt?: string;
  claims: EpisodeMessageClaimEntryInput[];
}

export function normalizeEpisodeMessageClaimWriteInput(
  input: EpisodeMessageClaimWriteInput,
): NormalizedEpisodeMessageClaimWriteInput {
  const episodeId = parseRequiredText(input.episodeId, 'episodeId');
  const sessionId = parseOptionalText(input.sessionId, 'sessionId');
  if (input.claims.length === 0) {
    throw new Error('claimEpisodeMessages requires at least one source message claim');
  }
  const byKey = new Map<string, EpisodeMessageClaimEntryInput>();
  for (const claim of input.claims) {
    const claimKey = parseRequiredText(claim.claimKey, 'claims[].claimKey');
    if (byKey.has(claimKey)) {
      throw new Error(`duplicate source message claim key "${claimKey}" in claim input`);
    }
    const turnId = parseOptionalText(claim.turnId, 'claims[].turnId');
    const channelId = parseOptionalText(claim.channelId, 'claims[].channelId');
    byKey.set(claimKey, {
      claimKey,
      ...(turnId ? { turnId } : {}),
      ...(channelId ? { channelId } : {}),
    });
  }
  return {
    episodeId,
    ...(sessionId ? { sessionId } : {}),
    ...(input.claimedAt !== undefined ? { claimedAt: input.claimedAt } : {}),
    claims: [...byKey.values()],
  };
}

export interface NormalizedEpisodeClaimTransferInput {
  sourceEpisodeIds: string[];
  targetEpisodeId: string;
  reason: string;
  transferredAt?: string;
}

export function normalizeEpisodeClaimTransferInput(
  input: EpisodeClaimTransferInput,
): NormalizedEpisodeClaimTransferInput {
  const targetEpisodeId = parseRequiredText(input.targetEpisodeId, 'targetEpisodeId');
  const reason = parseRequiredText(input.reason, 'reason');
  const sourceEpisodeIds = normalizeRequiredTextList(input.sourceEpisodeIds, 'sourceEpisodeIds');
  if (sourceEpisodeIds.length === 0) {
    throw new Error('transferEpisodeMessageClaims requires at least one source episode');
  }
  if (sourceEpisodeIds.includes(targetEpisodeId)) {
    throw new Error('an episode cannot receive claims transferred from itself');
  }
  return {
    sourceEpisodeIds,
    targetEpisodeId,
    reason,
    ...(input.transferredAt !== undefined ? { transferredAt: input.transferredAt } : {}),
  };
}

export function normalizeEpisodeLifecycleStatus(
  value: EpisodeLifecycleStatus | undefined,
): EpisodeLifecycleStatus {
  if (value === undefined) return 'canonical';
  if (!EPISODE_LIFECYCLE_STATUSES.has(value)) {
    throw new Error(`episode lifecycleStatus is not supported: ${String(value)}`);
  }
  return value;
}

/**
 * SQL predicate for one lifecycle status. Legacy rows store NULL and count
 * as canonical; merged/superseded rows are excluded by the live filters.
 */
