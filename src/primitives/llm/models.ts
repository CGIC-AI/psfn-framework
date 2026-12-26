// ── Routed Endpoint Model Factory ──
// Creates pi-ai Model objects for OpenAI-compatible routed endpoints, such as
// a configured shared OpenAI-compatible router.

import type { Api, Model, ThinkingLevelMap } from '@earendil-works/pi-ai';
import type {
  LLMSystemRoleCapabilityMetadata,
  ModelApiKind,
  ModelRegistryCostMetadata,
} from '../../shared/contracts/runtime.js';

export interface ModelLookupRuntime {
  /**
   * A provider's chat models. The catalogue lists some ids a second time for another operation
   * (image, classifier); those entries cannot answer a chat call and must not be returned here.
   */
  getModels(provider: string): readonly Model<Api>[];
}

export type OpenAICompatibleApi = ModelApiKind;

export interface OpenAICompatibleEndpointModelConfig {
  /** OpenAI-compatible base URL, e.g. http://localhost:4000/v1 */
  baseUrl: string;
  /** Model ID as expected by the routed endpoint */
  modelId: string;
  /** Logical provider identifier for routing and telemetry */
  provider: string;
  /** Human-readable route label for operator and test clarity */
  routeLabel?: string;
  /** Context window size in tokens */
  contextWindow?: number;
  /** Max output tokens, resolved from the catalogue entry's tuning/capability. */
  maxTokens: number;
  /** Supports reasoning/thinking blocks */
  reasoning?: boolean;
  /** Supports image input */
  supportsVision?: boolean;
  /** OpenAI-compatible API shape to expose through pi-ai */
  api?: OpenAICompatibleApi;
  /** Reviewed per-million-token catalog cost used for estimates. */
  cost?: ModelRegistryCostMetadata;
  /** Provider level names for reasoning efforts, from the card or the catalogue entry. */
  thinkingLevelMap?: ThinkingLevelMap;
  /**
   * The endpoint takes an effort value (`reasoning_effort`). Set when the card
   * declares its level names: pi-ai's endpoint detection turns the field off
   * for some endpoints (every z.ai base URL), so without this an effort would
   * reach z.ai as `thinking: enabled` with no level. psfn-framework-rb7v1.
   */
  supportsReasoningEffort?: boolean;
  /** Earlier assistant messages must carry `reasoning_content`, empty if need be (DeepSeek V4). */
  requiresReasoningContent?: boolean;
}

/**
 * How an endpoint is told to reason or not, where that is not a plain `reasoning_effort`. pi-ai works
 * most of these out from the host; stated on the model, `switchesReasoningOff` reads the same answer.
 */
function resolveRoutedThinkingFormat(
  { provider, modelId, baseUrl }: OpenAICompatibleEndpointModelConfig,
): 'openrouter' | 'zai' | 'deepseek' | undefined {
  // Routed endpoint model ids use the first path segment as the upstream
  // protocol owner. Preserve that explicit OpenRouter namespace so pi-ai emits
  // `reasoning: { effort: "none" }` when thinking is not enabled. Treating the
  // same id as generic OpenAI omits the off control, and GLM-4.5V defaults to
  // thinking until it can exhaust the response budget without answer text.
  if (provider === 'openrouter' || modelId.startsWith('openrouter/')) return 'openrouter';
  if (usesDirectZaiEndpoint(baseUrl)) return 'zai';
  return /^https?:\/\/api\.deepseek\.com(?=[:/]|$)/iu.test(baseUrl.trim()) ? 'deepseek' : undefined;
}

export function usesDirectZaiEndpoint(baseUrl: string): boolean {
  return /^https?:\/\/(?:api\.z\.ai|open\.bigmodel\.cn)(?=[:/]|$)/iu.test(baseUrl.trim());
}

export function requiresThinkingDisabledForRequiredTools(
  api: unknown,
  baseUrl: unknown,
): boolean {
  if (api !== 'openai-completions' || typeof baseUrl !== 'string') return false;
  return /^https:\/\/api\.kimi\.com\/coding(?:\/|$)/iu.test(baseUrl.trim());
}

/** OpenAI's own API takes the developer role; other hosts often refuse it, and all of them take `system`. */
function isOpenAIEndpoint(provider: string, baseUrl: string): boolean {
  return provider.trim().toLowerCase() === 'openai' || baseUrl.toLowerCase().includes('api.openai.com');
}

/**
 * The catalogue's entry for a provider/model. It lists Claude on OpenRouter for Anthropic's format, but
 * every other call to OpenRouter uses chat completions, and only there can a requested tool be forced.
 * For Z.AI's own endpoints it does not say that an assistant message's content must be a string.
 */
export function resolveRegisteredModel(
  runtime: ModelLookupRuntime,
  provider: string,
  modelId: string,
): Model<Api> | null {
  const models = runtime.getModels(provider);
  if (!Array.isArray(models)) return null;
  const model = models.find((model) => model.id === modelId) ?? null;
  if (model?.api === 'openai-completions' && usesDirectZaiEndpoint(model.baseUrl)) {
    return { ...model, compat: { ...model.compat, requiresNonNullAssistantContent: true } };
  }
  if (provider !== 'openrouter' || model?.api !== 'anthropic-messages') return model;
  return {
    ...model,
    api: 'openai-completions',
    baseUrl: `${model.baseUrl}/v1`,
    compat: { cacheControlFormat: 'anthropic', thinkingFormat: 'openrouter' },
  };
}

