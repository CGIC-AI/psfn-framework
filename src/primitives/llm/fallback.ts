import { createComponentLogger } from '../../shared/logger.js';
import type { CorrelationMetadata } from '../../shared/contracts/runtime.js';
import { toError } from '../../shared/utils/errors.js';
import { classifyLLMError, credentialRejection } from './error-classify.js';
import { isModelCallPreemptedError } from './model-call-gate.js';
import type { RoutingCandidate, RoutingPurpose } from './routing.js';
import { toCorrelationLogFields } from './correlation.js';

const log = createComponentLogger('ModelFallback');

export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 45_000;
export const DEFAULT_CONNECTIVITY_COOLDOWN_MS = 5 * 60_000;
/**
 * How long a slot whose credential the provider refused stays out of routing
 * (psfn-framework-6lkdw). Long enough that a dead key is not re-dialled by
 * every call, short enough that a rotated key is picked up without a restart:
 * the first call after expiry probes the slot again, and success clears it.
 */
export const DEFAULT_CREDENTIAL_REJECTED_DEMOTION_MS = 10 * 60_000;

/**
 * Content-free report of a provider refusing a slot's credential: identity of
 * the slot and the HTTP status only, never the provider message or the key.
 */
export interface CredentialRejectedEvent {
  purpose: RoutingPurpose;
  provider: string;
  model: string;
  httpStatus: 401 | 403;
  demotedUntilMs: number;
}

export interface FallbackRunnerOptions {
  rateLimitCooldownMs?: number;
  connectivityCooldownMs?: number;
  credentialRejectedDemotionMs?: number;
  /** Observer for a refused credential; a throwing observer never affects routing. */
  onCredentialRejected?: (event: CredentialRejectedEvent) => void;
  now?: () => number;
}

export interface FallbackRunResult<T> {
  result: T;
  candidate: RoutingCandidate;
  attempts: number;
}

export class NonRecoverableFallbackError extends Error {
  readonly causeError: Error;
  /**
   * The call's own caller cancelled it (e.g. a background run preempted by a
   * foreground turn). That is not a model failure: fallback stops and the
   * cancellation is logged as such, not as a candidate failure.
   */
  readonly callerCancelled: boolean;

  constructor(error: Error, options: { callerCancelled?: boolean } = {}) {
    super(error.message);
    this.name = 'NonRecoverableFallbackError';
    this.causeError = error;
    this.callerCancelled = options.callerCancelled === true;
  }
}

interface CooldownCandidate {
  candidate: RoutingCandidate;
  cooldownUntil: number;
}

function unwrapFallbackError(error: unknown): Error {
  if (error instanceof NonRecoverableFallbackError) {
    return error.causeError;
  }
  return toError(error);
}

function candidateKey(candidate: RoutingCandidate): string {
  return [
    candidate.provider,
    candidate.model,
    candidate.requestBaseUrl ?? '',
    candidate.openRouterZdrOnly ? 'zdr' : '',
    candidate.importRouteMode ?? '',
  ].join('::');
}

export class FallbackRunner {
  private readonly rateLimitCooldownMs: number;
  private readonly connectivityCooldownMs: number;
  private readonly credentialRejectedDemotionMs: number;
  private readonly onCredentialRejected: FallbackRunnerOptions['onCredentialRejected'];
  private readonly now: () => number;
  private readonly cooldownUntilByCandidate = new Map<string, number>();
  private readonly credentialRejectedUntilByCandidate = new Map<string, number>();

  constructor(options: FallbackRunnerOptions = {}) {
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    this.connectivityCooldownMs = options.connectivityCooldownMs ?? DEFAULT_CONNECTIVITY_COOLDOWN_MS;
    this.credentialRejectedDemotionMs = options.credentialRejectedDemotionMs
      ?? DEFAULT_CREDENTIAL_REJECTED_DEMOTION_MS;
    this.onCredentialRejected = options.onCredentialRejected;
    this.now = options.now ?? (() => Date.now());
  }

