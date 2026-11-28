import type {
  Context as PiContext,
  Model,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai';
import type {
  LLMCallAccountingContext,
  LLMContext,
  LLMPromptCacheObservability,
  LLMProviderObservability,
  LLMProviderWireMessage,
} from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { ResolvedCorrelationMetadata } from './correlation.js';
import { resolveCandidateRequestTemperature, type RoutingCandidate } from './routing.js';
import {
  createOpenAICompatibleEndpointModel,
  requiresThinkingDisabledForRequiredTools,
  resolveRegisteredModel,
  resolveSystemRoleCapabilityMetadata,
  type OpenAICompatibleApi,
} from './models.js';
import type { ProviderRuntime } from './provider-runtime.js';
import {
  contextMessagesToPiMessages,
  mergeSystemContextIntoSystemPrompt,
} from './message-conversion.js';
import { toPiTools } from './conversion.js';
import {
  buildPromptCacheObservability,
} from './client-prompt-cache.js';
import { captureProviderWirePayload } from './wire-payload-capture.js';
import {
  envCredential,
  resolveOptionalCredentialReference,
} from '../../shared/contracts/credential-contracts.js';
import { createComponentLogger } from '../../shared/logger.js';
import { resolveExplicitToolContract } from './explicit-tool-request.js';
import type {
  ExplicitToolChoice,
  ExplicitToolContract,
} from './explicit-tool-request.js';
import { buildExactToolArgumentsModelSchema } from './explicit-tool-arguments.js';
import { resolveCandidateReasoningSupport } from './reasoning-support.js';
import { reasoningCannotBeDisabled } from './declared-reasoning.js';
import { isRecord } from '../../shared/utils/types.js';

const log = createComponentLogger('LLMClient');

const FULL_KNOB_PASSTHROUGH_PROVIDERS = new Set([
  'openrouter',
  'local_endpoint',
]);

export interface LLMRequestOptions extends SimpleStreamOptions {
  zdr?: boolean;
  provider?: { order?: string[]; require_parameters?: boolean };
  contextWindow?: number;
  topP?: number;
  topK?: number;
  frequencyPenalty?: number;
  repetitionPenalty?: number;
  /** Provider-facing choice serialized by pi-ai. */
  toolChoice?: ExplicitToolChoice | 'auto';
  /** Runtime postcondition, deliberately separate from provider wire formatting. */
  explicitToolContract?: ExplicitToolContract;
  /** Exact tool contract paired with a provider-generic `required` choice. */
  requiredToolName?: string;
}

/** Owns provider model resolution, request construction, and as-sent capture. */
export class LLMRequestCapability {
  constructor(
    private readonly config: SubstrateConfig,
    private readonly runtime: ProviderRuntime,
  ) {}

  getModelAndKey(candidate: RoutingCandidate): {
    model: Model<any>;
    apiKey: string | undefined;
  } {
    const modelId = candidate.model;
    // A requested effort reaches the provider only on a reasoning model; an
    // undeclared routed slot takes the catalogue's answer for the same model
    // (psfn-framework-xzt46). Without a requested effort the routed model keeps
    // the declared flag, except on a card whose reasoning cannot be switched
    // off (`thinkingLevelMap.off: null`): pi-ai would then send its off control
    // (z.ai: `thinking: {type: "disabled"}`, which glm-5.3 does not accept), so
    // the call carries no reasoning control and keeps the provider default
    // (psfn-framework-rb7v1).
    const reasoningSupport = this.resolveReasoningLevel(candidate)
      ? resolveCandidateReasoningSupport(this.runtime, candidate)
      : undefined;
    const declaredReasoning = candidate.supportsReasoning ?? candidate.thinkingEnabled ?? false;
    const reasoning = reasoningSupport
      ? reasoningSupport.reasoning
      : declaredReasoning && !reasoningCannotBeDisabled(candidate.thinkingLevelMap);
    const thinkingLevelMap = reasoning
      ? reasoningSupport?.thinkingLevelMap ?? candidate.thinkingLevelMap
      : undefined;
    const routedModelOptions = {
      reasoning,
      supportsVision: candidate.supportsVision ?? false,
    };

    if (candidate.requestBaseUrl) {
      const apiKey = candidate.requestApiKeyEnv
        ? resolveOptionalCredentialReference(
          this.config.credentialVault,
          envCredential(candidate.requestApiKeyEnv),
        )
        : undefined;
      return {
        model: createOpenAICompatibleEndpointModel({
          baseUrl: candidate.requestBaseUrl,
          modelId,
          provider: candidate.provider,
          routeLabel: candidate.provider.replace(/_/g, ' '),
          maxTokens: candidate.maxTokens,
          contextWindow: candidate.contextWindow,
          reasoning: routedModelOptions.reasoning,
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
          ...(reasoning && candidate.thinkingLevelMap ? { supportsReasoningEffort: true } : {}),
          supportsVision: routedModelOptions.supportsVision,
          api: this.resolveOpenAICompatibleApi(candidate),
        }),
        apiKey,
      };
    }

    const model = resolveRegisteredModel(this.runtime, candidate.provider, modelId);
    if (!model) {
      throw new Error(
        `Unknown model "${modelId}" for provider "${candidate.provider}". `
        + 'Configure the provider in providers.json or update the canonical model config in models.json.',
      );
    }
    // The registered model of a card whose reasoning cannot be switched off
    // reasons; without an effort it must not send pi-ai's off control either.
    const keepProviderDefault = !reasoningSupport && model.reasoning
      && reasoningCannotBeDisabled(candidate.thinkingLevelMap);
    return {
      model: keepProviderDefault ? { ...model, reasoning: false } : model,
      apiKey: this.runtime.resolveProviderApiKey(candidate.provider),
    };
  }

  buildRequestOptions(
    candidate: RoutingCandidate,
    apiKey: string | undefined,
    extra: { signal?: AbortSignal; correlation?: ResolvedCorrelationMetadata } = {},
  ): LLMRequestOptions {
    const requestOptions: LLMRequestOptions = {
      apiKey,
      maxTokens: candidate.maxTokens,
      ...(extra.signal ? { signal: extra.signal } : {}),
    };

    if (candidate.contextWindow !== undefined) {
      requestOptions.contextWindow = candidate.contextWindow;
    }
    const temperature = resolveCandidateRequestTemperature(candidate);
    if (temperature !== undefined) {
      requestOptions.temperature = temperature;
    }
    const reasoning = this.resolveReasoningLevel(candidate);
    if (reasoning) {
      requestOptions.reasoning = reasoning;
    }
    if (this.supportsFullKnobPassthrough(candidate)) {
      if (candidate.topP !== undefined) requestOptions.topP = candidate.topP;
      if (candidate.topK !== undefined) requestOptions.topK = candidate.topK;
      if (candidate.frequencyPenalty !== undefined) {
        requestOptions.frequencyPenalty = candidate.frequencyPenalty;
      }
      if (candidate.repetitionPenalty !== undefined) {
        requestOptions.repetitionPenalty = candidate.repetitionPenalty;
      }
    }

    const promptCaching = buildPromptCacheObservability({
      promptCacheStrategy: candidate.promptCacheStrategy,
      promptCacheRetention: candidate.promptCacheRetention,
      promptCacheScope: candidate.promptCacheScope,
      correlation: extra.correlation,
    });
    if (promptCaching.engaged && promptCaching.retention && promptCaching.sessionId) {
      requestOptions.cacheRetention = promptCaching.retention;
      requestOptions.sessionId = promptCaching.sessionId;
    }

    if (candidate.provider === 'openrouter') {
      if (candidate.openRouterZdrOnly) {
        requestOptions.zdr = true;
      }
      if (candidate.openRouterProviderOrder && candidate.openRouterProviderOrder.length > 0) {
        requestOptions.provider = { order: [...candidate.openRouterProviderOrder] };
      }
    }
    return requestOptions;
  }

  buildTransportContext(
    context: LLMContext,
    candidate: RoutingCandidate,
    correlation: ResolvedCorrelationMetadata | undefined,
    accounting?: LLMCallAccountingContext,
  ): LLMContext {
    const temperature = resolveCandidateRequestTemperature(candidate);
    return {
      systemPrompt: context.systemPrompt,
      messages: context.messages,
      ...(context.tools?.length ? { tools: context.tools } : {}),
      ...(context.promptCacheBoundaries
        ? { promptCacheBoundaries: context.promptCacheBoundaries }
        : {}),
      modelHint: {
        model: candidate.model,
        provider: candidate.provider,
        pin: true,
        maxTokens: candidate.maxTokens,
        ...(candidate.contextWindow !== undefined
          ? { contextWindow: candidate.contextWindow }
          : {}),
        ...(candidate.thinkingEnabled !== undefined
          ? { thinkingEnabled: candidate.thinkingEnabled }
          : {}),
        ...(candidate.thinkingEffort ? { thinkingEffort: candidate.thinkingEffort } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(candidate.topP !== undefined ? { topP: candidate.topP } : {}),
        ...(candidate.topK !== undefined ? { topK: candidate.topK } : {}),
        ...(candidate.frequencyPenalty !== undefined
          ? { frequencyPenalty: candidate.frequencyPenalty }
          : {}),
        ...(candidate.repetitionPenalty !== undefined
          ? { repetitionPenalty: candidate.repetitionPenalty }
          : {}),
      },
      ...(correlation ? { correlation } : {}),
      ...(accounting ? { accounting } : {}),
    };
  }

  buildPiContext(
    context: LLMContext,
    explicitToolContract?: ExplicitToolContract,
  ): PiContext {
    let tools = context.tools;
    if (explicitToolContract?.requiredToolName) {
      tools = context.tools?.filter(tool => tool.name === explicitToolContract.requiredToolName);
      if (tools?.length !== 1) {
        throw new Error(
          `Explicit tool schema unavailable for ${explicitToolContract.requiredToolName}`,
        );
      }
      const expectedArguments = explicitToolContract.expectedArguments;
      if (expectedArguments) {
        tools = tools.map(tool => ({
          ...tool,
          inputSchema: buildExactToolArgumentsModelSchema(expectedArguments),
        }));
      }
    } else if (explicitToolContract?.choice === 'none') {
      tools = undefined;
    }
    return {
      systemPrompt: mergeSystemContextIntoSystemPrompt(context.systemPrompt, context.messages),
      messages: contextMessagesToPiMessages(context.messages),
      ...(tools?.length ? { tools: toPiTools(tools) } : {}),
    };
  }

  applyExplicitToolChoice(
    requestOptions: LLMRequestOptions,
    context: LLMContext,
    correlation: ResolvedCorrelationMetadata | undefined,
    model: Model<any>,
  ): ExplicitToolContract | undefined {
    const contract = resolveExplicitToolContract({
      context,
      originStage: correlation?.originStage,
      modelApi: String(model.api),
    });
    if (!contract) return undefined;
    requestOptions.explicitToolContract = contract;
    if (contract.requiredToolName) requestOptions.requiredToolName = contract.requiredToolName;

    if (contract.requiredToolName) {
      // The context exposes exactly one function, so the provider-generic
      // required choice asks pi-ai to format a mandatory call without coupling
      // the runtime to a provider-specific named-tool payload.
      requestOptions.toolChoice = 'required';
      if (requiresThinkingDisabledForRequiredTools(model.api, model.baseUrl)) {
        delete requestOptions.reasoning;
        const priorOnPayload = requestOptions.onPayload;
        requestOptions.onPayload = async (payload, payloadModel) => {
          const priorResult = await priorOnPayload?.(payload, payloadModel);
          const outbound = priorResult ?? payload;
          if (!isRecord(outbound)) {
            throw new Error('Kimi Code required-tool payload must be an object');
          }
          return {
            ...outbound,
            thinking: { type: 'disabled' },
          };
        };
      }
    }
    return contract;
  }

  resolveRouteKind(candidate: RoutingCandidate): LLMProviderObservability['routeKind'] {
    if (candidate.requestBaseUrl) return 'request_base_url';
    return 'registered_model';
  }

  /**
   * Capture the true provider wire body as-sent. The hook is pass-through and
   * capture failures heal without changing or blocking the provider payload.
   */
  attachWirePayloadCapture(
    requestOptions: LLMRequestOptions,
    providerObservability: LLMProviderObservability,
    model: Model<any>,
  ): void {
    const priorOnPayload = requestOptions.onPayload;
    requestOptions.onPayload = async (payload, payloadModel) => {
      const prior = await priorOnPayload?.(payload, payloadModel);
      const sent = prior ?? payload;
      try {
        providerObservability.capturedWirePayload = captureProviderWirePayload(sent, model);
      } catch (error) {
        log.warn('Failed to capture provider wire payload', {
          error: error instanceof Error ? error.message : String(error),
          model: String(model.id),
        });
      }
      return prior;
    };
  }

  buildProviderObservability(
    candidate: RoutingCandidate,
    model: Model<any>,
    context: PiContext,
    correlation: ResolvedCorrelationMetadata | undefined,
    promptCachingOverride?: LLMPromptCacheObservability,
  ): LLMProviderObservability {
    const systemRole = resolveSystemRoleCapabilityMetadata(model);
    return {
      routeKind: this.resolveRouteKind(candidate),
      requestedProvider: candidate.provider,
      requestedModel: candidate.model,
      backendProvider: model.provider,
      backendModel: model.id,
      backendApi: model.api,
      ...(model.baseUrl ? { backendBaseUrl: model.baseUrl } : {}),
      systemRole,
      promptCaching: promptCachingOverride ?? buildPromptCacheObservability({
        promptCacheStrategy: candidate.promptCacheStrategy,
        promptCacheRetention: candidate.promptCacheRetention,
        promptCacheScope: candidate.promptCacheScope,
        correlation,
      }),
      providerWireMessages: this.toProviderWireMessages(context, systemRole),
    };
  }

  /**
   * True when this call sends a reasoning effort to a model that reasons, so
   * reasoning tokens will share the call's max_tokens with the answer.
   */
  sendsReasoning(candidate: RoutingCandidate): boolean {
    return this.sentReasoningEffort(candidate) !== undefined;
  }

  /** The effort this call sends to a reasoning model, before pi-ai's level clamp; undefined when none reaches it. */
  sentReasoningEffort(candidate: RoutingCandidate): ThinkingLevel | undefined {
    const level = this.resolveReasoningLevel(candidate);
    if (!level) return undefined;
    return resolveCandidateReasoningSupport(this.runtime, candidate).reasoning ? level : undefined;
  }

  private resolveReasoningLevel(candidate: RoutingCandidate): ThinkingLevel | undefined {
    if (candidate.thinkingEnabled === false) return undefined;
    if (candidate.thinkingEffort) return candidate.thinkingEffort;
    if (candidate.thinkingEnabled === true) return 'medium';
    return undefined;
  }

  private supportsFullKnobPassthrough(candidate: RoutingCandidate): boolean {
    return FULL_KNOB_PASSTHROUGH_PROVIDERS.has(candidate.provider)
      || !!candidate.requestBaseUrl;
  }

  private resolveOpenAICompatibleApi(candidate: RoutingCandidate): OpenAICompatibleApi {
    return candidate.apiKind ?? (candidate.promptCacheStrategy === 'openai_responses'
      ? 'openai-responses'
      : 'openai-completions');
  }

  private toProviderWireMessages(
    context: PiContext,
    systemTransport: ReturnType<typeof resolveSystemRoleCapabilityMetadata>,
  ): LLMProviderWireMessage[] {
    const messages: LLMProviderWireMessage[] = [];
    if (context.systemPrompt) {
      messages.push({
        role: systemTransport.transport === 'openai_developer'
          ? 'developer'
          : systemTransport.transport === 'google_system_instruction'
            ? 'system_instruction'
            : 'system',
        source: 'system_prompt',
        content: context.systemPrompt,
      });
    }
    for (const message of context.messages) {
      messages.push({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        source: 'message',
        content: typeof message.content === 'string'
          ? message.content
          : JSON.stringify(message.content),
      });
    }
    return messages;
  }
}
