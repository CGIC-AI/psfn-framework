import type { Context as PiContext } from '@earendil-works/pi-ai';
import { randomUUID } from 'node:crypto';
import type { ProviderRuntime } from './provider-runtime.js';
import { PiProviderRuntime } from './provider-runtime.js';
import type {
  CompletionPurpose,
  CorrelationMetadata,
  LLMContext,
  LLMUsageDetails,
  LLMProviderObservability,
  LLMResponse,
  LLMWorkSpec,
  ModelBudgetBlockedEvent,
  ModelBudgetThresholdExceededEvent,
  StreamCallbacks,
  ToolCall,
} from '../../shared/contracts/runtime.js';
import type { LLMCompletionModelHint } from './model-hint-routing.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { withRetry, markErrorAsNonRetryable, isRetryableError } from './retry.js';
import { llmRetryConfig } from './retry-config.js';
import {
  extractReasoningContent,
  extractTextContent,
} from './conversion.js';
import { createComponentLogger } from '../../shared/logger.js';
import { abortError } from '../../shared/utils/errors.js';
import {
  FallbackRunner,
  NonRecoverableFallbackError,
  type CredentialRejectedEvent,
} from './fallback.js';
import type { ImportPolicyAuditRecord, RoutingCandidate, RoutingPurpose } from './routing.js';
import {
  evaluateImportPolicy,
  toCompletionRoutingPurpose,
} from './routing.js';
import { applyModelAgnosticPromptCache } from './client-prompt-cache.js';
import {
  EligibilityDeniedError,
  type EligibilityDecision,
  type EligibilityGate,
} from '../../system/capabilities/eligibility.js';
import {
  type ResolvedCorrelationMetadata,
  inferCallType as inferCorrelationCallType,
  resolveCorrelationMetadata,
  toCorrelationLogFields,
} from './correlation.js';
import {
  ModelBudgetController,
  ModelBudgetExceededError,
  normalizeModelIdForProvider,
  resolveModelUsagePrice,
} from './model-budget.js';
import type { ModelBudgetReservation } from './model-budget-reservations.js';
import { countMessageTokens } from './tokens.js';
import type { LLMProviderPort, LLMProviderStreamOptions } from '../../core/agent/contracts.js';
import {
  FOREGROUND_CHAT_RUNTIME_CLASS,
  resolveRuntimeLaneClassForModelCall,
} from '../../core/agent/worker-lanes.js';
import { ModelCallGate, type ModelCallGateCapacity } from './model-call-gate.js';
import type {
  IcpConversationCostAccountingPort,
  IcpConversationCostBreakerEvent,
  ModelUsageBudgetQueryPort,
  ModelUsageRecorder,
} from '../../shared/telemetry/model-usage.js';
import { resolveModelUsageChargeLane } from '../../shared/telemetry/model-usage-attribution.js';
import {
  estimateConservativeModelUsageCostUsd,
  reconcileModelUsageAccounting,
} from '../../shared/telemetry/model-usage-accounting.js';
import { getRunChargeSnapshot } from '../../shared/telemetry/run-charge.js';
import {
  type CircuitBreakerTransition,
  SlidingWindowCircuitBreaker,
} from '../../shared/resilience/circuit-breaker.js';
import { classifyLLMError } from './error-classify.js';
import {
  completionPartialOutput,
  estimatePartialAttemptUsage,
  resolveUnreportedAttemptCharge,
  trackAttemptDispatch,
  type UnreportedAttemptOutcome,
} from './unreported-attempt-charge.js';
import {
  assertProviderCompletionStopReason,
  assertUsableProviderResponse,
  capInputTokensToContextWindow,
  extractCompletionToolCalls,
  normalizeContent,
  normalizePiUsageDetails,
  resolveEmptyToolArgumentUsageMetadata,
  normalizeSharedRouteKey,
  reasoningUsageMetadata,
  stripProviderResponseTerminatorArtifact,
} from './client-response-helpers.js';
import {
  mergeModelHints,
  resolveCandidates as resolveModelHintCandidates,
} from './model-hint-routing.js';
import {
  createBufferedStreamCallbacks,
  logEmptyToolArgumentProvenance,
  retryCompletionOnCorruptEmptyToolArgs,
  retryCompletionOnMissingRequiredToolCall,
} from './empty-tool-argument-retry.js';
import { normalizeLLMCallAccountingContext } from './accounting-context.js';
import {
  combineProviderCostEvidenceObservations,
  mergeProviderCostEvidenceConflicts,
  reconcileProviderCostEvidence,
} from '../../shared/telemetry/provider-cost-evidence.js';
import {
  extractProviderResponseMetadata,
  mergeProviderResponseMetadata,
  providerResponseLogMetadata,
  type CapturedProviderEvidence,
} from '../../shared/telemetry/provider-response-metadata.js';
import {
  IcpConversationCostBreaker,
  IcpConversationCostBreakerError,
  type IcpConversationChargePolicyResolver,
} from './icp-conversation-cost-breaker.js';
import { LLMRequestCapability } from './client-request-capability.js';
import {
  runLLMStreamAttempt,
  type StreamUsageRecord,
} from './client-stream-capability.js';
import { assertExplicitToolContractSatisfied } from './explicit-tool-request.js';

export {
  classifyToolArgumentProvenance,
  findCorruptEmptyToolCalls,
  inferCallType,
  normalizeContent,
} from './client-response-helpers.js';
export { LegacyModelHintError } from './model-hint-routing.js';
export type { ToolArgumentProvenance } from './client-response-helpers.js';

const log = createComponentLogger('LLMClient');
const LLM_CIRCUIT_BREAKER_WINDOW_MS = 60_000;
const LLM_CIRCUIT_BREAKER_COOLDOWN_MS = 30_000;
const LLM_CIRCUIT_BREAKER_FAILURE_THRESHOLD = 3;

export type { LLMCompletionModelHint } from './model-hint-routing.js';

export interface LLMCompletionOptions {
  signal?: AbortSignal;
  disableRetry?: boolean;
  modelHint?: LLMCompletionModelHint;
  correlation?: Partial<CorrelationMetadata>;
  /**
   * mmo9.7.1: typed work spec from the autonomous entry (`completeWithWorkSpec`).
   * When present the client validates purpose agreement, reconciles the declared
   * lane byte-identically with the gate resolver (Law 12.4, fail closed), and
   * clamps output tokens to the spec cap unless the model may reason on the
   * call. Optional so foreground/tool/gateway callers stay unchanged.
   */
  workSpec?: LLMWorkSpec;
  /**
   * an52.3: server-injected authenticated companion identity for per-companion
   * eligibility (gateway RPC layer only). Never sourced from caller params or
   * correlation — correlation.companionId is agent-controlled and stripped for
   * companion_private telemetry.
   */
  eligibilityCompanionId?: string;
}

export interface LLMClientRuntimeOptions {
  transport?: LLMProviderPort;
  runtime?: ProviderRuntime;
  eligibilityGate?: EligibilityGate;
  onEligibilityDecision?: (decision: EligibilityDecision) => void;
  onBudgetBlocked?: (event: ModelBudgetBlockedEvent) => void;
  onBudgetThresholdExceeded?: (event: ModelBudgetThresholdExceededEvent) => void;
  usageRecorder?: ModelUsageRecorder;
  usageBudgetQuery?: ModelUsageBudgetQueryPort;
  icpConversationCostAccounting?: IcpConversationCostAccountingPort;
  onIcpConversationCostDecision?: (event: IcpConversationCostBreakerEvent) => void;
  icpConversationChargePolicyResolver?: IcpConversationChargePolicyResolver;
  providerCostResolver?: () => CapturedProviderEvidence | undefined;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  /**
   * A provider refused a slot's credential (psfn-framework-6lkdw). Routing has
   * already demoted the slot; the host projects this onto its health plane.
   */
  onCredentialRejected?: (event: CredentialRejectedEvent) => void;
}

export class SensitiveImportRoutePolicyError extends Error {
  readonly code = 'sensitive_import_route_rejected';
  readonly audit: ImportPolicyAuditRecord;
  readonly reason: string;

  constructor(audit: ImportPolicyAuditRecord, reason: string) {
    super(`Sensitive import route rejected by strict policy: ${reason}`);
    this.name = 'SensitiveImportRoutePolicyError';
    this.audit = audit;
    this.reason = reason;
  }
}