  private getCooldownUntil(candidate: RoutingCandidate): number | undefined {
    const key = candidateKey(candidate);
    const cooldownUntil = this.cooldownUntilByCandidate.get(key);
    const demotedUntil = this.credentialRejectedUntilByCandidate.get(key);
    if (cooldownUntil === undefined) return demotedUntil;
    if (demotedUntil === undefined) return cooldownUntil;
    return Math.max(cooldownUntil, demotedUntil);
  }

  private getCredentialRejectedUntil(candidate: RoutingCandidate): number | undefined {
    const demotedUntil = this.credentialRejectedUntilByCandidate.get(candidateKey(candidate));
    return demotedUntil !== undefined && demotedUntil > this.now() ? demotedUntil : undefined;
  }

  private clearCooldown(candidate: RoutingCandidate): void {
    const key = candidateKey(candidate);
    this.cooldownUntilByCandidate.delete(key);
    this.credentialRejectedUntilByCandidate.delete(key);
  }

  private markCredentialRejected(
    purpose: RoutingPurpose,
    candidate: RoutingCandidate,
    httpStatus: 401 | 403,
    correlationFields: Partial<CorrelationMetadata>,
  ): void {
    const demotedUntilMs = this.now() + this.credentialRejectedDemotionMs;
    this.credentialRejectedUntilByCandidate.set(candidateKey(candidate), demotedUntilMs);
    log.warn('Provider rejected the credential for this model slot; demoting it from routing', {
      purpose,
      provider: candidate.provider,
      model: candidate.model,
      httpStatus,
      demotedUntil: new Date(demotedUntilMs).toISOString(),
      ...correlationFields,
    });
    try {
      this.onCredentialRejected?.({
        purpose,
        provider: candidate.provider,
        model: candidate.model,
        httpStatus,
        demotedUntilMs,
      });
    } catch (error) {
      log.error('Credential rejection observer failed', {
        provider: candidate.provider,
        model: candidate.model,
        error: toError(error).message,
      });
    }
  }

  private markCooldown(candidate: RoutingCandidate, cooldownMs: number): number {
    const cooldownUntil = this.now() + cooldownMs;
    this.cooldownUntilByCandidate.set(candidateKey(candidate), cooldownUntil);
    return cooldownUntil;
  }

  /**
   * Ready candidates first, then cooled-down ones by expiry. A slot whose
   * credential was refused is left out entirely while any other candidate
   * remains (6lkdw): dialling it again cannot succeed, and its 401/403 would
   * replace the real failure of the healthy candidate as the caller's error.
   * When every candidate is demoted they are probed in expiry order, so the
   * caller still gets the provider's own refusal and a rotated key recovers on
   * the first call that succeeds.
   */
  private orderCandidates(
    purpose: RoutingPurpose,
    candidates: RoutingCandidate[],
    correlationFields: Partial<CorrelationMetadata>,
  ): RoutingCandidate[] {
    const now = this.now();
    const ready: RoutingCandidate[] = [];
    const cooldown: CooldownCandidate[] = [];
    const demoted: CooldownCandidate[] = [];

    for (const candidate of candidates) {
      const demotedUntil = this.getCredentialRejectedUntil(candidate);
      const cooldownUntil = this.getCooldownUntil(candidate);
      if (demotedUntil !== undefined) {
        demoted.push({ candidate, cooldownUntil: demotedUntil });
      } else if (cooldownUntil !== undefined && cooldownUntil > now) {
        cooldown.push({ candidate, cooldownUntil });
      } else {
        ready.push(candidate);
      }
    }

    cooldown.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    demoted.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    const routable = [...ready, ...cooldown.map((entry) => entry.candidate)];
    if (routable.length === 0) return demoted.map((entry) => entry.candidate);
    if (demoted.length > 0) {
      log.info('Skipping model candidates whose credential the provider rejected', {
        purpose,
        skipped: demoted.map(({ candidate, cooldownUntil }) => ({
          provider: candidate.provider,
          model: candidate.model,
          demotedRemainingMs: cooldownUntil - now,
        })),
        ...correlationFields,
      });
    }
    return routable;
  }

