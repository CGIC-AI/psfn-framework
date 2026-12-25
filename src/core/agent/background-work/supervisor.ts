import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';

import type { EventBus } from '../../../shared/event-bus.js';
import { createComponentLogger } from '../../../shared/logger.js';
import { emitTurnPerformance } from '../../../shared/telemetry/turn-performance.js';
import {
  emitHealthEvent,
  hashHealthEventSubject,
  processObserverId,
  type HealthEventEvidence,
  type HealthEventOwner,
} from '../../../shared/contracts/health-event.js';
import type { TurnPerformanceDeferReason } from '../../../shared/telemetry/turn-performance.js';
import type {
  BackgroundWorkEnqueueResult,
  BackgroundWorkStorePort,
  BackgroundWorkSupervisorWelfarePolicy,
} from './store-port.js';
import type { BackgroundWorkSupervisorTuning } from './config.js';
import {
  BACKGROUND_WORK_KINDS,
  assertClaimedBackgroundWorkBinding,
  parseBackgroundWorkPayload,
  type BackgroundWorkKind,
  type BackgroundWorkHandoffRecoveryInput,
  type BackgroundWorkPayload,
  type ClaimedBackgroundWorkJob,
  type EnqueueBackgroundWorkInput,
  type StoredBackgroundWorkJob,
} from './types.js';

const log = createComponentLogger('BackgroundWorkSupervisor');
const TERMINAL_PURGE_BATCH_SIZE = 500;
// Code-owned source-integrity invariant: give canonical turn/session writers a
// bounded publication window, measured from durable job creation rather than
// scheduler frequency. This preserves the pre-durable-lane 60-second contract.
const SOURCE_RECORD_GRACE_MS = 60_000;

export interface BackgroundWorkExecutionInput {
  job: ClaimedBackgroundWorkJob;
  payload: BackgroundWorkPayload;
  effects: BackgroundWorkEffectRunner;
  /**
   * Aborts when the claim can no longer make forward progress safely — graceful
   * shutdown began or durable lease ownership was lost. Handlers may forward it
   * to cancellable provider/compute calls so pre-boundary work unwinds promptly
   * instead of waiting out the shutdown drain. Crossing the effect boundary is
   * still gated by the effect runner, never by this signal alone.
   */
  signal: AbortSignal;
}

export interface BackgroundWorkEffectRunner {
  assertOwned(): Promise<void>;
  run(
    effectKey: string,
    operation: (assertOwned: () => Promise<void>) => Promise<readonly string[] | void>,
    options?: { projectsSubsystemOutputs?: boolean },
  ): Promise<void>;
}

export type BackgroundWorkExecutor = (
  input: BackgroundWorkExecutionInput,
) => Promise<void>;

export type BackgroundWorkExecutionScope = (
  handler: () => Promise<void>,
) => Promise<void>;

export interface BackgroundWorkAutomataLifecyclePort {
  onClaimed(input: {
    job: ClaimedBackgroundWorkJob;
    payload: BackgroundWorkPayload;
  }): Promise<void>;
  onCompleted(input: {
    job: ClaimedBackgroundWorkJob;
    payload: BackgroundWorkPayload;
  }): Promise<void>;
  onFailed(input: {
    job: ClaimedBackgroundWorkJob;
    payload: BackgroundWorkPayload;
    reasonCode: StoredBackgroundWorkJob['reasonCode'];
  }): Promise<void>;
  /**
   * vxllk: the expiry sweep dead-lettered a claim whose owning process is
   * gone. The recovering process terminalizes every Automata run that job
   * could have opened, so none stays running until the next restart.
   */
  onExpiredTerminal(input: {
    job: StoredBackgroundWorkJob;
    reasonCode: StoredBackgroundWorkJob['reasonCode'];
  }): Promise<void>;
}

export interface BackgroundWorkSupervisorOptions extends BackgroundWorkSupervisorTuning {
  store: BackgroundWorkStorePort;
  eventBus: EventBus;
  executor: BackgroundWorkExecutor;
  now?: () => number;
  leaseOwner?: string;
  /**
   * Required anti-starvation welfare policy (mmo9.7.4), resolved from the
   * scheduler.json owner contract. `reserveSlots: 0` disables welfare admission
   * entirely (fail-closed to pre-welfare FIFO behavior); `maxDefers` bounds
   * preemption re-dispatch either way (22ovy).
   */
  welfare: BackgroundWorkSupervisorWelfarePolicy;
  /** Canonical automata lifecycle for eligible durable background workers. */
  automataLifecycle?: BackgroundWorkAutomataLifecyclePort;
  /**
   * In-process owner cleanup after a parsed job is durably terminally failed.
   * Retryable failures do not fire this callback.
   */
  onTerminalFailure?: (input: {
    jobId: string;
    kind: BackgroundWorkKind;
    payload: BackgroundWorkPayload;
    reasonCode: StoredBackgroundWorkJob['reasonCode'];
  }) => void;
  /**
   * Ownership the supervisor stamps on its health events (bead
   * psfn-framework-7qeo1.24.1). The agent entrypoint declares it; absent, the
   * supervisor still runs and still emits turn-performance telemetry, it just
   * contributes nothing to the health plane.
   */
  healthEventOwner?: HealthEventOwner;
}

export interface ForegroundWorkLease {
  readonly id: string;
  readonly logicalSessionId: string;
  readonly ready: Promise<void>;
  /** Aborts when the durable foreground fence can no longer prove ownership. */
  readonly signal: AbortSignal;
}

interface ManagedForegroundWorkLease extends ForegroundWorkLease {
  readonly controller: AbortController;
}

class ForegroundWorkLeaseLostError extends Error {
  constructor() {
    super('Foreground work lease ownership was lost');
    this.name = 'ForegroundWorkLeaseLostError';
  }
}

class BackgroundWorkLeaseLostError extends Error {
  constructor() {
    super('Background work lease ownership was lost');
    this.name = 'BackgroundWorkLeaseLostError';
  }
}