export class LLMClient {
  private config: SubstrateConfig;
  private requestCapability: LLMRequestCapability;
  private fallbackRunner: FallbackRunner;
  private budgetController: ModelBudgetController;
  private transport?: LLMProviderPort;
  private runtime: ProviderRuntime;
  private eligibilityGate?: EligibilityGate;
  private onEligibilityDecision?: (decision: EligibilityDecision) => void;
  private onBudgetBlocked?: (event: ModelBudgetBlockedEvent) => void;
  private onBudgetThresholdExceeded?: (event: ModelBudgetThresholdExceededEvent) => void;
  private modelCallGate: ModelCallGate;
  private usageRecorder?: ModelUsageRecorder;
  private icpConversationCostBreaker: IcpConversationCostBreaker;
  private providerCostResolver?: () => CapturedProviderEvidence | undefined;
  private circuitBreaker: SlidingWindowCircuitBreaker;

  constructor(
    config: SubstrateConfig,
    runtimeOptions?: string | LLMClientRuntimeOptions,
  ) {
    const options = typeof runtimeOptions === 'string'
      ? ({} satisfies LLMClientRuntimeOptions)
      : (runtimeOptions ?? {});
    this.config = config;
    this.transport = options.transport;
    this.runtime = options.runtime ?? new PiProviderRuntime();
    this.requestCapability = new LLMRequestCapability(
      config,
      this.runtime,
    );
    this.fallbackRunner = new FallbackRunner(
      options.onCredentialRejected ? { onCredentialRejected: options.onCredentialRejected } : {},
    );
    this.budgetController = new ModelBudgetController(config, options.usageBudgetQuery);
    this.eligibilityGate = options.eligibilityGate;
    this.onEligibilityDecision = options.onEligibilityDecision;
    this.onBudgetBlocked = options.onBudgetBlocked;
    this.onBudgetThresholdExceeded = options.onBudgetThresholdExceeded;
    this.usageRecorder = options.usageRecorder;
    this.icpConversationCostBreaker = new IcpConversationCostBreaker(
      config,
      options.icpConversationCostAccounting,
      options.onIcpConversationCostDecision,
      options.icpConversationChargePolicyResolver,
    );
    this.providerCostResolver = options.providerCostResolver;
    // erv1q: a preemption is otherwise invisible at the gateway; name both
    // calls so the preemptor of a yielded call can be identified from the log.
    this.modelCallGate = new ModelCallGate({
      onPreemption: event => log.info('Model call preempted at the model-call gate', { ...event }),
    });
    this.circuitBreaker = options.circuitBreaker ?? new SlidingWindowCircuitBreaker({
      failureThreshold: LLM_CIRCUIT_BREAKER_FAILURE_THRESHOLD,
      windowMs: LLM_CIRCUIT_BREAKER_WINDOW_MS,
      cooldownMs: LLM_CIRCUIT_BREAKER_COOLDOWN_MS,
    });
  }

  private enforceImportRoutingPolicy(purpose: RoutingPurpose, candidate: RoutingCandidate): void {
    const evaluation = evaluateImportPolicy(this.config, purpose, candidate);
    if (evaluation.allowed) return;

    const reason = evaluation.reason ?? 'policy_rejected';
    log.warn('Sensitive import route rejected by strict policy', {
      reason,
      ...evaluation.audit,
    });

    throw new SensitiveImportRoutePolicyError(evaluation.audit, reason);
  }

  private resolveCandidates(
    purpose: RoutingPurpose,
    modelHint: LLMCompletionModelHint | undefined,
  ): RoutingCandidate[] {
    return resolveModelHintCandidates(this.config, purpose, modelHint);
  }

  private estimateBudgetInputTokens(context: PiContext): number {
    const budgetMessages = [];
    if (context.systemPrompt) {
      budgetMessages.push({
        role: 'system',
        content: context.systemPrompt,
      });
    }
    for (const message of context.messages) {
      budgetMessages.push({
        role: message.role,
        content: typeof message.content === 'string'
          ? message.content
          : JSON.stringify(message.content),
      });
    }
    return Math.max(1, countMessageTokens(budgetMessages));
  }

  private resolveEstimatedBudgetInputTokens(
    context: PiContext,
    correlation: ResolvedCorrelationMetadata | undefined,
  ): number | undefined {
    if (
      !this.budgetController.requiresPreflightEstimate()
      && !this.icpConversationCostBreaker.requiresInputEstimate(correlation)
    ) {
      return undefined;
    }
    return this.estimateBudgetInputTokens(context);
  }

  private resolveBudgetService(purpose: RoutingPurpose, correlation: ResolvedCorrelationMetadata | undefined): string {
    if (purpose === 'memory') return 'memory';
    if (correlation?.callType) return correlation.callType;
    if (purpose === 'chat') return 'chat';
    return 'background';
  }

  private resolveBudgetProcess(purpose: RoutingPurpose, correlation: ResolvedCorrelationMetadata | undefined): string {
    return correlation?.originStage ?? correlation?.purpose ?? purpose;
  }

  private resolveModelCallRuntimeClass(
    purpose: RoutingPurpose,
    correlation: ResolvedCorrelationMetadata | undefined,
  ) {
    return resolveRuntimeLaneClassForModelCall({
      purpose,
      callType: correlation?.callType ?? inferCorrelationCallType(purpose, correlation?.channelId),
      ...(correlation?.channelId ? { channelId: correlation.channelId } : {}),
      ...(correlation?.originStage ? { originStage: correlation.originStage } : {}),
    });
  }

  /**
   * mmo9.7.3: fail closed for autonomous spend. An autonomous call is a declared
   * `LLMWorkSpec` call (the sanctioned `completeWithWorkSpec` entry every
   * non-chat model call in src/core and src/faculties routes through) whose
   * gate-resolved lane is non-interactive (anything other than foreground chat).
   * Such spend MUST be accountable, so a missing `usageRecorder` is a hard,
   * non-retryable error rather than silently unattributed spend. Interactive
   * (foreground_chat) work and legacy non-work-spec calls keep their prior
   * behavior. This runs BEFORE any provider I/O so an unaccountable autonomous
   * call never spends.
   */
  private assertAutonomousCallAccountable(
    purpose: RoutingPurpose,
    correlation: ResolvedCorrelationMetadata | undefined,
    hasWorkSpec: boolean,
  ): void {
    if (this.usageRecorder || !hasWorkSpec) return;
    const runtimeLaneClass = this.resolveModelCallRuntimeClass(purpose, correlation);
    if (runtimeLaneClass === FOREGROUND_CHAT_RUNTIME_CLASS) return;
    throw markErrorAsNonRetryable(new Error(
      `Autonomous model call (runtime lane "${runtimeLaneClass}", purpose "${purpose}") has no `
      + 'usageRecorder configured: refusing to run unaccounted autonomous spend',
    ));
  }

  /**
   * mmo9.7.1 / Law 12.4: reconcile a declared `LLMWorkSpec` against this call.
   * Fails closed (non-retryable) if the spec's purpose disagrees with the call
   * purpose or its declared lane disagrees with the SINGLE admission lane the
   * gate resolves from the resolved correlation. No second lane resolver: the
   * gate keeps owning lane resolution; the spec.lane is a verified assertion.
   */
  private validateWorkSpecForCall(
    purpose: CompletionPurpose,
    routingPurpose: RoutingPurpose,
    workSpec: LLMWorkSpec,
    correlation: ResolvedCorrelationMetadata | undefined,
  ): void {
    if (workSpec.purpose !== purpose) {
      throw markErrorAsNonRetryable(new Error(
        `LLMWorkSpec.purpose "${workSpec.purpose}" does not match completion purpose "${purpose}"`,
      ));
    }
    const admissionLane = this.resolveModelCallRuntimeClass(routingPurpose, correlation);
    if (workSpec.lane !== admissionLane) {
      throw markErrorAsNonRetryable(new Error(
        `LLMWorkSpec.lane "${workSpec.lane}" does not reconcile with admission lane `
        + `"${admissionLane}" for purpose "${purpose}" (Law 12.4: no second lane resolver)`,
      ));
    }
  }

  /**
   * mmo9.7.1: clamp a candidate's output token budget to the work spec's
   * declared `maxOutputTokens`. Only ever reduces the ceiling (fail closed);
   * absent cap leaves the candidate untouched.
   *
   * A work-spec cap sizes the visible answer. Reasoning tokens share the same
   * max_tokens, so where the model may reason on this call the cap would let
   * the reasoning consume the answer: the candidate keeps its slot budget
   * instead (owner tuning bounded by catalogue capability through
   * resolveCompletionTokenBudget). psfn-framework-xzt46.
   */
  private applyWorkSpecOutputCap(
    candidate: RoutingCandidate,
    outputTokenCap: number | undefined,
  ): RoutingCandidate {
    if (outputTokenCap === undefined) return candidate;
    if (this.requestCapability.mayReasonOnCall(candidate)) return candidate;
    const capped = Math.max(1, Math.min(candidate.maxTokens, Math.floor(outputTokenCap)));
    if (capped === candidate.maxTokens) return candidate;
    return { ...candidate, maxTokens: capped };
  }