/**
 * The catalogue's reasoning metadata for a provider/model, without handing out
 * a transport-capable Model: whether it reasons, its provider level names, and
 * whether earlier assistant messages must carry `reasoning_content`.
 */
export function resolveRegisteredReasoningMetadata(
  runtime: ModelLookupRuntime,
  provider: string,
  modelId: string,
): { reasoning: boolean; thinkingLevelMap?: ThinkingLevelMap; requiresReasoningContent?: boolean } | null {
  const model = resolveRegisteredModel(runtime, provider, modelId);
  if (!model) return null;
  const compat = model.compat as Model<'openai-completions'>['compat'];
  return {
    reasoning: model.reasoning === true,
    ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
    ...(compat?.requiresReasoningContentOnAssistantMessages ? { requiresReasoningContent: true } : {}),
  };
}

/**
 * Create a pi-ai Model that routes through an OpenAI-compatible endpoint.
 */
export function createOpenAICompatibleEndpointModel(
  config: OpenAICompatibleEndpointModelConfig,
 ): Model<OpenAICompatibleApi> {
  const routeLabel = config.routeLabel?.trim() || 'routed endpoint';
  const thinkingFormat = resolveRoutedThinkingFormat(config);
  return {
    id: config.modelId,
    name: `${config.modelId} (via ${routeLabel})`,
    api: config.api ?? 'openai-completions',
    provider: config.provider,
    baseUrl: config.baseUrl,
    reasoning: config.reasoning ?? false,
    ...(config.reasoning && config.thinkingLevelMap ? { thinkingLevelMap: config.thinkingLevelMap } : {}),
    input: config.supportsVision ? ['text', 'image'] : ['text'],
    cost: {
      input: config.cost?.inputPer1MUsd ?? 0,
      output: config.cost?.outputPer1MUsd ?? 0,
      cacheRead: config.cost?.cacheReadPer1MUsd ?? 0,
      cacheWrite: config.cost?.cacheWritePer1MUsd ?? 0,
    },
    contextWindow: config.contextWindow ?? 128_000,
    maxTokens: config.maxTokens,
    compat: {
      supportsStore: false,
      maxTokensField: 'max_tokens',
      ...(isOpenAIEndpoint(config.provider, config.baseUrl) ? {} : { supportsDeveloperRole: false }),
      // Z.AI wants a string where pi would send `content: null`: on a message with tool calls only.
      ...(usesDirectZaiEndpoint(config.baseUrl)
        ? { zaiToolStream: true, requiresNonNullAssistantContent: true }
        : {}),
      ...(config.reasoning && thinkingFormat
        ? { thinkingFormat }
        : {}),
      ...(config.reasoning && config.supportsReasoningEffort
        ? { supportsReasoningEffort: true }
        : {}),
      ...(config.requiresReasoningContent ? { requiresReasoningContentOnAssistantMessages: true } : {}),
    },
  };
}

/**
 * Whether pi-ai switches a reasoning model off when the call names no effort. That is up to the API and,
 * for chat completions, to the format of the control. False where we do not know it.
 */
export function switchesReasoningOff(model: Model<Api>): boolean {
  const off = model.thinkingLevelMap?.off;
  if (off === null) return false;
  const format = (model.compat as Model<'openai-completions'>['compat'])?.thinkingFormat ?? 'openai';
  switch (model.api === 'openai-completions' ? format : model.api) {
    case 'openai':
    case 'mistral-conversations':
      return off !== undefined;
    case 'openrouter':
    case 'zai':
    case 'deepseek':
    case 'qwen':
    case 'together':
    case 'anthropic-messages':
    case 'google-generative-ai':
      return true;
    case 'openai-responses':
      return model.provider !== 'github-copilot';
    default:
      return false;
  }
}

/** What pi-ai sends: a model's own flag, else developer on every Responses endpoint and on OpenAI's. */
function supportsOpenAIDeveloperRole(model: Model<any>): boolean {
  const compat = model.compat as { supportsDeveloperRole?: boolean } | undefined;
  const baseUrl = typeof model.baseUrl === 'string' ? model.baseUrl : '';
  return compat?.supportsDeveloperRole
    ?? (model.api === 'openai-responses' || isOpenAIEndpoint(model.provider, baseUrl));
}

export function resolveSystemRoleCapabilityMetadata(model: Model<any>): LLMSystemRoleCapabilityMetadata {
  switch (model.api) {
    case 'openai-completions':
    case 'openai-responses': {
      const supportsDeveloperRole = supportsOpenAIDeveloperRole(model);
      return {
        transport: model.reasoning && supportsDeveloperRole ? 'openai_developer' : 'openai_system',
        supportsSystemRole: true,
        supportsDeveloperRole,
        usesOutOfBandSystemPrompt: false,
      };
    }
    case 'anthropic-messages':
      return {
        transport: 'anthropic_system',
        supportsSystemRole: true,
        supportsDeveloperRole: false,
        usesOutOfBandSystemPrompt: true,
      };
    case 'google-generative-ai':
    case 'google-vertex':
      return {
        transport: 'google_system_instruction',
        supportsSystemRole: true,
        supportsDeveloperRole: false,
        usesOutOfBandSystemPrompt: true,
      };
    default:
      return {
        transport: 'system_prompt',
        supportsSystemRole: true,
        supportsDeveloperRole: false,
        usesOutOfBandSystemPrompt: true,
      };
  }
}
