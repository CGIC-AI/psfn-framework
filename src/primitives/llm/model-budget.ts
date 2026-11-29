import type {
  CorrelationMetadata,
  ModelBudgetBlockedEvent,
  ModelBudgetBlockReason,
  ModelBudgetThresholdExceededEvent,
  ModelBudgetWindowSnapshot,
  ModelRegistryEntry,
} from '../../shared/contracts/runtime.js';
import type {
  ModelUsageBudgetQueryPort,
  ModelUsageBudgetPricingRate,
  ModelUsageBudgetSpendSnapshot,
} from '../../shared/telemetry/model-usage.js';
import type { ModelUsageCostRates } from '../../shared/telemetry/model-usage-accounting.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { RoutingCandidate, RoutingPurpose } from './routing.js';
import {
  InFlightReservationLedger,
  type ModelBudgetReservation,
  type ModelBudgetSpendRead,
} from './model-budget-reservations.js';

export interface BudgetPreflightParams {
  candidate: RoutingCandidate;
  purpose: RoutingPurpose;
  service: string;
  process: string;
  estimatedInputTokens: number;
  estimatedOutputTokens?: number;
  correlation?: Partial<CorrelationMetadata>;
  nowMs?: number;
  /**
   * A non-token dispatch (e.g. image generation) priced by its caller at its
   * worst case from owner-file pricing; replaces the registry token estimate.
   */
  fixedEstimatedCostUsd?: number;
}

export interface BudgetPreflightResult {
  allowed: boolean;
  estimatedRequestCostUsd: number;
  snapshot: ModelBudgetWindowSnapshot | null;
  blockedEvent?: ModelBudgetBlockedEvent;
  thresholdEvent?: ModelBudgetThresholdExceededEvent;
  accountingError?: Error;
}

export interface BudgetAdmission extends BudgetPreflightResult {
  /**
   * The admitted call's worst-case estimate, held against later admissions
   * until released. Release it once the call's usage is booked, or when the
   * call ends without booking. Null when nothing was admitted or priced.
   */
  reservation: ModelBudgetReservation | null;
}

export class ModelBudgetExceededError extends Error {
  readonly code = 'model_budget_blocked';
  readonly event: ModelBudgetBlockedEvent;

  constructor(event: ModelBudgetBlockedEvent, cause?: Error) {
    super(
      `Model budget blocked candidate ${event.provider}:${event.model} (${event.reason})`,
      cause ? { cause } : undefined,
    );
    this.name = 'ModelBudgetExceededError';
    this.event = event;
  }
}

/**
 * An explicit zero rate is known pricing (subscription or free route); only an
 * absent or invalid rate is unknown.
 */
function toNonNegativeRate(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function toModelKey(provider: string, model: string): string {
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedModel = normalizeModelIdForProvider(normalizedProvider, model);
  return `${normalizedProvider}::${normalizedModel}`;
}

function normalizeModelIdLoose(model: string): string {
  const trimmed = model.trim();
  return trimmed.startsWith('openrouter/')
    ? trimmed.slice('openrouter/'.length)
    : trimmed;
}

function sanitizeService(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : 'unknown';
}

function sanitizePurpose(value: RoutingPurpose): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : 'unknown';
}

function sanitizeProcess(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : 'unknown';
}

export interface ModelUsagePricingIdentity {
  provider: string;
  model: string;
  slotKey?: string;
}

