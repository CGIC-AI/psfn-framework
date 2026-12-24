import type {
  LLMModelHint,
  ModelPurposeSelection,
  ModelRegistryEntry,
  ModelThinkingEffort,
} from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toFlooredPositiveInteger } from '../../shared/utils/numeric.js';
import { toFiniteNumber } from './client-response-helpers.js';
import { resolveCompletionTokenBudget } from './completion-budget.js';
import { resolveDeclaredReasoningCapability } from './declared-reasoning.js';
import {
  findRegistryEntryByModelId,
  normalizeModelIdForProvider,
} from './model-budget.js';
import {
  applyGlobalPromptCachePolicy,
  evaluateImportPolicy,
  type ImportPolicyAuditRecord,
  resolveCandidateRequestTemperature,
  resolveCandidateTuning,
  resolveGlobalPromptCachePolicy,
  resolveRoutingCandidateForRegistryEntry,
  resolveRoutingCandidates,
  type RoutingCandidate,
  type RoutingPurpose,
  VisionPurposeResolvedNonVisionModelError,
  withOpenRouterPreferences,
} from './routing.js';

const log = createComponentLogger('LLMClient');

export type LLMCompletionModelHint = LLMModelHint;

export interface ModelHintNormalizationOptions {
  emptyResult?: 'null' | 'undefined';
  preserveFalsePin?: boolean;
}

export const OPTIONAL_MODEL_HINT_NORMALIZATION = {
  emptyResult: 'undefined',
  preserveFalsePin: true,
} as const satisfies ModelHintNormalizationOptions;

export class LegacyModelHintError extends Error {
  readonly code = 'legacy_model_hint_unsupported';
  readonly modelHint: string;

  constructor(modelHint: string) {
    super(
      `Legacy slot-key model hints are unsupported: "${modelHint}". ` +
      'Use provider-qualified model id (provider:model) or provide model + provider explicitly.',
    );
    this.name = 'LegacyModelHintError';
    this.modelHint = modelHint;
  }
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

/**
 * 23pp: a per-companion model selection referenced a slot key that is not an
 * enabled models.json registry entry. Fail closed — the call is rejected with
 * the valid slot ids rather than silently substituting another model.
 */
export class UnknownModelSelectionSlotError extends Error {
  readonly code = 'unknown_model_selection_slot';
  readonly slotKey: string;

