import type {
  CanonicalModelPurpose,
  CompletionPurpose,
  ImportProcessingRouteMode,
  ModelRegistryCostMetadata,
  ModelRegistryEntry,
  ModelApiKind,
  ModelRegistryPurposeTag,
  ModelThinkingEffort,
  PromptCacheRetention,
  PromptCacheScope,
  PromptCacheStrategy,
} from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { toFlooredPositiveInteger } from '../../shared/utils/numeric.js';
import { resolveCompletionTokenBudget } from './completion-budget.js';
import { resolveDeclaredReasoningCapability, type DeclaredReasoningCapability } from './declared-reasoning.js';

export type RoutingPurpose = CanonicalModelPurpose | 'context' | 'decision';

/**
 * Canonical CompletionPurpose → RoutingPurpose mapping for non-streamed
 * completions. Extracted from LLMClient.toRoutingPurpose (23pp) so the
 * agent-side gateway client and the serving-side LLMClient can never drift:
 * both must agree on which routing lane a completion purpose lands in for
 * per-companion model selection to target the same lane the router serves.
 * NOTE: non-streamed `chat`-purpose completions deliberately route to the
 * `background` lane (pre-existing behavior); streamed chat turns route `chat`
 * via {@link toStreamRoutingPurpose}.
 */
export function toCompletionRoutingPurpose(purpose: CompletionPurpose): RoutingPurpose {
  if (purpose === 'reasoning') {
    return 'reasoning';
  }
  if (purpose === 'import_processing') {
    return 'import_processing';
  }
  if (purpose === 'memory') {
    return 'memory';
  }
  if (purpose === 'context') {
    return 'context';
  }
  if (purpose === 'extraction') {
    return 'extraction';
  }
  if (purpose === 'summary') {
    return 'summary';
  }
  if (purpose === 'vision') {
    return 'vision';
  }
  return purpose === 'decision' ? 'decision' : 'background';
}

/**
 * RoutingPurpose for a streamed call: the interactive chat turn (no work-spec
 * purpose, or an explicit `chat` purpose) routes `chat`; work-spec-declared
 * background streams route exactly like their completion purpose.
 */
export function toStreamRoutingPurpose(purpose: CompletionPurpose | undefined): RoutingPurpose {
  const streamPurpose: CompletionPurpose = purpose ?? 'chat';
  return streamPurpose === 'chat' ? 'chat' : toCompletionRoutingPurpose(streamPurpose);
}
export type ImportPolicyRejectionReason = 'strict_requires_openrouter_zdr';

export interface RoutingCandidate {
  model: string;
  provider: string;
  apiKind?: ModelApiKind;
  maxTokens: number;
  contextWindow?: number;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  /** Card effort names (models.json `capabilities.thinkingLevelMap`), over the catalogue's. psfn-framework-rb7v1 */
  thinkingLevelMap?: DeclaredReasoningCapability['thinkingLevelMap'];
  /**
   * Provider fixes sampling temperature for this model and rejects the
   * parameter outright (models.json `capabilities.rejectsTemperature`). A
   * caller that pins a temperature must OMIT it for this candidate rather than
   * send the provider's fixed value. (psfn-framework-mlhn3)
   */
  rejectsTemperature?: boolean;
  thinkingEnabled?: boolean;
  thinkingEffort?: ModelThinkingEffort;
  /** The card's `thinkingEffort` is `none`: thinking is switched off unless a call or its lane names an effort. */
  thinkingOffByDefault?: true;
  temperature?: number;
  topP?: number;
  topK?: number;
  frequencyPenalty?: number;
  repetitionPenalty?: number;
  promptCacheStrategy?: PromptCacheStrategy;
  promptCacheRetention?: PromptCacheRetention;
  promptCacheScope?: PromptCacheScope;
  /**
   * Model-agnostic provider cache engagement (E2.4): true when the
   * models.json registry-wide promptCaching policy is enabled. Distinct from
   * the per-model `promptCacheStrategy`, which engages it for one card.
   */
  promptCacheEnabled?: boolean;
  slotKey?: string;
  requestBaseUrl?: string;
  requestApiKeyEnv?: string;
  openRouterProviderOrder?: string[];
  openRouterZdrOnly?: boolean;
  importRouteMode?: ImportProcessingRouteMode;
}