class BackgroundWorkEffectOutcomeUnknownError extends Error {
  constructor() {
    super('A prior background effect outcome is unknown');
    this.name = 'BackgroundWorkEffectOutcomeUnknownError';
  }
}

/**
 * Thrown from a pre-boundary fence when graceful shutdown begins. It proves the
 * claim never crossed its durable side-effect boundary, so the supervisor may
 * leave the row running for the pre-boundary requeue sweep instead of failing
 * it. It is never thrown once the boundary has been crossed.
 */
class BackgroundWorkShutdownRequeueError extends Error {
  constructor() {
    super('Background work interrupted before its effect boundary by shutdown');
    this.name = 'BackgroundWorkShutdownRequeueError';
  }
}

export class BackgroundWorkDeferredError extends Error {
  constructor(
    readonly reasonCode:
      | 'foreground_active'
      | 'source_not_ready'
      | 'model_budget_refused'
      | 'handler_failed',
    /** Left out, the job waits the longest retry delay. */
    readonly delayMs?: number,
    readonly terminalReasonCode?:
      | 'source_not_ready'
      | 'source_missing'
      | 'handler_failed',
  ) {
    super(`Background work deferred: ${reasonCode}`);
    this.name = 'BackgroundWorkDeferredError';
  }
}

export class BackgroundWorkStaleError extends Error {
  constructor(readonly reasonCode: 'superseded') {
    super(`Background work stale: ${reasonCode}`);
    this.name = 'BackgroundWorkStaleError';
  }
}

export class BackgroundWorkPermanentError extends Error {
  constructor(readonly reasonCode: 'source_missing' | 'source_mismatch') {
    super(`Background work permanently failed: ${reasonCode}`);
    this.name = 'BackgroundWorkPermanentError';
  }
}

function requirePositiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive safe integer`);
  }
  return value;
}

function requireNonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative safe integer`);
  }
  return value;
}

/**
 * Model budget windows are UTC days and calendar months. A job still refused
 * after the whole month that follows its own is not waiting for one to open.
 */
function modelBudgetWaitEndsAtMs(createdAtMs: number): number {
  const createdAt = new Date(createdAtMs);
  return Date.UTC(createdAt.getUTCFullYear(), createdAt.getUTCMonth() + 2);
}

function isBackgroundWorkKind(value: string): value is BackgroundWorkKind {
  return BACKGROUND_WORK_KINDS.some(kind => kind === value);
}

function telemetryDisposition(job: StoredBackgroundWorkJob): TurnPerformanceDeferReason {
  switch (job.state) {
    case 'queued': return 'queued';
    case 'deferred': return 'rescheduled';
    case 'retry_wait': return 'retry_scheduled';
    case 'running': return 'started';
    case 'succeeded': return 'succeeded';
    case 'failed': return job.reasonCode === 'malformed_payload' || job.reasonCode === 'unknown_kind'
      ? 'malformed_dropped'
      : 'failed';
    case 'stale_discarded': return 'stale_discarded';
  }
}

export class BackgroundWorkSupervisor {
  private readonly store: BackgroundWorkStorePort;
  private readonly eventBus: EventBus;
  private readonly executor: BackgroundWorkExecutor;
  private readonly now: () => number;
  private readonly leaseOwner: string;
  private readonly maxConcurrentSessions: number;
  private readonly leaseDurationMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly terminalRetentionMs: number;
  private readonly cleanupIntervalMs: number;
  private readonly welfare: BackgroundWorkSupervisorWelfarePolicy;
  private readonly automataLifecycle: BackgroundWorkAutomataLifecyclePort | undefined;
  private readonly onTerminalFailure: BackgroundWorkSupervisorOptions['onTerminalFailure'];
  private readonly healthEventOwner: HealthEventOwner | undefined;
  private readonly foregroundCounts = new Map<string, number>();
  private readonly foregroundLeases = new Map<string, ManagedForegroundWorkLease>();
  private readonly readyForegroundLeaseIds = new Set<string>();
  private readonly running = new Map<string, {
    job: ClaimedBackgroundWorkJob;
    promise: Promise<void>;
    fence: { lost: boolean };
    controller: AbortController;
  }>();
  /**
   * A claim pass serves every session, but is requested from inside whichever
   * turn just queued work. Claimed jobs must not run in that turn's async
   * scopes: its session owner refuses their reads, and its run charge would
   * book their model calls as interactive.
   */
  private readonly runOutsideTurn = AsyncLocalStorage.snapshot();
  private tickPromise: Promise<void> | null = null;
  private chainedTickPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopping = false;
  private lastCleanupAtMs = Number.NEGATIVE_INFINITY;
  private heartbeatPromise: Promise<void> | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private executionScope: BackgroundWorkExecutionScope | null = null;

  constructor(options: BackgroundWorkSupervisorOptions) {
    this.store = options.store;
    this.eventBus = options.eventBus;
    this.executor = options.executor;
    this.healthEventOwner = options.healthEventOwner;
    this.now = options.now ?? Date.now;
    this.leaseOwner = options.leaseOwner?.trim() || `background-supervisor:${randomUUID()}`;
    this.maxConcurrentSessions = requirePositiveInteger(
      options.maxConcurrentSessions,
      'maxConcurrentSessions',
    );
    this.leaseDurationMs = requirePositiveInteger(
      options.leaseDurationMs,
      'leaseDurationMs',
    );
    this.retryBaseDelayMs = requirePositiveInteger(
      options.retryBaseDelayMs,
      'retryBaseDelayMs',
    );
    this.retryMaxDelayMs = requirePositiveInteger(
      options.retryMaxDelayMs,
      'retryMaxDelayMs',
    );
    if (this.retryMaxDelayMs < this.retryBaseDelayMs) {
      throw new Error('retryMaxDelayMs must be greater than or equal to retryBaseDelayMs');
    }
    this.shutdownTimeoutMs = requireNonNegativeInteger(
      options.shutdownTimeoutMs,
      'shutdownTimeoutMs',
    );
    this.terminalRetentionMs = requirePositiveInteger(
      options.terminalRetentionMs,
      'terminalRetentionMs',
    );
    this.cleanupIntervalMs = requirePositiveInteger(
      options.cleanupIntervalMs,
      'cleanupIntervalMs',
    );
    const reserveSlots = requireNonNegativeInteger(
      options.welfare.reserveSlots,
      'welfare.reserveSlots',
    );
    this.welfare = {
      deferThreshold: requirePositiveInteger(
        options.welfare.deferThreshold,
        'welfare.deferThreshold',
      ),
      ageThresholdMs: requireNonNegativeInteger(
        options.welfare.ageThresholdMs,
        'welfare.ageThresholdMs',
      ),
      reserveSlots,
      maxDefers: requirePositiveInteger(options.welfare.maxDefers, 'welfare.maxDefers'),
    };
    if (this.welfare.maxDefers <= this.welfare.deferThreshold) {
      throw new Error('welfare.maxDefers must be greater than welfare.deferThreshold');
    }
    this.automataLifecycle = options.automataLifecycle;
    this.onTerminalFailure = options.onTerminalFailure;
  }

