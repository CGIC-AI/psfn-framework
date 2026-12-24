import type {
  Api,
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
import { buildCandidateModelHint } from './model-hint-routing.js';
import {
  createOpenAICompatibleEndpointModel,
  requiresThinkingDisabledForRequiredTools,
  resolveRegisteredModel,
  resolveRegisteredReasoningMetadata,
  resolveSystemRoleCapabilityMetadata,
  switchesReasoningOff,
  usesDirectZaiEndpoint,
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
import type { ExplicitToolContract } from './explicit-tool-request.js';
import { buildExactToolArgumentsModelSchema } from './explicit-tool-arguments.js';
import { resolveCandidateReasoningSupport, resolveRoutedReasoning } from './reasoning-support.js';
import { reasoningCannotBeDisabled } from './declared-reasoning.js';
import { isRecord } from '../../shared/utils/types.js';

const log = createComponentLogger('LLMClient');

const FULL_KNOB_PASSTHROUGH_PROVIDERS = new Set([
  'openrouter',
  'local_endpoint',
]);

export interface LLMRequestOptions extends SimpleStreamOptions {
  /** Runtime postcondition, deliberately separate from provider wire formatting. */
  explicitToolContract?: ExplicitToolContract;
  /** Exact tool contract paired with a provider-generic `required` choice. */
  requiredToolName?: string;
}

/** A call that may only use zero-retention endpoints was routed to a provider that cannot be told so. */
export class ZeroRetentionUnsupportedError extends Error {
  readonly code = 'zero_retention_unsupported';

  constructor(candidate: Pick<RoutingCandidate, 'provider' | 'model' | 'slotKey'>) {
    super(
      `zero_retention_unsupported: "${candidate.provider}/${candidate.model}"`
      + `${candidate.slotKey ? ` (slot "${candidate.slotKey}")` : ''} may only be called on zero-retention `
      + 'endpoints, and only an OpenRouter request can ask for them; nothing was sent. The demand comes from '
      + 'routing.zdrOnly in models.json or importProcessingRouteMode=openrouter_zdr.',
    );
    this.name = 'ZeroRetentionUnsupportedError';
  }
}

/**
 * Puts the slot's OpenRouter routing on the model, which pi sends as the body's `provider`. Only its chat
 * completions carry it, so a zero-retention demand on any other route is refused here, where every request
 * gets its model (psfn-framework-s9z49).
 */
export function withOpenRouterRouting(model: Model<any>, candidate: RoutingCandidate): Model<any> {
  const zdr = candidate.openRouterZdrOnly === true;
  if (candidate.provider !== 'openrouter' || model.api !== 'openai-completions') {
    if (zdr) throw new ZeroRetentionUnsupportedError(candidate);
    return model;
  }
  const order = candidate.openRouterProviderOrder ?? [];
  if (!zdr && order.length === 0) return model;
  return {
    ...model,
    compat: {
      ...model.compat,
      openRouterRouting: { ...(zdr ? { zdr } : {}), ...(order.length > 0 ? { order: [...order] } : {}) },
    },
  };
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
    const described = this.resolveModel(candidate);
    if (!described) {
      throw new Error(
        `Unknown model "${candidate.model}" for provider "${candidate.provider}". `
        + 'Configure the provider in providers.json or update the canonical model config in models.json.',
      );
    }
    const model = withOpenRouterRouting(described, candidate);
    if (!candidate.requestBaseUrl) {
      return { model, apiKey: this.runtime.resolveProviderApiKey(candidate.provider) };
    }
    return {
      model,
      apiKey: candidate.requestApiKeyEnv
        ? resolveOptionalCredentialReference(
          this.config.credentialVault,
          envCredential(candidate.requestApiKeyEnv),
        )
        : undefined,
    };
  }

  /** The model as this call describes it to pi-ai, or undefined when the catalogue does not list it. */
  private resolveModel(candidate: RoutingCandidate): Model<Api> | undefined {
    const effortRequested = this.resolveReasoningLevel(candidate) !== undefined;

    if (candidate.requestBaseUrl) {
      return createOpenAICompatibleEndpointModel({
        baseUrl: candidate.requestBaseUrl,
        modelId: candidate.model,
        provider: candidate.provider,
        routeLabel: candidate.provider.replace(/_/g, ' '),
        maxTokens: candidate.maxTokens,
        contextWindow: candidate.contextWindow,
        ...resolveRoutedReasoning(this.runtime, candidate, effortRequested),
        supportsVision: candidate.supportsVision ?? false,
        api: this.resolveOpenAICompatibleApi(candidate),
      });
    }

    const model = resolveRegisteredModel(this.runtime, candidate.provider, candidate.model);
    if (!model) return undefined;
    // The registered model of a card whose reasoning cannot be switched off
    // reasons; without an effort it must not send pi-ai's off control either.
    // pi-ai heeds its own catalogue there, except in the z.ai format, which
    // always sends `thinking: {type: "disabled"}` (psfn-framework-rb7v1).
    const keepProviderDefault = !effortRequested && model.reasoning && reasoningCannotBeDisabled(
      candidate.thinkingLevelMap ?? (usesDirectZaiEndpoint(model.baseUrl) ? model.thinkingLevelMap : undefined),
    );
    return keepProviderDefault ? { ...model, reasoning: false } : model;
  }

  buildRequestOptions(
    candidate: RoutingCandidate,
    apiKey: string | undefined,
    extra: { signal?: AbortSignal; correlation?: ResolvedCorrelationMetadata } = {},
  ): LLMRequestOptions {
    const requestOptions: LLMRequestOptions = {
      apiKey,
      maxTokens: candidate.maxTokens,
      // Every request carries its whole conversation. pi would otherwise let Anthropic keep a cached
      // one on its side and send only what is new: state at the provider nobody asked for, and a
      // recorded request body that is not the one that was sent.
      disableContinuation: true,
      ...(extra.signal ? { signal: extra.signal } : {}),
    };

    const temperature = resolveCandidateRequestTemperature(candidate);
    if (temperature !== undefined) {
      requestOptions.temperature = temperature;
    }
    const reasoning = this.resolveReasoningLevel(candidate);
    if (reasoning) {
      requestOptions.reasoning = reasoning;
    }
    if (this.supportsFullKnobPassthrough(candidate)) {
      // pi merges these into the body as they are named here.
      requestOptions.samplingParams = {
        ...(candidate.topP !== undefined ? { top_p: candidate.topP } : {}),
        ...(candidate.topK !== undefined ? { top_k: candidate.topK } : {}),
        ...(candidate.frequencyPenalty !== undefined ? { frequency_penalty: candidate.frequencyPenalty } : {}),
        ...(candidate.repetitionPenalty !== undefined ? { repetition_penalty: candidate.repetitionPenalty } : {}),
      };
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
    return requestOptions;
  }

  buildTransportContext(
    context: LLMContext,
    candidate: RoutingCandidate,
    correlation: ResolvedCorrelationMetadata | undefined,
    accounting?: LLMCallAccountingContext,
  ): LLMContext {
    return {
      systemPrompt: context.systemPrompt,
      messages: context.messages,
      ...(context.tools?.length ? { tools: context.tools } : {}),
      ...(context.promptCacheBoundaries
        ? { promptCacheBoundaries: context.promptCacheBoundaries }
        : {}),
      modelHint: buildCandidateModelHint(candidate),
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
    if (contract.requiredToolName) {
      requestOptions.requiredToolName = contract.requiredToolName;
      // Pi's simple interface supports auto/none only. A required call is
      // expressible on both protocols accepted by resolveExplicitToolContract.
      const disableThinking = requiresThinkingDisabledForRequiredTools(model.api, model.baseUrl);
      if (disableThinking) delete requestOptions.reasoning;
      const priorOnPayload = requestOptions.onPayload;
      requestOptions.onPayload = async (payload, payloadModel) => {
        const outbound = (await priorOnPayload?.(payload, payloadModel)) ?? payload;
        if (!isRecord(outbound)) throw new Error('Required-tool payload must be an object');
        if (model.api === 'pi-messages') {
          if (!isRecord(outbound.options)) throw new Error('Expected pi-messages request options');
          return { ...outbound, options: { ...outbound.options, toolChoice: 'required' } };
        }
        return {
          ...outbound,
          tool_choice: 'required',
          ...(disableThinking ? { thinking: { type: 'disabled' } } : {}),
        };
      };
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
   * False only when we know that the model does not reason on this call: it cannot, or the request
   * switches it off. Otherwise its reasoning tokens share the call's max_tokens with the answer.
   */
  mayReasonOnCall(candidate: RoutingCandidate): boolean {
    // Judged by the model pi-ai is handed: it decides what goes out. A registered one is the catalogue's,
    // whatever the card says.
    const model = this.resolveModel(candidate);
    if (!model?.reasoning) return !this.isKnownNotToReason(candidate);
    return this.resolveReasoningLevel(candidate) !== undefined || !switchesReasoningOff(model);
  }

  /** The card says so or, if it is silent, the catalogue does. */
  private isKnownNotToReason(candidate: RoutingCandidate): boolean {
    // `thinkingEnabled: true` also says that the model can; `false` says nothing about it.
    const declared = candidate.supportsReasoning ?? (candidate.thinkingEnabled || undefined);
    if (declared !== undefined) return !declared;
    // A generic provider's catalogue entry is made from this same card, so it knows no more.
    const isGeneric = this.config.providerRegistry?.providers.some(
      ({ id, type }) => id === candidate.provider && type === 'generic_openai',
    );
    return !isGeneric
      && resolveRegisteredReasoningMetadata(this.runtime, candidate.provider, candidate.model)?.reasoning === false;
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

  /** A routed endpoint's API. OpenRouter gets chat completions: pi has no other OpenAI API for it. */
  private resolveOpenAICompatibleApi(candidate: RoutingCandidate): OpenAICompatibleApi {
    return candidate.provider === 'openrouter' ? 'openai-completions' : candidate.apiKind ?? 'openai-completions';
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
