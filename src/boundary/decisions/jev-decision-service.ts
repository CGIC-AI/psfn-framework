// Shared OpenRouter Decisions service. The calling host supplies credential custody,
// the companion attribution and the usage ledger. Policy, pricing, cooldowns and
// reservation handling stay identical for standalone and gateway-backed calls.

import { randomUUID } from 'node:crypto';
import { DEFAULT_CONNECTIVITY_COOLDOWN_MS, DEFAULT_RATE_LIMIT_COOLDOWN_MS } from '../../primitives/llm/fallback.js';
import { jevDecisionRowCost, jevRequestCostBoundsUsd } from './jev-decision-pricing.js';
import { createJevDecisionBudgetGate, JEV_DECISION_USAGE_ATTRIBUTION } from './jev-decision-budget.js';
import {
  buildJevDecisionsRequestBody,
  requestJevDecision,
  type DecisionsFetch,
  type JevTransportResult,
} from '../../primitives/llm/decision/jev-transport.js';
import { decisionSitePrivacy, resolveDecisionCallMode } from '../../primitives/llm/decision/sites.js';
import type { DecisionOutcome, DecisionQuestionSet } from '../../primitives/llm/decision/types.js';
import type { DecisionSiteId } from '../../system/config/decision-backend-config.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { TelemetryVisibility } from '../../shared/contracts/runtime.js';
import type { HealthEventPublisher } from '../../shared/contracts/health-event.js';
import {
  COMPANION_PRIVATE_BACKGROUND_TELEMETRY,
  type ModelUsageBudgetQueryPort,
  type ModelUsageEventInput,
  type ModelUsageRecorder,
} from '../../shared/telemetry/model-usage.js';
import { createComponentLogger } from '../../shared/logger.js';
import type { DecisionUsageAttribution } from '../../primitives/llm/decision/types.js';

const log = createComponentLogger('jev-decision-service');

/** Thrown when policy forbids a remote decision; the caller goes on without Jev. */
export class JevDecisionRefusedError extends Error {
  constructor(readonly reasonCode: string) {
    super(`Remote decision refused: ${reasonCode}`);
    this.name = 'JevDecisionRefusedError';
  }
}

interface JevDecisionInput {
  siteId: DecisionSiteId;
  state: Readonly<Record<string, unknown>>;
  questions: DecisionQuestionSet;
  companionId?: string;
  telemetryVisibility?: TelemetryVisibility;
  /** Recorded on the usage row; the Jev request is built without it. */
  usageAttribution?: DecisionUsageAttribution;
}

export interface JevDecisionService {
  decide(input: JevDecisionInput, signal?: AbortSignal): Promise<DecisionOutcome>;
}

type JevServiceConfig = Pick<
  SubstrateConfig,
  | 'decisionBackend'
  | 'openRouterApiBaseUrl'
  | 'modelRegistry'
>;

export interface JevDecisionServiceOptions {
  config: JevServiceConfig;
  resolveApiKey: () => string | undefined;
  /**
   * Fleet gateways ledger every paid call to its owning companion; a call with
   * no companion attribution is refused before any network request.
   */
  requireCompanionAttribution: boolean;
  usageRecorder?: ModelUsageRecorder;
  /** Ledgered spend for the daily ceiling; with a ceiling set and none wired, calls refuse. */
  budgetQuery?: ModelUsageBudgetQueryPort;
  /** Health plane for the once-per-day ceiling signal. */
  healthEvents?: HealthEventPublisher;
  fetch?: DecisionsFetch;
  now?: () => number;
}

type JevDecisionBackendSettings = NonNullable<JevServiceConfig['decisionBackend']>;

const DECISIONS_PATH = '/api/alpha/decisions';

/**
 * The caller's lane and ids for the usage row, so the ledger can resolve the
 * charge lane. Purpose, origin stage, service and process stay gateway-owned.
 */
function usageDimensions(attribution: DecisionUsageAttribution | undefined): Omit<DecisionUsageAttribution, 'callType'> {
  if (!attribution) return {};
  return {
    ...(attribution.sessionId ? { sessionId: attribution.sessionId } : {}),
    ...(attribution.turnId ? { turnId: attribution.turnId } : {}),
    ...(attribution.requestId ? { requestId: attribution.requestId } : {}),
    ...(attribution.channelId ? { channelId: attribution.channelId } : {}),
    ...(attribution.channelType ? { channelType: attribution.channelType } : {}),
    ...(attribution.chargeLane ? { chargeLane: attribution.chargeLane } : {}),
    ...(attribution.runtimeLaneClass ? { runtimeLaneClass: attribution.runtimeLaneClass } : {}),
  };
}