  private handleCandidateFailure(
    purpose: RoutingPurpose,
    orderedCandidates: RoutingCandidate[],
    attempt: number,
    rawError: unknown,
    correlationFields: Partial<CorrelationMetadata>,
  ): never | void {
    const explicitNonRecoverable = rawError instanceof NonRecoverableFallbackError;
    const err = unwrapFallbackError(rawError);
    const candidate = orderedCandidates[attempt - 1]!;
    // erv1q: a model-call gate preemption is this model yielding its slot to
    // higher-priority work, not a failure of the model. It never cools the
    // candidate down or walks the chain; it surfaces so the caller retries on
    // the same model or defers.
    const preempted = isModelCallPreemptedError(err);
    if (preempted || (explicitNonRecoverable && rawError.callerCancelled)) {
      log.info(preempted
        ? 'Model call preempted at the model-call gate; not trying fallback models'
        : 'Model call cancelled by its caller; not trying fallback models', {
        purpose,
        model: candidate.model,
        provider: candidate.provider,
        attempt,
        errorName: err.name,
        ...correlationFields,
      });
      throw err;
    }
    const classification = classifyLLMError(err);
    const isLastAttempt = attempt >= orderedCandidates.length;
    const rejectedCredential = credentialRejection(err);
    if (rejectedCredential) {
      this.markCredentialRejected(purpose, candidate, rejectedCredential.httpStatus, correlationFields);
    }

    if (classification.category === 'rate_limit' || classification.category === 'connection_unavailable') {
      const cooldownMs = classification.category === 'rate_limit'
        ? this.rateLimitCooldownMs
        : this.connectivityCooldownMs;
      const nextCooldownUntil = this.markCooldown(candidate, cooldownMs);
      log.warn(
        classification.category === 'rate_limit'
          ? 'Rate limit hit; marking candidate cooldown'
          : 'Candidate connectivity failure; marking candidate cooldown',
        {
          purpose,
          category: classification.category,
          model: candidate.model,
          provider: candidate.provider,
          cooldownMs,
          cooldownUntil: new Date(nextCooldownUntil).toISOString(),
          attempt,
          ...correlationFields,
        },
      );
    }

    if (explicitNonRecoverable || !classification.retryable) {
      log.warn('Stopping fallback due to non-recoverable classification', {
        purpose,
        category: explicitNonRecoverable ? 'explicit_non_recoverable' : classification.category,
        model: candidate.model,
        provider: candidate.provider,
        attempt,
        error: err.message,
        ...correlationFields,
      });
      throw err;
    }

    if (isLastAttempt) {
      log.error('All fallback candidates exhausted', {
        purpose,
        attempts: attempt,
        candidateCount: orderedCandidates.length,
        fallbackAvailable: orderedCandidates.length > 1,
        failedModel: candidate.model,
        failedProvider: candidate.provider,
        lastCategory: classification.category,
        lastError: err.message,
        ...correlationFields,
      });
      throw err;
    }

    log.warn('Candidate failed; trying fallback model', {
      purpose,
      attempt,
      errorCategory: classification.category,
      failedModel: candidate.model,
      failedProvider: candidate.provider,
      nextModel: orderedCandidates[attempt]?.model,
      nextProvider: orderedCandidates[attempt]?.provider,
      error: err.message,
      ...correlationFields,
    });
  }