export class VisionPurposeResolvedNonVisionModelError extends Error {
  readonly code = 'vision_purpose_resolved_non_vision_model';
  readonly provider: string;
  readonly model: string;
  readonly slotKey?: string;

  constructor(candidate: Pick<RoutingCandidate, 'provider' | 'model' | 'slotKey'>) {
    super(
      `vision_purpose_resolved_non_vision_model: vision purpose resolved to `
      + `"${candidate.provider}/${candidate.model}" without supportsVision=true catalog metadata; `
      + 'provider dispatch was blocked. Configure a genuinely vision-capable models.json slot.',
    );
    this.name = 'VisionPurposeResolvedNonVisionModelError';
    this.provider = candidate.provider;
    this.model = candidate.model;
    if (candidate.slotKey) this.slotKey = candidate.slotKey;
  }
}

export interface ImportPolicyAuditRecord {
  purpose: RoutingPurpose;
  strictPolicyEnabled: boolean;
  configuredRouteMode: ImportProcessingRouteMode;
  selectedRouteMode: ImportProcessingRouteMode;
  provider: string;
  model: string;
  openRouterZdrOnly: boolean;
  requestBaseUrl?: string;
}

export interface ImportPolicyEvaluation {
  allowed: boolean;
  reason?: ImportPolicyRejectionReason;
  audit: ImportPolicyAuditRecord;
}

interface SelectorCandidate {
  candidate: RoutingCandidate;
  primary: boolean;
  rank: number;
  maxTokens: number;
  contextWindow: number;
  estimatedCost: number | null;
}

interface ScoredSelectorCandidate extends SelectorCandidate {
  capabilityScore: number;
  costScore: number;
}

function uniquePush(
  target: RoutingCandidate[],
  candidate: RoutingCandidate | undefined,
  seen: Set<string>,
): void {
  if (!candidate) return;
  const key = [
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
    candidate.requestBaseUrl ?? '',
    candidate.requestApiKeyEnv ?? '',
    candidate.openRouterZdrOnly ? 'zdr' : '',
    candidate.openRouterProviderOrder?.join(',') ?? '',
    candidate.importRouteMode ?? '',
  ].join('::');

  if (seen.has(key)) return;
  seen.add(key);
  target.push(candidate);
}

function toPositiveNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  return value;
}

function toUnitInterval(value: unknown): number | undefined {
  const numeric = toFiniteNumber(value);
  if (numeric === undefined || numeric < 0 || numeric > 1) return undefined;
  return numeric;
}


function resolveThinkingEffort(
  value: unknown,
): Pick<RoutingCandidate, 'thinkingEffort' | 'thinkingOffByDefault'> {
  switch (value) {
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
      return { thinkingEffort: value };
    case 'none':
    case 'off':
      return { thinkingOffByDefault: true };
    default:
      return {};
  }
}

const PROMPT_CACHE_STRATEGIES: ReadonlySet<PromptCacheStrategy> = new Set(['openai_responses']);
const PROMPT_CACHE_RETENTIONS: ReadonlySet<PromptCacheRetention> = new Set(['none', 'short', 'long']);
const PROMPT_CACHE_SCOPES: ReadonlySet<PromptCacheScope> = new Set(['channel', 'request']);

function resolvePromptCacheStrategy(value: unknown, fieldPath: string): PromptCacheStrategy | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Invalid model registry model "${fieldPath}": promptCacheStrategy must be a string`);
  }
  const normalized = value.trim().toLowerCase();
  if (!PROMPT_CACHE_STRATEGIES.has(normalized as PromptCacheStrategy)) {
    throw new Error(`Invalid model registry model "${fieldPath}": promptCacheStrategy must be one of ${[...PROMPT_CACHE_STRATEGIES].join(', ')}`);
  }
  return normalized as PromptCacheStrategy;
}

function resolvePromptCacheRetention(value: unknown, fieldPath: string): PromptCacheRetention | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Invalid model registry model "${fieldPath}": promptCacheRetention must be a string`);
  }
  const normalized = value.trim().toLowerCase();
  if (!PROMPT_CACHE_RETENTIONS.has(normalized as PromptCacheRetention)) {
    throw new Error(`Invalid model registry model "${fieldPath}": promptCacheRetention must be one of ${[...PROMPT_CACHE_RETENTIONS].join(', ')}`);
  }
  return normalized as PromptCacheRetention;
}

