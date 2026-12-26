import type {
  BackgroundWorkHandoffRecoveryInput,
  BackgroundWorkReasonCode,
  ClaimedBackgroundWorkJob,
  EnqueueBackgroundWorkInput,
  StoredBackgroundWorkJob,
} from './types.js';

export type SubsystemOutputProjectionStatus = 'pending' | 'applied' | 'failed' | 'outcome_unknown';

export interface SubsystemOutputProjection {
  status: SubsystemOutputProjectionStatus;
  outputRefs: string[];
}

export interface BackgroundWorkJobEnqueueResult {
  outcome: 'enqueued' | 'deduplicated';
  job: StoredBackgroundWorkJob;
  staleDiscardedJobIds: string[];
}

export type BackgroundWorkEnqueueResult =
  | BackgroundWorkJobEnqueueResult
  | {
    /** Permanent turn-level ledger survived terminal job retention cleanup. */
    outcome: 'already_accepted';
    jobId: string;
    staleDiscardedJobIds: [];
  };

export type BackgroundWorkClaimFence = 'owned' | 'foreground_active' | 'lease_lost';

/**
 * Bounded anti-starvation welfare policy (mmo9.7.4). A job crosses the welfare
 * threshold once it has accrued `deferThreshold` claim-level preemption defers
 * OR its first such defer is at least `ageThresholdMs` old; such a job may then
 * be admitted past the availability backoff those defers accrued, into one of
 * `reserveSlots` globally bounded welfare slots whose model calls are protected
 * from gate preemption. This is a reservation in the EXISTING claimNext choke,
 * not a second scheduler (Law 12.4). A `reserveSlots` of 0 disables welfare
 * admission entirely (fail-closed to pre-welfare FIFO behavior).
 */
export interface BackgroundWorkWelfarePolicy {
  deferThreshold: number;
  ageThresholdMs: number;
  reserveSlots: number;
}

/**
 * The supervisor's half of the welfare policy (22ovy). Past `maxDefers`
 * preemption defers a job stops yielding for free: each further preemption is
 * settled through the ordinary attempt ceiling and reported as a health event,
 * so a preemption loop the welfare reserve could not break still terminates.
 * It sits above `deferThreshold`, so welfare admission always gets its chance
 * first.
 */
export interface BackgroundWorkSupervisorWelfarePolicy extends BackgroundWorkWelfarePolicy {
  maxDefers: number;
}

export interface BackgroundWorkExpiredLeaseRecovery {
  /** Rows moved out of `running` by this sweep. */
  recoveredCount: number;
  /** Rows this sweep failed terminally (poison claims and unknown outcomes). */
  terminalJobs: StoredBackgroundWorkJob[];
}

