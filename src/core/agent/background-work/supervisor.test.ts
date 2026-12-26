import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vitest';

import { EventBus } from '../../../shared/event-bus.js';
import { hashHealthEventSubject, type HealthEvent } from '../../../shared/contracts/health-event.js';
import { buildSubsystemOutputRef } from '../../../shared/contracts/subsystem-output-refs.js';
import {
  runIntentionPostTurnHooks,
  type IntentionPostTurnHookContext,
} from '../substrate-agent/post-turn-actions.js';
import type {
  BackgroundWorkClaimFence,
  BackgroundWorkEnqueueResult,
  BackgroundWorkExpiredLeaseRecovery,
  BackgroundWorkJobEnqueueResult,
  BackgroundWorkStorePort,
} from './store-port.js';
import {
  BackgroundWorkDeferredError,
  BackgroundWorkPermanentError,
  BackgroundWorkSupervisor,
  isBackgroundWorkClaimYield,
  type BackgroundWorkSupervisorOptions,
} from './supervisor.js';
import type { BackgroundWorkSupervisorTuning } from './config.js';
import type {
  BackgroundWorkHandoffRecoveryInput,
  BackgroundWorkReasonCode,
  ClaimedBackgroundWorkJob,
  EnqueueBackgroundWorkInput,
  StoredBackgroundWorkJob,
} from './types.js';
import {
  createBackgroundWorkIdentity,
  fingerprintBackgroundWorkPayload,
  type AutoCompactionBackgroundPayload,
  type MemoryExtractionBackgroundPayload,
} from './types.js';

const HEALTH_COMPANION_ID = '11111111-1111-4111-8111-111111111111';

const TEST_BACKGROUND_WORK_SUPERVISOR_TUNING: BackgroundWorkSupervisorTuning = {
  maxConcurrentSessions: 4,
  leaseDurationMs: 300_000,
  retryBaseDelayMs: 1_000,
  retryMaxDelayMs: 300_000,
  shutdownTimeoutMs: 5_000,
  terminalRetentionMs: 604_800_000,
  cleanupIntervalMs: 3_600_000,
};

const TEST_BACKGROUND_WORK_WELFARE_POLICY: BackgroundWorkSupervisorOptions['welfare'] = {
  deferThreshold: 8,
  ageThresholdMs: 300_000,
  reserveSlots: 1,
  maxDefers: 16,
};

type TestBackgroundWorkSupervisorOptions =
  Omit<BackgroundWorkSupervisorOptions, keyof BackgroundWorkSupervisorTuning | 'welfare'>
  & Partial<BackgroundWorkSupervisorTuning>
  & { welfare?: BackgroundWorkSupervisorOptions['welfare'] };