  async run<T>(
    purpose: RoutingPurpose,
    candidates: RoutingCandidate[],
    execute: (candidate: RoutingCandidate, attempt: number) => Promise<T>,
    correlation?: Partial<CorrelationMetadata>,
  ): Promise<FallbackRunResult<T>> {
    if (candidates.length === 0) {
      throw new Error(`No model candidates resolved for purpose "${purpose}"`);
    }

    const correlationFields = buildFallbackCorrelation(correlation, purpose);
    const orderedCandidates = this.orderCandidates(purpose, candidates, correlationFields);
    let lastError: Error | null = null;

    for (let index = 0; index < orderedCandidates.length; index += 1) {
      const candidate = orderedCandidates[index]!;
      const attempt = index + 1;
      const cooldownUntil = this.getCooldownUntil(candidate);
      const now = this.now();
      const cooldownRemainingMs = cooldownUntil && cooldownUntil > now
        ? cooldownUntil - now
        : 0;
      const inCooldown = cooldownRemainingMs > 0;

      if (inCooldown) {
        log.info('Probing candidate after cooldown deferment', {
          purpose,
          attempt,
          model: candidate.model,
          provider: candidate.provider,
          cooldownRemainingMs,
          ...correlationFields,
        });
      } else {
        log.info('Selected model candidate', {
          purpose,
          attempt,
          model: candidate.model,
          provider: candidate.provider,
          slotKey: candidate.slotKey,
          ...correlationFields,
        });
      }

      try {
        const result = await execute(candidate, attempt);
        this.clearCooldown(candidate);
        if (attempt > 1) {
          log.info('Model fallback resolved request', {
            purpose,
            attempts: attempt,
            model: candidate.model,
            provider: candidate.provider,
            ...correlationFields,
          });
        }
        return { result, candidate, attempts: attempt };
      } catch (error) {
        lastError = unwrapFallbackError(error);
        this.handleCandidateFailure(purpose, orderedCandidates, attempt, error, correlationFields);
      }
    }

    throw lastError ?? new Error(`Fallback runner failed for purpose "${purpose}"`);
  }

  async *runStream<T>(
    purpose: RoutingPurpose,
    candidates: RoutingCandidate[],
    execute: (candidate: RoutingCandidate, attempt: number) => AsyncIterable<T>,
    correlation?: Partial<CorrelationMetadata>,
  ): AsyncGenerator<T, void, unknown> {
    if (candidates.length === 0) {
      throw new Error(`No model candidates resolved for purpose "${purpose}"`);
    }

    const correlationFields = buildFallbackCorrelation(correlation, purpose);
    const orderedCandidates = this.orderCandidates(purpose, candidates, correlationFields);

    for (let index = 0; index < orderedCandidates.length; index += 1) {
      const candidate = orderedCandidates[index]!;
      const attempt = index + 1;
      const cooldownUntil = this.getCooldownUntil(candidate);
      const now = this.now();
      const cooldownRemainingMs = cooldownUntil && cooldownUntil > now
        ? cooldownUntil - now
        : 0;
      const inCooldown = cooldownRemainingMs > 0;

      if (inCooldown) {
        log.info('Probing candidate after cooldown deferment', {
          purpose,
          attempt,
          model: candidate.model,
          provider: candidate.provider,
          cooldownRemainingMs,
          ...correlationFields,
        });
      } else {
        log.info('Selected model candidate', {
          purpose,
          attempt,
          model: candidate.model,
          provider: candidate.provider,
          slotKey: candidate.slotKey,
          ...correlationFields,
        });
      }

      try {
        yield* execute(candidate, attempt);
        this.clearCooldown(candidate);
        if (attempt > 1) {
          log.info('Model fallback resolved request', {
            purpose,
            attempts: attempt,
            model: candidate.model,
            provider: candidate.provider,
            ...correlationFields,
          });
        }
        return;
      } catch (error) {
        this.handleCandidateFailure(purpose, orderedCandidates, attempt, error, correlationFields);
      }
    }
  }
}

function buildFallbackCorrelation(
  correlation: Partial<CorrelationMetadata> | undefined,
  purpose: RoutingPurpose,
): Partial<CorrelationMetadata> {
  const normalized = toCorrelationLogFields(correlation);
  return {
    ...(correlation?.turnId ? { turnId: correlation.turnId } : {}),
    requestId: normalized.requestId,
    ...(correlation?.channelId ? { channelId: correlation.channelId } : {}),
    ...(correlation?.callType ? { callType: correlation.callType } : {}),
    ...(correlation?.toolName ? { toolName: correlation.toolName } : {}),
    ...(correlation?.toolCallId ? { toolCallId: correlation.toolCallId } : {}),
    purpose: correlation?.purpose ?? purpose,
    originType: normalized.originType,
    originStage: normalized.originStage,
  };
}