function isPrivateCall(input: JevDecisionInput): boolean {
  return input.telemetryVisibility === 'companion_private';
}

/** What a log line says about the call: nothing about a private one. */
function logSubject(input: JevDecisionInput): { siteId?: DecisionSiteId } {
  return isPrivateCall(input) ? {} : { siteId: input.siteId };
}

/**
 * What the ledger says about the origin of a row. A private one says what a
 * private completion says: whose cost it is, not which step of which turn, no
 * matter what the caller sent along.
 */
function usageOrigin(
  input: JevDecisionInput,
): Pick<ModelUsageEventInput, 'telemetryVisibility' | 'attribution' | 'metadata'> {
  const owner = input.companionId ? { companionId: input.companionId } : {};
  if (isPrivateCall(input)) {
    const { telemetryVisibility, ...origin } = COMPANION_PRIVATE_BACKGROUND_TELEMETRY;
    const runtimeLaneClass = input.usageAttribution?.runtimeLaneClass;
    return {
      telemetryVisibility,
      attribution: {
        ...owner,
        ...origin,
        ...(runtimeLaneClass ? { runtimeLaneClass } : {}),
        ...JEV_DECISION_USAGE_ATTRIBUTION,
      },
    };
  }
  return {
    telemetryVisibility: 'operator_visible',
    attribution: {
      ...owner,
      ...usageDimensions(input.usageAttribution),
      callType: input.usageAttribution?.callType ?? 'background',
      purpose: 'decision',
      originType: 'background',
      originStage: `decision:${input.siteId}`,
      ...JEV_DECISION_USAGE_ATTRIBUTION,
    },
    metadata: { siteId: input.siteId, questionCount: Object.keys(input.questions).length },
  };
}

function resolveFetch(fetch: DecisionsFetch | undefined): DecisionsFetch {
  if (fetch) return fetch;
  return globalThis.fetch as unknown as DecisionsFetch;
}