  async enqueue(inputs: readonly EnqueueBackgroundWorkInput[]): Promise<void> {
    if (this.stopping) throw new Error('Background work supervisor is stopping');
    const results = await this.store.enqueueBatch(inputs);
    await this.handleEnqueueResults(inputs, results);
  }

  async recoverHandoff(input: BackgroundWorkHandoffRecoveryInput): Promise<void> {
    if (this.stopping) throw new Error('Background work supervisor is stopping');
    const results = await this.store.recoverBatch(input);
    await this.handleEnqueueResults(input.jobs, results);
  }

  async acceptedHandoffs(
    inputs: readonly BackgroundWorkHandoffRecoveryInput[],
  ): Promise<readonly boolean[]> {
    return await this.store.acceptedHandoffs(inputs);
  }

  private async handleEnqueueResults(
    inputs: readonly EnqueueBackgroundWorkInput[],
    results: readonly BackgroundWorkEnqueueResult[],
  ): Promise<void> {
    for (let index = 0; index < inputs.length; index += 1) {
      const result = results[index]!;
      if (result.outcome === 'already_accepted') continue;
      this.emitJobTelemetry(result.job, result.outcome === 'deduplicated' ? 'deduplicated' : undefined);
      for (const staleJobId of result.staleDiscardedJobIds) {
        const stale = await this.store.get(staleJobId);
        if (stale) this.emitJobTelemetry(stale);
      }
    }
    // Event-driven pump (hwars.3): accepted work triggers a claim pass now
    // instead of waiting out the scheduler's coarse tick, which is demoted to
    // a liveness backstop. Fire-and-forget: enqueue durability is already
    // committed, and a failed pass is retried by the next kick or tick.
    this.requestClaimPass();
  }

  setExecutionScope(scope: BackgroundWorkExecutionScope): void {
    if (this.executionScope) {
      throw new Error('Background work execution scope is already configured');
    }
    if (this.tickPromise || this.running.size > 0) {
      throw new Error('Background work execution scope must be configured before claims begin');
    }
    this.executionScope = scope;
  }