  private resolveModelCallResourceKey(candidate: RoutingCandidate): string | null {
    const routeKind = this.requestCapability.resolveRouteKind(candidate);
    if (routeKind === 'request_base_url') {
      return `request_base_url::${normalizeSharedRouteKey(candidate.requestBaseUrl)}`;
    }

    const provider = candidate.provider.trim().toLowerCase();
    if (provider === 'local_endpoint') {
      return `registered_model::${provider}`;
    }
    return null;
  }

  private resolveCircuitBreakerKey(
    method: 'llm.stream' | 'llm.complete',
    candidate: RoutingCandidate,
  ): string {
    const routeKey = this.resolveModelCallResourceKey(candidate) ?? 'registered_model';
    return [
      method,
      candidate.provider.trim().toLowerCase(),
      candidate.model.trim().toLowerCase(),
      routeKey,
    ].join('::');
  }

  private logCircuitBreakerTransition(transition: CircuitBreakerTransition): void {
    const payload = {
      method: transition.method,
      circuitKey: transition.key,
      from: transition.from,
      to: transition.to,
      reason: transition.reason,
      failureCount: transition.failureCount,
      failureThreshold: transition.failureThreshold,
      windowMs: transition.windowMs,
      cooldownMs: transition.cooldownMs,
      ...(transition.openUntilMs !== undefined ? {
        openUntil: new Date(transition.openUntilMs).toISOString(),
      } : {}),
      ...(transition.lastError ? { lastError: transition.lastError } : {}),
    };

    if (transition.to === 'open') {
      log.warn('LLM circuit breaker opened', payload);
      return;
    }
    log.info('LLM circuit breaker state changed', payload);
  }