export function createJevDecisionService(
  options: JevDecisionServiceOptions,
): JevDecisionService {
  const now = options.now ?? Date.now;
  const fetch = resolveFetch(options.fetch);
  const budgetGate = createJevDecisionBudgetGate({
    ...(options.budgetQuery ? { budgetQuery: options.budgetQuery } : {}),
    ...(options.healthEvents ? { healthEvents: options.healthEvents } : {}),
  });
  let pausedUntilMs = 0;

  function assertRemoteAllowed(input: JevDecisionInput): JevDecisionBackendSettings {
    const settings = options.config.decisionBackend;
    if (!settings) throw new JevDecisionRefusedError('decision_backend_not_configured');
    if (decisionSitePrivacy(input.siteId) === 'companion_private') {
      throw new JevDecisionRefusedError('companion_private_site');
    }
    // The host's own settings decide, whatever the agent read in its settings.
    if (resolveDecisionCallMode(settings, input.siteId, input.telemetryVisibility) === 'local') {
      throw new JevDecisionRefusedError(isPrivateCall(input) ? 'companion_private_call' : 'site_mode_local');
    }
    if (options.requireCompanionAttribution && !input.companionId?.trim()) {
      throw new JevDecisionRefusedError('missing_companion_attribution');
    }
    // An unpriced call could only be ledgered as unknown cost, which an
    // enforced budget treats as blocking; refuse it so the site goes on without Jev.
    if (!settings.jev.pricing && options.config.modelRegistry?.budgetPolicy?.enabled === true) {
      throw new JevDecisionRefusedError('jev_pricing_unavailable');
    }
    return settings;
  }

  async function recordUsage(
    input: JevDecisionInput,
    requestedModel: string,
    startedAtMs: number,
    result: JevTransportResult,
    cost: ReturnType<typeof jevDecisionRowCost>,
  ): Promise<void> {
    if (!options.usageRecorder) return;
    const completedAtMs = now();
    const outcome = result.outcome;
    try {
      await options.usageRecorder.recordUsageEvent({
        logicalCallId: `decision:${randomUUID()}`,
        attempt: 1,
        startedAtMs,
        completedAtMs,
        durationMs: Math.max(0, completedAtMs - startedAtMs),
        status: outcome.ok ? 'success' : 'failure',
        callKind: 'completion',
        ...usageOrigin(input),
        provider: 'openrouter',
        model: outcome.ok && outcome.model ? outcome.model : requestedModel,
        requestedProvider: 'openrouter',
        requestedModel,
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: result.usage?.outputTokens ?? 0,
        ...(outcome.ok && outcome.costUsd !== undefined ? { providerCostUsd: outcome.costUsd } : {}),
        ...cost,
        ...(outcome.ok ? {} : {
          errorCode: result.httpStatus !== undefined ? `http_${result.httpStatus}` : outcome.reason,
        }),
      });
    } catch (error) {
      log.warn('Failed to record Jev decision usage', {
        ...logSubject(input),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Resolves to a release for the call's in-flight reservation, or refuses. */
  async function admitWithinDailyBudget(
    input: JevDecisionInput,
    settings: JevDecisionBackendSettings,
    worstCaseUsd: number | undefined,
    nowMs: number,
  ): Promise<() => void> {
    const dailyBudgetUsd = settings.jev.dailyBudgetUsd;
    if (dailyBudgetUsd === null) return () => {};
    if (worstCaseUsd === undefined) throw new JevDecisionRefusedError('jev_pricing_unavailable');
    const admission = await budgetGate.admit({
      ...(input.companionId ? { companionId: input.companionId } : {}),
      dailyBudgetUsd,
      worstCaseUsd,
      nowMs,
    });
    if (!admission.ok) throw new JevDecisionRefusedError(admission.reasonCode);
    return admission.release;
  }

  async function dispatch(
    input: JevDecisionInput,
    settings: JevDecisionBackendSettings,
    call: {
      apiKey: string;
      apiBaseUrl: string;
      bounds: ReturnType<typeof jevRequestCostBoundsUsd> | undefined;
      startedAtMs: number;
    },
    signal: AbortSignal | undefined,
  ): Promise<DecisionOutcome> {
    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort();
    signal?.addEventListener('abort', abortFromCaller, { once: true });
    const timer = setTimeout(() => controller.abort(), settings.jev.timeoutMs);
    let result: JevTransportResult;
    try {
      result = await requestJevDecision(
        {
          endpointUrl: new URL(DECISIONS_PATH, call.apiBaseUrl).toString(),
          apiKey: call.apiKey,
          model: settings.jev.model,
          expectedSnapshot: settings.jev.expectedSnapshot,
        },
        { state: input.state, questions: input.questions },
        { fetch, signal: controller.signal, now },
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromCaller);
    }

    const status = result.httpStatus;
    if (status === 429 || status === 529) {
      pausedUntilMs = now() + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    } else if (!result.outcome.ok && result.outcome.reason === 'error' && status === undefined) {
      pausedUntilMs = now() + DEFAULT_CONNECTIVITY_COOLDOWN_MS;
    }
    if (!result.outcome.ok) {
      log.warn('Jev decision failed; the caller goes on without it', {
        ...logSubject(input),
        reason: result.outcome.reason,
        ...(status !== undefined ? { httpStatus: status } : {}),
      });
    }
    await recordUsage(
      input,
      settings.jev.model,
      call.startedAtMs,
      result,
      jevDecisionRowCost({ pricing: settings.jev.pricing, bounds: call.bounds, result }),
    );
    return result.outcome;
  }

  return {
    async decide(input, signal) {
      const settings = assertRemoteAllowed(input);
      const startedAtMs = now();
      if (startedAtMs < pausedUntilMs) {
        return { ok: false, reason: 'error', backend: 'jev', latencyMs: 0 };
      }
      const apiKey = options.resolveApiKey();
      const apiBaseUrl = options.config.openRouterApiBaseUrl?.trim();
      if (!apiKey || !apiBaseUrl) throw new JevDecisionRefusedError('openrouter_credentials_unavailable');

      // Priced before dispatch: admission reserves the worst case; an abort or
      // timeout books the request it sent (lomm1).
      const pricing = settings.jev.pricing;
      const bounds = pricing
        ? jevRequestCostBoundsUsd(
          pricing,
          buildJevDecisionsRequestBody(settings.jev.model, input.state, input.questions),
        )
        : undefined;
      // The reservation is held until the call's usage row is written, so the
      // next admission reads either the reservation or the row, never neither.
      const releaseBudget = await admitWithinDailyBudget(input, settings, bounds?.worstCaseUsd, startedAtMs);
      try {
        return await dispatch(input, settings, { apiKey, apiBaseUrl, bounds, startedAtMs }, signal);
      } finally {
        releaseBudget();
      }
    },
  };
}