function createBackgroundWorkSupervisor(
  options: TestBackgroundWorkSupervisorOptions,
): BackgroundWorkSupervisor {
  return new BackgroundWorkSupervisor({
    ...TEST_BACKGROUND_WORK_SUPERVISOR_TUNING,
    welfare: TEST_BACKGROUND_WORK_WELFARE_POLICY,
    ...options,
  });
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

function makeInput(sessionId: string, turnId: string, createdAtMs = 100): EnqueueBackgroundWorkInput {
  const payload: MemoryExtractionBackgroundPayload = {
    schemaVersion: 1,
    kind: 'memory_extraction',
    source: {
      schemaVersion: 1,
      logicalSessionId: sessionId,
      channelId: sessionId,
      turnId,
      requestId: `request-${turnId}`,
      turnRecordFingerprint: 'a'.repeat(64),
      createdAtMs,
    },
  };
  return {
    ...createBackgroundWorkIdentity({ logicalSessionId: sessionId, turnId, kind: payload.kind }),
    logicalSessionId: sessionId,
    kind: payload.kind,
    payload,
    payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
    sourceTurnId: turnId,
    sourceRequestId: `request-${turnId}`,
    sourceChannelId: sessionId,
    createdAtMs,
    maxAttempts: 3,
  };
}

function backgroundWorkKindPriority(kind: string): number {
  if (kind === 'intention_post_turn_hooks') return 0;
  if (kind === 'emotion_appraisal') return 1;
  if (kind === 'memory_extraction') return 2;
  return 3;
}

function makeCompactionInput(sessionId: string, turnId: string): EnqueueBackgroundWorkInput {
  const payload: AutoCompactionBackgroundPayload = {
    schemaVersion: 1,
    kind: 'auto_compaction',
    source: {
      schemaVersion: 1,
      logicalSessionId: sessionId,
      channelId: sessionId,
      turnId,
      requestId: `request-${turnId}`,
      turnRecordFingerprint: 'a'.repeat(64),
      createdAtMs: 100,
    },
    systemPromptTokenCount: 10,
    memoriesTokenCount: 5,
    adaptiveProfile: {
      enabled: false,
      source: 'disabled',
      category: 'default',
      sessionHistoryBudgetPct: 6,
      memoryRetrievalBudgetPct: 2,
    },
    turnBudgetCharacteristics: {},
  };
  return {
    ...createBackgroundWorkIdentity({ logicalSessionId: sessionId, turnId, kind: payload.kind }),
    logicalSessionId: sessionId,
    kind: payload.kind,
    payload,
    payloadFingerprint: fingerprintBackgroundWorkPayload(payload),
    sourceTurnId: turnId,
    sourceRequestId: `request-${turnId}`,
    sourceChannelId: sessionId,
    createdAtMs: 100,
    maxAttempts: 3,
  };
}

function makeIntentionContext(): IntentionPostTurnHookContext {
  return {
    message: {
      id: 'intention-source-1',
      channelId: 'session-a',
      channelType: 'api',
      authorId: 'partner-1',
      authorName: 'Partner',
      content: 'hello',
      timestamp: new Date(100),
    },
    response: {
      content: 'hi',
      channelId: 'session-a',
      metadata: {
        model: 'test',
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 1,
      },
    },
    turnMessages: [],
    turnId: '019d2326-d9e1-701d-bcee-250d2cbb0e4e',
    completedAt: 100,
  };
}

class MemoryBackgroundWorkStore implements BackgroundWorkStorePort {
  private jobs = new Map<string, StoredBackgroundWorkJob>();
  private foreground = new Map<string, {
    logicalSessionId: string;
    leaseOwner: string;
    expiresAtMs: number;
  }>();
  private effects = new Map<string, {
    state: 'pending' | 'started' | 'applied';
    leaseOwner: string;
    revision: number;
  }>();
  private subsystemOutputRefs = new Map<string, Set<string>>();
  private foregroundRenewalLoss = false;
  private requeueFailuresRemaining = 0;
  private expiredTerminalJobs: StoredBackgroundWorkJob[] = [];

  failNextRequeuePreBoundaryClaims(count = 1): void {
    this.requeueFailuresRemaining = count;
  }

  async enqueue(input: EnqueueBackgroundWorkInput): Promise<BackgroundWorkJobEnqueueResult> {
    const incumbent = [...this.jobs.values()].find(job => job.idempotencyKey === input.idempotencyKey);
    if (incumbent) {
      if (incumbent.payloadFingerprint !== input.payloadFingerprint) {
        throw new Error('idempotency mismatch');
      }
      return { outcome: 'deduplicated', job: { ...incumbent }, staleDiscardedJobIds: [] };
    }
    const job: StoredBackgroundWorkJob = {
      ...input,
      payloadSchemaVersion: 1,
      state: 'queued',
      reasonCode: 'enqueued',
      attemptCount: 0,
      availableAtMs: input.createdAtMs,
      updatedAtMs: input.createdAtMs,
      revision: 1,
      deferCount: 0,
      welfareClaimed: false,
    };
    this.jobs.set(job.jobId, job);
    return { outcome: 'enqueued', job: { ...job }, staleDiscardedJobIds: [] };
  }

  async enqueueBatch(
    inputs: readonly EnqueueBackgroundWorkInput[],
  ): Promise<BackgroundWorkEnqueueResult[]> {
    return Promise.all(inputs.map(input => this.enqueue(input)));
  }

  async recoverBatch(
    input: BackgroundWorkHandoffRecoveryInput,
  ): Promise<BackgroundWorkEnqueueResult[]> {
    return this.enqueueBatch(input.jobs);
  }

  async acceptedHandoffs(
    inputs: readonly BackgroundWorkHandoffRecoveryInput[],
  ): Promise<readonly boolean[]> {
    return inputs.map(input => input.jobs.every(job => this.jobs.has(job.jobId)));
  }

  async beginForeground(input: {
    logicalSessionId: string;
    leaseOwner: string;
    leaseId: string;
    nowMs: number;
    leaseDurationMs: number;
  }): Promise<void> {
    this.foreground.set(input.leaseId, {
      logicalSessionId: input.logicalSessionId,
      leaseOwner: input.leaseOwner,
      expiresAtMs: input.nowMs + input.leaseDurationMs,
    });
  }

  async renewForeground(input: {
    leaseOwner: string;
    leaseIds: readonly string[];
    nowMs: number;
    leaseDurationMs: number;
  }): Promise<string[]> {
    if (this.foregroundRenewalLoss) {
      this.foregroundRenewalLoss = false;
      for (const leaseId of input.leaseIds) {
        const lease = this.foreground.get(leaseId);
        if (lease?.leaseOwner === input.leaseOwner) {
          lease.expiresAtMs = input.nowMs + input.leaseDurationMs;
        }
      }
      return [];
    }
    const renewed: string[] = [];
    for (const leaseId of input.leaseIds) {
      const lease = this.foreground.get(leaseId);
      if (!lease || lease.leaseOwner !== input.leaseOwner) continue;
      lease.expiresAtMs = input.nowMs + input.leaseDurationMs;
      renewed.push(leaseId);
    }
    return renewed;
  }

  async endForeground(input: {
    logicalSessionId: string;
    leaseOwner: string;
    leaseId: string;
    nowMs: number;
  }): Promise<boolean> {
    const lease = this.foreground.get(input.leaseId);
    if (!lease || lease.logicalSessionId !== input.logicalSessionId
      || lease.leaseOwner !== input.leaseOwner) throw new Error('foreground conflict');
    this.foreground.delete(input.leaseId);
    return ![...this.foreground.values()].some(candidate => (
      candidate.logicalSessionId === input.logicalSessionId
      && candidate.expiresAtMs > input.nowMs
    ));
  }

  async claimNext(input: {
    leaseOwner: string;
    nowMs: number;
    leaseDurationMs: number;
    excludedLogicalSessionIds: readonly string[];
  }): Promise<ClaimedBackgroundWorkJob | null> {
    const excluded = new Set(input.excludedLogicalSessionIds);
    const runningSessions = new Set([...this.jobs.values()]
      .filter(job => job.state === 'running')
      .map(job => job.logicalSessionId));
    const eligible = [...this.jobs.values()]
      .filter(job => ['queued', 'deferred', 'retry_wait'].includes(job.state))
      .filter(job => job.availableAtMs <= input.nowMs)
      // Only the foreground-exclusive kind yields to an active turn lease
      // (hrmrq.119); all other kinds claim concurrently with foreground work.
      .filter(job => job.kind !== 'auto_compaction'
        || ![...this.foreground.values()].some(lease => (
          lease.logicalSessionId === job.logicalSessionId && lease.expiresAtMs > input.nowMs
        )))
      .filter(job => !excluded.has(job.logicalSessionId) && !runningSessions.has(job.logicalSessionId));
    const sessionCandidates = new Map<string, StoredBackgroundWorkJob>();
    const waitingSince = new Map<string, number>();
    for (const job of eligible) {
      waitingSince.set(
        job.logicalSessionId,
        Math.min(job.createdAtMs, waitingSince.get(job.logicalSessionId) ?? Infinity),
      );
      const current = sessionCandidates.get(job.logicalSessionId);
      if (!current || (
        Number(job.kind === 'memory_extraction') - Number(current.kind === 'memory_extraction')
        || job.updatedAtMs - current.updatedAtMs
        || job.createdAtMs - current.createdAtMs
        || backgroundWorkKindPriority(job.kind) - backgroundWorkKindPriority(current.kind)
        || job.jobId.localeCompare(current.jobId)
      ) < 0) {
        sessionCandidates.set(job.logicalSessionId, job);
      }
    }
    const candidate = [...sessionCandidates.values()]
      .sort((left, right) => (
        waitingSince.get(left.logicalSessionId)! - waitingSince.get(right.logicalSessionId)!
        || backgroundWorkKindPriority(left.kind) - backgroundWorkKindPriority(right.kind)
        || left.jobId.localeCompare(right.jobId)
      ))
      .at(0);
    if (!candidate) return null;
    const claimed: ClaimedBackgroundWorkJob = {
      ...candidate,
      state: 'running',
      reasonCode: 'started',
      leaseOwner: input.leaseOwner,
      leaseExpiresAtMs: input.nowMs + input.leaseDurationMs,
      updatedAtMs: input.nowMs,
      revision: candidate.revision + 1,
    };
    this.jobs.set(claimed.jobId, claimed);
    return { ...claimed };
  }

  async renewClaims(input: {
    leaseOwner: string;
    jobIds: readonly string[];
    nowMs: number;
    leaseDurationMs: number;
  }): Promise<string[]> {
    const renewed: string[] = [];
    for (const jobId of input.jobIds) {
      const current = this.jobs.get(jobId);
      if (!current || current.state !== 'running' || current.leaseOwner !== input.leaseOwner) continue;
      this.jobs.set(jobId, {
        ...current,
        leaseExpiresAtMs: input.nowMs + input.leaseDurationMs,
        updatedAtMs: input.nowMs,
      });
      renewed.push(jobId);
    }
    return renewed;
  }

  async assertClaimOwned(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<boolean> {
    const current = this.jobs.get(input.jobId);
    return current?.state === 'running'
      && current.leaseOwner === input.leaseOwner
      && current.revision === input.expectedRevision
      && (current.leaseExpiresAtMs ?? 0) > input.nowMs;
  }

  async checkClaimFence(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<BackgroundWorkClaimFence> {
    const current = this.jobs.get(input.jobId);
    if (current?.state !== 'running'
      || current.leaseOwner !== input.leaseOwner
      || current.revision !== input.expectedRevision
      || (current.leaseExpiresAtMs ?? 0) <= input.nowMs) return 'lease_lost';
    return current.kind === 'auto_compaction' && [...this.foreground.values()].some(lease => (
      lease.logicalSessionId === current.logicalSessionId && lease.expiresAtMs > input.nowMs
    )) ? 'foreground_active' : 'owned';
  }

  async beginEffect(input: {
    jobId: string;
    effectKey: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<'execute' | 'applied' | 'outcome_unknown' | 'foreground_active' | 'lease_lost'> {
    const fence = await this.checkClaimFence(input);
    if (fence !== 'owned') return fence;
    const key = `${input.jobId}:${input.effectKey}`;
    const receipt = this.effects.get(key);
    if (!receipt) {
      this.effects.set(key, {
        state: 'pending',
        leaseOwner: input.leaseOwner,
        revision: input.expectedRevision,
      });
      return 'execute';
    }
    const owned = receipt.leaseOwner === input.leaseOwner && receipt.revision === input.expectedRevision;
    if (receipt.state === 'applied') return 'applied';
    if (receipt.state === 'started') return owned ? 'execute' : 'outcome_unknown';
    if (owned) return 'execute';
    // Stale pending receipt from an expired lease is re-taken (still pre-boundary).
    this.effects.set(key, {
      state: 'pending',
      leaseOwner: input.leaseOwner,
      revision: input.expectedRevision,
    });
    return 'execute';
  }

  async commitEffectBoundary(input: {
    jobId: string;
    effectKey: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<'crossed' | 'applied' | 'foreground_active' | 'lease_lost'> {
    const fence = await this.checkClaimFence(input);
    if (fence === 'foreground_active') return 'foreground_active';
    if (fence !== 'owned') return 'lease_lost';
    const receipt = this.effects.get(`${input.jobId}:${input.effectKey}`);
    if (!receipt || receipt.leaseOwner !== input.leaseOwner
      || receipt.revision !== input.expectedRevision) return 'lease_lost';
    if (receipt.state === 'applied') return 'applied';
    receipt.state = 'started';
    return 'crossed';
  }

  async completeEffect(input: {
    jobId: string;
    effectKey: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
    outputRefs?: readonly string[];
  }): Promise<void> {
    if (!await this.assertClaimOwned(input)) throw new Error('effect completion conflict');
    const receipt = this.effects.get(`${input.jobId}:${input.effectKey}`);
    if (!receipt || receipt.leaseOwner !== input.leaseOwner
      || receipt.revision !== input.expectedRevision) throw new Error('effect receipt conflict');
    receipt.state = 'applied';
    const job = this.jobs.get(input.jobId)!;
    const key = [
      job.logicalSessionId,
      job.sourceChannelId,
      job.sourceTurnId,
      job.sourceRequestId,
    ].join('\u0000');
    const refs = this.subsystemOutputRefs.get(key) ?? new Set<string>();
    for (const ref of input.outputRefs ?? []) refs.add(ref);
    this.subsystemOutputRefs.set(key, refs);
  }

  async abandonEffect(input: {
    jobId: string;
    effectKey: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<void> {
    if (await this.assertClaimOwned(input)) {
      this.effects.delete(`${input.jobId}:${input.effectKey}`);
    }
  }

  async complete(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
  }): Promise<StoredBackgroundWorkJob> {
    return this.transitionClaim(input, 'succeeded', 'completed');
  }

  async defer(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    reasonCode: BackgroundWorkReasonCode;
    availableAtMs: number;
    nowMs: number;
  }): Promise<StoredBackgroundWorkJob> {
    return this.transitionClaim(input, 'deferred', input.reasonCode, input.availableAtMs);
  }

  async failOrRetry(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    nowMs: number;
    retryAtMs: number;
    retryReasonCode?: 'handler_failed';
    terminalReasonCode?: 'handler_failed';
  }): Promise<StoredBackgroundWorkJob> {
    const current = this.requireClaim(input);
    const attemptCount = current.attemptCount + 1;
    const terminal = attemptCount >= current.maxAttempts;
    const next: StoredBackgroundWorkJob = {
      ...current,
      state: terminal ? 'failed' : 'retry_wait',
      reasonCode: terminal
        ? (input.terminalReasonCode ?? 'retry_exhausted')
        : (input.retryReasonCode ?? 'retry_scheduled'),
      attemptCount,
      availableAtMs: input.retryAtMs,
      updatedAtMs: input.nowMs,
      ...(terminal ? { completedAtMs: input.nowMs } : {}),
      revision: current.revision + 1,
    };
    delete next.leaseOwner;
    delete next.leaseExpiresAtMs;
    delete next.deferredFromState;
    this.jobs.set(next.jobId, next);
    return { ...next };
  }

  async markClaimMalformed(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    reasonCode: 'malformed_payload' | 'unknown_kind';
    nowMs: number;
  }): Promise<StoredBackgroundWorkJob> {
    return this.transitionClaim(input, 'failed', input.reasonCode);
  }

  async markClaimFailed(input: {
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
  }): Promise<StoredBackgroundWorkJob> {
    return this.transitionClaim(input, 'failed', input.reasonCode);
  }

  async markClaimStale(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
    reasonCode: 'source_missing' | 'source_mismatch' | 'superseded';
    nowMs: number;
  }): Promise<StoredBackgroundWorkJob> {
    return this.transitionClaim(input, 'stale_discarded', input.reasonCode);
  }

  async requeuePreBoundaryClaims(input: {
    leaseOwner: string;
    nowMs: number;
    reasonCode: 'shutdown';
  }): Promise<StoredBackgroundWorkJob[]> {
    if (this.requeueFailuresRemaining > 0) {
      this.requeueFailuresRemaining -= 1;
      throw new Error('injected shutdown requeue failure');
    }
    const requeued: StoredBackgroundWorkJob[] = [];
    for (const job of [...this.jobs.values()]) {
      if (job.state !== 'running' || job.leaseOwner !== input.leaseOwner) continue;
      const crossed = [...this.effects.entries()].some(([key, receipt]) => (
        key.startsWith(`${job.jobId}:`) && (receipt.state === 'started' || receipt.state === 'applied')
      ));
      if (crossed) continue;
      for (const key of [...this.effects.keys()]) {
        if (key.startsWith(`${job.jobId}:`) && this.effects.get(key)?.state === 'pending') {
          this.effects.delete(key);
        }
      }
      const next: StoredBackgroundWorkJob = {
        ...job,
        state: 'queued',
        reasonCode: input.reasonCode,
        availableAtMs: input.nowMs,
        updatedAtMs: input.nowMs,
        revision: job.revision + 1,
      };
      delete next.leaseOwner;
      delete next.leaseExpiresAtMs;
      delete next.deferredFromState;
      delete next.deferredFromAvailableAtMs;
      this.jobs.set(job.jobId, next);
      requeued.push({ ...next });
    }
    return requeued;
  }

  async recoverExpired(): Promise<BackgroundWorkExpiredLeaseRecovery> {
    const terminalJobs = this.expiredTerminalJobs.splice(0);
    return { recoveredCount: terminalJobs.length, terminalJobs };
  }
  async purgeTerminal(): Promise<number> { return 0; }
  async countRunnable(input: { nowMs: number }): Promise<number> {
    return [...this.jobs.values()].filter(job => (
      ['queued', 'deferred', 'retry_wait'].includes(job.state) && job.availableAtMs <= input.nowMs
    )).length;
  }
  async countPending(): Promise<number> {
    return [...this.jobs.values()].filter(job => (
      ['queued', 'deferred', 'retry_wait', 'running'].includes(job.state)
    )).length;
  }
  async get(jobId: string): Promise<StoredBackgroundWorkJob | null> {
    const job = this.jobs.get(jobId);
    return job ? { ...job } : null;
  }

  async listSubsystemOutputRefs(input: {
    logicalSessionId: string;
    sourceChannelId: string;
    sourceTurnId: string;
    sourceRequestId: string;
  }): Promise<string[]> {
    const key = [
      input.logicalSessionId,
      input.sourceChannelId,
      input.sourceTurnId,
      input.sourceRequestId,
    ].join('\u0000');
    return [...(this.subsystemOutputRefs.get(key) ?? [])].sort();
  }
  async getSubsystemOutputProjection(input: {
    logicalSessionId: string;
    sourceChannelId: string;
    sourceTurnId: string;
    sourceRequestId: string;
  }) {
    const key = [
      input.logicalSessionId,
      input.sourceChannelId,
      input.sourceTurnId,
      input.sourceRequestId,
    ].join('\u0000');
    return {
      status: this.subsystemOutputRefs.has(key) ? 'applied' as const : 'pending' as const,
      outputRefs: [...(this.subsystemOutputRefs.get(key) ?? [])].sort(),
    };
  }
  async close(): Promise<void> {}

  corrupt(jobId: string, patch: Partial<StoredBackgroundWorkJob>): void {
    const current = this.jobs.get(jobId);
    if (!current) throw new Error(`missing fake job ${jobId}`);
    this.jobs.set(jobId, { ...current, ...patch });
  }

  forceForegroundRenewalLoss(): void {
    this.foregroundRenewalLoss = true;
  }

  /** Stage a row the next expiry sweep reports as failed by lease recovery. */
  failByLeaseExpiry(jobId: string, nowMs: number): StoredBackgroundWorkJob {
    const current = this.jobs.get(jobId);
    if (!current) throw new Error(`missing fake job ${jobId}`);
    const next: StoredBackgroundWorkJob = {
      ...current,
      state: 'failed',
      reasonCode: 'lease_expired',
      completedAtMs: nowMs,
      updatedAtMs: nowMs,
      revision: current.revision + 1,
      leaseExpiryCount: 3,
    };
    delete next.leaseOwner;
    delete next.leaseExpiresAtMs;
    this.jobs.set(jobId, next);
    this.expiredTerminalJobs.push({ ...next });
    return { ...next };
  }

  private requireClaim(input: {
    jobId: string;
    leaseOwner: string;
    expectedRevision: number;
  }): StoredBackgroundWorkJob {
    const current = this.jobs.get(input.jobId);
    if (!current || current.state !== 'running' || current.leaseOwner !== input.leaseOwner
      || current.revision !== input.expectedRevision) {
      throw new Error('claim conflict');
    }
    return current;
  }

  private transitionClaim(
    input: { jobId: string; leaseOwner: string; expectedRevision: number; nowMs: number },
    state: StoredBackgroundWorkJob['state'],
    reasonCode: BackgroundWorkReasonCode,
    availableAtMs?: number,
  ): StoredBackgroundWorkJob {
    const current = this.requireClaim(input);
    const next: StoredBackgroundWorkJob = {
      ...current,
      state,
      reasonCode,
      availableAtMs: availableAtMs ?? current.availableAtMs,
      updatedAtMs: input.nowMs,
      ...(['succeeded', 'failed', 'stale_discarded'].includes(state)
        ? { completedAtMs: input.nowMs }
        : {}),
      revision: current.revision + 1,
      ...(state === 'deferred' ? { deferredFromState: 'queued' as const } : {}),
    };
    delete next.leaseOwner;
    delete next.leaseExpiresAtMs;
    if (state !== 'deferred') delete next.deferredFromState;
    this.jobs.set(next.jobId, next);
    return { ...next };
  }
}

async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe('BackgroundWorkSupervisor', () => {
  it('commits returned output refs once against the exact source-turn binding', async () => {
    const store = new MemoryBackgroundWorkStore();
    const memoryRef = buildSubsystemOutputRef('memory', 'memory-1');
    const contactRef = buildSubsystemOutputRef('contact', 'contact-1');
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor: async ({ effects }) => {
        await effects.run('durable-sink', async (crossBoundary) => {
          await crossBoundary();
          return [contactRef, memoryRef, memoryRef];
        });
      },
    });
    const input = makeInput('session-a', 'turn-a');

    await supervisor.enqueue([input]);
    await supervisor.tick();
    await supervisor.waitForIdle();

    await expect(store.listSubsystemOutputRefs({
      logicalSessionId: input.logicalSessionId,
      sourceChannelId: input.sourceChannelId,
      sourceTurnId: input.sourceTurnId,
      sourceRequestId: input.sourceRequestId,
    })).resolves.toEqual([contactRef, memoryRef].sort());
    await expect(store.listSubsystemOutputRefs({
      logicalSessionId: input.logicalSessionId,
      sourceChannelId: input.sourceChannelId,
      sourceTurnId: input.sourceTurnId,
      sourceRequestId: 'wrong-request',
    })).resolves.toEqual([]);
  });

  it('runs different sessions concurrently while preserving one active job per session', async () => {
    const store = new MemoryBackgroundWorkStore();
    const slow = deferred();
    const started: string[] = [];
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      maxConcurrentSessions: 2,
      executor: async ({ job }) => {
        started.push(job.logicalSessionId);
        if (job.logicalSessionId === 'session-a') await slow.promise;
      },
    });
    await supervisor.enqueue([makeInput('session-a', 'turn-a')]);
    await supervisor.enqueue([makeInput('session-b', 'turn-b')]);

    await supervisor.tick();
    await flush();

    expect(started).toEqual(expect.arrayContaining(['session-a', 'session-b']));
    expect((await store.get(makeInput('session-b', 'turn-b').jobId))?.state).toBe('succeeded');
    expect((await store.get(makeInput('session-a', 'turn-a').jobId))?.state).toBe('running');
    slow.resolve();
    await supervisor.waitForIdle();
    expect((await store.get(makeInput('session-a', 'turn-a').jobId))?.state).toBe('succeeded');
  });

  it('claims and completes queued autonomic work concurrently with an active foreground turn (hrmrq.119)', async () => {
    const store = new MemoryBackgroundWorkStore();
    const executor = vi.fn(async () => undefined);
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor,
    });
    const input = makeInput('session-a', 'turn-a');
    const lease = supervisor.beginForeground('session-a');
    await lease.ready;
    await supervisor.enqueue([input]);

    // The turn is still active, yet the autonomic job runs to completion.
    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(executor).toHaveBeenCalledTimes(1);
    expect((await store.get(input.jobId))?.state).toBe('succeeded');
    await supervisor.endForeground(lease);
  });

  it('holds queued auto_compaction untouched while a turn is active and claims it after release', async () => {
    const store = new MemoryBackgroundWorkStore();
    const executor = vi.fn(async () => undefined);
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor,
    });
    const input = makeCompactionInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);

    const lease = supervisor.beginForeground('session-a');
    await lease.ready;
    await supervisor.tick();
    expect(executor).not.toHaveBeenCalled();
    // The blocked job is merely not claimed — its row is never rewritten.
    expect(await store.get(input.jobId)).toMatchObject({ state: 'queued', revision: 1 });

    await supervisor.endForeground(lease);
    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(executor).toHaveBeenCalledTimes(1);
    expect((await store.get(input.jobId))?.state).toBe('succeeded');
  });

  it('keeps the turn path free of job-row work regardless of queued depth (hrmrq.119)', async () => {
    const store = new MemoryBackgroundWorkStore();
    const inputs = Array.from({ length: 40 }, (_, index) => makeInput('session-a', `turn-${String(index)}`));
    for (const input of inputs) await store.enqueue(input);
    const beginSpy = vi.spyOn(store, 'beginForeground');
    const endSpy = vi.spyOn(store, 'endForeground');
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor: async () => undefined,
    });

    const lease = supervisor.beginForeground('session-a');
    await lease.ready;
    await supervisor.endForeground(lease);

    // One lease insert and one lease delete — independent of the 40 queued jobs,
    // every one of which is left byte-for-byte untouched.
    expect(beginSpy).toHaveBeenCalledTimes(1);
    expect(endSpy).toHaveBeenCalledTimes(1);
    for (const input of inputs) {
      expect(await store.get(input.jobId)).toMatchObject({
        state: 'queued',
        reasonCode: 'enqueued',
        revision: 1,
        deferCount: 0,
      });
    }
  });

  it('claims accepted work immediately on enqueue without waiting for a scheduler tick (hwars.3)', async () => {
    const store = new MemoryBackgroundWorkStore();
    const executor = vi.fn(async () => undefined);
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor,
    });
    const input = makeInput('session-a', 'turn-a');

    // No tick() anywhere: the enqueue itself must pump the claim pass.
    await supervisor.enqueue([input]);
    for (let i = 0; i < 10 && (await store.get(input.jobId))?.state !== 'succeeded'; i += 1) {
      await flush();
    }
    expect(executor).toHaveBeenCalledTimes(1);
    expect((await store.get(input.jobId))?.state).toBe('succeeded');
  });

  it('runs claimed work outside the async scopes of the turn that requested the pass (qph02)', async () => {
    const store = new MemoryBackgroundWorkStore();
    const turnScope = new AsyncLocalStorage<string>();
    const scopes: Array<string | undefined> = [];
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 100,
      executor: async () => { scopes.push(turnScope.getStore()); },
    });
    const enqueueFrom = async (turnId: string) => await turnScope.run(turnId, async () => (
      await supervisor.enqueue([makeInput(`session-${turnId}`, turnId)])
    ));

    // A pass that is already claiming misses this turn's job, so the turn chains the next one.
    const claiming = deferred<null>();
    const claimNext = vi.spyOn(store, 'claimNext').mockReturnValueOnce(claiming.promise);
    const inFlight = supervisor.tick();
    await vi.waitFor(() => expect(claimNext).toHaveBeenCalledOnce());
    await enqueueFrom('turn-a');
    claiming.resolve(null);
    await inFlight;
    await vi.waitFor(() => expect(scopes).toEqual([undefined]));

    // No pass is running now, so this turn starts one itself.
    await supervisor.waitForIdle();
    await supervisor.tick();
    await enqueueFrom('turn-b');
    await vi.waitFor(() => expect(scopes).toEqual([undefined, undefined]));
  });

  it('drains a deep single-session backlog continuously via settlement-chained claim passes', async () => {
    const store = new MemoryBackgroundWorkStore();
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor: async () => undefined,
    });
    // Seeded directly on the store — pre-existing rows, no enqueue kick.
    const inputs = Array.from({ length: 5 }, (_, index) => makeInput('session-a', `turn-${String(index)}`));
    for (const input of inputs) await store.enqueue(input);

    // One running job per session means a single pass claims exactly one job;
    // ONE explicit tick must still drain all five through settlement chaining.
    await supervisor.tick();
    for (let i = 0; i < 40 && (await store.countPending()) > 0; i += 1) {
      await flush();
    }
    for (const input of inputs) {
      expect((await store.get(input.jobId))?.state).toBe('succeeded');
    }
  });

  it('rotates a just-deferred job behind untouched same-session work', async () => {
    const store = new MemoryBackgroundWorkStore();
    const inputs = [makeInput('session-a', 'turn-a'), makeInput('session-a', 'turn-b')];
    for (const input of inputs) await store.enqueue(input);
    const first = await store.claimNext({
      leaseOwner: 'worker-a',
      nowMs: 100,
      leaseDurationMs: 1_000,
      excludedLogicalSessionIds: [],
    });
    expect(first).not.toBeNull();
    const untouchedJobId = inputs.find(input => input.jobId !== first!.jobId)!.jobId;
    await store.defer({
      jobId: first!.jobId,
      leaseOwner: first!.leaseOwner,
      expectedRevision: first!.revision,
      reasonCode: 'source_not_ready',
      nowMs: 150,
      availableAtMs: 200,
    });

    const next = await store.claimNext({
      leaseOwner: 'worker-a',
      nowMs: 200,
      leaseDurationMs: 1_000,
      excludedLogicalSessionIds: [],
    });
    expect(next?.jobId).toBe(untouchedJobId);
  });

  it('makes steady autonomic progress in every turn window, including for jobs enqueued before the conversation', async () => {
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      executor: async () => undefined,
    });
    // Pre-existing backlog: seeded on the store before any turn happens.
    const backlog = Array.from({ length: 5 }, (_, index) => makeInput('session-a', `turn-b${String(index)}`));
    for (const input of backlog) await store.enqueue(input);
    const allJobIds: string[] = backlog.map(input => input.jobId);
    const countSucceeded = async (): Promise<number> => {
      const jobs = await Promise.all(allJobIds.map(jobId => store.get(jobId)));
      return jobs.filter(job => job?.state === 'succeeded').length;
    };

    // Ten back-to-back turns with no idle gap: progress must be visible in
    // EVERY turn window and the pre-conversation backlog must complete during
    // the conversation, not after it ends. Slow is fine; stoppage is the
    // violation class.
    let succeededBefore = 0;
    for (let turn = 0; turn < 10; turn += 1) {
      const lease = supervisor.beginForeground('session-a');
      await lease.ready;
      const input = makeInput('session-a', `turn-${String(turn)}`);
      allJobIds.push(input.jobId);
      await supervisor.enqueue([input]);
      await supervisor.tick();
      await supervisor.waitForIdle();
      for (let i = 0; i < 40 && (await store.countPending()) > 0; i += 1) {
        await flush();
      }
      const succeeded = await countSucceeded();
      expect(succeeded).toBeGreaterThan(succeededBefore);
      succeededBefore = succeeded;
      await supervisor.endForeground(lease);
      now += 1_000;
    }
    expect(await countSucceeded()).toBe(allJobIds.length);
  });

  it('defers a claimed auto_compaction when foreground begins before its effect boundary, then resumes once', async () => {
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    const claimEnteredExecutor = deferred();
    const continueToEffect = deferred();
    const effect = vi.fn(async () => undefined);
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      executor: async ({ effects }) => {
        claimEnteredExecutor.resolve();
        await continueToEffect.promise;
        await effects.run('durable-sink', async () => effect());
      },
    });
    const input = makeCompactionInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);

    await supervisor.tick();
    await claimEnteredExecutor.promise;
    const foreground = supervisor.beginForeground(input.logicalSessionId);
    await foreground.ready;
    continueToEffect.resolve();
    await supervisor.waitForIdle();

    expect(effect).not.toHaveBeenCalled();
    expect(await store.get(input.jobId)).toMatchObject({
      idempotencyKey: input.idempotencyKey,
      state: 'deferred',
      reasonCode: 'foreground_active',
    });

    await supervisor.endForeground(foreground);
    now = 2_000;
    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(effect).toHaveBeenCalledTimes(1);
    expect(await store.get(input.jobId)).toMatchObject({
      idempotencyKey: input.idempotencyKey,
      state: 'succeeded',
    });
  });

  it('defers without consuming an attempt and resumes exactly once when a pre-boundary model call is preempted (mmo9.5.1)', async () => {
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    let attempts = 0;
    let writes = 0;
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      executor: async ({ effects }) => {
        attempts += 1;
        await effects.run('durable-sink', async (crossBoundary) => {
          if (attempts === 1) {
            // The pre-commitEffectBoundary model call was preempted for a
            // foreground acquire; the handler maps it to a defer. The boundary
            // is never crossed, so the pending receipt is abandoned and the job
            // requeues cleanly with no durable write.
            throw new BackgroundWorkDeferredError('foreground_active', 1_000);
          }
          await crossBoundary();
          writes += 1;
        });
      },
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);

    await supervisor.tick();
    await supervisor.waitForIdle();

    expect(writes).toBe(0);
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'deferred',
      reasonCode: 'foreground_active',
      attemptCount: 0,
    });

    now = 2_000;
    await supervisor.tick();
    await supervisor.waitForIdle();

    // The job resumes from a fresh pending receipt and writes exactly once — no
    // duplicate, and the preemption never counted as a failed attempt.
    expect(writes).toBe(1);
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'succeeded',
      attemptCount: 0,
    });
  });

  it.each([
    { reason: 'a live turn', refuse: async () => 'foreground_active' as const, yielded: true },
    { reason: 'another owner', refuse: async () => 'lease_lost' as const, yielded: true },
    { reason: 'a shutdown', refuse: undefined, yielded: true },
    {
      reason: 'a database that cannot be asked',
      refuse: async () => { throw new Error('timeout exceeded when trying to connect'); },
      yielded: false,
    },
  ])('says whether a claim refused at its write boundary has yielded: $reason', async ({ refuse, yielded }) => {
    const store = new MemoryBackgroundWorkStore();
    if (refuse) vi.spyOn(store, 'commitEffectBoundary').mockImplementationOnce(refuse);
    let refusal: unknown;
    let stopped: Promise<void> | undefined;
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor: async ({ effects }) => {
        await effects.run('durable-sink', async (crossBoundary) => {
          if (!refuse) stopped = supervisor.stop();
          await crossBoundary().catch((error: unknown) => {
            refusal = error;
            throw error;
          });
        });
      },
    });
    await supervisor.enqueue([makeInput('session-a', 'turn-a')]);
    await supervisor.tick();
    await supervisor.waitForIdle();
    await stopped;

    expect(refusal).toBeInstanceOf(Error);
    expect(isBackgroundWorkClaimYield(refusal)).toBe(yielded);
  });

  it('fails closed via outcome_unknown when a preemption defer arrives AFTER the effect boundary (mmo9.5.1)', async () => {
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    let attempts = 0;
    let writes = 0;
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      executor: async ({ effects }) => {
        attempts += 1;
        await effects.run('durable-sink', async (crossBoundary) => {
          await crossBoundary();
          writes += 1;
          if (attempts === 1) {
            // Defense in depth: a preemption defer arriving AFTER the durable
            // write must NOT trigger a clean requeue-and-replay. The started
            // receipt fences the retry to outcome_unknown.
            throw new BackgroundWorkDeferredError('foreground_active', 1_000);
          }
        });
      },
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);

    await supervisor.tick();
    await supervisor.waitForIdle();

    expect(writes).toBe(1);
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'deferred',
      reasonCode: 'foreground_active',
    });

    now = 2_000;
    await supervisor.tick();
    await supervisor.waitForIdle();

    // The re-claim observes a `started` receipt it does not own -> outcome_unknown
    // -> fail closed. The durable write is never replayed.
    expect(writes).toBe(1);
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'failed',
      reasonCode: 'effect_outcome_unknown',
    });
  });

  it('continues claiming when a foreground lease ends during renewal', async () => {
    const store = new MemoryBackgroundWorkStore();
    const enteredRenewal = deferred();
    const releaseRenewal = deferred();
    const renewForeground = store.renewForeground.bind(store);
    vi.spyOn(store, 'renewForeground').mockImplementationOnce(async input => {
      enteredRenewal.resolve();
      await releaseRenewal.promise;
      return renewForeground(input);
    });
    const executor = vi.fn(async () => undefined);
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor,
    });
    const input = makeInput('session-a', 'turn-a');
    await store.enqueueBatch([input]);
    const foreground = supervisor.beginForeground('session-a');
    try {
      await foreground.ready;
      const tick = supervisor.tick();
      await enteredRenewal.promise;
      await supervisor.endForeground(foreground);
      releaseRenewal.resolve();

      await expect(tick).resolves.toBeUndefined();
      await supervisor.waitForIdle();
      expect(foreground.signal.aborted).toBe(false);
      expect(executor).toHaveBeenCalledOnce();
      expect(await store.get(input.jobId)).toMatchObject({ state: 'succeeded' });
    } finally {
      releaseRenewal.resolve();
      await supervisor.endForeground(foreground);
      await supervisor.stop();
    }
  });

  it('stops renewing a locally lost foreground lease after one quarantine window', async () => {
    vi.useFakeTimers();
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    const first = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      leaseOwner: 'foreground-replica',
      leaseDurationMs: 30,
      now: () => now,
      executor: async () => undefined,
    });
    const effect = vi.fn(async () => undefined);
    const second = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      leaseOwner: 'background-replica',
      leaseDurationMs: 30,
      now: () => now,
      executor: async ({ effects }) => {
        await effects.run('durable-sink', async () => effect());
      },
    });
    const foreground = first.beginForeground('session-a');
    try {
      await foreground.ready;
      store.forceForegroundRenewalLoss();
      now = 1_031;
      await expect(first.tick()).rejects.toThrow('Foreground work lease ownership was lost');
      expect(foreground.signal.aborted).toBe(true);

      const input = makeCompactionInput('session-a', 'turn-a');
      await second.enqueue([input]);
      await second.tick();
      await second.waitForIdle();
      expect(effect).not.toHaveBeenCalled();

      // Two later heartbeats must not renew the locally lost lease. A foreground
      // operation may ignore its abort signal, but another replica still recovers
      // after exactly the one durable quarantine window created above.
      now = 1_041;
      await first.tick();
      now = 1_051;
      await first.tick();
      now = 1_062;
      await second.tick();
      await second.waitForIdle();
      expect(effect).toHaveBeenCalledTimes(1);

      await first.endForeground(foreground);
      await first.endForeground(foreground);
      await second.tick();
      await second.waitForIdle();
      expect(effect).toHaveBeenCalledTimes(1);
    } finally {
      await Promise.allSettled([first.stop(), second.stop()]);
      vi.useRealTimers();
    }
  });

  it('commits an effect receipt once when foreground arrives after the effect boundary', async () => {
    const store = new MemoryBackgroundWorkStore();
    const effectStarted = deferred();
    const completeEffect = deferred();
    const effect = vi.fn(async () => {
      effectStarted.resolve();
      await completeEffect.promise;
    });
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor: async ({ effects }) => {
        await effects.run('durable-sink', async () => effect());
      },
    });
    const input = makeCompactionInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);
    await supervisor.tick();
    await effectStarted.promise;

    const foreground = supervisor.beginForeground(input.logicalSessionId);
    await foreground.ready;
    completeEffect.resolve();
    await supervisor.waitForIdle();

    expect(effect).toHaveBeenCalledTimes(1);
    expect(await store.get(input.jobId)).toMatchObject({ state: 'succeeded' });
    await supervisor.endForeground(foreground);
  });

  it('retries failures with bounded attempts and never hides the terminal state', async () => {
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    const executor = vi.fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue(undefined);
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      retryBaseDelayMs: 100,
      executor,
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);

    await supervisor.tick();
    await supervisor.waitForIdle();
    expect((await store.get(input.jobId))?.state).toBe('retry_wait');
    now += 100;
    await supervisor.tick();
    await supervisor.waitForIdle();
    expect((await store.get(input.jobId))?.state).toBe('succeeded');
    expect(executor).toHaveBeenCalledTimes(2);
  });

  it('notifies the owner only after an ordinary failure exhausts its retry budget', async () => {
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    const onTerminalFailure = vi.fn();
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      retryBaseDelayMs: 100,
      onTerminalFailure,
      executor: vi.fn().mockRejectedValue(new Error('appraisal provider unavailable')),
    });
    const input = { ...makeInput('session-a', 'turn-terminal-appraisal'), maxAttempts: 2 };
    await store.enqueue(input);

    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(await store.get(input.jobId)).toMatchObject({ state: 'retry_wait' });
    expect(onTerminalFailure).not.toHaveBeenCalled();

    now += 100;
    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'failed',
      reasonCode: 'retry_exhausted',
      attemptCount: 2,
    });
    expect(onTerminalFailure).toHaveBeenCalledOnce();
    expect(onTerminalFailure).toHaveBeenCalledWith(expect.objectContaining({
      jobId: input.jobId,
      reasonCode: 'retry_exhausted',
      payload: input.payload,
    }));
  });

  it('projects a terminal background-work failure into the content-free health plane', async () => {
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    const eventBus = new EventBus();
    const healthEvents: HealthEvent[] = [];
    eventBus.on('runtime.health.event', (payload) => {
      healthEvents.push(payload.event);
    });
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus,
      now: () => now,
      retryBaseDelayMs: 100,
      healthEventOwner: { kind: 'companion', companionId: HEALTH_COMPANION_ID as never },
      executor: vi.fn().mockRejectedValue(new Error('embedding host unreachable at 192.0.2.7')),
    });
    const input = { ...makeInput('session-health', 'turn-health'), maxAttempts: 2 };
    await store.enqueue(input);

    await supervisor.tick();
    await supervisor.waitForIdle();
    // A retryable failure is not yet a health-plane observation.
    expect(healthEvents).toEqual([]);

    now += 100;
    await supervisor.tick();
    await supervisor.waitForIdle();
    await vi.waitFor(() => { expect(healthEvents).toHaveLength(1); });

    const [event] = healthEvents;
    expect(event.code).toBe('background_work_job_failed');
    expect(event.severity).toBe('degraded');
    expect(event.owner).toEqual({ kind: 'companion', companionId: HEALTH_COMPANION_ID });
    expect(event.provenance.process).toBe('agent');
    expect(event.provenance.component).toBe('background_work');
    // Grouped by job KIND, which is what makes the repeated-failure detector
    // possible: hashing the job id would make every failure its own group.
    expect(event.provenance.subjectHash).toBe(hashHealthEventSubject('memory_extraction'));
    expect(event.evidence).toMatchObject({ attemptCount: 2, terminal: true });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('192.0.2.7');
    expect(serialized).not.toContain('session-health');
    expect(serialized).not.toContain('memory_extraction');
  });

  it('stays silent on the health plane when no entrypoint declared ownership', async () => {
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    const eventBus = new EventBus();
    const healthEvents: unknown[] = [];
    eventBus.on('runtime.health.event', (payload) => {
      healthEvents.push(payload.event);
    });
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus,
      now: () => now,
      retryBaseDelayMs: 100,
      executor: vi.fn().mockRejectedValue(new Error('boom')),
    });
    const input = { ...makeInput('session-unclaimed', 'turn-unclaimed'), maxAttempts: 1 };
    await store.enqueue(input);

    await supervisor.tick();
    await supervisor.waitForIdle();

    expect(await store.get(input.jobId)).toMatchObject({ state: 'failed' });
    expect(healthEvents).toEqual([]);
  });

  it('abandons a pre-write intention receipt and retries the hook once', async () => {
    let now = 1_000;
    let hookAttempts = 0;
    let sinkWrites = 0;
    const store = new MemoryBackgroundWorkStore();
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      retryBaseDelayMs: 100,
      executor: async ({ effects }) => {
        await runIntentionPostTurnHooks({
          hooks: [async (_context, hookEffects) => {
            hookAttempts += 1;
            if (hookAttempts === 1) throw new Error('connection unavailable before write');
            await hookEffects.crossBoundary();
            sinkWrites += 1;
          }],
          context: makeIntentionContext(),
          logger: { warn: vi.fn() },
          options: {
            propagateFailures: true,
            assertOwned: effects.assertOwned,
            runEffect: effects.run,
          },
        });
      },
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);

    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(await store.get(input.jobId)).toMatchObject({ state: 'retry_wait' });
    expect(sinkWrites).toBe(0);

    now += 100;
    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(await store.get(input.jobId)).toMatchObject({ state: 'succeeded' });
    expect(hookAttempts).toBe(2);
    expect(sinkWrites).toBe(1);
  });

  it('fails an ambiguous post-write intention outcome without replaying the sink', async () => {
    let now = 1_000;
    let sinkWrites = 0;
    const store = new MemoryBackgroundWorkStore();
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      retryBaseDelayMs: 100,
      executor: async ({ effects }) => {
        await runIntentionPostTurnHooks({
          hooks: [async (_context, hookEffects) => {
            await hookEffects.crossBoundary();
            sinkWrites += 1;
            throw new Error('connection lost after write began');
          }],
          context: makeIntentionContext(),
          logger: { warn: vi.fn() },
          options: {
            propagateFailures: true,
            assertOwned: effects.assertOwned,
            runEffect: effects.run,
          },
        });
      },
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);

    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(await store.get(input.jobId)).toMatchObject({ state: 'retry_wait' });

    now += 100;
    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'failed',
      reasonCode: 'effect_outcome_unknown',
    });
    expect(sinkWrites).toBe(1);
  });

  it('durably requeues pre-boundary work on shutdown and a fresh supervisor completes it once', async () => {
    const store = new MemoryBackgroundWorkStore();
    let firstSinkWrites = 0;
    let secondSinkWrites = 0;
    const first = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      leaseOwner: 'first',
      now: () => 1_000,
      shutdownTimeoutMs: 0,
      executor: async ({ effects, signal }) => {
        // A blocked provider/compute step that never crosses the effect
        // boundary; it unwinds only when shutdown aborts the claim signal.
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await effects.run('durable-sink', async (crossBoundary) => {
          await crossBoundary();
          firstSinkWrites += 1;
        });
      },
    });
    const input = makeInput('session-a', 'turn-a');
    await first.enqueue([input]);
    await first.tick();
    await flush();
    expect((await store.get(input.jobId))?.state).toBe('running');

    await first.stop();
    await first.waitForIdle();
    // Pre-boundary work is durably requeued under its claim token, not lost or
    // falsely completed. The old worker never crossed its boundary.
    expect(await store.get(input.jobId)).toMatchObject({ state: 'queued', reasonCode: 'shutdown' });
    expect(firstSinkWrites).toBe(0);

    const second = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      leaseOwner: 'second',
      now: () => 2_000,
      executor: async ({ effects }) => {
        await effects.run('durable-sink', async (crossBoundary) => {
          await crossBoundary();
          secondSinkWrites += 1;
        });
      },
    });
    await second.tick();
    await second.waitForIdle();
    expect((await store.get(input.jobId))?.state).toBe('succeeded');
    expect(secondSinkWrites).toBe(1);
    expect(firstSinkWrites).toBe(0);
  });

  it('surfaces a shutdown requeue failure and permits a bounded retry without consuming an attempt', async () => {
    const store = new MemoryBackgroundWorkStore();
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      leaseOwner: 'first',
      now: () => 1_000,
      shutdownTimeoutMs: 0,
      executor: async ({ effects, signal }) => {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await effects.run('durable-sink', async (crossBoundary) => {
          await crossBoundary();
        });
      },
    });
    const input = { ...makeInput('session-a', 'turn-a'), maxAttempts: 1 };
    await supervisor.enqueue([input]);
    await supervisor.tick();
    await flush();
    expect(await store.get(input.jobId)).toMatchObject({ state: 'running', attemptCount: 0 });

    store.failNextRequeuePreBoundaryClaims();
    await expect(supervisor.stop()).rejects.toThrow('injected shutdown requeue failure');
    expect(await store.get(input.jobId)).toMatchObject({ state: 'running', attemptCount: 0 });

    await supervisor.stop();
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'queued',
      reasonCode: 'shutdown',
      attemptCount: 0,
    });
  });

  it('fails malformed persisted payloads closed without invoking a handler', async () => {
    const store = new MemoryBackgroundWorkStore();
    const executor = vi.fn(async () => undefined);
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor,
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);
    store.corrupt(input.jobId, { payload: { schemaVersion: 1, kind: input.kind } });

    await supervisor.tick();
    await supervisor.waitForIdle();

    expect(executor).not.toHaveBeenCalled();
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'failed',
      reasonCode: 'malformed_payload',
    });
  });

  it('recomputes claim-time fingerprints and rejects valid payloads rebound to another session', async () => {
    const store = new MemoryBackgroundWorkStore();
    const executor = vi.fn(async () => undefined);
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      executor,
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);
    const reboundPayload: MemoryExtractionBackgroundPayload = {
      ...input.payload as MemoryExtractionBackgroundPayload,
      source: {
        ...(input.payload as MemoryExtractionBackgroundPayload).source,
        logicalSessionId: 'session-b',
      },
    };
    store.corrupt(input.jobId, {
      payload: reboundPayload,
      payloadFingerprint: fingerprintBackgroundWorkPayload(reboundPayload),
    });

    await supervisor.tick();
    await supervisor.waitForIdle();

    expect(executor).not.toHaveBeenCalled();
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'failed',
      reasonCode: 'malformed_payload',
    });
  });

  it('records a permanent source failure as failed, never stale-discarded', async () => {
    const store = new MemoryBackgroundWorkStore();
    const onTerminalFailure = vi.fn();
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      onTerminalFailure,
      executor: async () => {
        throw new BackgroundWorkPermanentError('source_missing');
      },
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);

    await supervisor.tick();
    await supervisor.waitForIdle();

    expect(await store.get(input.jobId)).toMatchObject({
      state: 'failed',
      reasonCode: 'source_missing',
    });
    expect(onTerminalFailure).toHaveBeenCalledOnce();
    expect(onTerminalFailure).toHaveBeenCalledWith(expect.objectContaining({
      jobId: input.jobId,
      reasonCode: 'source_missing',
      payload: input.payload,
    }));
  });

  it('keeps quick source validation cycles at attempt zero and succeeds when the source arrives later', async () => {
    const store = new MemoryBackgroundWorkStore();
    let now = 100;
    let sourceReady = false;
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      executor: async () => {
        if (sourceReady) return;
        throw new BackgroundWorkDeferredError('source_not_ready', 250, 'source_missing');
      },
    });
    const input = makeInput('session-a', 'turn-source-arrives-late');
    await store.enqueue(input);

    for (let cycle = 1; cycle <= input.maxAttempts + 2; cycle += 1) {
      await supervisor.tick();
      await supervisor.waitForIdle();
      expect(await store.get(input.jobId)).toMatchObject({
        state: 'deferred',
        reasonCode: 'source_not_ready',
        attemptCount: 0,
      });
      now += 250;
    }

    sourceReady = true;
    now = 360_100;
    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'succeeded',
      attemptCount: 0,
    });
  });

  it('terminalizes a source validation failure after the job-creation grace', async () => {
    const store = new MemoryBackgroundWorkStore();
    const eventBus = new EventBus();
    const events: Array<Record<string, unknown>> = [];
    eventBus.on('agent.turn.performance', event => { events.push(event); });
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus,
      now: () => 60_100,
      executor: async () => {
        throw new BackgroundWorkDeferredError('source_not_ready', 250, 'source_missing');
      },
    });
    const input = makeInput('session-a', 'turn-live-oscillator');
    await store.enqueue(input);
    store.corrupt(input.jobId, { deferCount: 96 });

    await supervisor.tick();
    await supervisor.waitForIdle();

    expect(await store.get(input.jobId)).toMatchObject({
      state: 'failed',
      reasonCode: 'source_missing',
      attemptCount: 0,
    });
    await flush();
    expect(events).toContainEqual(expect.objectContaining({
      backgroundJobKind: 'memory_extraction',
      backgroundJobState: 'failed',
      backgroundJobReason: 'source_missing',
    }));
  });

  it('waits for the model budget at attempt zero until its windows rolled over, then fails the job as refused (qph02)', async () => {
    const store = new MemoryBackgroundWorkStore();
    const queuedAtMs = Date.UTC(2026, 10, 30, 23, 30);
    let now = queuedAtMs;
    const onTerminalFailure = vi.fn();
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      onTerminalFailure,
      executor: async () => {
        throw new BackgroundWorkDeferredError('model_budget_refused');
      },
    });
    const input = makeInput('session-a', 'turn-budget-stays-closed', queuedAtMs);
    await store.enqueue(input);

    // In its own month, when the next one opens, and all through that one.
    for (const askedAtMs of [queuedAtMs, Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 31, 23, 30)]) {
      now = askedAtMs;
      await supervisor.tick();
      await supervisor.waitForIdle();
      expect(await store.get(input.jobId)).toMatchObject({
        state: 'deferred',
        reasonCode: 'model_budget_refused',
        attemptCount: 0,
        availableAtMs: now + TEST_BACKGROUND_WORK_SUPERVISOR_TUNING.retryMaxDelayMs,
      });
    }
    expect(onTerminalFailure).not.toHaveBeenCalled();

    now = Date.UTC(2027, 0, 1);
    await supervisor.tick();
    await supervisor.waitForIdle();
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'failed',
      reasonCode: 'model_budget_refused',
      attemptCount: 0,
    });
    expect(onTerminalFailure).toHaveBeenCalledOnce();
    expect(onTerminalFailure).toHaveBeenCalledWith(expect.objectContaining({
      jobId: input.jobId,
      reasonCode: 'model_budget_refused',
      payload: input.payload,
    }));
  });

  it('bounds handler-drain requeues instead of leaving them at attempt zero', async () => {
    const store = new MemoryBackgroundWorkStore();
    let now = 100;
    const onTerminalFailure = vi.fn();
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      onTerminalFailure,
      executor: async () => {
        throw new BackgroundWorkDeferredError('handler_failed', 50);
      },
    });
    const input = makeInput('session-a', 'turn-handler-keeps-draining');
    await store.enqueue(input);

    for (let attempt = 1; attempt <= input.maxAttempts; attempt += 1) {
      await supervisor.tick();
      await supervisor.waitForIdle();
      expect(onTerminalFailure).toHaveBeenCalledTimes(
        attempt === input.maxAttempts ? 1 : 0,
      );
      if (attempt < input.maxAttempts) now += 50;
    }

    expect(await store.get(input.jobId)).toMatchObject({
      state: 'failed',
      reasonCode: 'handler_failed',
      attemptCount: input.maxAttempts,
    });
    expect(onTerminalFailure).toHaveBeenCalledWith(expect.objectContaining({
      jobId: input.jobId,
      reasonCode: 'handler_failed',
      payload: input.payload,
    }));
  });

  it('emits content-free lifecycle telemetry with queue, attempt, age, duration, and a session hash', async () => {
    let now = 1_000;
    const store = new MemoryBackgroundWorkStore();
    const eventBus = new EventBus();
    const events: Array<Record<string, unknown>> = [];
    eventBus.on('agent.turn.performance', event => { events.push(event); });
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus,
      now: () => now,
      executor: async () => { now = 1_025; },
    });
    const input = makeInput('private-session-name', 'turn-a');
    await supervisor.enqueue([input]);
    await supervisor.tick();
    await supervisor.waitForIdle();
    await flush();

    const completed = events.find(event => event.backgroundJobState === 'succeeded');
    expect(completed).toMatchObject({
      backgroundJobKind: 'memory_extraction',
      backgroundJobReason: 'completed',
      backgroundJobAttemptCount: 0,
      backgroundJobAgeMs: 925,
      durationMs: 25,
      queueDepth: 0,
    });
    expect(completed?.backgroundSessionIdHash).toMatch(/^[a-f0-9]{64}$/);
    expect(completed?.backgroundSessionIdHash).not.toBe('private-session-name');
    expect(JSON.stringify(events)).not.toContain('turnRecordFingerprint');
    expect(JSON.stringify(events)).not.toContain('payload');
  });

  it('raises a health event for a claim the expiry sweep failed while a foreground lease still resolves', async () => {
    const store = new MemoryBackgroundWorkStore();
    const eventBus = new EventBus();
    const healthEvents: HealthEvent[] = [];
    eventBus.on('runtime.health.event', (payload) => {
      healthEvents.push(payload.event);
    });
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus,
      now: () => 5_000,
      healthEventOwner: { kind: 'companion', companionId: HEALTH_COMPANION_ID as never },
      executor: vi.fn(async () => undefined),
    });
    // A stale running row from a dead process: claimed by another owner, then
    // staged as failed by lease-expiry recovery (its third lost lifetime).
    const input = makeInput('session-poison', 'turn-poison');
    await store.enqueue(input);
    await store.claimNext({
      leaseOwner: 'dead-process',
      nowMs: 1_000,
      leaseDurationMs: 10,
      excludedLogicalSessionIds: [],
    });
    store.failByLeaseExpiry(input.jobId, 5_000);

    // Startup shape: a foreground turn arrives on another channel while the
    // first claim pass runs its expiry sweep. Neither may block the other.
    const lease = supervisor.beginForeground('session-other');
    await supervisor.tick();
    await lease.ready;
    await supervisor.waitForIdle();
    await supervisor.endForeground(lease);

    await vi.waitFor(() => { expect(healthEvents).toHaveLength(1); });
    const [event] = healthEvents;
    expect(event.code).toBe('background_work_job_failed');
    expect(event.provenance.subjectHash).toBe(hashHealthEventSubject('memory_extraction'));
    expect(event.evidence).toMatchObject({ terminal: true });
    expect(JSON.stringify(event)).not.toContain('session-poison');
    // The poison row is terminal: it is never re-leased again.
    expect(await store.get(input.jobId)).toMatchObject({ state: 'failed', reasonCode: 'lease_expired' });
    expect(await store.claimNext({
      leaseOwner: 'anyone',
      nowMs: 6_000,
      leaseDurationMs: 10,
      excludedLogicalSessionIds: [],
    })).toBeNull();
  });

  it('terminalizes the linked Automata runs of a job the expiry sweep dead-letters (vxllk)', async () => {
    const store = new MemoryBackgroundWorkStore();
    const onExpiredTerminal = vi.fn(async () => {
      throw new Error('registry unavailable');
    });
    const automataLifecycle = {
      onClaimed: vi.fn(async () => undefined),
      onCompleted: vi.fn(async () => undefined),
      onFailed: vi.fn(async () => undefined),
      onExpiredTerminal,
    };
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 5_000,
      executor: vi.fn(async () => undefined),
      automataLifecycle,
    });
    const input = makeInput('session-poison', 'turn-poison');
    await store.enqueue(input);
    await store.claimNext({
      leaseOwner: 'dead-process',
      nowMs: 1_000,
      leaseDurationMs: 10,
      excludedLogicalSessionIds: [],
    });
    store.failByLeaseExpiry(input.jobId, 5_000);

    // A lifecycle fault is logged; the tick still completes.
    await supervisor.tick();
    await supervisor.waitForIdle();

    expect(onExpiredTerminal).toHaveBeenCalledTimes(1);
    expect(onExpiredTerminal).toHaveBeenCalledWith({
      job: expect.objectContaining({ jobId: input.jobId, state: 'failed', reasonCode: 'lease_expired' }),
      reasonCode: 'lease_expired',
    });
    expect(automataLifecycle.onFailed).not.toHaveBeenCalled();
  });

  it('does not spend an attempt when a handler unwinds with an abort after its lease is lost', async () => {
    const store = new MemoryBackgroundWorkStore();
    let now = 1_000;
    const gate = deferred();
    const executor = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      await gate.promise;
      // A fence wait cancelled by the claim signal surfaces as an AbortError,
      // not as the typed lease-lost error.
      signal.throwIfAborted();
      throw new Error('unreachable');
    });
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => now,
      leaseDurationMs: 100,
      executor,
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);
    await supervisor.tick();
    expect(executor).toHaveBeenCalledTimes(1);

    // Another owner takes the row over; the next heartbeat observes the loss
    // and aborts the running claim's signal.
    const claimed = await store.get(input.jobId);
    store.corrupt(input.jobId, { leaseOwner: 'other-owner', revision: (claimed?.revision ?? 1) + 1 });
    now += 100;
    await supervisor.tick();
    gate.resolve();
    await supervisor.waitForIdle();

    // The row belongs to the other owner untouched: no failOrRetry, no attempt.
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'running',
      leaseOwner: 'other-owner',
      attemptCount: 0,
    });
  });

  it('does not spend an attempt when a handler unwinds with an abort during shutdown', async () => {
    const store = new MemoryBackgroundWorkStore();
    const gate = deferred();
    const executor = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      await gate.promise;
      signal.throwIfAborted();
      throw new Error('unreachable');
    });
    const supervisor = createBackgroundWorkSupervisor({
      store,
      eventBus: new EventBus(),
      now: () => 1_000,
      shutdownTimeoutMs: 1_000,
      executor,
    });
    const input = makeInput('session-a', 'turn-a');
    await supervisor.enqueue([input]);
    await supervisor.tick();
    expect(executor).toHaveBeenCalledTimes(1);

    const stopping = supervisor.stop();
    gate.resolve();
    await stopping;

    // Pre-boundary work interrupted by shutdown is requeued, never counted.
    expect(await store.get(input.jobId)).toMatchObject({
      state: 'queued',
      reasonCode: 'shutdown',
      attemptCount: 0,
    });
  });
});