function resolveRegistryEntryForIdentity(
  config: SubstrateConfig,
  identity: ModelUsagePricingIdentity,
  purpose?: RoutingPurpose,
): ModelRegistryEntry | undefined {
  const registry = config.modelRegistry;
  if (!registry) return undefined;

  if (identity.slotKey) {
    const byId = registry.models.find(entry => entry.id === identity.slotKey);
    if (!byId || byId.enabled === false) return undefined;
    return toModelKey(byId.identity.provider, byId.identity.model)
      === toModelKey(identity.provider, identity.model)
      ? byId
      : undefined;
  }

  const candidateKey = toModelKey(identity.provider, identity.model);
  const matches = registry.models.filter(
    entry => entry.enabled !== false
      && (!purpose || entry.purposes.some(tag => tag.purpose === purpose))
      && toModelKey(entry.identity.provider, entry.identity.model) === candidateKey,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function resolveUsdCostRates(
  entry: ModelRegistryEntry | undefined,
): { inputPer1MUsd: number; outputPer1MUsd: number } | null {
  if (!entry) return null;
  const currency = typeof entry.cost?.currency === 'string'
    ? entry.cost.currency.trim().toUpperCase()
    : 'USD';
  if (currency !== 'USD') return null;

  const inputRate = toNonNegativeRate(entry.cost?.inputPer1MUsd);
  const outputRate = toNonNegativeRate(entry.cost?.outputPer1MUsd);
  if (inputRate === undefined && outputRate === undefined) return null;
  return {
    inputPer1MUsd: inputRate ?? outputRate ?? 0,
    outputPer1MUsd: outputRate ?? inputRate ?? 0,
  };
}

export function resolveModelUsageCostRates(
  config: SubstrateConfig,
  candidate: RoutingCandidate,
  purpose?: RoutingPurpose,
): ModelUsageCostRates | undefined {
  return resolveCostRatesForEntry(resolveRegistryEntryForIdentity(config, candidate, purpose));
}

export function resolveModelUsageCostRatesForIdentity(
  config: SubstrateConfig,
  identity: ModelUsagePricingIdentity,
): ModelUsageCostRates | undefined {
  return resolveCostRatesForEntry(resolveRegistryEntryForIdentity(config, identity));
}

function resolveCostRatesForEntry(
  entry: ModelRegistryEntry | undefined,
): ModelUsageCostRates | undefined {
  if (!entry?.cost) return undefined;
  const currency = typeof entry.cost.currency === 'string'
    ? entry.cost.currency.trim().toUpperCase()
    : 'USD';
  if (currency !== 'USD') return undefined;
  const rate = toNonNegativeRate;
  const rates: ModelUsageCostRates = {
    ...(rate(entry.cost.inputPer1MUsd) !== undefined
      ? { inputPer1MUsd: rate(entry.cost.inputPer1MUsd) }
      : {}),
    ...(rate(entry.cost.outputPer1MUsd) !== undefined
      ? { outputPer1MUsd: rate(entry.cost.outputPer1MUsd) }
      : {}),
    ...(rate(entry.cost.cacheReadPer1MUsd) !== undefined
      ? { cacheReadPer1MUsd: rate(entry.cost.cacheReadPer1MUsd) }
      : {}),
    ...(rate(entry.cost.cacheWritePer1MUsd) !== undefined
      ? { cacheWritePer1MUsd: rate(entry.cost.cacheWritePer1MUsd) }
      : {}),
    currency,
  };
  return Object.keys(rates).length > 1 ? rates : undefined;
}

function resolveHistoricalBudgetPricing(
  config: SubstrateConfig,
): ModelUsageBudgetPricingRate[] {
  return (config.modelRegistry?.models ?? []).flatMap((entry) => {
    if (entry.enabled === false) return [];
    const rates = resolveCostRatesForEntry(entry);
    if (
      rates?.inputPer1MUsd === undefined
      || rates.outputPer1MUsd === undefined
      || rates.cacheReadPer1MUsd === undefined
      || rates.cacheWritePer1MUsd === undefined
    ) {
      return [];
    }
    const provider = entry.identity.provider.trim().toLowerCase();
    return [{
      slotKey: entry.id,
      provider,
      model: normalizeModelIdForProvider(provider, entry.identity.model),
      inputPer1MUsd: rates.inputPer1MUsd,
      outputPer1MUsd: rates.outputPer1MUsd,
      cacheReadPer1MUsd: rates.cacheReadPer1MUsd,
      cacheWritePer1MUsd: rates.cacheWritePer1MUsd,
    }];
  });
}

function estimateCostUsd(
  inputTokens: number,
  outputTokens: number,
  rates: { inputPer1MUsd: number; outputPer1MUsd: number } | null,
): number {
  if (!rates) return 0;
  const input = Math.max(0, Math.floor(inputTokens));
  const output = Math.max(0, Math.floor(outputTokens));
  return ((input / 1_000_000) * rates.inputPer1MUsd)
    + ((output / 1_000_000) * rates.outputPer1MUsd);
}

function emptySpendSnapshot(nowMs: number): ModelUsageBudgetSpendSnapshot {
  const timestamp = new Date(nowMs);
  return {
    dayKey: timestamp.toISOString().slice(0, 10),
    monthKey: timestamp.toISOString().slice(0, 7),
    dailyEstimatedCostUsd: 0,
    monthlyEstimatedCostUsd: 0,
    dailyUnknownCostAttempts: 0,
    monthlyUnknownCostAttempts: 0,
  };
}

function toWindowSnapshot(
  spend: ModelUsageBudgetSpendSnapshot,
  dailyLimitUsd: number,
  monthlyLimitUsd: number,
): ModelBudgetWindowSnapshot {
  return {
    dayKey: spend.dayKey,
    monthKey: spend.monthKey,
    dailySpentUsd: spend.dailyEstimatedCostUsd,
    dailyLimitUsd,
    monthlySpentUsd: spend.monthlyEstimatedCostUsd,
    monthlyLimitUsd,
    dailyUnknownCostAttempts: spend.dailyUnknownCostAttempts,
    monthlyUnknownCostAttempts: spend.monthlyUnknownCostAttempts,
  };
}

function buildBlockedEvent(
  reason: ModelBudgetBlockReason,
  nowMs: number,
  params: BudgetPreflightParams,
  estimatedRequestCostUsd: number,
  snapshot: ModelBudgetWindowSnapshot,
): ModelBudgetBlockedEvent {
  const { candidate, correlation } = params;
  return {
    timestampMs: nowMs,
    reason,
    purpose: sanitizePurpose(params.purpose),
    provider: candidate.provider,
    model: candidate.model,
    ...(candidate.slotKey ? { slotKey: candidate.slotKey } : {}),
    service: sanitizeService(params.service),
    process: sanitizeProcess(params.process),
    estimatedRequestCostUsd,
    budget: snapshot,
    ...(correlation?.turnId ? { turnId: correlation.turnId } : {}),
    ...(correlation?.requestId ? { requestId: correlation.requestId } : {}),
    ...(correlation?.channelId ? { channelId: correlation.channelId } : {}),
    ...(correlation?.companionId ? { companionId: correlation.companionId } : {}),
    ...(correlation?.callType ? { callType: correlation.callType } : {}),
    ...(correlation?.originType ? { originType: correlation.originType } : {}),
    ...(correlation?.originStage ? { originStage: correlation.originStage } : {}),
  };
}

function buildThresholdEvent(
  budgetEvent: ModelBudgetBlockedEvent,
  enforcementEnabled: boolean,
): ModelBudgetThresholdExceededEvent {
  if (
    budgetEvent.reason !== 'daily_budget_exceeded'
    && budgetEvent.reason !== 'monthly_budget_exceeded'
  ) {
    throw new Error('Model budget threshold event requires a threshold reason');
  }
  return {
    ...budgetEvent,
    reason: budgetEvent.reason,
    enforcementEnabled,
  };
}

export function normalizeModelIdForProvider(provider: string, model: string): string {
  const normalizedProvider = provider.trim().toLowerCase();
  const trimmedModel = model.trim();
  if (normalizedProvider === 'openrouter' && trimmedModel.startsWith('openrouter/')) {
    return trimmedModel.slice('openrouter/'.length);
  }
  return trimmedModel;
}

export function findRegistryEntryByProviderModel(
  config: SubstrateConfig,
  provider: string,
  model: string,
): ModelRegistryEntry | undefined {
  const registry = config.modelRegistry;
  if (!registry) return undefined;
  const targetKey = toModelKey(provider, model);
  const matches = registry.models.filter(
    entry => toModelKey(entry.identity.provider, entry.identity.model) === targetKey,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function findRegistryEntryByModelId(
  config: SubstrateConfig,
  model: string,
): ModelRegistryEntry | undefined {
  const registry = config.modelRegistry;
  if (!registry) return undefined;
  const targetModel = normalizeModelIdLoose(model);
  const matches = registry.models.filter(
    entry => normalizeModelIdLoose(entry.identity.model) === targetModel,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export class ModelBudgetController {
  private readonly reservations = new InFlightReservationLedger();

  constructor(
    private readonly config: SubstrateConfig,
    private readonly usageQuery?: ModelUsageBudgetQueryPort,
  ) {}

  /** True when the owner-file budget policy refuses over-budget dispatch. */
  isEnforced(): boolean {
    return this.config.modelRegistry?.budgetPolicy?.enabled === true;
  }

  requiresPreflightEstimate(): boolean {
    return this.config.modelRegistry?.budgetPolicy !== undefined;
  }

  /**
   * Check a call against the budget without holding anything. It still counts
   * what admitted calls hold, so its answer matches what `admit` would decide.
   */
  async evaluatePreflight(params: BudgetPreflightParams): Promise<BudgetPreflightResult> {
    const read = this.reservations.beginSpendRead(params.correlation?.companionId);
    try {
      return (await this.evaluate(params, read, false)).result;
    } finally {
      read.close();
    }
  }

  /**
   * Admit a call and hold its worst-case estimate until the returned
   * reservation is released (psfn-framework-z18rx), so calls admitted while
   * this one is waiting or in flight cannot spend the same headroom.
   */
  async admit(params: BudgetPreflightParams): Promise<BudgetAdmission> {
    const read = this.reservations.beginSpendRead(params.correlation?.companionId);
    try {
      const { result, reservation } = await this.evaluate(params, read, true);
      return { ...result, reservation };
    } finally {
      read.close();
    }
  }

  private async evaluate(
    params: BudgetPreflightParams,
    read: ModelBudgetSpendRead,
    reserveOnAdmit: boolean,
  ): Promise<{ result: BudgetPreflightResult; reservation: ModelBudgetReservation | null }> {
    const unreserved = (result: BudgetPreflightResult) => ({ result, reservation: null });
    const nowMs = params.nowMs ?? Date.now();
    const policy = this.config.modelRegistry?.budgetPolicy;
    if (!policy) {
      return unreserved({ allowed: true, estimatedRequestCostUsd: 0, snapshot: null });
    }

    if (policy.accountingStartMs !== undefined && policy.accountingStartMs > nowMs) {
      const snapshot = toWindowSnapshot(
        emptySpendSnapshot(nowMs),
        policy.dailyUsdLimit,
        policy.monthlyUsdLimit,
      );
      const accountingError = new Error(
        'Model budget accountingStartMs cannot be later than the preflight timestamp',
      );
      return unreserved({
        allowed: !policy.enabled,
        estimatedRequestCostUsd: 0,
        snapshot,
        ...(policy.enabled
          ? { blockedEvent: buildBlockedEvent('accounting_unavailable', nowMs, params, 0, snapshot) }
          : {}),
        accountingError,
      });
    }

    if (!this.usageQuery) {
      const snapshot = toWindowSnapshot(
        emptySpendSnapshot(nowMs),
        policy.dailyUsdLimit,
        policy.monthlyUsdLimit,
      );
      return unreserved({
        allowed: !policy.enabled,
        estimatedRequestCostUsd: 0,
        snapshot,
        ...(policy.enabled
          ? { blockedEvent: buildBlockedEvent('accounting_unavailable', nowMs, params, 0, snapshot) }
          : {}),
      });
    }

    let spend: ModelUsageBudgetSpendSnapshot;
    try {
      const companionId = params.correlation?.companionId?.trim();
      const historicalPricing = resolveHistoricalBudgetPricing(this.config);
      const scope = companionId || policy.accountingStartMs !== undefined
        ? {
            ...(companionId ? { companionId } : {}),
            ...(policy.accountingStartMs !== undefined
              ? { accountingStartMs: policy.accountingStartMs }
              : {}),
          }
        : undefined;
      spend = await this.usageQuery.getModelBudgetSpend(nowMs, scope, historicalPricing);
    } catch (error) {
      const accountingError = error instanceof Error ? error : new Error(String(error));
      const snapshot = toWindowSnapshot(
        emptySpendSnapshot(nowMs),
        policy.dailyUsdLimit,
        policy.monthlyUsdLimit,
      );
      return unreserved({
        allowed: !policy.enabled,
        estimatedRequestCostUsd: 0,
        snapshot,
        ...(policy.enabled
          ? { blockedEvent: buildBlockedEvent('accounting_unavailable', nowMs, params, 0, snapshot) }
          : {}),
        accountingError,
      });
    }

    const snapshot = toWindowSnapshot(spend, policy.dailyUsdLimit, policy.monthlyUsdLimit);
    if (spend.dailyUnknownCostAttempts > 0 || spend.monthlyUnknownCostAttempts > 0) {
      return unreserved({
        allowed: !policy.enabled,
        estimatedRequestCostUsd: 0,
        snapshot,
        ...(policy.enabled
          ? { blockedEvent: buildBlockedEvent('unknown_historical_cost', nowMs, params, 0, snapshot) }
          : {}),
      });
    }

    let estimatedRequestCostUsd: number;
    if (params.fixedEstimatedCostUsd !== undefined) {
      if (!Number.isFinite(params.fixedEstimatedCostUsd) || params.fixedEstimatedCostUsd < 0) {
        throw new Error('fixedEstimatedCostUsd must be a finite number >= 0');
      }
      estimatedRequestCostUsd = params.fixedEstimatedCostUsd;
    } else {
      const entry = resolveRegistryEntryForIdentity(this.config, params.candidate, params.purpose);
      const rates = resolveUsdCostRates(entry);
      if (!rates) {
        return unreserved({
          allowed: !policy.enabled,
          estimatedRequestCostUsd: 0,
          snapshot,
          ...(policy.enabled
            ? { blockedEvent: buildBlockedEvent('missing_cost_metadata', nowMs, params, 0, snapshot) }
            : {}),
        });
      }
      estimatedRequestCostUsd = estimateCostUsd(
        params.estimatedInputTokens,
        params.estimatedOutputTokens ?? params.candidate.maxTokens,
        rates,
      );
    }
    // Admitted calls not yet booked hold their worst case (z18rx). A call the
    // holds alone push over the limit is refused, but the threshold event (and
    // the once-per-window operator alert it feeds) still means booked spend
    // plus this call crosses the limit, not headroom held by in-flight calls.
    const reservedUsd = read.reservedUsd();
    const windows = [
      {
        reason: 'daily_budget_exceeded' as const,
        spentUsd: snapshot.dailySpentUsd,
        limitUsd: snapshot.dailyLimitUsd,
      },
      {
        reason: 'monthly_budget_exceeded' as const,
        spentUsd: snapshot.monthlySpentUsd,
        limitUsd: snapshot.monthlyLimitUsd,
      },
    ];
    for (const window of windows) {
      if (window.spentUsd + reservedUsd + estimatedRequestCostUsd <= window.limitUsd) continue;
      const budgetEvent = buildBlockedEvent(
        window.reason, nowMs, params, estimatedRequestCostUsd, snapshot,
      );
      const bookedOverLimit = window.spentUsd + estimatedRequestCostUsd > window.limitUsd;
      return this.settleAdmission(read, reserveOnAdmit, {
        allowed: !policy.enabled,
        estimatedRequestCostUsd,
        snapshot,
        ...(bookedOverLimit ? { thresholdEvent: buildThresholdEvent(budgetEvent, policy.enabled) } : {}),
        ...(policy.enabled ? { blockedEvent: budgetEvent } : {}),
      });
    }
    return this.settleAdmission(read, reserveOnAdmit, { allowed: true, estimatedRequestCostUsd, snapshot });
  }

  /**
   * Hold an admitted call's estimate in the same synchronous step that counted
   * the existing holds, so no concurrent admission can interleave between them.
   * A tracking-mode call admitted over the limit still holds, keeping later
   * threshold events honest.
   */
  private settleAdmission(
    read: ModelBudgetSpendRead,
    reserveOnAdmit: boolean,
    result: BudgetPreflightResult,
  ): { result: BudgetPreflightResult; reservation: ModelBudgetReservation | null } {
    const reservation = reserveOnAdmit && result.allowed && result.estimatedRequestCostUsd > 0
      ? read.reserve(result.estimatedRequestCostUsd)
      : null;
    return { result, reservation };
  }
}