  constructor(slotKey: string, validSlotKeys: readonly string[]) {
    super(
      `Model selection slot "${slotKey}" is not an enabled models.json registry entry. `
      + `Valid slot keys: ${validSlotKeys.length > 0 ? validSlotKeys.join(', ') : '(none — models.json registry is empty)'}. `
      + 'Fix the modelPurposeSelection setting (settings.json or the companion settings.overlay.json) '
      + 'or add the model to the models.json registry.',
    );
    this.name = 'UnknownModelSelectionSlotError';
    this.slotKey = slotKey;
  }
}

/**
 * Resolve which selected slot key applies to a routing purpose. The `context`
 * routing lane has no direct selection key: it follows its purpose chain
 * (longContext, then background) so a companion's background/long-context
 * selection leads context work without leaking the chat selection into it.
 */
export function resolveModelSelectionSlotForPurpose(
  selection: ModelPurposeSelection | undefined,
  purpose: RoutingPurpose,
): string | undefined {
  if (!selection) return undefined;
  if (purpose === 'context') {
    return selection.longContext ?? selection.background;
  }
  if (purpose === 'decision') {
    return selection.background;
  }
  return selection[purpose];
}

/**
 * Resolve a selection slot key to its enabled models.json registry entry.
 * Fail closed: unknown or disabled slot keys throw
 * {@link UnknownModelSelectionSlotError} with the valid ids.
 */
export function resolveEnabledRegistryEntryBySlotKey(
  config: SubstrateConfig,
  slotKey: string,
): ModelRegistryEntry {
  const registryModels = config.modelRegistry?.models ?? [];
  const entry = registryModels.find(
    (candidate) => candidate.enabled !== false && candidate.id === slotKey,
  );
  if (!entry) {
    throw new UnknownModelSelectionSlotError(
      slotKey,
      registryModels.filter((candidate) => candidate.enabled !== false).map((candidate) => candidate.id),
    );
  }
  return entry;
}

export function normalizeModelHint(
  modelHint: LLMCompletionModelHint | undefined,
): LLMCompletionModelHint | null;
export function normalizeModelHint(
  modelHint: LLMCompletionModelHint | undefined,
  options: ModelHintNormalizationOptions & { emptyResult: 'undefined' },
): LLMCompletionModelHint | undefined;
export function normalizeModelHint(
  modelHint: LLMCompletionModelHint | undefined,
  options: ModelHintNormalizationOptions = {},
): LLMCompletionModelHint | null | undefined {
  const emptyResult = options.emptyResult === 'undefined' ? undefined : null;
  if (!modelHint) return emptyResult;
  const rawModel = modelHint.model?.trim();
  const provider = modelHint.provider?.trim().toLowerCase();
  const slotKey = modelHint.slotKey?.trim();
  const maxTokens = toFlooredPositiveInteger(modelHint.maxTokens);
  const contextWindow = toFlooredPositiveInteger(modelHint.contextWindow);
  const thinkingEnabled = typeof modelHint.thinkingEnabled === 'boolean'
    ? modelHint.thinkingEnabled
    : undefined;
  const thinkingEffort = toThinkingEffort(modelHint.thinkingEffort);
  const temperature = toFiniteNumber(modelHint.temperature);
  const topP = toUnitInterval(modelHint.topP);
  const topK = toFlooredPositiveInteger(modelHint.topK);
  const frequencyPenalty = toFiniteNumber(modelHint.frequencyPenalty);
  const repetitionPenalty = toFiniteNumber(modelHint.repetitionPenalty);
  const pin = modelHint.pin === true || (options.preserveFalsePin && modelHint.pin === false)
    ? modelHint.pin
    : undefined;
  const normalized: LLMCompletionModelHint = {
    ...(rawModel ? { model: rawModel } : {}),
    ...(provider ? { provider } : {}),
    ...(slotKey ? { slotKey } : {}),
    ...(modelHint.zdrOnly === true ? { zdrOnly: true } : {}),
    ...(pin !== undefined ? { pin } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
    ...(thinkingEffort !== undefined ? { thinkingEffort } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(topK !== undefined ? { topK } : {}),
    ...(frequencyPenalty !== undefined ? { frequencyPenalty } : {}),
    ...(repetitionPenalty !== undefined ? { repetitionPenalty } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : emptyResult;
}

export function mergeModelHints(
  contextHint: LLMCompletionModelHint | undefined,
  optionHint: LLMCompletionModelHint | undefined,
): LLMCompletionModelHint | undefined {
  const normalizedContext = normalizeModelHint(contextHint);
  const normalizedOption = normalizeModelHint(optionHint);
  if (!normalizedContext && !normalizedOption) return undefined;
  return {
    ...(normalizedContext ?? {}),
    ...(normalizedOption ?? {}),
  };
}

function parseProviderQualifiedHint(value: string): { provider: string; model: string } | null {
  const separatorIndex = value.indexOf(':');
  if (separatorIndex <= 0) return null;
  const provider = value.slice(0, separatorIndex).trim().toLowerCase();
  const model = value.slice(separatorIndex + 1).trim();
  if (!provider || !model || provider.includes('/')) return null;
  return { provider, model };
}

/**
 * The hint that asks a gateway for exactly this candidate. Its provider order stays behind: the gateway
 * reads that preference from its own card.
 */
export function buildCandidateModelHint(candidate: RoutingCandidate): LLMCompletionModelHint {
  const temperature = resolveCandidateRequestTemperature(candidate);
  return {
    model: candidate.model,
    provider: candidate.provider,
    pin: true,
    ...(candidate.openRouterZdrOnly ? { zdrOnly: true } : {}),
    maxTokens: candidate.maxTokens,
    ...(candidate.contextWindow !== undefined ? { contextWindow: candidate.contextWindow } : {}),
    ...(candidate.thinkingEnabled !== undefined ? { thinkingEnabled: candidate.thinkingEnabled } : {}),
    ...(candidate.thinkingEffort ? { thinkingEffort: candidate.thinkingEffort } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(candidate.topP !== undefined ? { topP: candidate.topP } : {}),
    ...(candidate.topK !== undefined ? { topK: candidate.topK } : {}),
    ...(candidate.frequencyPenalty !== undefined ? { frequencyPenalty: candidate.frequencyPenalty } : {}),
    ...(candidate.repetitionPenalty !== undefined ? { repetitionPenalty: candidate.repetitionPenalty } : {}),
  };
}

function candidateKey(candidate: RoutingCandidate): string {
  return [
    candidate.provider,
    candidate.model,
    String(candidate.maxTokens),
    String(candidate.contextWindow ?? ''),
    String(candidate.supportsVision ?? ''),
    String(candidate.supportsReasoning ?? ''),
    String(candidate.thinkingEnabled ?? ''),
    candidate.thinkingEffort ?? '',
    candidate.thinkingOffByDefault ? 'thinking_off' : '',
    String(candidate.temperature ?? ''),
    String(candidate.topP ?? ''),
    String(candidate.topK ?? ''),
    String(candidate.frequencyPenalty ?? ''),
    String(candidate.repetitionPenalty ?? ''),
    candidate.promptCacheStrategy ?? '',
    candidate.promptCacheRetention ?? '',
    candidate.promptCacheScope ?? '',
    candidate.promptCacheEnabled ? 'cache_enabled' : '',
    candidate.requestBaseUrl ?? '',
    candidate.requestApiKeyEnv ?? '',
    candidate.openRouterZdrOnly ? 'zdr' : '',
    candidate.openRouterProviderOrder?.join(',') ?? '',
    candidate.importRouteMode ?? '',
  ].join('::');
}

function dedupeCandidates(candidates: RoutingCandidate[]): RoutingCandidate[] {
  const deduped: RoutingCandidate[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidate);
  }
  return deduped;
}

function resolveModelHintCandidate(
  config: SubstrateConfig,
  modelHint: LLMCompletionModelHint,
  fallbackCandidates: RoutingCandidate[],
  exactSelection?: {
    entry: ModelRegistryEntry;
    candidate: RoutingCandidate;
  },
): RoutingCandidate | null {
  const baseCandidate = exactSelection?.candidate ?? fallbackCandidates.at(0);
  if (baseCandidate === undefined) return null;
  const hintedModel = modelHint.model?.trim();
  const qualified = hintedModel ? parseProviderQualifiedHint(hintedModel) : null;

  let provider = modelHint.provider ?? qualified?.provider ?? baseCandidate.provider;
  let model = qualified?.model ?? hintedModel ?? baseCandidate.model;
  const hintedEntries = exactSelection
    ? [exactSelection.entry]
    : findHintedEntries(config, provider, model, fallbackCandidates);
  // Usage and budget attribution need the ONE registry entry serving this
  // identity for this purpose; tuning may fall back to a looser match.
  const attributionEntry = hintedEntries.length === 1 ? hintedEntries[0] : undefined;
  const registryEntry = attributionEntry
    ?? findRegistryModelEntry(config, provider, model);
  // The hinted model's own catalog output cap beats the base candidate's:
  // inheriting a roster default above the target model's maximum is a guaranteed
  // 400 from the provider.
  const registryTuningMaxTokens = toFlooredPositiveInteger(
    registryEntry?.tuning?.maxOutputTokens,
  );
  const registryCapabilityMaxTokens = toFlooredPositiveInteger(
    registryEntry?.capabilities?.maxOutputTokens,
  );
  const registryContextWindow = toFlooredPositiveInteger(registryEntry?.tuning?.contextWindow)
    ?? toFlooredPositiveInteger(registryEntry?.capabilities?.contextWindow);
  const maxTokens = resolveCompletionTokenBudget({
    requestedMaxTokens: modelHint.maxTokens,
    configuredMaxOutputTokens: registryTuningMaxTokens,
    capabilityMaxOutputTokens: registryCapabilityMaxTokens,
    fallbackMaxTokens: baseCandidate.maxTokens,
  }) ?? config.primaryMaxTokens;
  const contextWindow = modelHint.contextWindow ?? registryContextWindow ?? baseCandidate.contextWindow;
  // Per-model tuning must come from the matched registry entry, not the lane's
  // primary base candidate: a provider+model hint otherwise inherits an
  // unrelated model's thinking/sampling knobs (conformance gap surfaced by the
  // same-runtime traffic-class harness). modelHint still wins; baseCandidate is
  // the final fallback for unregistered explicit overrides.
  const registryTuning = registryEntry ? resolveCandidateTuning(registryEntry) : {};
  const hasExplicitIdentityHint = hintedModel !== undefined || modelHint.provider !== undefined;
  // A card without a thinking level has none: the base lane's is about a different model.
  const baseThinking = registryEntry && hasExplicitIdentityHint ? undefined : baseCandidate;
  const thinkingEnabled = modelHint.thinkingEnabled ?? registryTuning.thinkingEnabled ?? baseThinking?.thinkingEnabled;
  const thinkingEffort = modelHint.thinkingEffort ?? registryTuning.thinkingEffort ?? baseThinking?.thinkingEffort;
  const thinkingOffByDefault = registryTuning.thinkingOffByDefault ?? baseThinking?.thinkingOffByDefault;
  const temperature = modelHint.temperature ?? registryTuning.temperature ?? baseCandidate.temperature;
  const topP = modelHint.topP ?? registryTuning.topP ?? baseCandidate.topP;
  const topK = modelHint.topK ?? registryTuning.topK ?? baseCandidate.topK;
  const frequencyPenalty = modelHint.frequencyPenalty ?? registryTuning.frequencyPenalty ?? baseCandidate.frequencyPenalty;
  const repetitionPenalty = modelHint.repetitionPenalty ?? registryTuning.repetitionPenalty ?? baseCandidate.repetitionPenalty;
  const supportsVision = typeof registryEntry?.capabilities?.supportsVision === 'boolean'
    ? registryEntry.capabilities.supportsVision
    : hasExplicitIdentityHint
      ? undefined
      : baseCandidate.supportsVision;
  // The matched card's declared reasoning, map included (psfn-framework-rb7v1);
  // the lane's base candidate only when the hint names no other identity.
  const baseReasoning = hasExplicitIdentityHint ? undefined : baseCandidate;
  const declaredReasoning = registryEntry
    ? resolveDeclaredReasoningCapability(registryEntry.capabilities)
    : baseReasoning;
  const supportsReasoning = declaredReasoning?.supportsReasoning ?? baseReasoning?.supportsReasoning;
  const thinkingLevelMap = declaredReasoning?.thinkingLevelMap;
  // psfn-framework-glst7: the sampling constraint belongs to the hinted model's
  // own card. The base lane's flag describes a different model unless the hint
  // names no other identity.
  const rejectsTemperature = typeof registryEntry?.capabilities?.rejectsTemperature === 'boolean'
    ? registryEntry.capabilities.rejectsTemperature
    : hasExplicitIdentityHint
      ? undefined
      : baseCandidate.rejectsTemperature;
  // Each slot states its own zero-retention demand (psfn-framework-s9z49). Where several slots could be
  // meant the strictest holds, and a model that is no slot takes the lane's.
  const zdrOnly = [registryEntry, ...hintedEntries].some(entry => entry?.routing?.zdrOnly === true)
    || (hintedEntries.length === 0 && baseCandidate.openRouterZdrOnly === true);
  const providerOrder = registryEntry?.routing?.providerOrder;

  if (!provider || !model) return null;
  provider = provider.trim().toLowerCase();
  model = model.trim();
  if (!provider || !model) return null;

  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return null;

  const slotKey = resolveHintedSlotKey(baseCandidate, attributionEntry, provider, model);
  const hinted: RoutingCandidate = {
    ...(slotKey ? { slotKey } : {}),
    provider,
    model,
    maxTokens: Math.floor(maxTokens),
    // The hinted candidate must inherit the matched registry entry's wire API
    // kind: an explicit provider+model override otherwise silently dispatches
    // an openai-responses model through the openai-completions default
    // (conformance gap surfaced by the same-runtime traffic-class harness).
    ...(registryEntry?.apiKind
      ? { apiKind: registryEntry.apiKind }
      : (baseCandidate.apiKind ? { apiKind: baseCandidate.apiKind } : {})),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(supportsVision !== undefined ? { supportsVision } : {}),
    ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
    ...(rejectsTemperature !== undefined ? { rejectsTemperature } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
    ...(thinkingEffort !== undefined ? { thinkingEffort } : {}),
    ...(thinkingOffByDefault ? { thinkingOffByDefault } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(topK !== undefined ? { topK } : {}),
    ...(frequencyPenalty !== undefined ? { frequencyPenalty } : {}),
    ...(repetitionPenalty !== undefined ? { repetitionPenalty } : {}),
    ...(zdrOnly ? { openRouterZdrOnly: true } : {}),
    ...(providerOrder ? { openRouterProviderOrder: [...providerOrder] } : {}),
  };

  if (baseCandidate.provider === provider) {
    if (baseCandidate.requestBaseUrl) hinted.requestBaseUrl = baseCandidate.requestBaseUrl;
    if (baseCandidate.requestApiKeyEnv) hinted.requestApiKeyEnv = baseCandidate.requestApiKeyEnv;
    if (baseCandidate.promptCacheStrategy) hinted.promptCacheStrategy = baseCandidate.promptCacheStrategy;
    if (baseCandidate.promptCacheRetention) hinted.promptCacheRetention = baseCandidate.promptCacheRetention;
    if (baseCandidate.promptCacheScope) hinted.promptCacheScope = baseCandidate.promptCacheScope;
    if (baseCandidate.importRouteMode) hinted.importRouteMode = baseCandidate.importRouteMode;
  }

  // The registry-wide promptCaching policy is model-agnostic: hinted
  // candidates engage it exactly like roster-resolved candidates.
  return applyGlobalPromptCachePolicy(
    withOpenRouterPreferences(hinted, config),
    resolveGlobalPromptCachePolicy(config),
  );
}

function sameModelIdentity(
  leftProvider: string,
  leftModel: string,
  rightProvider: string,
  rightModel: string,
): boolean {
  const left = leftProvider.trim().toLowerCase();
  const right = rightProvider.trim().toLowerCase();
  return left === right
    && normalizeModelIdForProvider(left, leftModel) === normalizeModelIdForProvider(right, rightModel);
}

/**
 * The slot key identifies the registry entry that actually serves the
 * candidate; budget pricing and usage attribution resolve by it. A hint that
 * retargets provider/model must carry the matched entry's id, never the base
 * lane's slot. An unregistered override carries no slot key.
 */
function resolveHintedSlotKey(
  baseCandidate: RoutingCandidate,
  registryEntry: ModelRegistryEntry | undefined,
  provider: string,
  model: string,
): string | undefined {
  if (
    registryEntry
    && sameModelIdentity(registryEntry.identity.provider, registryEntry.identity.model, provider, model)
  ) {
    return registryEntry.id;
  }
  if (
    baseCandidate.slotKey
    && sameModelIdentity(baseCandidate.provider, baseCandidate.model, provider, model)
  ) {
    return baseCandidate.slotKey;
  }
  return undefined;
}

/**
 * The enabled registry entries a hinted provider/model may mean. Several may
 * share one identity (e.g. the same model as a background slot and as a chat
 * fallback, priced differently), so those on the purpose's own routing chain
 * decide first. Only a single entry can be attributed: with more, budget
 * pricing fails closed.
 */
function findHintedEntries(
  config: SubstrateConfig,
  provider: string,
  model: string,
  purposeCandidates: readonly RoutingCandidate[],
): ModelRegistryEntry[] {
  const matches = (config.modelRegistry?.models ?? []).filter(entry => (
    entry.enabled !== false
    && sameModelIdentity(entry.identity.provider, entry.identity.model, provider, model)
  ));
  const chainSlotKeys = new Set(purposeCandidates
    .filter(candidate => candidate.slotKey
      && sameModelIdentity(candidate.provider, candidate.model, provider, model))
    .map(candidate => candidate.slotKey));
  const inChain = matches.filter(entry => chainSlotKeys.has(entry.id));
  return inChain.length > 0 ? inChain : matches;
}

function findRegistryModelEntry(
  config: SubstrateConfig,
  provider: string,
  model: string,
): ModelRegistryEntry | undefined {
  const registryModels = config.modelRegistry?.models ?? [];
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedModel = normalizeModelIdForProvider(normalizedProvider, model);

  const directMatch = registryModels.find((entry) => (
    entry.identity.provider.trim().toLowerCase() === normalizedProvider
    && normalizeModelIdForProvider(entry.identity.provider, entry.identity.model) === normalizedModel
  ));
  if (directMatch) {
    return directMatch;
  }

  return findRegistryEntryByModelId(config, normalizedModel);
}

function modelHintTargetsRegistryEntry(
  modelHint: LLMCompletionModelHint,
  entry: ModelRegistryEntry,
): boolean {
  const hintedModel = modelHint.model?.trim();
  if (!hintedModel) return false;
  const qualified = parseProviderQualifiedHint(hintedModel);
  const provider = (modelHint.provider ?? qualified?.provider)?.trim().toLowerCase();
  const model = qualified?.model ?? hintedModel;
  const entryProvider = entry.identity.provider.trim().toLowerCase();
  return provider === entryProvider
    && normalizeModelIdForProvider(provider, model)
      === normalizeModelIdForProvider(entryProvider, entry.identity.model);
}

function ensureNonLegacyModelHint(
  config: SubstrateConfig,
  modelHint: LLMCompletionModelHint,
  fallbackCandidates: RoutingCandidate[],
): void {
  const hintedModel = modelHint.model?.trim();
  if (!hintedModel) return;
  if (modelHint.provider) return;
  if (parseProviderQualifiedHint(hintedModel)) return;

  const slotKeys = new Set<string>();
  for (const candidate of fallbackCandidates) {
    if (candidate.slotKey) slotKeys.add(candidate.slotKey);
  }
  for (const entry of config.modelRegistry?.models ?? []) {
    slotKeys.add(entry.id);
  }
  if (slotKeys.has(hintedModel)) {
    throw new LegacyModelHintError(hintedModel);
  }
}

/**
 * The candidates of one call, in the order they are tried. Each slot states its
 * own zero-retention demand, except where the call as a whole makes one: then
 * every candidate carries it, a hinted model and the fallbacks alike.
 */
export function resolveCandidates(
  config: SubstrateConfig,
  purpose: RoutingPurpose,
  modelHint: LLMCompletionModelHint | undefined,
): RoutingCandidate[] {
  const candidates = resolveSlotCandidates(config, purpose, modelHint);
  const wholeCallZdr = modelHint?.zdrOnly === true
    || (purpose === 'import_processing' && config.importProcessingRouteMode === 'openrouter_zdr');
  return wholeCallZdr
    ? dedupeCandidates(candidates.map(candidate => ({ ...candidate, openRouterZdrOnly: true })))
    : candidates;
}

/**
 * Refuses a candidate the strict import policy does not allow. The gateway knows a turn only as chat, so
 * the turn loop asks here as well as LLMClient (psfn-framework-s9z49).
 */
export function enforceImportRoutingPolicy(
  config: SubstrateConfig,
  purpose: RoutingPurpose,
  candidate: RoutingCandidate,
): void {
  const evaluation = evaluateImportPolicy(config, purpose, candidate);
  if (evaluation.allowed) return;

  const reason = evaluation.reason ?? 'policy_rejected';
  log.warn('Sensitive import route rejected by strict policy', {
    reason,
    ...evaluation.audit,
  });
  throw new SensitiveImportRoutePolicyError(evaluation.audit, reason);
}

function resolveSlotCandidates(
  config: SubstrateConfig,
  purpose: RoutingPurpose,
  modelHint: LLMCompletionModelHint | undefined,
): RoutingCandidate[] {
  const candidates = resolveRoutingCandidates(config, purpose);
  const normalizedHint = normalizeModelHint(modelHint);

  // 23pp per-companion model selection: an explicit hint slot key (transported
  // from the companion's agent) or this process's own configured selection
  // resolves fail-closed against the models.json registry. The selected model
  // LEADS the purpose's routing chain (transient-error fallbacks preserved);
  // explicit model/provider hint fields still take precedence.
  //
  // Multi-companion isolation (23pp remediation): a multi-companion gateway
  // serves MANY companions from ONE config, and whatever modelPurposeSelection
  // that config hydrated is one companion's character config — substituting it
  // for a sibling's un-slotted call would silently route the wrong model. In
  // multiCompanion mode the wire slotKey is therefore the ONLY selection
  // source; calls without one get registry-primary routing, byte-identical to
  // pre-selection behavior. Embedded/single-companion processes (config IS the
  // companion's) keep the config-level fallback.
  const configSelectionSlotKey = config.multiCompanion === true
    ? undefined
    : resolveModelSelectionSlotForPurpose(config.modelPurposeSelection, purpose);
  const selectionSlotKey = normalizedHint?.slotKey ?? configSelectionSlotKey;
  let effectiveHint = normalizedHint;
  let exactSelection: {
    entry: ModelRegistryEntry;
    candidate: RoutingCandidate;
  } | undefined;
  if (selectionSlotKey !== undefined) {
    const selectedEntry = resolveEnabledRegistryEntryBySlotKey(config, selectionSlotKey);
    const localImportRoute = purpose === 'import_processing'
      && config.importProcessingRouteMode === 'local_endpoint';
    if (localImportRoute) {
      // The local import endpoint/model are global infrastructure. Validate the
      // companion-supplied slot above, then remove only that selection hint so
      // it cannot redirect private imports to a remote registry provider.
      const { slotKey: _ignoredSelection, ...explicitHint } = effectiveHint ?? {};
      effectiveHint = normalizeModelHint(explicitHint);
    } else {
      let selectedCandidate = resolveRoutingCandidateForRegistryEntry(config, selectedEntry);
      if (!selectedCandidate) {
        throw new UnknownModelSelectionSlotError(
          selectionSlotKey,
          (config.modelRegistry?.models ?? [])
            .filter((entry) => resolveRoutingCandidateForRegistryEntry(config, entry) !== null)
            .map((entry) => entry.id),
        );
      }
      if (purpose === 'import_processing') {
        selectedCandidate = {
          ...selectedCandidate,
          importRouteMode: config.importProcessingRouteMode ?? 'background',
        };
      }
      if (!effectiveHint?.model) {
        exactSelection = {
          entry: selectedEntry,
          candidate: selectedCandidate,
        };
        effectiveHint = {
          ...(effectiveHint ?? {}),
          model: selectedEntry.identity.model,
          provider: selectedEntry.identity.provider.trim().toLowerCase(),
        };
      } else if (modelHintTargetsRegistryEntry(effectiveHint, selectedEntry)) {
        // The agent-side stream adapter pins the already-resolved model and
        // transports its slot identity. Preserve the exact slot so gateway
        // fallback logs and usage attribution name the companion selection.
        exactSelection = {
          entry: selectedEntry,
          candidate: selectedCandidate,
        };
      }
    }
  }

  if (!effectiveHint) return candidates;
  ensureNonLegacyModelHint(config, effectiveHint, candidates);

  const hintedCandidate = resolveModelHintCandidate(
    config,
    effectiveHint,
    candidates,
    exactSelection,
  );
  if (!hintedCandidate) return candidates;
  if (purpose === 'vision' && hintedCandidate.supportsVision !== true) {
    throw new VisionPurposeResolvedNonVisionModelError(hintedCandidate);
  }

  log.debug('Applying completion model hint', {
    purpose,
    requestedModel: effectiveHint.model ?? null,
    requestedProvider: effectiveHint.provider ?? null,
    selectionSlotKey: selectionSlotKey ?? null,
    pin: effectiveHint.pin ?? false,
    routedModel: hintedCandidate.model,
    routedProvider: hintedCandidate.provider,
  });

  if (effectiveHint.pin === true) {
    return [hintedCandidate];
  }

  return dedupeCandidates([hintedCandidate, ...candidates]);
}

function toUnitInterval(value: unknown): number | undefined {
  const numeric = toFiniteNumber(value);
  if (numeric === undefined || numeric < 0 || numeric > 1) return undefined;
  return numeric;
}

function toThinkingEffort(value: unknown): ModelThinkingEffort | undefined {
  switch (value) {
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
      return value;
    default:
      return undefined;
  }
}