  private async runTransportWithCircuitBreaker<T>(
    method: 'llm.stream' | 'llm.complete',
    candidate: RoutingCandidate,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await this.circuitBreaker.execute({
        key: this.resolveCircuitBreakerKey(method, candidate),
        method,
        operation,
        shouldRecordFailure: isRetryableError,
        onTransition: transition => this.logCircuitBreakerTransition(transition),
      });
    } catch (error) {
      if (error instanceof IcpConversationCostBreakerError) {
        throw new NonRecoverableFallbackError(error);
      }
      throw error;
    }
  }

  private async runWithModelCallGate<T>(
    purpose: RoutingPurpose,
    candidate: RoutingCandidate,
    correlation: ResolvedCorrelationMetadata | undefined,
    execute: (preemptSignal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    preemptionProtected?: boolean,
  ): Promise<T> {
    // A gate preemption surfaces from here as the typed ModelCallPreemptedError;
    // the FallbackRunner treats it as a yield (no fallback, no cooldown), so it
    // reaches the caller, which defers or retries on the same model (erv1q).
    return await this.modelCallGate.run({
      resourceKey: this.resolveModelCallResourceKey(candidate),
      runtimeClass: this.resolveModelCallRuntimeClass(purpose, correlation),
      capacity: this.resolveModelCallCapacity(candidate),
      signal,
      // mmo9.7.4: a welfare-escalated autonomous call declares
      // LLMWorkSpec.preemptionProtected; honoring it here (not a second policy)
      // stops the gate aborting the aged background job again.
      ...(preemptionProtected ? { preemptionProtected: true } : {}),
      origin: describeModelCallOrigin(purpose, correlation),
    }, execute);
  }

  /**
   * Per-endpoint admission capacity for the gate. Resolved from the provider
   * owner-file entry that owns this candidate's shared/local endpoint. Defaults
   * fail-closed to a single slot with no reservation, preserving the original
   * single-in-flight behavior for any unconfigured endpoint.
   */
  private resolveModelCallCapacity(candidate: RoutingCandidate): ModelCallGateCapacity {
    const providerId = candidate.provider.trim().toLowerCase();
    const entry = this.config.providerRegistry?.providers.find(
      provider => provider.id.trim().toLowerCase() === providerId,
    );
    return {
      capacity: entry?.capacity ?? 1,
      reservedForegroundSlots: entry?.reservedForegroundSlots ?? 0,
    };
  }

  /**
   * Admit a candidate against the model budget. The returned reservation holds
   * the call's worst case until the caller releases it after the call's usage
   * is booked (psfn-framework-z18rx).
   */
  private async admitBudget(
    purpose: RoutingPurpose,
    candidate: RoutingCandidate,
    estimatedInputTokens: number,
    correlation: ResolvedCorrelationMetadata | undefined,
  ): Promise<ModelBudgetReservation | null> {
    const service = this.resolveBudgetService(purpose, correlation);
    const process = this.resolveBudgetProcess(purpose, correlation);
    const preflight = await this.budgetController.admit({
      candidate,
      purpose,
      estimatedInputTokens: capInputTokensToContextWindow(estimatedInputTokens, candidate),
      service,
      process,
      correlation,
    });
    if (preflight.thresholdEvent) {
      this.onBudgetThresholdExceeded?.(preflight.thresholdEvent);
    }
    if (preflight.allowed) return preflight.reservation;
    if (preflight.accountingError) {
      log.error('Canonical model budget accounting query failed', {
        error: preflight.accountingError.message,
        provider: candidate.provider,
        model: candidate.model,
        purpose,
        ...toCorrelationLogFields(correlation),
      });
    }
    if (preflight.blockedEvent) {
      this.onBudgetBlocked?.(preflight.blockedEvent);
      const error = markErrorAsNonRetryable(new ModelBudgetExceededError(
        preflight.blockedEvent,
        preflight.accountingError,
      ));
      if (
        preflight.blockedEvent.reason === 'accounting_unavailable'
        || preflight.blockedEvent.reason === 'unknown_historical_cost'
      ) {
        throw new NonRecoverableFallbackError(error);
      }
      throw error;
    }
    return null;
  }

  private async reserveIcpConversationCost(
    purpose: RoutingPurpose,
    candidate: RoutingCandidate,
    estimatedInputTokens: number,
    correlation: ResolvedCorrelationMetadata | undefined,
    logicalCallId: string,
    attempt: number,
    promptCacheEngaged: boolean,
  ): Promise<void> {
    try {
      await this.icpConversationCostBreaker.reservePhysicalAttempt({
        candidate,
        purpose,
        estimatedInputTokens,
        promptCacheEngaged,
        logicalCallId,
        attempt,
        correlation,
      });
    } catch (error) {
      if (error instanceof IcpConversationCostBreakerError) {
        throw new NonRecoverableFallbackError(error);
      }
      throw error;
    }
  }

  private createUsageLogicalCallId(
    callKind: 'chat' | 'completion',
    purpose: RoutingPurpose,
    correlation: ResolvedCorrelationMetadata | undefined,
  ): string {
    const requestCorrelation = correlation?.telemetryVisibility === 'companion_private'
      ? 'companion-private'
      : (correlation?.requestId ?? 'unknown');
    return [
      'llm',
      randomUUID(),
      callKind,
      purpose,
      requestCorrelation,
      correlation?.toolCallId ?? 'none',
    ].join(':');
  }

  private async recordUsage(
    purpose: RoutingPurpose,
    callKind: 'chat' | 'completion',
    candidate: RoutingCandidate,
    inputTokens: number,
    outputTokens: number,
    correlation: ResolvedCorrelationMetadata | undefined,
    usageDetails: LLMUsageDetails | undefined,
    options: {
      startedAtMs: number;
      completedAtMs: number;
      ttftMs?: number;
      attempt: number;
      logicalCallId: string;
      requestedProvider: string;
      requestedModel: string;
      status: 'success' | 'failure';
      settlement: 'complete' | 'partial' | 'unknown';
      stopReason?: string;
      error?: Error;
      providerObservability?: LLMProviderObservability;
      metadata?: Record<string, unknown>;
      /** The request's input token estimate, charged when a dispatched attempt ends unreported (lomm1). */
      requestInputTokens?: number;
      /** Dispatch and cancellation evidence that settles an unreported attempt's charge (ge9w7). */
      attemptOutcome?: UnreportedAttemptOutcome;
    },
  ): Promise<void> {
    const companionPrivate = correlation?.telemetryVisibility === 'companion_private';
    const service = this.resolveBudgetService(purpose, correlation);
    const process = this.resolveBudgetProcess(purpose, correlation);
    // mmo9.7.3: attribute the SINGLE gate-resolved runtime lane class for this
    // call (no second lane resolver). This is the per-lane spend dimension and is
    // always available, even for autonomous calls with no run-charge snapshot.
    const runtimeLaneClass = this.resolveModelCallRuntimeClass(purpose, correlation);
    const chargeSnapshot = getRunChargeSnapshot();
    const chargeLane = resolveModelUsageChargeLane({
      ...(chargeSnapshot?.lane
        ? { explicitChargeLane: chargeSnapshot.lane }
        : (correlation?.chargeLane ? { explicitChargeLane: correlation.chargeLane } : {})),
      callType: correlation?.callType ?? (callKind === 'chat' ? 'chat' : 'background'),
      runtimeLaneClass,
      ...(correlation?.sessionId ? { sessionId: correlation.sessionId } : {}),
      ...(correlation?.channelId ? { channelId: correlation.channelId } : {}),
    });
    const capturedProviderCost = this.providerCostResolver?.();
    const providerResponse = mergeProviderResponseMetadata(
      options.providerObservability?.providerResponse,
      capturedProviderCost?.providerResponse,
    );
    if (options.providerObservability && providerResponse) {
      options.providerObservability.providerResponse = providerResponse;
    }
    // Priced as of the attempt's start, the same quote its admission read (lomm1).
    const accountingPrice = resolveModelUsagePrice(this.config, candidate, purpose, options.startedAtMs);
    const accountingRates = accountingPrice.rates;
    // Provider cost is only what the provider put on the wire (body usage.cost,
    // cost headers), captured by the gateway. pi-ai's `usage.cost` is its own
    // calculateCost() over model.cost — the bundled catalogue snapshot or the
    // owner rates, and zeros for an unpriced route — or at best a copy of what
    // the capture already holds, so it is not evidence: counting it quarantined
    // every real OpenRouter charge as a conflict and booked unpriced routes as
    // a provider-reported $0 (lomm1).
    const providerCostReconciliation = mergeProviderCostEvidenceConflicts(
      reconcileProviderCostEvidence({
        ...(capturedProviderCost?.providerCostEvidence ?? {}),
      }, {
        input: usageDetails?.input ?? inputTokens,
        output: usageDetails?.output ?? outputTokens,
        cacheRead: usageDetails?.cacheRead ?? 0,
        cacheWrite: usageDetails?.cacheWrite ?? 0,
      }, combineProviderCostEvidenceObservations({
        providerCostEvidence: capturedProviderCost?.providerCostEvidence ?? {},
        ...(capturedProviderCost?.providerCostEvidenceSummary
          ? { providerCostEvidenceSummary: capturedProviderCost.providerCostEvidenceSummary }
          : {}),
      })),
      capturedProviderCost?.providerCostEvidenceConflict,
    );
    const providerCost = providerCostReconciliation.providerCost;
    const unreportedCharge = resolveUnreportedAttemptCharge({
      status: options.status,
      error: options.error,
      reportedTokens: (usageDetails?.input ?? inputTokens) + (usageDetails?.output ?? outputTokens)
        + (usageDetails?.cacheRead ?? 0) + (usageDetails?.cacheWrite ?? 0),
      requestInputTokens: options.requestInputTokens !== undefined
        ? capInputTokensToContextWindow(options.requestInputTokens, candidate)
        : undefined,
      outcome: options.attemptOutcome,
    });
    // A never-dispatched attempt is a known $0 even on an unpriced model; any
    // other unreported charge needs rates, and stays unknown (fail closed) without.
    const unreportedChargeUsd = unreportedCharge?.basis === 'not_dispatched'
      ? 0
      : unreportedCharge
        ? estimateConservativeModelUsageCostUsd({
          inputTokens: unreportedCharge.inputTokens,
          outputTokens: unreportedCharge.outputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        }, accountingRates)
        : undefined;
    const accounting = reconcileModelUsageAccounting({
      usage: {
        inputTokens: usageDetails?.input ?? inputTokens,
        outputTokens: usageDetails?.output ?? outputTokens,
        cacheReadTokens: usageDetails?.cacheRead ?? 0,
        cacheWriteTokens: usageDetails?.cacheWrite ?? 0,
        ...(usageDetails?.totalTokens !== undefined
          ? { totalTokens: usageDetails.totalTokens }
          : {}),
      },
      ...(providerCost ? { providerCost } : {}),
      ...(unreportedChargeUsd !== undefined
        ? { estimatedCost: { total: unreportedChargeUsd, currency: 'USD' } }
        : (accountingRates ? { estimatedRates: accountingRates } : {})),
    });
    const metadata = {
      ...(providerResponse ? { providerResponse } : {}),
      ...(options.metadata ?? {}),
      ...(options.providerObservability
        ? {
            routeKind: options.providerObservability.routeKind,
            backendProvider: options.providerObservability.backendProvider,
            backendModel: options.providerObservability.backendModel,
            backendApi: options.providerObservability.backendApi,
            ...(options.providerObservability.backendBaseUrl
              ? { backendBaseUrl: options.providerObservability.backendBaseUrl }
              : {}),
          }
        : {}),
      ...(usageDetails?.raw ? { rawUsage: usageDetails.raw } : {}),
      ...reasoningUsageMetadata(this.requestCapability.sentReasoningEffort(candidate), usageDetails),
      ...(Object.keys(providerCostReconciliation.providerCostEvidence).length > 0
        ? { providerCostEvidence: providerCostReconciliation.providerCostEvidence }
        : {}),
      ...(providerCostReconciliation.providerCostEvidenceConflict
        ? { providerCostEvidenceConflict: providerCostReconciliation.providerCostEvidenceConflict }
        : {}),
      ...(providerCostReconciliation.providerCostEvidenceSummary
        ? { providerCostEvidenceSummary: providerCostReconciliation.providerCostEvidenceSummary }
        : {}),
      ...(providerCost ? { providerCost } : {}),
      ...(unreportedCharge ? { unreportedAttemptCharge: unreportedCharge.basis } : {}),
      pricing: {
        source: accountingPrice.source,
        ...(accountingPrice.catalog
          ? {
              catalogModel: accountingPrice.catalog.catalogModel,
              endpointTag: accountingPrice.catalog.endpointTag,
              fetchedAtMs: accountingPrice.catalog.fetchedAtMs,
              ...(accountingPrice.catalog.cacheBilledAtPromptRate
                ? { cacheBilledAtPromptRate: accountingPrice.catalog.cacheBilledAtPromptRate }
                : {}),
            }
          : {}),
        ...(accountingPrice.catalogUnavailable ? { catalogUnavailable: accountingPrice.catalogUnavailable } : {}),
      },
      ...(correlation?.icpCorrelation
        ? {
            icpCost: {
              purpose: correlation.icpCorrelation.costPurpose,
              originStage: correlation.icpCorrelation.costOriginStage,
              fatigueDecision: correlation.icpCorrelation.fatigueDecision,
            },
          }
        : {}),
    };

    if (!this.usageRecorder) return;
    try {
      await this.usageRecorder.recordUsageEvent({
      logicalCallId: options.logicalCallId,
      attempt: options.attempt,
      recordedAtMs: options.completedAtMs,
      startedAtMs: options.startedAtMs,
      completedAtMs: options.completedAtMs,
      durationMs: Math.max(0, options.completedAtMs - options.startedAtMs),
      ...(options.ttftMs !== undefined ? { ttftMs: options.ttftMs } : {}),
      status: options.status,
      settlement: providerCostReconciliation.providerCostEvidenceConflict && options.settlement === 'complete'
        ? 'partial'
        : options.settlement,
      callKind,
      telemetryVisibility: companionPrivate ? 'companion_private' : 'operator_visible',
      attribution: {
        ...(correlation?.companionId
          ? { companionId: correlation.companionId }
          : (this.config.companionId ? { companionId: this.config.companionId } : {})),
        ...(correlation?.sessionId ? { sessionId: correlation.sessionId } : {}),
        // #49: companion_private work never persists re-identifying linkage.
        ...(!companionPrivate && correlation?.channelId ? { channelId: correlation.channelId } : {}),
        ...(correlation?.channelType ? { channelType: correlation.channelType } : {}),
        callType: correlation?.callType ?? (callKind === 'chat' ? 'chat' : 'background'),
        purpose,
        ...(correlation?.originType ? { originType: correlation.originType } : {}),
        ...(correlation?.originStage ? { originStage: correlation.originStage } : {}),
        service: correlation?.service ?? service,
        process: correlation?.process ?? process,
        ...(!companionPrivate && correlation?.turnId ? { turnId: correlation.turnId } : {}),
        ...(!companionPrivate && correlation?.requestId ? { requestId: correlation.requestId } : {}),
        ...(!companionPrivate && correlation?.toolName ? { toolName: correlation.toolName } : {}),
        ...(!companionPrivate && correlation?.toolCallId ? { toolCallId: correlation.toolCallId } : {}),
        runtimeLaneClass,
        ...(chargeLane ? { chargeLane } : {}),
        ...(chargeSnapshot?.surface
          ? { chargeSurface: chargeSnapshot.surface }
          : (correlation?.chargeSurface ? { chargeSurface: correlation.chargeSurface } : {})),
        ...(chargeSnapshot?.chargeEventId
          ? { chargeEventId: chargeSnapshot.chargeEventId }
          : (correlation?.chargeEventId ? { chargeEventId: correlation.chargeEventId } : {})),
        ...(chargeSnapshot?.lineage.runId
          ? { chargeRunId: chargeSnapshot.lineage.runId }
          : (correlation?.chargeRunId ? { chargeRunId: correlation.chargeRunId } : {})),
        ...(chargeSnapshot?.lineage.rootRunId
          ? { chargeRootRunId: chargeSnapshot.lineage.rootRunId }
          : (correlation?.chargeRootRunId ? { chargeRootRunId: correlation.chargeRootRunId } : {})),
        ...(chargeSnapshot?.lineage.parentRunId
          ? { chargeParentRunId: chargeSnapshot.lineage.parentRunId }
          : (correlation?.chargeParentRunId ? { chargeParentRunId: correlation.chargeParentRunId } : {})),
        ...(correlation?.shardId ? { shardId: correlation.shardId } : {}),
        ...(correlation?.subagentId ? { subagentId: correlation.subagentId } : {}),
        ...(correlation?.conversationId ? { conversationId: correlation.conversationId } : {}),
        ...(correlation?.rootInitiationId ? { rootInitiationId: correlation.rootInitiationId } : {}),
        ...(correlation?.workloadType ? { workloadType: correlation.workloadType } : {}),
        ...(correlation?.workloadId ? { workloadId: correlation.workloadId } : {}),
      },
      provider: candidate.provider,
      model: normalizeModelIdForProvider(candidate.provider, candidate.model),
      ...(candidate.slotKey ? { slotKey: candidate.slotKey } : {}),
      requestedProvider: options.requestedProvider,
      requestedModel: options.requestedModel,
      ...accounting.usage,
      providerCost: accounting.providerCost,
      estimatedCost: accounting.estimatedCost,
      effectiveCost: accounting.effectiveCost,
      ...(accounting.providerCost.total !== undefined
        ? { providerCostUsd: accounting.providerCost.total }
        : {}),
      ...(accounting.estimatedCost.total !== undefined
        ? { estimatedCostUsd: accounting.estimatedCost.total }
        : {}),
      ...(accounting.effectiveCost.total !== undefined
        ? { effectiveCostUsd: accounting.effectiveCost.total }
        : {}),
      costSource: accounting.costSource,
      ...(accounting.effectiveCost.currency ? { currency: accounting.effectiveCost.currency } : {}),
      ...(options.stopReason ? { stopReason: options.stopReason } : {}),
      ...(options.error
        ? { errorCode: options.error.name, errorMessage: options.error.message }
        : {}),
      metadata,
      });
    } catch (error) {
      log.warn('Failed to persist model usage event', {
        error: error instanceof Error ? error.message : String(error),
        provider: candidate.provider,
        model: candidate.model,
        purpose,
        ...correlation,
      });
      throw markErrorAsNonRetryable(new Error(
        `Failed to persist model usage event: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      ));
    }
  }

  async stream(context: LLMContext, callbacks?: StreamCallbacks, options?: LLMProviderStreamOptions): Promise<LLMResponse> {
    const piContext = this.requestCapability.buildPiContext(context);
    // mmo9.7.1 (+ mmo9.8 seam): honor an option-level work spec instead of
    // dropping option-level correlation and hardcoding purpose 'chat'. Absent a
    // spec (the interactive chat turn), streamPurpose/streamRoutingPurpose stay
    // 'chat' so this path is byte-identical to the prior behavior.
    const streamWorkSpec = options?.workSpec;
    const streamPurpose: CompletionPurpose = streamWorkSpec?.purpose ?? 'chat';
    const streamRoutingPurpose: RoutingPurpose = streamPurpose === 'chat'
      ? 'chat'
      : this.toRoutingPurpose(streamPurpose);
    const correlation = this.resolveCorrelation(
      context.correlation,
      streamWorkSpec?.correlation,
      streamPurpose,
    );
    if (streamWorkSpec) {
      this.validateWorkSpecForCall(streamPurpose, streamRoutingPurpose, streamWorkSpec, correlation);
    }
    this.assertAutonomousCallAccountable(streamRoutingPurpose, correlation, Boolean(streamWorkSpec));
    const estimatedInputTokens = this.resolveEstimatedBudgetInputTokens(piContext, correlation);
    const accountingInputTokens = estimatedInputTokens ?? this.estimateBudgetInputTokens(piContext);
    const modelHint = mergeModelHints(context.modelHint, undefined);
    const externalAccounting = normalizeLLMCallAccountingContext(context.accounting);
    const logicalCallId = externalAccounting?.logicalCallId
      ?? this.createUsageLogicalCallId('chat', streamRoutingPurpose, correlation);
    let physicalAttempt = (externalAccounting?.attempt ?? 1) - 1;
    const streamRetryConfig = externalAccounting?.retryOwner === 'caller'
      ? { ...llmRetryConfig(this.config), maxRetries: 0 }
      : llmRetryConfig(this.config);
    let requestedProvider = modelHint?.provider;
    let requestedModel = modelHint?.model;

    try {
      const { result: finalResponse, candidate, attempts } = await this.runWithFallback(
        streamRoutingPurpose,
        async (candidateTarget, _attempt, preemptSignal) => {
          // mmo9.6.1 + mmo9.5.1: compose the caller/barge-in cancellation signal
          // (threaded in as `options.signal`) with the gate-owned preempt signal
          // so the in-flight streaming provider call is torn down by EITHER a
          // caller cancellation OR a foreground acquire preempting a background
          // stream. Mirrors the `complete` path's composition.
          const transportSignal = composeTransportSignal(options?.signal, preemptSignal);
          const transport = this.transport;
          if (transport) {
            physicalAttempt += 1;
            const transportContext = this.requestCapability.buildTransportContext(
              context,
              candidateTarget,
              correlation,
              {
                logicalCallId,
                attempt: physicalAttempt,
                retryOwner: 'caller',
              },
            );
            const response = await this.runTransportWithCircuitBreaker(
              'llm.stream',
              candidateTarget,
              async () => await transport.stream(transportContext, callbacks, { signal: transportSignal }),
            );
            throwIfTransportAborted(transportSignal);
            return response;
          }
          const { model, apiKey } = this.requestCapability.getModelAndKey(candidateTarget);
          const requestOptions = this.requestCapability.buildRequestOptions(candidateTarget, apiKey, {
            signal: transportSignal,
            correlation,
          });
          const explicitToolContract = this.requestCapability.applyExplicitToolChoice(
            requestOptions,
            context,
            correlation,
            model,
          );
          const requestPiContext = this.requestCapability.buildPiContext(
            context,
            explicitToolContract,
          );
          const promptCaching = applyModelAgnosticPromptCache({
            promptCacheEnabled: candidateTarget.promptCacheEnabled,
            promptCacheStrategy: candidateTarget.promptCacheStrategy,
            promptCacheRetention: candidateTarget.promptCacheRetention,
            promptCacheScope: candidateTarget.promptCacheScope,
            provider: candidateTarget.provider,
            modelId: candidateTarget.model,
            resolvedModelId: String(model.id),
            modelApi: typeof (model as { api?: unknown }).api === 'string'
              ? (model as { api: string }).api
              : undefined,
            systemPrompt: requestPiContext.systemPrompt ?? '',
            boundaries: context.promptCacheBoundaries,
            correlation,
            requestOptions,
            onBoundaryMismatch: payload => {
              log.warn('Prompt cache boundaries did not match the serialized system prompt; skipping cache breakpoints', payload);
            },
          });
          const providerObservability = this.requestCapability.buildProviderObservability(
            candidateTarget,
            model,
            requestPiContext,
            correlation,
            promptCaching ?? undefined,
          );
          this.requestCapability.attachWirePayloadCapture(
            requestOptions,
            providerObservability,
            model,
          );
          const dispatchTracker = trackAttemptDispatch(requestOptions, transportSignal);

          const retried = await retryCompletionOnMissingRequiredToolCall({
            candidate: candidateTarget,
            correlation,
            purpose: streamRoutingPurpose,
            retryEnabled: externalAccounting?.retryOwner !== 'caller',
            attempt: async () => await retryCompletionOnCorruptEmptyToolArgs<{
              response: LLMResponse;
              flush: () => void;
            }>({
              tools: context.tools,
              candidate: candidateTarget,
              correlation,
              purpose: streamRoutingPurpose,
              ...(externalAccounting?.retryOwner === 'caller' ? { maxRetries: 0 } : {}),
              extractToolCalls: (result) => result.response.toolCalls,
              onRetriesResolved: () => {},
              attempt: (attemptIndex) => withRetry(async () => {
                physicalAttempt += 1;
                const usageAttempt = physicalAttempt;
                const dispatch = dispatchTracker.begin();
                const buffered = requestOptions.requiredToolName
                  ? createBufferedStreamCallbacks(callbacks)
                  : { callbacks, flush: () => undefined };
                const response = await runLLMStreamAttempt({
                  runtime: this.runtime,
                  model,
                  context: requestPiContext,
                  requestOptions,
                  candidate: candidateTarget,
                  callbacks: buffered.callbacks,
                  accountingInputTokens,
                  transportSignal,
                  attemptIndex,
                  usageAttempt,
                  logicalCallId,
                  requestedProvider: requestedProvider ?? candidateTarget.provider,
                  requestedModel: requestedModel ?? candidateTarget.model,
                  providerObservability,
                  correlation,
                  ...(externalAccounting?.retryOwner === 'caller'
                    ? { deferMissingRequiredToolCall: true }
                    : {}),
                  reserveCost: async () => await this.reserveIcpConversationCost(
                    streamRoutingPurpose,
                    candidateTarget,
                    accountingInputTokens,
                    correlation,
                    logicalCallId,
                    usageAttempt,
                    promptCaching?.engaged === true,
                  ),
                  recordUsage: async (record: StreamUsageRecord) => await this.recordUsage(
                    streamRoutingPurpose,
                    'chat',
                    candidateTarget,
                    record.inputTokens,
                    record.outputTokens,
                    correlation,
                    record.usageDetails,
                    {
                      ...record.options,
                      requestInputTokens: accountingInputTokens,
                      attemptOutcome: { dispatch },
                    },
                  ),
                  throwIfAborted: () => throwIfTransportAborted(transportSignal),
                });
                return { response, flush: buffered.flush };
              }, streamRetryConfig, {
                circuitBreaker: {
                  breaker: this.circuitBreaker,
                  key: this.resolveCircuitBreakerKey('llm.stream', candidateTarget),
                  method: 'llm.stream',
                  onTransition: transition => this.logCircuitBreakerTransition(transition),
                },
                shouldRetry: ({ error }) => shouldRetryWithinCandidate(error),
                onRetry: ({ attempt, maxRetries, delayMs, error }) => {
                  log.warn('LLM stream failed, retrying', {
                    model: String(model.id),
                    provider: candidateTarget.provider,
                    attempt,
                    maxRetries,
                    delayMs,
                    error: error.message,
                    ...correlation,
                    purpose: streamPurpose,
                  });
                },
              }),
            }),
          });
          retried.flush();
          return retried.response;
        },
        {
          modelHint,
          correlation,
          estimatedInputTokens,
          signal: options?.signal,
          ...(options?.eligibilityCompanionId
            ? { eligibilityCompanionId: options.eligibilityCompanionId }
            : {}),
          ...(streamWorkSpec?.maxOutputTokens !== undefined
            ? { outputTokenCap: streamWorkSpec.maxOutputTokens }
            : {}),
          ...(streamWorkSpec?.preemptionProtected
            ? { preemptionProtected: true }
            : {}),
          onCandidateSelected: candidate => {
            requestedProvider ??= candidate.provider;
            requestedModel ??= candidate.model;
          },
        },
      );

      log.info('LLM stream completed', {
        model: candidate.model,
        provider: candidate.provider,
        routeKind: finalResponse.providerObservability?.routeKind ?? 'unknown',
        backendProvider: finalResponse.providerObservability?.backendProvider,
        backendModel: finalResponse.providerObservability?.backendModel,
        backendApi: finalResponse.providerObservability?.backendApi,
        ...providerResponseLogMetadata(finalResponse.providerObservability?.providerResponse),
        attempts,
        ...correlation,
        purpose: streamPurpose,
      });

      callbacks?.onDone?.(finalResponse);
      return finalResponse;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      callbacks?.onError?.(err);
      throw err;
    }
  }

  async complete(
    context: LLMContext,
    purpose: CompletionPurpose,
    options: LLMCompletionOptions = {},
  ): Promise<LLMResponse> {
    const routingPurpose = this.toRoutingPurpose(purpose);
    const piContext = this.requestCapability.buildPiContext(context);
    const correlation = this.resolveCorrelation(context.correlation, options.correlation, purpose);
    if (options.workSpec) {
      this.validateWorkSpecForCall(purpose, routingPurpose, options.workSpec, correlation);
    }
    this.assertAutonomousCallAccountable(routingPurpose, correlation, Boolean(options.workSpec));
    const estimatedInputTokens = this.resolveEstimatedBudgetInputTokens(piContext, correlation);
    const worstCaseInputTokens = estimatedInputTokens ?? this.estimateBudgetInputTokens(piContext);
    const modelHint = mergeModelHints(context.modelHint, options.modelHint);
    const externalAccounting = normalizeLLMCallAccountingContext(context.accounting);
    const logicalCallId = externalAccounting?.logicalCallId
      ?? this.createUsageLogicalCallId('completion', routingPurpose, correlation);
    let physicalAttempt = (externalAccounting?.attempt ?? 1) - 1;
    let requestedProvider = modelHint?.provider;
    let requestedModel = modelHint?.model;

    const { result: response, candidate, attempts } = await this.runWithFallback(
      routingPurpose,
      async (candidateTarget, _attempt, preemptSignal) => {
        const transportSignal = composeTransportSignal(options.signal, preemptSignal);
        const transport = this.transport;
        if (transport) {
          physicalAttempt += 1;
          const transportContext = this.requestCapability.buildTransportContext(
            context,
            candidateTarget,
            correlation,
            {
              logicalCallId,
              attempt: physicalAttempt,
              retryOwner: 'caller',
            },
          );
          const executeTransport = async () => await transport.complete(transportContext, purpose, {
            signal: transportSignal,
          });
          const response = options.disableRetry
            ? await executeTransport()
            : await this.runTransportWithCircuitBreaker(
                'llm.complete',
                candidateTarget,
                executeTransport,
              );
          throwIfTransportAborted(transportSignal);
          assertUsableProviderResponse(response, candidateTarget);
          return response;
        }
        const { model, apiKey } = this.requestCapability.getModelAndKey(candidateTarget);
        const requestOptions = this.requestCapability.buildRequestOptions(candidateTarget, apiKey, {
          signal: transportSignal,
          correlation,
        });
        const explicitToolContract = this.requestCapability.applyExplicitToolChoice(
          requestOptions,
          context,
          correlation,
          model,
        );
        const requestPiContext = this.requestCapability.buildPiContext(
          context,
          explicitToolContract,
        );
        const promptCaching = applyModelAgnosticPromptCache({
          promptCacheEnabled: candidateTarget.promptCacheEnabled,
          promptCacheStrategy: candidateTarget.promptCacheStrategy,
          promptCacheRetention: candidateTarget.promptCacheRetention,
          promptCacheScope: candidateTarget.promptCacheScope,
          provider: candidateTarget.provider,
          modelId: candidateTarget.model,
          resolvedModelId: String(model.id),
          modelApi: typeof (model as { api?: unknown }).api === 'string'
            ? (model as { api: string }).api
            : undefined,
          systemPrompt: requestPiContext.systemPrompt ?? '',
          boundaries: context.promptCacheBoundaries,
          correlation,
          requestOptions,
          onBoundaryMismatch: payload => {
            log.warn('Prompt cache boundaries did not match the serialized system prompt; skipping cache breakpoints', payload);
          },
        });
        const providerObservability = this.requestCapability.buildProviderObservability(
          candidateTarget,
          model,
          requestPiContext,
          correlation,
          promptCaching ?? undefined,
        );
        this.requestCapability.attachWirePayloadCapture(
          requestOptions,
          providerObservability,
          model,
        );
        const dispatchTracker = trackAttemptDispatch(requestOptions, transportSignal);

        const request = async (emptyArgsRetries: number) => {
          // A new physical attempt cannot inherit the previous response's evidence.
          delete providerObservability.providerResponse;
          physicalAttempt += 1;
          const attempt = physicalAttempt;
          const dispatch = dispatchTracker.begin();
          const attemptStartedAtMs = Date.now();
          await this.reserveIcpConversationCost(
            routingPurpose,
            candidateTarget,
            estimatedInputTokens ?? 0,
            correlation,
            logicalCallId,
            attempt,
            promptCaching?.engaged === true,
          );
          let response: Awaited<ReturnType<ProviderRuntime['complete']>>;
          try {
            response = await this.runtime.complete(
              model,
              requestPiContext,
              requestOptions,
            );
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            await this.recordUsage(
              routingPurpose,
              'completion',
              candidateTarget,
              0,
              0,
              correlation,
              undefined,
              {
                startedAtMs: attemptStartedAtMs,
                completedAtMs: Date.now(),
                attempt,
                logicalCallId,
                requestedProvider: requestedProvider ?? candidateTarget.provider,
                requestedModel: requestedModel ?? candidateTarget.model,
                status: 'failure',
                settlement: 'unknown',
                error: err,
                providerObservability,
                requestInputTokens: worstCaseInputTokens,
                attemptOutcome: { dispatch },
                metadata: { completionPurpose: purpose, routingPurpose, emptyArgsRetries },
              },
            );
            if (isAbortError(err) || transportSignal.aborted) {
              markErrorAsNonRetryable(err);
            }
            throw err;
          }
          // i24ax: do NOT discard a resolved-under-abort provider result. The
          // provider already produced (and billed) tokens, so the usage event
          // must be recorded and the ICP reservation settled BEFORE we surface
          // the abort — otherwise the spend is lost to the budget SUM and the
          // pre-taken reservation strands pending forever (no sweeper).
          const cancelledAfterCompletion = transportSignal.aborted;
          providerObservability.providerResponse = extractProviderResponseMetadata({
            id: response.responseId,
          });
          const completionToolCalls = extractCompletionToolCalls(response);
          const emptyToolArgumentUsageMetadata = resolveEmptyToolArgumentUsageMetadata(
            completionToolCalls,
            0,
          );
          let usageDetails: LLMUsageDetails;
          try {
            const responseWithLegacyTokenCounts = response as typeof response & {
              inputTokens?: unknown;
              outputTokens?: unknown;
            };
            usageDetails = normalizePiUsageDetails(
              response.usage,
              typeof responseWithLegacyTokenCounts.inputTokens === 'number'
                ? responseWithLegacyTokenCounts.inputTokens
                : 0,
              typeof responseWithLegacyTokenCounts.outputTokens === 'number'
                ? responseWithLegacyTokenCounts.outputTokens
                : 0,
            );
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            await this.recordUsage(
              routingPurpose,
              'completion',
              candidateTarget,
              0,
              0,
              correlation,
              undefined,
              {
                startedAtMs: attemptStartedAtMs,
                completedAtMs: Date.now(),
                attempt,
                logicalCallId,
                requestedProvider: requestedProvider ?? candidateTarget.provider,
                requestedModel: requestedModel ?? candidateTarget.model,
                status: 'failure',
                settlement: 'complete',
                error: err,
                providerObservability,
                metadata: {
                  completionPurpose: purpose,
                  routingPurpose,
                  emptyArgsRetries,
                  ...emptyToolArgumentUsageMetadata,
                  malformedRawUsage: response.usage,
                },
              },
            );
            throw err;
          }
          try {
            assertProviderCompletionStopReason(response, candidateTarget);
            assertUsableProviderResponse(response, candidateTarget);
            assertExplicitToolContractSatisfied({
              choice: requestOptions.explicitToolContract?.choice,
              ...(requestOptions.requiredToolName
                ? { requiredToolName: requestOptions.requiredToolName }
                : {}),
              toolCalls: completionToolCalls,
            });
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            markErrorAsNonRetryable(err);
            // An aborted or failed completion can carry the output streamed
            // before it stopped without the provider's usage report (ge9w7).
            const stoppedEarly = response.stopReason === 'aborted' || response.stopReason === 'error';
            const partialOutput = stoppedEarly && usageDetails.totalTokens === 0
              ? completionPartialOutput(response.content)
              : '';
            const settledUsage = partialOutput
              ? estimatePartialAttemptUsage(partialOutput, worstCaseInputTokens)
              : usageDetails;
            await this.recordUsage(
              routingPurpose,
              'completion',
              candidateTarget,
              settledUsage.input,
              settledUsage.output,
              correlation,
              settledUsage,
              {
                startedAtMs: attemptStartedAtMs,
                completedAtMs: Date.now(),
                attempt,
                logicalCallId,
                requestedProvider: requestedProvider ?? candidateTarget.provider,
                requestedModel: requestedModel ?? candidateTarget.model,
                status: 'failure',
                settlement: partialOutput ? 'partial' : 'complete',
                stopReason: response.stopReason,
                error: err,
                providerObservability,
                requestInputTokens: worstCaseInputTokens,
                attemptOutcome: { dispatch },
                metadata: {
                  completionPurpose: purpose,
                  routingPurpose,
                  emptyArgsRetries,
                  ...emptyToolArgumentUsageMetadata,
                  ...(partialOutput ? { partialOutputChars: partialOutput.length } : {}),
                },
              },
            );
            throw err;
          }
          await this.recordUsage(
            routingPurpose,
            'completion',
            candidateTarget,
            usageDetails.input,
            usageDetails.output,
            correlation,
            usageDetails,
            {
              startedAtMs: attemptStartedAtMs,
              completedAtMs: Date.now(),
              attempt,
              logicalCallId,
              requestedProvider: requestedProvider ?? candidateTarget.provider,
              requestedModel: requestedModel ?? candidateTarget.model,
              status: 'success',
              settlement: 'complete',
              stopReason: response.stopReason,
              providerObservability,
              metadata: {
                completionPurpose: purpose,
                routingPurpose,
                emptyArgsRetries,
                ...emptyToolArgumentUsageMetadata,
                ...(cancelledAfterCompletion ? { cancelledAfterCompletion: true } : {}),
              },
            },
          );
          // i24ax: usage now durably recorded and the reservation settled; surface
          // the cancellation to the caller exactly as the pre-fix code did.
          throwIfTransportAborted(transportSignal);
          return response;
        };

        if (options.disableRetry) {
          const response = await request(0);
          return {
            response,
            providerObservability,
          };
        }

        return retryCompletionOnMissingRequiredToolCall({
          candidate: candidateTarget,
          correlation,
          purpose,
          retryEnabled: true,
          attempt: async () => await retryCompletionOnCorruptEmptyToolArgs<{
            response: Awaited<ReturnType<ProviderRuntime['complete']>>;
            providerObservability: LLMProviderObservability;
          }>({
            tools: context.tools,
            candidate: candidateTarget,
            correlation,
            purpose,
            extractToolCalls: (result) => extractCompletionToolCalls(result.response),
            onRetriesResolved: () => {},
            attempt: (attemptIndex) => withRetry(async () => {
              const attemptResponse = await request(attemptIndex);
              logEmptyToolArgumentProvenance(
                extractCompletionToolCalls(attemptResponse),
                // Non-streaming: there is no fragment channel, so an empty payload is
                // always a provider-emitted empty (never an accumulator drop).
                0,
                candidateTarget,
                correlation,
                attemptIndex,
              );
              return { response: attemptResponse, providerObservability };
            }, llmRetryConfig(this.config), {
              circuitBreaker: {
                breaker: this.circuitBreaker,
                key: this.resolveCircuitBreakerKey('llm.complete', candidateTarget),
                method: 'llm.complete',
                onTransition: transition => this.logCircuitBreakerTransition(transition),
              },
              shouldRetry: ({ error }) => shouldRetryWithinCandidate(error),
              onRetry: ({ attempt, maxRetries, delayMs, error }) => {
                log.warn('LLM complete failed, retrying', {
                  model: String(model.id),
                  provider: candidateTarget.provider,
                  attempt,
                  maxRetries,
                  delayMs,
                  error: error.message,
                  ...correlation,
                  purpose,
                  routingPurpose,
                });
              },
            }),
          }),
        });
      },
        {
          modelHint,
          correlation,
          estimatedInputTokens,
          signal: options.signal,
          ...(options.eligibilityCompanionId
            ? { eligibilityCompanionId: options.eligibilityCompanionId }
            : {}),
          ...(options.workSpec?.maxOutputTokens !== undefined
            ? { outputTokenCap: options.workSpec.maxOutputTokens }
            : {}),
          ...(options.workSpec?.preemptionProtected
            ? { preemptionProtected: true }
            : {}),
          onCandidateSelected: candidate => {
            requestedProvider ??= candidate.provider;
            requestedModel ??= candidate.model;
          },
        },
      );

    const completionResponse = (
      'response' in response
        ? response.response
        : response
    ) as {
      content: unknown;
      usage?: unknown;
      reasoning?: string;
      toolCalls?: ToolCall[];
      model: string;
      inputTokens?: number;
      outputTokens?: number;
      stopReason?: string;
      providerObservability?: LLMProviderObservability;
    };
    const providerObservability = (
      ('providerObservability' in response && response.providerObservability)
        ? response.providerObservability
        : completionResponse.providerObservability
    );

    log.info('LLM complete finished', {
      model: candidate.model,
      provider: candidate.provider,
      routeKind: providerObservability?.routeKind ?? 'unknown',
      backendProvider: providerObservability?.backendProvider,
      backendModel: providerObservability?.backendModel,
      backendApi: providerObservability?.backendApi,
      ...providerResponseLogMetadata(providerObservability?.providerResponse),
      attempts,
      requestedModelHint: modelHint?.model,
      ...correlation,
      purpose,
      routingPurpose,
    });

    const responseContent = completionResponse.content as unknown;
    const contentBlocks = Array.isArray(responseContent) ? responseContent : undefined;
    const content = typeof responseContent === 'string'
      ? responseContent
      : extractTextContent(contentBlocks);
    const reasoning = typeof completionResponse.reasoning === 'string'
      ? completionResponse.reasoning
      : extractReasoningContent(contentBlocks);
    const usageDetails = normalizePiUsageDetails(
      completionResponse.usage,
      completionResponse.inputTokens ?? 0,
      completionResponse.outputTokens ?? 0,
    );
    const inputTokens = usageDetails.input;
    const outputTokens = usageDetails.output;
    const visibleContent = stripProviderResponseTerminatorArtifact(
      normalizeContent(content),
      candidate,
    );

    return {
      content: visibleContent,
      ...(reasoning ? { reasoning } : {}),
      ...(
        providerObservability
          ? { providerObservability }
          : {}
      ),
      toolCalls: extractCompletionToolCalls(completionResponse),
      model: completionResponse.model,
      inputTokens,
      outputTokens,
      usageDetails,
      stopReason: completionResponse.stopReason ?? 'unknown',
    };
  }

  private resolveCorrelation(
    contextCorrelation: CorrelationMetadata | undefined,
    optionCorrelation: Partial<CorrelationMetadata> | undefined,
    purpose: CompletionPurpose | 'chat',
  ): ResolvedCorrelationMetadata {
    return resolveCorrelationMetadata(contextCorrelation, optionCorrelation, purpose);
  }

  private toRoutingPurpose(purpose: CompletionPurpose): RoutingPurpose {
    // 23pp: single shared mapping — the agent-side gateway client resolves
    // per-companion model selection against the same lane this router serves.
    return toCompletionRoutingPurpose(purpose);
  }

  private toEligibilityPurpose(purpose: RoutingPurpose): string {
    if (purpose === 'chat') return 'chat';
    if (purpose === 'reasoning') return 'reasoning';
    if (purpose === 'import_processing') return 'import_processing';
    if (purpose === 'memory') return 'memory';
    return 'background';
  }

  private async runWithFallback<T>(
    purpose: RoutingPurpose,
    execute: (candidate: RoutingCandidate, attempt: number, preemptSignal: AbortSignal) => Promise<T>,
    options: {
      modelHint?: LLMCompletionModelHint;
      correlation?: ResolvedCorrelationMetadata;
      estimatedInputTokens?: number;
      signal?: AbortSignal;
      outputTokenCap?: number;
      preemptionProtected?: boolean;
      onCandidateSelected?: (candidate: RoutingCandidate) => void;
      eligibilityCompanionId?: string;
    } = {},
  ): Promise<{ result: T; candidate: RoutingCandidate; attempts: number }> {
    if (this.eligibilityGate) {
      // an52.3: gate the purpose against the *authenticated* companion's tier,
      // keyed on the server-injected eligibilityCompanionId — never on
      // correlation.companionId, which is agent-controlled, omittable, and
      // stripped for companion_private telemetry. A multi-companion gateway
      // pairs this with a strict access provider that throws when the identity
      // is absent (fail closed); embedded clients use companion-less gates.
      const decision = this.eligibilityGate.evaluate({
        kind: 'llm.purpose',
        purpose: this.toEligibilityPurpose(purpose),
      }, undefined, options.eligibilityCompanionId);
      this.onEligibilityDecision?.(decision);
      if (!decision.allowed) {
        log.warn('LLM purpose denied by eligibility gate', {
          purpose,
          reasonCode: decision.reasonCode,
          tier: decision.tier,
          requiredTokens: decision.requiredTokens,
          missingTokens: decision.missingTokens,
          minimumTier: decision.minimumTier,
          ...options.correlation,
        });
        throw new EligibilityDeniedError(decision);
      }
      log.debug('LLM purpose allowed by eligibility gate', {
        purpose,
        tier: decision.tier,
        reasonCode: decision.reasonCode,
        ...options.correlation,
      });
    }

    const candidates = this.resolveCandidates(purpose, options.modelHint);
    return this.fallbackRunner.run(purpose, candidates, async (candidate, attempt) => {
      throwIfFallbackAborted(options.signal);
      try {
        const effectiveCandidate = this.applyWorkSpecOutputCap(
          candidate,
          options.outputTokenCap,
        );
        options.onCandidateSelected?.(effectiveCandidate);
        const budgetReservation = await this.admitBudget(
          purpose,
          effectiveCandidate,
          options.estimatedInputTokens ?? 0,
          options.correlation,
        );
        try {
          this.enforceImportRoutingPolicy(purpose, effectiveCandidate);
          // `execute` books every attempt's usage before it settles, so the
          // hold is released only once the ledger carries the call.
          const result = await this.runWithModelCallGate(
            purpose,
            effectiveCandidate,
            options.correlation,
            preemptSignal => execute(effectiveCandidate, attempt, preemptSignal),
            options.signal,
            options.preemptionProtected,
          );
          throwIfFallbackAborted(options.signal);
          return result;
        } finally {
          budgetReservation?.release();
        }
      } catch (error) {
        throwIfFallbackAborted(options.signal);
        throw error;
      }
    }, options.correlation);
  }
}

/** Call type and origin stage of a gated call, for preemption telemetry only. */
function describeModelCallOrigin(
  purpose: RoutingPurpose,
  correlation: ResolvedCorrelationMetadata | undefined,
): string {
  const callType = correlation?.callType ?? inferCorrelationCallType(purpose, correlation?.channelId);
  return `${callType}:${correlation?.originStage ?? purpose}`;
}

function isAbortError(error: Error): boolean {
  return error.name === 'AbortError' || /aborted|abort|cancelled|canceled/i.test(error.message);
}

function throwIfTransportAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw markErrorAsNonRetryable(
    abortError(signal.reason, 'LLM provider request aborted'),
  );
}

function throwIfFallbackAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new NonRecoverableFallbackError(
    abortError(signal.reason, 'LLM request aborted before fallback'),
  );
}

/**
 * Compose the caller signal (if any) with the gate-owned preempt signal into a
 * single transport signal, so a higher-priority acquire preempting this lane
 * aborts the in-flight transport call exactly like a caller abort. Both the
 * streaming and non-streaming paths use this so preemption reaches the provider
 * transport, not just the local promise.
 */
function composeTransportSignal(
  callerSignal: AbortSignal | undefined,
  preemptSignal: AbortSignal,
): AbortSignal {
  if (!callerSignal) return preemptSignal;
  return AbortSignal.any([callerSignal, preemptSignal]);
}

function shouldRetryWithinCandidate(error: Error): boolean {
  return classifyLLMError(error).category !== 'connection_unavailable';
}