function resolvePromptCacheScope(value: unknown, fieldPath: string): PromptCacheScope | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Invalid model registry model "${fieldPath}": promptCacheScope must be a string`);
  }
  const normalized = value.trim().toLowerCase();
  if (!PROMPT_CACHE_SCOPES.has(normalized as PromptCacheScope)) {
    throw new Error(`Invalid model registry model "${fieldPath}": promptCacheScope must be one of ${[...PROMPT_CACHE_SCOPES].join(', ')}`);
  }
  return normalized as PromptCacheScope;
}

function resolvePromptCacheConfig(entry: ModelRegistryEntry): Pick<
  RoutingCandidate,
  'promptCacheStrategy' | 'promptCacheRetention' | 'promptCacheScope'
> {
  const capabilities = entry.capabilities;
  const tuning = entry.tuning;
  const fieldPath = entry.id;
  const supportsPromptCachingRaw = capabilities?.supportsPromptCaching;
  if (supportsPromptCachingRaw !== undefined && typeof supportsPromptCachingRaw !== 'boolean') {
    throw new Error(`Invalid model registry model "${fieldPath}": supportsPromptCaching must be a boolean`);
  }

  const promptCacheStrategy = resolvePromptCacheStrategy(capabilities?.promptCacheStrategy, fieldPath);
  const promptCacheRetention = resolvePromptCacheRetention(tuning?.promptCacheRetention, fieldPath);
  const promptCacheScope = resolvePromptCacheScope(tuning?.promptCacheScope, fieldPath);

  if (supportsPromptCachingRaw === true) {
    if (!promptCacheStrategy) {
      throw new Error(`Invalid model registry model "${fieldPath}": promptCacheStrategy is required when supportsPromptCaching is true`);
    }
    return {
      promptCacheStrategy,
      promptCacheRetention: promptCacheRetention ?? 'short',
      promptCacheScope: promptCacheScope ?? 'channel',
    };
  }

  if (supportsPromptCachingRaw === false) {
    if (promptCacheStrategy || promptCacheRetention || promptCacheScope) {
      throw new Error(`Invalid model registry model "${fieldPath}": prompt cache tuning requires supportsPromptCaching to be true`);
    }
    return {};
  }

  if (promptCacheStrategy || promptCacheRetention || promptCacheScope) {
    throw new Error(`Invalid model registry model "${fieldPath}": prompt cache tuning requires supportsPromptCaching to be set`);
  }

  return {};
}

export interface GlobalPromptCachePolicy {
  retention: PromptCacheRetention;
  scope: PromptCacheScope;
}

/**
 * Resolve the registry-wide promptCaching policy (models.json owner, E2.4).
 * Returns null only when the operator explicitly disabled it — then no
 * provider request carries any cache parameter. A registry loaded through the
 * normalizer always carries an explicit policy (absence defaults to enabled);
 * the `?.` guard covers hand-built SubstrateConfig objects that never passed
 * through it, and stays fail-safe-to-off for those.
 */
export function resolveGlobalPromptCachePolicy(config: SubstrateConfig): GlobalPromptCachePolicy | null {
  const policy = config.modelRegistry?.promptCaching;
  if (policy?.enabled !== true) return null;
  return {
    retention: policy.retention ?? 'short',
    scope: policy.scope ?? 'channel',
  };
}

export function applyGlobalPromptCachePolicy(
  candidate: RoutingCandidate,
  policy: GlobalPromptCachePolicy | null,
): RoutingCandidate {
  if (!policy) return candidate;
  return {
    ...candidate,
    promptCacheEnabled: true,
    // Per-model tuning (openai_responses strategy entries) beats the global default.
    promptCacheRetention: candidate.promptCacheRetention ?? policy.retention,
    promptCacheScope: candidate.promptCacheScope ?? policy.scope,
  };
}

export function resolveCandidateTuning(entry: ModelRegistryEntry): Pick<
  RoutingCandidate,
  'thinkingEnabled'
  | 'thinkingEffort'
  | 'thinkingOffByDefault'
  | 'temperature'
  | 'topP'
  | 'topK'
  | 'frequencyPenalty'
  | 'repetitionPenalty'
  | 'promptCacheStrategy'
  | 'promptCacheRetention'
  | 'promptCacheScope'
> {
  const tuning = entry.tuning;
  const promptCaching = resolvePromptCacheConfig(entry);
  if (!tuning) return promptCaching;
  const thinkingEnabled = typeof tuning.thinkingEnabled === 'boolean'
    ? tuning.thinkingEnabled
    : undefined;
  const temperature = toFiniteNumber(tuning.temperature);
  const topP = toUnitInterval(tuning.topP);
  const topK = toFlooredPositiveInteger(tuning.topK);
  const frequencyPenalty = toFiniteNumber(tuning.frequencyPenalty);
  const repetitionPenalty = toFiniteNumber(tuning.repetitionPenalty);

  return {
    ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
    ...resolveThinkingEffort(tuning.thinkingEffort),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(topK !== undefined ? { topK } : {}),
    ...(frequencyPenalty !== undefined ? { frequencyPenalty } : {}),
    ...(repetitionPenalty !== undefined ? { repetitionPenalty } : {}),
    ...promptCaching,
  };
}

function resolveMaxTokens(entry: ModelRegistryEntry): number | undefined {
  return resolveCompletionTokenBudget({
    configuredMaxOutputTokens: toPositiveNumber(entry.tuning?.maxOutputTokens)
      ?? toPositiveNumber(entry.tuning?.maxTokens),
    capabilityMaxOutputTokens: entry.capabilities?.maxOutputTokens,
  });
}

function resolveContextWindow(entry: ModelRegistryEntry, defaultContextWindow: number): number | undefined {
  return toPositiveNumber(entry.tuning?.contextWindow)
    ?? toPositiveNumber(entry.capabilities?.contextWindow)
    ?? toPositiveNumber(defaultContextWindow);
}

function resolvePurposeTag(
  entry: ModelRegistryEntry,
  purpose: CanonicalModelPurpose,
): ModelRegistryPurposeTag | undefined {
  return entry.purposes.find(tag => tag.purpose === purpose);
}

function estimateCost(cost: ModelRegistryCostMetadata | undefined): number | null {
  const inputCost = toNonNegativeRate(cost?.inputPer1MUsd);
  const outputCost = toNonNegativeRate(cost?.outputPer1MUsd);
  if (inputCost === undefined && outputCost === undefined) return null;
  const normalizedInput = inputCost ?? outputCost ?? 0;
  const normalizedOutput = outputCost ?? inputCost ?? 0;
  return normalizedInput + normalizedOutput;
}

function resolveOpenRouterEndpointRoute(
  config: SubstrateConfig,
  entry: ModelRegistryEntry,
  provider: string,
): Pick<RoutingCandidate, 'provider' | 'requestBaseUrl' | 'requestApiKeyEnv'> {
  const sourceType = entry.identity.source.type.trim().toLowerCase();
  if (provider !== 'openrouter' && sourceType !== 'openrouter') {
    return { provider };
  }

  const requestBaseUrl = entry.identity.source.baseUrl?.trim()
    || config.openRouterApiBaseUrl?.trim();
  if (!requestBaseUrl) {
    return {
      provider: sourceType === 'openrouter' ? 'openrouter' : provider,
    };
  }

  return {
    provider: 'openrouter',
    requestBaseUrl,
    requestApiKeyEnv: config.openRouterApiKeyRef?.envName ?? 'OPENROUTER_API_KEY',
  };
}

function resolveConfiguredGenericEndpointRoute(
  config: SubstrateConfig,
  provider: string,
): Pick<RoutingCandidate, 'provider' | 'requestBaseUrl' | 'requestApiKeyEnv'> | null {
  const configuredProvider = config.providerRegistry?.providers.find(
    (entry) => entry.enabled && entry.id === provider && entry.type === 'generic_openai',
  );
  if (!configuredProvider?.apiBaseUrl) return null;
  return {
    provider: configuredProvider.id,
    requestBaseUrl: configuredProvider.apiBaseUrl,
    ...(configuredProvider.apiKeyRef
      ? { requestApiKeyEnv: configuredProvider.apiKeyRef.envName }
      : {}),
  };
}

export function resolveRoutingCandidateForRegistryEntry(
  config: SubstrateConfig,
  entry: ModelRegistryEntry,
): RoutingCandidate | null {
  if (entry.enabled === false) return null;

  const provider = entry.identity.provider.trim().toLowerCase();
  const model = entry.identity.model.trim();
  if (!provider || !model) return null;

  const maxTokens = resolveMaxTokens(entry);
  if (maxTokens === undefined) return null;

  const contextWindow = resolveContextWindow(entry, config.defaultContextWindow) ?? 0;
  const supportsVision = typeof entry.capabilities?.supportsVision === 'boolean'
    ? entry.capabilities.supportsVision
    : undefined;
  // psfn-framework-mlhn3: sampling constraint travels with the card, never
  // from provider-name string matching at the call site.
  const rejectsTemperature = typeof entry.capabilities?.rejectsTemperature === 'boolean'
    ? entry.capabilities.rejectsTemperature
    : undefined;
  const tuning = resolveCandidateTuning(entry);
  const endpointRoute = resolveConfiguredGenericEndpointRoute(config, provider)
    ?? resolveOpenRouterEndpointRoute(config, entry, provider);
  return applyGlobalPromptCachePolicy(withOpenRouterPreferences({
    slotKey: entry.id,
    provider: endpointRoute.provider,
    model,
    ...(entry.apiKind ? { apiKind: entry.apiKind } : {}),
    maxTokens,
    ...(contextWindow > 0 ? { contextWindow } : {}),
    ...(supportsVision !== undefined ? { supportsVision } : {}),
    ...resolveDeclaredReasoningCapability(entry.capabilities), // supportsReasoning, thinkingLevelMap
    ...(rejectsTemperature !== undefined ? { rejectsTemperature } : {}),
    ...(endpointRoute.requestBaseUrl ? { requestBaseUrl: endpointRoute.requestBaseUrl } : {}),
    ...(endpointRoute.requestApiKeyEnv ? { requestApiKeyEnv: endpointRoute.requestApiKeyEnv } : {}),
    ...(entry.routing?.providerOrder ? { openRouterProviderOrder: [...entry.routing.providerOrder] } : {}),
    ...(entry.routing?.zdrOnly !== undefined ? { openRouterZdrOnly: entry.routing.zdrOnly } : {}),
    ...tuning,
  }, config), resolveGlobalPromptCachePolicy(config));
}

function candidateFromRegistryEntry(
  config: SubstrateConfig,
  entry: ModelRegistryEntry,
  purpose: CanonicalModelPurpose,
): SelectorCandidate | null {
  const purposeTag = resolvePurposeTag(entry, purpose);
  if (!purposeTag) return null;

  const candidate = resolveRoutingCandidateForRegistryEntry(config, entry);
  if (!candidate) return null;
  return {
    candidate,
    primary: purposeTag.primary === true,
    rank: Number.isFinite(entry.rank) ? Math.floor(entry.rank) : Number.MAX_SAFE_INTEGER,
    maxTokens: candidate.maxTokens,
    contextWindow: candidate.contextWindow ?? 0,
    estimatedCost: estimateCost(entry.cost),
  };
}

function resolveCanonicalPurposeChain(purpose: RoutingPurpose): CanonicalModelPurpose[] {
  if (purpose === 'context') {
    return ['longContext', 'background', 'chat'];
  }
  return purpose === 'decision' ? ['background', 'chat'] : [purpose];
}

function capabilityWeightsForPurpose(
  purpose: CanonicalModelPurpose,
): { contextWindow: number; maxTokens: number } {
  if (purpose === 'longContext') {
    return { contextWindow: 0.8, maxTokens: 0.2 };
  }
  if (purpose === 'background' || purpose === 'memory' || purpose === 'extraction' || purpose === 'import_processing') {
    return { contextWindow: 0.35, maxTokens: 0.65 };
  }
  return { contextWindow: 0.5, maxTokens: 0.5 };
}

function scoreCandidates(
  purpose: CanonicalModelPurpose,
  candidates: SelectorCandidate[],
): ScoredSelectorCandidate[] {
  if (candidates.length === 0) return [];

  const capabilityWeights = capabilityWeightsForPurpose(purpose);
  const maxContextWindow = Math.max(...candidates.map(candidate => candidate.contextWindow));
  const maxTokens = Math.max(...candidates.map(candidate => candidate.maxTokens));

  const explicitCosts = candidates
    .map(candidate => candidate.estimatedCost)
    .filter((value): value is number => value !== null);

  // A candidate with no cost metadata always ranks worse than every priced
  // one, including when every explicit cost is a known $0.
  const maxExplicitCost = explicitCosts.length > 0 ? Math.max(...explicitCosts) : 0;
  const syntheticMissingCost = maxExplicitCost > 0 ? maxExplicitCost * 1.5 : 1;

  const resolvedCosts = candidates.map((candidate) => candidate.estimatedCost ?? syntheticMissingCost);
  const minCost = Math.min(...resolvedCosts);
  const maxCost = Math.max(...resolvedCosts);

  return candidates.map((candidate, index) => {
    const normalizedContextWindow = maxContextWindow > 0
      ? candidate.contextWindow / maxContextWindow
      : 0;
    const normalizedMaxTokens = maxTokens > 0
      ? candidate.maxTokens / maxTokens
      : 0;
    const capabilityScore = (normalizedContextWindow * capabilityWeights.contextWindow)
      + (normalizedMaxTokens * capabilityWeights.maxTokens);

    const costValue = resolvedCosts[index]!;
    const costScore = maxCost > minCost
      ? (maxCost - costValue) / (maxCost - minCost)
      : 1;

    return {
      ...candidate,
      capabilityScore,
      costScore,
    };
  });
}

function compareScoredCandidates(a: ScoredSelectorCandidate, b: ScoredSelectorCandidate): number {
  if (a.primary !== b.primary) {
    return a.primary ? -1 : 1;
  }

  if (a.rank !== b.rank) {
    // Lower rank means higher operator preference.
    return a.rank - b.rank;
  }

  if (a.capabilityScore !== b.capabilityScore) {
    return b.capabilityScore - a.capabilityScore;
  }

  if (a.costScore !== b.costScore) {
    return b.costScore - a.costScore;
  }

  const aKey = [
    a.candidate.slotKey ?? '',
    a.candidate.provider,
    a.candidate.model,
  ].join('::');
  const bKey = [
    b.candidate.slotKey ?? '',
    b.candidate.provider,
    b.candidate.model,
  ].join('::');
  return aKey.localeCompare(bKey);
}

/** The providers OpenRouter is asked to try: the slot's own order, or the install's when the slot names none. */
export function resolveOpenRouterProviderOrder(
  slotOrder: readonly string[] | undefined,
  config: Pick<SubstrateConfig, 'openRouterProviderOrder'>,
): readonly string[] {
  return slotOrder ?? config.openRouterProviderOrder?.filter(Boolean) ?? [];
}

export function withOpenRouterPreferences(
  candidate: RoutingCandidate,
  config: SubstrateConfig,
): RoutingCandidate {
  if (candidate.provider !== 'openrouter') return candidate;
  const providerOrder = resolveOpenRouterProviderOrder(candidate.openRouterProviderOrder, config);
  if (providerOrder.length === 0) return candidate;

  return {
    ...candidate,
    openRouterProviderOrder: [...providerOrder],
  };
}

function selectCandidatesForPurpose(
  config: SubstrateConfig,
  purpose: CanonicalModelPurpose,
): RoutingCandidate[] {
  const registryModels = config.modelRegistry?.models ?? [];
  if (registryModels.length === 0) {
    return [];
  }

  const rawCandidates = registryModels
    .map(entry => candidateFromRegistryEntry(config, entry, purpose))
    .filter((candidate): candidate is SelectorCandidate => candidate !== null);

  const scoredCandidates = scoreCandidates(purpose, rawCandidates);
  scoredCandidates.sort(compareScoredCandidates);
  if (purpose !== 'vision') {
    return scoredCandidates.map(entry => entry.candidate);
  }

  if (scoredCandidates[0] && scoredCandidates[0].candidate.supportsVision !== true) {
    throw new VisionPurposeResolvedNonVisionModelError(scoredCandidates[0].candidate);
  }
  const visionCandidates = scoredCandidates
    .filter(entry => entry.candidate.supportsVision === true);
  return visionCandidates.map(entry => entry.candidate);
}

function buildStandardCandidates(
  config: SubstrateConfig,
  purpose: Exclude<RoutingPurpose, 'import_processing'>,
): RoutingCandidate[] {
  const candidates: RoutingCandidate[] = [];
  const seen = new Set<string>();

  for (const canonicalPurpose of resolveCanonicalPurposeChain(purpose)) {
    const purposeCandidates = selectCandidatesForPurpose(config, canonicalPurpose);
    for (const candidate of purposeCandidates) {
      uniquePush(candidates, candidate, seen);
    }
  }

  return candidates;
}

function resolveImportRouteMode(config: SubstrateConfig): ImportProcessingRouteMode {
  return config.importProcessingRouteMode ?? 'background';
}

function resolveLocalImportCandidate(
  config: SubstrateConfig,
  fallbackMaxTokens: number,
): RoutingCandidate | undefined {
  const endpointUrl = config.importProcessingLocalEndpointUrl?.trim();
  const model = config.importProcessingLocalModel?.trim();
  if (!endpointUrl || !model) return undefined;
  if (!Number.isFinite(fallbackMaxTokens) || fallbackMaxTokens <= 0) return undefined;

  return {
    model,
    provider: 'local_endpoint',
    maxTokens: fallbackMaxTokens,
    requestBaseUrl: endpointUrl,
    requestApiKeyEnv: 'IMPORT_PROCESSING_LOCAL_API_KEY',
    importRouteMode: 'local_endpoint',
  };
}

function resolveImportRoutingCandidates(config: SubstrateConfig): RoutingCandidate[] {
  const routeMode = resolveImportRouteMode(config);
  const importCandidates = selectCandidatesForPurpose(config, 'import_processing');

  if (routeMode === 'openrouter_zdr') {
    return importCandidates
      .filter(candidate => candidate.provider === 'openrouter')
      .map(candidate => ({
        ...candidate,
        openRouterZdrOnly: true,
        importRouteMode: 'openrouter_zdr' as const,
      }));
  }

  if (routeMode === 'local_endpoint') {
    const fallbackMaxTokens = importCandidates[0]?.maxTokens ?? config.extractionMaxTokens;
    const localCandidate = resolveLocalImportCandidate(config, fallbackMaxTokens);
    return localCandidate ? [localCandidate] : [];
  }

  return importCandidates.map(candidate => ({
    ...candidate,
    importRouteMode: 'background' as const,
  }));
}

export function evaluateImportPolicy(
  config: SubstrateConfig,
  purpose: RoutingPurpose,
  candidate: RoutingCandidate,
): ImportPolicyEvaluation {
  const configuredRouteMode = resolveImportRouteMode(config);
  const selectedRouteMode = candidate.importRouteMode ?? configuredRouteMode;
  const strictPolicyEnabled = config.importProcessingStrictPolicy === true;
  const openRouterZdrOnly = candidate.provider === 'openrouter' && candidate.openRouterZdrOnly === true;

  const audit: ImportPolicyAuditRecord = {
    purpose,
    strictPolicyEnabled,
    configuredRouteMode,
    selectedRouteMode,
    provider: candidate.provider,
    model: candidate.model,
    openRouterZdrOnly,
    ...(candidate.requestBaseUrl ? { requestBaseUrl: candidate.requestBaseUrl } : {}),
  };

  if (purpose !== 'import_processing' || !strictPolicyEnabled) {
    return { allowed: true, audit };
  }

  if (!openRouterZdrOnly) {
    return {
      allowed: false,
      reason: 'strict_requires_openrouter_zdr',
      audit,
    };
  }

  return { allowed: true, audit };
}

export function resolveRoutingCandidates(
  config: SubstrateConfig,
  purpose: RoutingPurpose,
): RoutingCandidate[] {
  if (purpose === 'import_processing') {
    return resolveImportRoutingCandidates(config);
  }

  return buildStandardCandidates(config, purpose);
}

/** An explicit zero rate (subscription/free route) is known $0 pricing (ylgkh). */
function toNonNegativeRate(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

/**
 * The sampling temperature a request for this candidate may carry. A candidate
 * whose card rejects the parameter sends none, whatever its tuning, a model
 * hint, or a caller supplied (psfn-framework-glst7). Every request and
 * transport builder reads the temperature through this function.
 */
export function resolveCandidateRequestTemperature(
  candidate: Pick<RoutingCandidate, 'rejectsTemperature' | 'temperature'>,
): number | undefined {
  return candidate.rejectsTemperature === true ? undefined : candidate.temperature;
}