export interface BackgroundWorkStorePort {
  enqueue(input: EnqueueBackgroundWorkInput): Promise<BackgroundWorkJobEnqueueResult>;
  /** Atomic all-or-nothing enqueue for one canonical TurnRecord handoff. */
  enqueueBatch(inputs: readonly EnqueueBackgroundWorkInput[]): Promise<BackgroundWorkEnqueueResult[]>;
  /** Restart-only enqueue authorized by the exact pre-repair receipt identity. */
  recoverBatch(input: BackgroundWorkHandoffRecoveryInput): Promise<BackgroundWorkEnqueueResult[]>;
  /**
   * For each handoff: does the permanent turn-level ledger hold it with exactly
   * these jobs, so that {@link recoverBatch} would add nothing? One read for all
   * of them, without a lock. `true` speaks for that ledger only: whether the job
   * rows were altered since is not checked. `false` means unconfirmed, not
   * unknown: a different or malformed handoff is named by {@link recoverBatch}.
   */
  acceptedHandoffs(
    inputs: readonly BackgroundWorkHandoffRecoveryInput[],
  ): Promise<readonly boolean[]>;
  /**
   * Record turn presence as a lease row only — O(1) with respect to queue
   * depth, never touching job rows (hrmrq.119). The lease excludes only the
   * foreground-exclusive kind (`auto_compaction`) at claim/effect time; all
   * other kinds claim and run concurrently with the turn.
   */
  beginForeground(input: {
    logicalSessionId: string;
    leaseOwner: string;
    leaseId: string;
    nowMs: number;
    leaseDurationMs: number;
  }): Promise<void>;
  renewForeground(input: {
    leaseOwner: string;
    leaseIds: readonly string[];
    nowMs: number;
    leaseDurationMs: number;
  }): Promise<string[]>;
  endForeground(input: {
    logicalSessionId: string;
    leaseOwner: string;
    leaseId: string;
    nowMs: number;
  }): Promise<boolean>;
  claimNext(input: {
    leaseOwner: string;
    nowMs: number;
    leaseDurationMs: number;
    /**
     * Hard exclusion: sessions with a job this owner is already running. Never
     * bypassed (one running job per session is a durable invariant).
     */
    excludedLogicalSessionIds: readonly string[];
    /**
     * Foreground-active sessions this supervisor knows about locally. Excludes
     * only the foreground-exclusive kind (`auto_compaction`) — all other kinds
     * are claimed concurrently with active turns (hrmrq.119). It supplements
     * the durable lease check for the window before an in-flight
     * `beginForeground` insert becomes visible.
     */
    foregroundExcludedLogicalSessionIds?: readonly string[];
    /** Anti-starvation welfare policy (mmo9.7.4). Absent/0-slot disables welfare admission. */
    welfare?: BackgroundWorkWelfarePolicy;
  }): Promise<ClaimedBackgroundWorkJob | null>;
  renewClaims(input: {
    leaseOwner: string;
    jobIds: readonly string[];
    nowMs: number;
    leaseDurationMs: number;
  }): Promise<string[]>;
  assertClaimOwned(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<boolean>;
  checkClaimFence(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<BackgroundWorkClaimFence>;
  /**
   * Open an effect at its durable phase boundary. Writes a `pending` receipt
   * (run entered, no external write attempted yet — the job is still safely
   * requeue-able) and returns `execute`, or the terminal replay disposition for
   * an incumbent receipt. The `pending` phase is promoted to `started` only when
   * the handler crosses its write boundary via {@link commitEffectBoundary}.
   */
  beginEffect(input: {
    jobId: string;
    effectKey: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
    /** Marks effects whose applied/unknown projection state must remain historical. */
    projectsSubsystemOutputs?: boolean;
  }): Promise<'execute' | 'applied' | 'outcome_unknown' | 'foreground_active' | 'lease_lost'>;
  /**
   * Cross the durable side-effect boundary for an already-open (`pending`)
   * effect. Promotes the receipt to `started` under the same per-session lock
   * that foreground acquisition takes, so "effect boundary crossed" and
   * "foreground active" form one total order. Idempotent for a receipt this
   * owner/revision already promoted.
   */
  commitEffectBoundary(input: {
    jobId: string;
    effectKey: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<'crossed' | 'applied' | 'foreground_active' | 'lease_lost'>;
  completeEffect(input: {
    jobId: string;
    effectKey: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
    /** Canonical ref-only projection committed atomically with the applied receipt. */
    outputRefs?: readonly string[];
  }): Promise<void>;
  abandonEffect(input: {
    jobId: string;
    effectKey: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<void>;
  complete(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<StoredBackgroundWorkJob>;
  defer(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    reasonCode: BackgroundWorkReasonCode;
    availableAtMs: number;
    nowMs: number;
  }): Promise<StoredBackgroundWorkJob>;
  failOrRetry(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
    retryAtMs: number;
    /** Preserve a bounded zero-effect deferral's truthful nonterminal reason. */
    retryReasonCode?: 'handler_failed';
    /** Preserve its truthful reason if the normal attempt budget is exhausted. */
    terminalReasonCode?: 'handler_failed';
  }): Promise<StoredBackgroundWorkJob>;
  markClaimMalformed(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    reasonCode: 'malformed_payload' | 'unknown_kind';
    nowMs: number;
  }): Promise<StoredBackgroundWorkJob>;
  markClaimFailed(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    reasonCode:
      | 'source_not_ready'
      | 'model_budget_refused'
      | 'source_missing'
      | 'source_mismatch'
      | 'effect_outcome_unknown';
    nowMs: number;
  }): Promise<StoredBackgroundWorkJob>;
  markClaimStale(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    reasonCode: 'source_missing' | 'source_mismatch' | 'superseded';
    nowMs: number;
  }): Promise<StoredBackgroundWorkJob>;
  /**
   * Durably requeue this owner's running claims that are still pre-boundary —
   * i.e. have no `started`/`applied` effect receipt — during graceful shutdown.
   * A claim whose handler may have crossed its effect boundary (a `started`
   * receipt exists) is left running for lease-expiry recovery so its outcome
   * stays fail-closed. The revision bump fences any still-in-flight worker: its
   * next {@link commitEffectBoundary} will fail ownership before it can write.
   * Returns the requeued jobs so the supervisor can emit lifecycle telemetry.
   */
  requeuePreBoundaryClaims(input: {
    leaseOwner: string;
    nowMs: number;
    reasonCode: 'shutdown';
  }): Promise<StoredBackgroundWorkJob[]>;
  /**
   * Move every expired `running` claim out of its lease. A claim that crossed
   * an effect boundary fails closed (`effect_outcome_unknown`); a pre-boundary
   * claim returns to `retry_wait` without spending an attempt, unless its lease
   * has now expired `BACKGROUND_WORK_LEASE_EXPIRY_LIMIT` times, in which case
   * it fails terminally with `lease_expired`. `terminalJobs` carries every row
   * this sweep failed so the supervisor can raise the health signal.
   */
  recoverExpired(input: { nowMs: number }): Promise<BackgroundWorkExpiredLeaseRecovery>
  purgeTerminal(input: { completedBeforeMs: number; limit: number }): Promise<number>;
  countRunnable(input: { nowMs: number }): Promise<number>;
  countPending(): Promise<number>;
  get(jobId: string): Promise<StoredBackgroundWorkJob | null>;
  /**
   * Permanent append-only output projection. It survives terminal job/receipt
   * retention and requires the complete source binding to prevent cross-session
   * or stale-turn resolution.
   */
  listSubsystemOutputRefs(input: {
    logicalSessionId: string;
    sourceChannelId: string;
    sourceTurnId: string;
    sourceRequestId: string;
  }): Promise<string[]>;
  getSubsystemOutputProjection(input: {
    logicalSessionId: string;
    sourceChannelId: string;
    sourceTurnId: string;
    sourceRequestId: string;
  }): Promise<SubsystemOutputProjection>;
  close(): Promise<void>;
}