  /** Fire-and-forget claim pass; failures are logged and retried by the next kick or scheduler tick. */
  private requestClaimPass(): void {
    if (this.stopping) return;
    void this.tick().catch((error) => {
      log.error('Background claim pass failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    });
  }

  beginForeground(logicalSessionId: string): ForegroundWorkLease {
    const normalizedSessionId = logicalSessionId.trim();
    if (!normalizedSessionId) throw new Error('Foreground work requires a logical session id');
    let settleReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      settleReady = resolve;
      rejectReady = reject;
    });
    const controller = new AbortController();
    const lease: ManagedForegroundWorkLease = {
      id: randomUUID(),
      logicalSessionId: normalizedSessionId,
      ready,
      signal: controller.signal,
      controller,
    };
    this.foregroundLeases.set(lease.id, lease);
    const current = this.foregroundCounts.get(normalizedSessionId) ?? 0;
    this.foregroundCounts.set(normalizedSessionId, current + 1);
    void this.store.beginForeground({
      logicalSessionId: normalizedSessionId,
      leaseOwner: this.leaseOwner,
      leaseId: lease.id,
      nowMs: this.now(),
      leaseDurationMs: this.leaseDurationMs,
    }).then(() => {
      this.readyForegroundLeaseIds.add(lease.id);
      this.ensureHeartbeat();
      settleReady();
    }).catch((error) => {
      this.foregroundLeases.delete(lease.id);
      this.readyForegroundLeaseIds.delete(lease.id);
      const count = this.foregroundCounts.get(normalizedSessionId) ?? 0;
      if (count <= 1) this.foregroundCounts.delete(normalizedSessionId);
      else this.foregroundCounts.set(normalizedSessionId, count - 1);
      rejectReady(error);
    });
    return lease;
  }

  async endForeground(lease: ForegroundWorkLease): Promise<void> {
    await lease.ready;
    const managedLease = this.foregroundLeases.get(lease.id);
    if (!managedLease) return;
    this.foregroundLeases.delete(lease.id);
    this.readyForegroundLeaseIds.delete(lease.id);
    const current = this.foregroundCounts.get(lease.logicalSessionId) ?? 0;
    if (current > 1) {
      this.foregroundCounts.set(lease.logicalSessionId, current - 1);
      await this.store.endForeground({
        logicalSessionId: lease.logicalSessionId,
        leaseOwner: this.leaseOwner,
        leaseId: lease.id,
        nowMs: this.now(),
      });
      return;
    }
    this.foregroundCounts.delete(lease.logicalSessionId);
    await this.store.endForeground({
      logicalSessionId: lease.logicalSessionId,
      leaseOwner: this.leaseOwner,
      leaseId: lease.id,
      nowMs: this.now(),
    });
    if (this.running.size === 0 && this.readyForegroundLeaseIds.size === 0) this.stopHeartbeat();
  }

  /**
   * Run a claim pass. Passes never run concurrently, but a request that
   * arrives while one is in flight must not be swallowed by it: the in-flight
   * pass captured its claim-time snapshot (`now`, exclusions) before this
   * request existed, so deduping onto it can strand work that just became
   * runnable until the next scheduler tick (the hrmrq.119 fixA wedge class).
   * Instead, exactly one follow-up pass is chained after the in-flight one;
   * concurrent late requests coalesce onto that same follow-up.
   */
  async tick(): Promise<void> {
    if (this.stopping) return;
    if (!this.tickPromise) {
      this.tickPromise = this.runOutsideTurn(() => this.runTick())
        .finally(() => { this.tickPromise = null; });
      return this.tickPromise;
    }
    this.chainedTickPromise ??= this.tickPromise
      .catch(() => undefined)
      .then(() => {
        this.chainedTickPromise = null;
        return this.tick();
      });
    return this.chainedTickPromise;
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.running.values()].map(entry => entry.promise));
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    // Signal every in-flight claim so cancellable provider/compute unwinds and
    // its next pre-boundary fence throws a requeue rather than crossing.
    for (const entry of this.running.values()) {
      if (!entry.controller.signal.aborted) entry.controller.abort();
    }
    const stopAttempt = (async () => {
      await this.tickPromise;
      // A chained follow-up pass no-ops under `stopping`; awaiting it here just
      // guarantees no pass is left mid-flight when the store closes.
      await this.chainedTickPromise;
      const runningPromises = [...this.running.values()].map(entry => entry.promise);
      if (runningPromises.length > 0 && this.shutdownTimeoutMs > 0) {
        await Promise.race([
          Promise.allSettled(runningPromises),
          new Promise<void>(resolve => setTimeout(resolve, this.shutdownTimeoutMs)),
        ]);
      }
      // Durably requeue only pre-boundary work under its claim token before the
      // store closes. A claim that may have crossed its effect boundary keeps a
      // `started` receipt and is left running for fail-closed lease-expiry
      // recovery; the revision bump on requeued rows fences any worker still
      // in-flight from crossing after we release it.
      const requeued = await this.store.requeuePreBoundaryClaims({
        leaseOwner: this.leaseOwner,
        nowMs: this.now(),
        reasonCode: 'shutdown',
      });
      for (const job of requeued) this.emitJobTelemetry(job);
      this.stopHeartbeat();
    })();
    this.stopPromise = stopAttempt;
    try {
      await stopAttempt;
    } catch (error) {
      // Permit an explicit bounded retry by the shutdown owner. `stopping`
      // remains true, so no new claims or enqueue handoffs can enter between
      // attempts and the database must remain open until one succeeds. A
      // stop is one-way: aborted claims may still be unwinding toward their
      // pre-boundary fence, so the supervisor never resumes serving. An owner
      // whose bounded retries are exhausted must end the process
      // (psfn-framework-69l9c) rather than leave it running half-stopped.
      if (this.stopPromise === stopAttempt) this.stopPromise = null;
      throw error;
    }
  }

  private async runTick(): Promise<void> {
    const nowMs = this.now();
    await this.heartbeat();
    const expired = await this.store.recoverExpired({ nowMs });
    for (const job of expired.terminalJobs) await this.settleExpiredTerminal(job);
    if (nowMs - this.lastCleanupAtMs >= this.cleanupIntervalMs) {
      await this.store.purgeTerminal({
        completedBeforeMs: Math.max(0, nowMs - this.terminalRetentionMs),
        limit: TERMINAL_PURGE_BATCH_SIZE,
      });
      this.lastCleanupAtMs = nowMs;
    }

    while (!this.stopping && this.running.size < this.maxConcurrentSessions) {
      // Split the exclusion set: a session running a claim is a HARD exclusion
      // (one running job per session is a durable invariant), while a session
      // with foreground activity excludes only the foreground-exclusive
      // auto_compaction kind — everything else claims concurrently with the
      // turn (hrmrq.119).
      const runningExcluded = new Set<string>();
      for (const entry of this.running.values()) {
        runningExcluded.add(entry.job.logicalSessionId);
      }
      const foregroundExcluded = new Set(this.foregroundCounts.keys());
      const job = await this.store.claimNext({
        leaseOwner: this.leaseOwner,
        nowMs: this.now(),
        leaseDurationMs: this.leaseDurationMs,
        excludedLogicalSessionIds: [...runningExcluded],
        foregroundExcludedLogicalSessionIds: [...foregroundExcluded],
        welfare: this.welfare,
      });
      if (!job) break;
      const fence = { lost: false };
      const controller = new AbortController();
      this.ensureHeartbeat();
      const execute = () => this.executeClaim(job, fence, controller);
      const promise = Promise.resolve().then(() => (
        this.executionScope ? this.executionScope(execute) : execute()
      ))
        .catch((error) => {
          // A lease/CAS fence may have moved while the handler was running.
          // Leave the durable row for expiry recovery; never leak an unhandled
          // rejection from a scheduler-launched background promise.
          log.error('Background claim execution failed', {
            jobId: job.jobId,
            kind: job.kind,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        })
        .finally(() => {
          this.running.delete(job.jobId);
          if (this.running.size === 0 && this.foregroundLeases.size === 0) this.stopHeartbeat();
          // Settlement pump: one running job per session is a durable
          // invariant, so a deep single-session backlog drains one claim at a
          // time — chaining the next pass off each settlement makes that drain
          // continuous instead of one job per scheduler tick.
          this.requestClaimPass();
        });
      this.running.set(job.jobId, { job, promise, fence, controller });
    }
  }

  private async executeClaim(
    job: ClaimedBackgroundWorkJob,
    fence: { lost: boolean },
    controller: AbortController,
  ): Promise<void> {
    // Background automata run concurrently with chat turns (hrmrq.119); only
    // the foreground-exclusive auto_compaction kind yields to an active turn,
    // because it would hide the message of a turn that is not recorded yet. This
    // covers the race where a turn began between claimNext's exclusion check
    // and this execution; the durable effect fences enforce the same rule.
    if (job.kind === 'auto_compaction' && this.foregroundCounts.has(job.logicalSessionId)) {
      await this.transitionClaimToDeferred(job, 'foreground_active', this.retryBaseDelayMs);
      return;
    }
    if (!isBackgroundWorkKind(job.kind)) {
      const malformed = await this.store.markClaimMalformed({
        jobId: job.jobId,
        leaseOwner: this.leaseOwner,
        expectedRevision: job.revision,
        reasonCode: 'unknown_kind',
        nowMs: this.now(),
      });
      this.emitJobTelemetry(malformed, undefined, this.executionDurationMs(job));
      return;
    }
    let payload: BackgroundWorkPayload;
    try {
      payload = parseBackgroundWorkPayload(job.kind, job.payload);
      assertClaimedBackgroundWorkBinding(job, payload);
    } catch {
      const malformed = await this.store.markClaimMalformed({
        jobId: job.jobId,
        leaseOwner: this.leaseOwner,
        expectedRevision: job.revision,
        reasonCode: 'malformed_payload',
        nowMs: this.now(),
      });
      this.emitJobTelemetry(malformed, undefined, this.executionDurationMs(job));
      return;
    }

    this.emitJobTelemetry(job);
    try {
      await this.automataLifecycle?.onClaimed({ job, payload });
      await this.executor({
        job,
        payload,
        effects: this.createEffectRunner(job, fence),
        signal: controller.signal,
      });
      await this.automataLifecycle?.onCompleted({ job, payload });
    } catch (error) {
      if (error instanceof BackgroundWorkShutdownRequeueError) {
        // Pre-boundary interruption: the claim never crossed its effect
        // boundary. Leave the row running for the shutdown requeue sweep, which
        // returns it to pending under a bumped revision. Never fail or retry it
        // here — that would count a shutdown as an attempt.
        log.debug('Background claim interrupted before effect boundary by shutdown', {
          jobId: job.jobId,
          kind: job.kind,
        });
        return;
      }
      if (controller.signal.aborted && (fence.lost || this.stopping)) {
        // The claim's own signal fired (lease lost or shutdown) and the handler
        // unwound with something other than the typed requeue — an AbortError
        // from a fence wait or a cancelled provider call. With the lease gone
        // every durable transition below would conflict, and under shutdown the
        // row belongs to the requeue sweep or expiry recovery, so neither case
        // may count as a consumed attempt.
        log.debug('Background claim unwound after its signal aborted', {
          jobId: job.jobId,
          kind: job.kind,
          reason: fence.lost ? 'lease_lost' : 'shutdown',
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return;
      }
      if (error instanceof BackgroundWorkDeferredError) {
        let requeueDelayMs = error.delayMs ?? this.retryMaxDelayMs;
        if (error.reasonCode === 'foreground_active') {
          const yielded = await this.yieldToForeground(job, payload, requeueDelayMs);
          if (yielded.deferred) return;
          // Past the preemption bound: the yield consumes an attempt below.
          requeueDelayMs = yielded.backoffMs;
        }

        // Neither reason says anything about the work itself, so the wait costs
        // no attempt and is bounded by the job's age instead.
        if (error.reasonCode === 'source_not_ready' || error.reasonCode === 'model_budget_refused') {
          const nowMs = this.now();
          const waitEndsAtMs = error.reasonCode === 'model_budget_refused'
            ? modelBudgetWaitEndsAtMs(job.createdAtMs)
            : job.createdAtMs + SOURCE_RECORD_GRACE_MS;
          if (nowMs < waitEndsAtMs) {
            await this.transitionClaimToDeferred(job, error.reasonCode, requeueDelayMs);
            return;
          }
          const terminalReasonCode = error.terminalReasonCode === 'source_missing'
            ? 'source_missing'
            : error.reasonCode;
          const failed = await this.store.markClaimFailed({
            jobId: job.jobId,
            leaseOwner: this.leaseOwner,
            expectedRevision: job.revision,
            reasonCode: terminalReasonCode,
            nowMs,
          });
          await this.emitExecutionSettlement(job, payload, failed);
          return;
        }

        // Handler-drain requeues, and foreground yields past their bound,
        // crossed no effect boundary, but they still need a durable budget.
        // Route them through the ordinary attempt ceiling.
        const nowMs = this.now();
        const settled = await this.store.failOrRetry({
          jobId: job.jobId,
          leaseOwner: this.leaseOwner,
          expectedRevision: job.revision,
          nowMs,
          retryAtMs: nowMs + Math.max(0, requeueDelayMs),
          retryReasonCode: 'handler_failed',
          terminalReasonCode: 'handler_failed',
        });
        await this.emitExecutionSettlement(job, payload, settled);
        return;
      }
      if (error instanceof BackgroundWorkStaleError) {
        const stale = await this.store.markClaimStale({
          jobId: job.jobId,
          leaseOwner: this.leaseOwner,
          expectedRevision: job.revision,
          reasonCode: error.reasonCode,
          nowMs: this.now(),
        });
        this.emitJobTelemetry(stale, undefined, this.executionDurationMs(job));
        return;
      }
      if (error instanceof BackgroundWorkPermanentError) {
        const failed = await this.store.markClaimFailed({
          jobId: job.jobId,
          leaseOwner: this.leaseOwner,
          expectedRevision: job.revision,
          reasonCode: error.reasonCode,
          nowMs: this.now(),
        });
        await this.emitExecutionSettlement(job, payload, failed);
        return;
      }
      if (error instanceof BackgroundWorkEffectOutcomeUnknownError) {
        const failed = await this.store.markClaimFailed({
          jobId: job.jobId,
          leaseOwner: this.leaseOwner,
          expectedRevision: job.revision,
          reasonCode: 'effect_outcome_unknown',
          nowMs: this.now(),
        });
        await this.emitExecutionSettlement(job, payload, failed);
        return;
      }
      if (error instanceof BackgroundWorkLeaseLostError) return;
      const failed = await this.store.failOrRetry({
        jobId: job.jobId,
        leaseOwner: this.leaseOwner,
        expectedRevision: job.revision,
        nowMs: this.now(),
        retryAtMs: this.now() + this.retryDelayMs(job.attemptCount + 1),
      });
      await this.emitExecutionSettlement(job, payload, failed);
      return;
    }

    try {
      const completed = await this.store.complete({
        jobId: job.jobId,
        leaseOwner: this.leaseOwner,
        expectedRevision: job.revision,
        nowMs: this.now(),
      });
      this.emitJobTelemetry(completed, undefined, this.executionDurationMs(job));
    } catch (error) {
      if (!this.stopping) throw error;
      log.debug('Background claim settled after shutdown release', { jobId: job.jobId });
    }
  }

  private async transitionClaimToDeferred(
    job: ClaimedBackgroundWorkJob,
    reasonCode: 'foreground_active' | 'source_not_ready' | 'model_budget_refused',
    delayMs: number,
  ): Promise<void> {
    const nowMs = this.now();
    const deferred = await this.store.defer({
      jobId: job.jobId,
      leaseOwner: this.leaseOwner,
      expectedRevision: job.revision,
      reasonCode,
      availableAtMs: nowMs + Math.max(0, delayMs),
      nowMs,
    });
    this.emitJobTelemetry(deferred, undefined, this.executionDurationMs(job));
  }

  /**
   * 22ovy: a handler that yielded to foreground work (a model-call preemption
   * or a foreground effect fence) is deferred with an exponential backoff on
   * its durable defer count, so a job that keeps losing its model call to
   * foreground traffic re-dispatches less and less often instead of every few
   * seconds. Welfare admission bypasses that backoff once the job is aged, so
   * the backoff never delays a protected completion. Past `maxDefers` the
   * yield is no longer free: it is reported and the caller routes it through
   * the ordinary attempt ceiling, so the loop ends in a terminal failure.
   */
  private async yieldToForeground(
    job: ClaimedBackgroundWorkJob,
    payload: BackgroundWorkPayload,
    baseDelayMs: number,
  ): Promise<{ deferred: boolean; backoffMs: number }> {
    const backoffMs = Math.min(
      this.retryMaxDelayMs,
      Math.max(0, baseDelayMs) * (2 ** job.deferCount),
    );
    if (job.deferCount < this.welfare.maxDefers) {
      await this.transitionClaimToDeferred(job, 'foreground_active', backoffMs);
      return { deferred: true, backoffMs };
    }
    log.warn('Background job exceeded its foreground preemption bound', {
      jobId: job.jobId,
      kind: job.kind,
      deferCount: job.deferCount,
      maxDefers: this.welfare.maxDefers,
      attemptCount: job.attemptCount,
    });
    this.emitBackgroundHealthEvent('background_work_preemption_bounded', payload.kind, {
      deferCount: job.deferCount,
      attemptCount: job.attemptCount,
    });
    return { deferred: false, backoffMs };
  }

  private retryDelayMs(attempt: number): number {
    return Math.min(
      this.retryMaxDelayMs,
      this.retryBaseDelayMs * (2 ** Math.max(0, attempt - 1)),
    );
  }

  private createEffectRunner(
    job: ClaimedBackgroundWorkJob,
    fence: { lost: boolean },
  ): BackgroundWorkEffectRunner {
    const assertLeaseOwned = async (): Promise<void> => {
      if (fence.lost) throw new BackgroundWorkLeaseLostError();
      const owned = await this.store.assertClaimOwned({
        jobId: job.jobId,
        leaseOwner: this.leaseOwner,
        expectedRevision: job.revision,
        nowMs: this.now(),
      });
      if (!owned) {
        fence.lost = true;
        throw new BackgroundWorkLeaseLostError();
      }
    };
    const assertEffectAllowed = async (): Promise<void> => {
      if (fence.lost) throw new BackgroundWorkLeaseLostError();
      const disposition = await this.store.checkClaimFence({
        jobId: job.jobId,
        leaseOwner: this.leaseOwner,
        expectedRevision: job.revision,
        nowMs: this.now(),
      });
      if (disposition === 'foreground_active') {
        throw new BackgroundWorkDeferredError('foreground_active', this.retryBaseDelayMs);
      }
      if (disposition === 'lease_lost') {
        fence.lost = true;
        throw new BackgroundWorkLeaseLostError();
      }
    };
    // Pre-boundary shutdown is a requeue, not a failure: it must abort the
    // handler before it can cross its effect boundary. Once the boundary has
    // been crossed this must not fire, or an in-progress write would be torn.
    const throwIfShuttingDown = (): void => {
      if (this.stopping) throw new BackgroundWorkShutdownRequeueError();
    };
    return {
      assertOwned: async () => {
        throwIfShuttingDown();
        await assertEffectAllowed();
      },
      run: async (effectKey, operation, effectOptions) => {
        throwIfShuttingDown();
        await assertEffectAllowed();
        // Open the effect as `pending`: the run has entered but no external
        // write has been attempted, so the job stays safely requeue-able until
        // the handler crosses its write boundary below.
        const disposition = await this.store.beginEffect({
          jobId: job.jobId,
          effectKey,
          leaseOwner: this.leaseOwner,
          expectedRevision: job.revision,
          nowMs: this.now(),
          ...(effectOptions?.projectsSubsystemOutputs
            ? { projectsSubsystemOutputs: true }
            : {}),
        });
        if (disposition === 'foreground_active') {
          throw new BackgroundWorkDeferredError('foreground_active', this.retryBaseDelayMs);
        }
        if (disposition === 'lease_lost') {
          fence.lost = true;
          throw new BackgroundWorkLeaseLostError();
        }
        if (disposition === 'applied') return;
        if (disposition === 'outcome_unknown') {
          throw new BackgroundWorkEffectOutcomeUnknownError();
        }
        // Holder object (matching the `fence` pattern) so the mutation inside
        // the `crossBoundary` closure is visible to the catch below.
        const boundary = { crossed: false };
        // The durable side-effect boundary. Handlers call this immediately
        // before their sink write; the first call promotes the receipt from
        // `pending` to `started` (outcome-ambiguous on interruption). Before the
        // crossing, shutdown unwinds to a requeue; after it, shutdown must not
        // interrupt the write, so only lease ownership is re-fenced.
        const crossBoundary = async (): Promise<void> => {
          if (fence.lost) throw new BackgroundWorkLeaseLostError();
          if (boundary.crossed) {
            await assertLeaseOwned();
            return;
          }
          throwIfShuttingDown();
          const commit = await this.store.commitEffectBoundary({
            jobId: job.jobId,
            effectKey,
            leaseOwner: this.leaseOwner,
            expectedRevision: job.revision,
            nowMs: this.now(),
          });
          if (commit === 'foreground_active') {
            throw new BackgroundWorkDeferredError('foreground_active', this.retryBaseDelayMs);
          }
          if (commit === 'lease_lost') {
            fence.lost = true;
            throw new BackgroundWorkLeaseLostError();
          }
          // 'crossed' (or the unreachable 'applied' — beginEffect already
          // returns early for an applied receipt, so this owner/revision cannot
          // observe one here). The boundary is now durably marked.
          boundary.crossed = true;
        };
        let operationCompleted = false;
        try {
          const outputRefs = await operation(crossBoundary);
          operationCompleted = true;
          // Once the operation reports success, a later foreground arrival
          // cannot make that durable outcome un-happen. Fence only queue lease
          // ownership here so the receipt is committed exactly once.
          await assertLeaseOwned();
          await this.store.completeEffect({
            jobId: job.jobId,
            effectKey,
            leaseOwner: this.leaseOwner,
            expectedRevision: job.revision,
            nowMs: this.now(),
            ...(outputRefs ? { outputRefs } : {}),
          });
        } catch (error) {
          // Abandon (delete the receipt) ONLY when the effect never crossed its
          // durable write boundary. A pre-boundary `pending` receipt carries no
          // durable-effect risk, so dropping it lets the job re-run cleanly. Once
          // the boundary is crossed the receipt is `started` — durable evidence
          // that a write may have happened — and MUST be left in place so a
          // retry fails closed via `outcome_unknown` rather than replaying the
          // write and duplicating the durable effect (u5bv.6). `abandonEffect`
          // also refuses to delete a `started` receipt at the store level; this
          // guard additionally avoids the pointless post-boundary DELETE.
          if (
            !boundary.crossed
            && !operationCompleted
            && !(error instanceof BackgroundWorkLeaseLostError)
          ) {
            await this.store.abandonEffect({
              jobId: job.jobId,
              effectKey,
              leaseOwner: this.leaseOwner,
              expectedRevision: job.revision,
              nowMs: this.now(),
            });
          }
          throw error;
        }
      },
    };
  }

  private async heartbeat(): Promise<void> {
    if (this.heartbeatPromise) return this.heartbeatPromise;
    this.heartbeatPromise = (async () => {
      const nowMs = this.now();
      const running = [...this.running.values()];
      if (running.length > 0) {
        let renewed: string[];
        try {
          renewed = await this.store.renewClaims({
            leaseOwner: this.leaseOwner,
            jobIds: running.map(entry => entry.job.jobId),
            nowMs,
            leaseDurationMs: this.leaseDurationMs,
          });
        } catch (error) {
          for (const entry of running) this.markClaimFenceLost(entry);
          throw error;
        }
        const renewedIds = new Set(renewed);
        for (const entry of running) {
          if (!renewedIds.has(entry.job.jobId)) this.markClaimFenceLost(entry);
        }
      }
      const foregroundLeaseIds = [...this.readyForegroundLeaseIds];
      if (foregroundLeaseIds.length > 0) {
        let renewed: Set<string>;
        try {
          renewed = new Set(await this.store.renewForeground({
            leaseOwner: this.leaseOwner,
            leaseIds: foregroundLeaseIds,
            nowMs,
            leaseDurationMs: this.leaseDurationMs,
          }));
        } catch (error) {
          for (const leaseId of foregroundLeaseIds) this.markForegroundLeaseLost(leaseId);
          throw error;
        }
        let lost = false;
        for (const leaseId of foregroundLeaseIds) {
          // A turn can end while renewal is awaiting the store. Its released
          // lease is no longer ours to renew or declare lost.
          if (renewed.has(leaseId) || !this.readyForegroundLeaseIds.has(leaseId)) continue;
          this.markForegroundLeaseLost(leaseId);
          lost = true;
        }
        if (lost) {
          throw new ForegroundWorkLeaseLostError();
        }
      }
    })().finally(() => { this.heartbeatPromise = null; });
    return this.heartbeatPromise;
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    const intervalMs = Math.max(10, Math.floor(this.leaseDurationMs / 3));
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeat().catch((error) => {
        log.error('Background lease heartbeat failed', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      });
    }, intervalMs);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private markClaimFenceLost(entry: {
    fence: { lost: boolean };
    controller: AbortController;
  }): void {
    entry.fence.lost = true;
    if (!entry.controller.signal.aborted) entry.controller.abort();
  }

  private markForegroundLeaseLost(leaseId: string): void {
    // The store grants an observed-expired lease one durable quarantine
    // extension while omitting it from the renewed ids. Once that loss is
    // observed locally, the id must never be submitted to another heartbeat:
    // doing so would turn the bounded quarantine into an immortal lease.
    this.readyForegroundLeaseIds.delete(leaseId);
    const lease = this.foregroundLeases.get(leaseId);
    if (lease && !lease.signal.aborted) {
      lease.controller.abort(new ForegroundWorkLeaseLostError());
    }
    if (this.running.size === 0 && this.readyForegroundLeaseIds.size === 0) {
      this.stopHeartbeat();
    }
  }

  private executionDurationMs(job: ClaimedBackgroundWorkJob): number {
    return Math.max(0, this.now() - job.updatedAtMs);
  }

  private async emitExecutionSettlement(
    claimed: ClaimedBackgroundWorkJob,
    payload: BackgroundWorkPayload,
    settled: StoredBackgroundWorkJob,
  ): Promise<void> {
    this.emitJobTelemetry(settled, undefined, this.executionDurationMs(claimed));
    if (settled.state !== 'failed') return;
    // Agent health emitter: one terminal background-work failure. The job is
    // identified by a digest of its KIND, not its id, so the repeated-failure
    // detector can count repeats of the same lane (memory refresh, extraction)
    // rather than seeing every failure as its own singleton group.
    this.emitTerminalFailureHealthEvent(payload.kind, settled, this.executionDurationMs(claimed));
    try {
      await this.automataLifecycle?.onFailed({
        job: claimed,
        payload,
        reasonCode: settled.reasonCode,
      });
    } catch (error) {
      log.error('Background terminal-failure automata lifecycle failed', {
        jobId: settled.jobId,
        kind: payload.kind,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
    if (!this.onTerminalFailure) return;
    try {
      this.onTerminalFailure({
        jobId: settled.jobId,
        kind: payload.kind,
        payload,
        reasonCode: settled.reasonCode,
      });
    } catch (error) {
      // The durable failure is already committed. Owner cleanup must not
      // rewrite that outcome or make the scheduler replay a terminal job.
      log.error('Background terminal-failure owner cleanup failed', {
        jobId: settled.jobId,
        kind: payload.kind,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  /**
   * Fire-and-forget with a logged catch: the durable failure is already
   * committed, and a health-plane emission fault must never rewrite or mask it.
   */
  /**
   * A claim the expiry sweep failed terminally: its lease expired the budgeted
   * number of times (a poison claim that died with its process at every
   * restart) or it had crossed an effect boundary with an unknown outcome. No
   * in-process owner ran it, so telemetry and the health signal fire (bead
   * psfn-framework-52epa), and the recovering process terminalizes the job's
   * linked Automata runs (psfn-framework-vxllk): the process that held the
   * claim is gone and would otherwise leave them running until a restart.
   * In-process owner cleanup still belongs to the process that held the claim.
   */
  private async settleExpiredTerminal(job: StoredBackgroundWorkJob): Promise<void> {
    log.warn('Background claim failed by lease-expiry recovery', {
      jobId: job.jobId,
      kind: job.kind,
      reasonCode: job.reasonCode,
      leaseExpiryCount: job.leaseExpiryCount,
      attemptCount: job.attemptCount,
    });
    this.emitJobTelemetry(job);
    if (!isBackgroundWorkKind(job.kind)) return;
    this.emitTerminalFailureHealthEvent(job.kind, job, 0);
    try {
      await this.automataLifecycle?.onExpiredTerminal({ job, reasonCode: job.reasonCode });
    } catch (error) {
      // The durable failure is committed; a run left non-terminal here is
      // failed by the restart hydrate oracle (y5tu1). Surface, never mask.
      log.error('Background expired-terminal automata lifecycle failed', {
        jobId: job.jobId,
        kind: job.kind,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  private emitTerminalFailureHealthEvent(
    kind: BackgroundWorkKind,
    settled: StoredBackgroundWorkJob,
    durationMs: number,
  ): void {
    this.emitBackgroundHealthEvent('background_work_job_failed', kind, {
      attemptCount: settled.attemptCount,
      durationMs,
      jobAgeMs: Math.max(0, this.now() - settled.createdAtMs),
      terminal: true,
    });
  }

  /** One degraded background-work observation, grouped by a digest of the job KIND. */
  private emitBackgroundHealthEvent(
    code: 'background_work_job_failed' | 'background_work_preemption_bounded',
    kind: BackgroundWorkKind,
    evidence: HealthEventEvidence,
  ): void {
    const owner = this.healthEventOwner;
    if (!owner) return;
    void emitHealthEvent(this.eventBus, {
      owner,
      severity: 'degraded',
      code,
      provenance: {
        process: 'agent',
        component: 'background_work',
        observerId: processObserverId(),
        subjectHash: hashHealthEventSubject(kind),
      },
      observedAtMs: this.now(),
      evidence,
    }).catch((error: unknown) => {
      log.error('Background health event emission failed', {
        code,
        kind,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    });
  }

  private emitJobTelemetry(
    job: StoredBackgroundWorkJob,
    dispositionOverride?: TurnPerformanceDeferReason,
    durationMs?: number,
  ): void {
    const nowMs = this.now();
    const backgroundSessionIdHash = createHash('sha256')
      .update(job.logicalSessionId)
      .digest('hex');
    void this.store.countRunnable({ nowMs })
      .then(queueDepth => emitTurnPerformance(this.eventBus, {
        traceId: job.jobId,
        turnId: job.sourceTurnId,
        requestId: job.sourceRequestId,
        channelId: job.sourceChannelId,
        stage: 'background_job_state',
        backgroundContention: this.running.size >= this.maxConcurrentSessions,
        backgroundJobAgeMs: Math.max(0, nowMs - job.createdAtMs),
        backgroundSessionIdHash,
        backgroundJobAttemptCount: job.attemptCount,
        ...(durationMs !== undefined ? { durationMs } : {}),
        queueDepth,
        ...(isBackgroundWorkKind(job.kind) ? { backgroundJobKind: job.kind } : {}),
        backgroundJobState: job.state,
        backgroundJobReason: job.reasonCode,
        deferReason: dispositionOverride ?? telemetryDisposition(job),
      }))
      .catch(() => {
        log.debug('Background job telemetry emission failed', { jobId: job.jobId });
      });
  }
}
