import { randomUUID } from 'node:crypto';
import { JSONRPCErrorException } from 'json-rpc-2.0';
import { GatewayErrors } from '../protocol.js';
import type {
  LLMChatParams,
  LLMCancelParams,
  LLMCancelResult,
  LLMCompleteParams,
  LLMDiscoverModelsParams,
  LLMDiscoverModelsResult,
  LLMEmbedParams,
  LLMInvalidateModelDiscoveryParams,
  LLMInvalidateModelDiscoveryResult,
  LLMChunkNotification,
  LLMFirstOutputNotification,
  GatewayCorrelationParams,
} from '../protocol.js';
import {
  defineAuditedMethod,
  summarizeDecodedParams,
  type AuditedMethodDescriptor,
  type GatewayMethodParams,
  type GatewayMethodResult,
  type GatewayMethodRuntime,
  type GatewayParamsDecoder,
} from './types.js';
import type { RpcParamsDecoder } from '../rpc-param-decoder.js';
import type {
  ContextMessage,
  CorrelationMetadata,
  CompletionPurpose,
  LLMUsageDetails,
  ObservabilityCallType,
} from '../../../shared/contracts/runtime.js';
import { registerAuditedDescriptors } from './register.js';
import { gatewayMethodParamDecoders } from './params.js';
import {
  inferCallType as inferCorrelationCallType,
  resolveCorrelationMetadata,
} from '../../../primitives/llm/correlation.js';
import {
  applyGatewayCapturedProviderCost,
  withGatewayLLMCostCapture,
} from '../llm-cost-capture.js';
import {
  GatewayInlineImageRetentionMissError,
  resolveGatewayInlineImageReferences,
} from '../inline-image-retention.js';
import { normalizeLLMCallAccountingContext } from '../../../primitives/llm/accounting-context.js';
import {
  parseWorkSpecWireParams,
  type LLMWorkSpecWireParams,
} from '../../../primitives/llm/work-spec-wire.js';
import { extractProviderAttemptUsageDetails } from '../../../shared/telemetry/provider-attempt-error.js';
import { hasProviderCostEvidenceConflict } from '../../../shared/telemetry/provider-cost-evidence.js';
import { stripChargeAttribution } from '../../../shared/telemetry/model-usage-attribution.js';
import { bookModelUsage } from '../../../shared/telemetry/model-usage-booking.js';
import { joinPieces } from '../../../shared/utils/join-pieces.js';
import { ModelBudgetExceededError } from '../../../primitives/llm/model-budget.js';
import { credentialRejection } from '../../../primitives/llm/error-classify.js';
import { IcpConversationCostBreakerError } from '../../../primitives/llm/icp-conversation-cost-breaker.js';
import {
  ModelCallPreemptedError,
  toModelCallPreemptedErrorData,
} from '../../../primitives/llm/model-call-gate.js';
import { runWithRequestContext } from '../../../primitives/llm/request-context.js';
import { createComponentLogger } from '../../../shared/logger.js';
import { settledOrAborted } from '../../../shared/utils/abort-signal.js';
import { abortError } from '../../../shared/utils/errors.js';
import type {
  EmbeddingProviderCallOptions,
  EmbeddingUsageProvenance,
} from '../../../shared/contracts/embedding-provider.js';
import {
  normalizeModelHint,
  OPTIONAL_MODEL_HINT_NORMALIZATION,
  UnknownModelSelectionSlotError,
} from '../../../primitives/llm/model-hint-routing.js';
import { VisionPurposeResolvedNonVisionModelError } from '../../../primitives/llm/routing.js';
import { isRecord } from '../../../shared/utils/types.js';
import {
  SENSITIVITY_LEVELS,
  type SensitivityLevel,
} from '../../../system/trust/types.js';

const log = createComponentLogger('GatewayLLM');

/**
 * Companion-side context assembly may attach transient metadata
 * (messageClass, provider observability, timestamp) to persisted messages
 * before they round-trip through llm.chat/llm.complete. The catalog decoder
 * validates the wire contract strictly, so strip those decorations before
 * validation and hand the canonical shape to the handler.
 */
function normalizeLlmMessages<P extends { messages: Array<{ role: unknown; content: unknown }> }>(
  params: unknown,
  decode: RpcParamsDecoder<P>,
): P {
  if (!isRecord(params) || !Array.isArray(params.messages)) {
    return decode(params);
  }
  const messages = params.messages.map((message: unknown) => {
    if (!isRecord(message)) return message;
    const { role, content, provenance } = message;
    const normalized: Record<string, unknown> = role === 'toolResult'
      ? {
          role,
          content,
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          isError: message.isError,
        }
      : { role, content };
    // Session history and runtime notes name no producing model; a message that names one keeps it,
    // because pi replays reasoning only to the model that produced it.
    if (role === 'assistant' && message.provider) {
      normalized.api = message.api;
      normalized.provider = message.provider;
      normalized.model = message.model;
    }
    // A runtime note stays marked as one, so that it is not taken for a Participant's tool request.
    if (message.messageClass === 'systemNote' || message.messageClass === 'internalWhisper') {
      normalized.messageClass = message.messageClass;
    }
    if (isRecord(provenance)) normalized.provenance = provenance;
    return normalized;
  });
  return decode({ ...params, messages });
}

/**
 * Re-raise gateway-side model-call gate/budget outcomes as typed JSON-RPC
 * errors so their identity survives serialization to the agent. Applied to both
 * the `llm.chat` (stream) and `llm.complete` handlers. Without the
 * ModelCallPreemptedError branch, json-rpc-2.0 flattens a preemption to a
 * generic -32603 (name lost) and the agent charges it as a provider failure,
 * eventually exhausting retries and losing the background cognition job.
 */
export async function exposeModelCallGateBlocks<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ModelBudgetExceededError) {
      throw new JSONRPCErrorException(
        error.message,
        GatewayErrors.MODEL_BUDGET_BLOCKED,
        error.event,
      );
    }
    if (error instanceof IcpConversationCostBreakerError) {
      throw new JSONRPCErrorException(
        error.message,
        GatewayErrors.ICP_CONVERSATION_COST_BLOCKED,
        error.event,
      );
    }
    if (error instanceof ModelCallPreemptedError) {
      throw new JSONRPCErrorException(
        error.message,
        GatewayErrors.MODEL_CALL_PREEMPTED,
        toModelCallPreemptedErrorData(error),
      );
    }
    const rejectedCredential = credentialRejection(error);
    if (rejectedCredential) {
      throw new JSONRPCErrorException(
        error instanceof Error ? error.message : String(error),
        GatewayErrors.MODEL_CREDENTIAL_REJECTED,
        { httpStatus: rejectedCredential.httpStatus },
      );
    }
    if (error instanceof UnknownModelSelectionSlotError) {
      // 23pp: keep the actionable fail-closed message (valid slot ids + which
      // owner file to fix) intact across the RPC boundary instead of letting
      // json-rpc-2.0 flatten it to a generic -32603.
      throw new JSONRPCErrorException(
        error.message,
        GatewayErrors.UNKNOWN_MODEL_SELECTION_SLOT,
        { slotKey: error.slotKey },
      );
    }
    if (error instanceof VisionPurposeResolvedNonVisionModelError) {
      throw new JSONRPCErrorException(
        error.message,
        GatewayErrors.VISION_PURPOSE_RESOLVED_NON_VISION_MODEL,
        {
          code: error.code,
          provider: error.provider,
          model: error.model,
          ...(error.slotKey ? { slotKey: error.slotKey } : {}),
        },
      );
    }
    throw error;
  }
}

/**
 * d8vq.2: parse an RPC-transported LLMWorkSpec fail-closed at the
 * boundary. A malformed spec is rejected as a typed JSON-RPC error BEFORE any
 * provider I/O; an absent spec is simply undefined (legacy non-work-spec calls
 * are untouched). The parsed spec is forwarded to the serving-side LLMClient so
 * its accountability guard + lane reconciliation fire in the split topology.
 *
 * fxt1: additionally re-verify a caller-asserted
 * `preemptionProtected` against the welfare-grant authority (the background-work
 * store) and STRIP it on any failure before the gate can honor it.
 */
/**
 * Provider call options for the serving LLM client: the d8vq.2 work spec plus
 * the an52.3 server-injected eligibility identity. Returns undefined when both
 * are absent so legacy no-options calls keep their exact provider call shape.
 */
function buildProviderCallOptions(
  workSpec: LLMWorkSpecWireParams | undefined,
  eligibilityCompanionId: string | undefined,
  signal?: AbortSignal,
): {
  workSpec?: LLMWorkSpecWireParams;
  eligibilityCompanionId?: string;
  signal?: AbortSignal;
} | undefined {
  if (!workSpec && !eligibilityCompanionId && !signal) return undefined;
  return {
    ...(workSpec ? { workSpec } : {}),
    ...(eligibilityCompanionId ? { eligibilityCompanionId } : {}),
    ...(signal ? { signal } : {}),
  };
}

export async function resolveRpcWorkSpec(
  raw: unknown,
  runtime: GatewayMethodRuntime,
): Promise<LLMWorkSpecWireParams | undefined> {
  if (raw === undefined || raw === null) return undefined;
  let spec: LLMWorkSpecWireParams;
  try {
    spec = parseWorkSpecWireParams(raw);
  } catch (error) {
    throw new JSONRPCErrorException(
      error instanceof Error ? error.message : 'Malformed LLMWorkSpec',
      GatewayErrors.INVALID_WORK_SPEC,
    );
  }
  return await enforceWelfareGrant(spec, runtime);
}

/**
 * fxt1: honor `preemptionProtected` only when its welfare grant
 * verifies; strip it (and always the gateway-only `welfareGrantJobId` token)
 * otherwise. Fail closed: absent verifier, absent/invalid grant id, non-welfare
 * or non-running row, wrong companion, or a verify throw all resolve to a
 * preemptable (unprotected) spec — no path forwards an unverified `true`.
 */
async function enforceWelfareGrant(
  spec: LLMWorkSpecWireParams,
  runtime: GatewayMethodRuntime,
): Promise<LLMWorkSpecWireParams> {
  // `welfareGrantJobId` is a gateway-only verification token — never forward it
  // past the boundary regardless of the outcome.
  const { welfareGrantJobId, ...forwarded } = spec;
  if (spec.preemptionProtected !== true) {
    return forwarded;
  }
  if (await verifyPreemptionGrant(spec.welfareGrantJobId, runtime)) {
    return forwarded;
  }
  const { preemptionProtected: _stripped, ...unprotected } = forwarded;
  return unprotected;
}

async function verifyPreemptionGrant(
  welfareGrantJobId: string | undefined,
  runtime: GatewayMethodRuntime,
): Promise<boolean> {
  const companionId = runtime.authenticatedCompanionId();
  if (!welfareGrantJobId || !companionId || !runtime.verifyWelfareGrant) {
    // Version skew (old agent sends no grant id), an unauthenticated call, or a
    // gateway with no verifier: cannot prove the escalation → strip. This is the
    // benign anti-starvation-lost degradation, not an error.
    log.debug('preemptionProtected asserted without a verifiable welfare grant; stripping', {
      hasGrantId: Boolean(welfareGrantJobId),
      hasCompanion: Boolean(companionId),
      hasVerifier: Boolean(runtime.verifyWelfareGrant),
    });
    return false;
  }
  try {
    return await runtime.verifyWelfareGrant(welfareGrantJobId, companionId);
  } catch (error) {
    // No swallowed errors: a verify/DB failure is surfaced to telemetry, then
    // the call proceeds preemptable (fail closed). The exception never
    // propagates to the provider path.
    log.warn('Welfare grant verification failed; stripping preemptionProtected (fail closed)', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function authorizeIcpCorrelation<P extends GatewayCorrelationParams>(
  params: P,
  runtime: GatewayMethodRuntime,
): Promise<P> {
  if (!params.icpCorrelation) return params;
  if (!runtime.authorizeIcpConversationCorrelation) {
    throw new JSONRPCErrorException(
      'ICP conversation cost correlation authorization is unavailable',
      GatewayErrors.COMPANION_ROUTING_UNAVAILABLE,
    );
  }
  return {
    ...params,
    icpCorrelation: await runtime.authorizeIcpConversationCorrelation(params.icpCorrelation),
  };
}

type CancellableLlmMethodName = 'llm.chat' | 'llm.complete' | 'llm.embed';

interface CancellableLlmMethodDescriptor {
  name: CancellableLlmMethodName;
  decode: RpcParamsDecoder<unknown>;
  handler: (
    params: unknown,
    runtime: GatewayMethodRuntime,
    signal: AbortSignal | undefined,
  ) => Promise<unknown>;
  summary: (params: unknown) => Record<string, unknown>;
}

function defineCancellableLlmMethod<K extends CancellableLlmMethodName>(definition: {
  name: K;
  decode: GatewayParamsDecoder<GatewayMethodParams<K>>;
  handler: (
    params: GatewayMethodParams<K>,
    runtime: GatewayMethodRuntime,
    signal: AbortSignal | undefined,
  ) => Promise<GatewayMethodResult<K>>;
  summary: (params: GatewayMethodParams<K>) => Record<string, unknown>;
}): CancellableLlmMethodDescriptor {
  return definition as unknown as CancellableLlmMethodDescriptor;
}

const cancellableLlmDescriptors = [
  defineCancellableLlmMethod({
    name: 'llm.chat',
    decode: (params) => normalizeLlmMessages(params, gatewayMethodParamDecoders['llm.chat']),
    handler: async (params: LLMChatParams, runtime, signal) => {
      const eligibilityCompanionId = runtime.authenticatedCompanionId();
      params = await authorizeIcpCorrelation(params, runtime);
      const workSpec = await resolveRpcWorkSpec(params.workSpec, runtime);
      const messages = resolveRetainedImageReferences(params, runtime);
      const shardRouting = resolveShardChannelRouting(params.channelId);
      const requestId = params.requestId ?? runtime.nextStreamRequestId();
      const streamId = params.streamId ?? requestId;
      const callType = params.callType ?? (shardRouting ? 'tool' : 'chat');
      const purpose = normalizePurpose(params.purpose) ?? (shardRouting ? 'shard.execution' : 'chat');
      const modelHint = normalizeModelHint(params, OPTIONAL_MODEL_HINT_NORMALIZATION);
      const accounting = normalizeLLMCallAccountingContext(params.accounting);
      const correlation = buildCorrelation({
        ...params,
        turnId: params.turnId,
        requestId,
        channelId: params.channelId,
        callType,
        originType: params.originType,
        originStage: params.originStage,
        toolName: params.toolName,
        toolCallId: params.toolCallId,
        purpose,
        telemetryVisibility: params.telemetryVisibility,
      });
      const pieces = joinPieces(text => {
        runtime.notifyRequester('llm.chunk', { requestId: streamId, text } satisfies LLMChunkNotification);
      }, () => runtime.requesterCongested());
      const captured = await withGatewayLLMCostCapture(
        async () => await exposeModelCallGateBlocks(async () => await runtime.llmProvider.stream(
          {
            systemPrompt: params.systemPrompt,
            messages,
            ...(params.tools?.length ? { tools: params.tools } : {}),
            ...(params.promptCacheBoundaries ? { promptCacheBoundaries: params.promptCacheBoundaries } : {}),
            ...(modelHint ? { modelHint } : {}),
            ...(accounting ? { accounting } : {}),
            correlation,
          },
          params.stream ? {
            onText: pieces.add,
            onFirstOutput: (observation) => {
              runtime.notifyRequester('llm.first_output', {
                requestId: streamId,
                ...observation,
              } satisfies LLMFirstOutputNotification);
            },
          } : undefined,
          // d8vq.2: forward the parsed work spec so the gateway-side LLMClient
          // enforces the accountability guard + lane reconciliation for an
          // autonomous streamed call. an52.3: eligibility identity comes from
          // the connection's authenticated companion — never from
          // agent-supplied params or correlation; absent both fields the
          // legacy no-options call shape is preserved, and the multi-companion
          // gateway's strict eligibility gate fails closed on the missing id.
          buildProviderCallOptions(workSpec, eligibilityCompanionId, signal),
        )),
      ).finally(pieces.flush);
      // Tools wait with the answer: nothing is done for half a sentence.
      await settledOrAborted(runtime.mayFinish(requestId), signal);
      throwIfCancellableLlmRequestAborted(signal);
      const response = applyGatewayCapturedProviderCost(
        captured.result,
        captured.finalAttemptProviderCostEvidence,
      );
      const mcpOutboundSensitivity = typeof params.mcpOutboundSensitivity === 'string'
        && (SENSITIVITY_LEVELS as readonly string[]).includes(params.mcpOutboundSensitivity)
        ? params.mcpOutboundSensitivity as SensitivityLevel
        : undefined;
      let shardOrigin = Boolean(shardRouting);
      if (!shardOrigin && params.channelId && runtime.resolveShardWorkloadForChannel) {
        try {
          shardOrigin = Boolean(runtime.resolveShardWorkloadForChannel(params.channelId));
        } catch (error) {
          shardOrigin = true;
          log.warn('Refusing MCP permits because turn origin could not be authenticated', {
            requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const canMintMcpPermit = Boolean(
        eligibilityCompanionId
        && params.channelId?.trim()
        && params.tools?.some(tool => tool.name === 'mcp')
        && !shardOrigin
        && workSpec === undefined,
      );
      const toolCalls = response.toolCalls.map((toolCall) => {
        if (toolCall.name !== 'mcp' || !canMintMcpPermit || !eligibilityCompanionId) {
          return toolCall;
        }
        const permit = runtime.mcpInvocationAuthority.mint({
          companionId: eligibilityCompanionId,
          modelInput: toolCall.input,
          ...(mcpOutboundSensitivity ? { outboundSensitivity: mcpOutboundSensitivity } : {}),
        });
        return permit ? { ...toolCall, gatewayMcpPermit: permit } : toolCall;
      });
      return {
        content: response.content,
        ...(response.reasoning ? { reasoning: response.reasoning } : {}),
        ...(response.reasoningReplay ? { reasoningReplay: response.reasoningReplay } : {}),
        ...(response.providerObservability ? { providerObservability: response.providerObservability } : {}),
        toolCalls,
        model: response.model,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        ...(response.usageDetails ? { usageDetails: response.usageDetails } : {}),
        stopReason: response.stopReason,
        requestId,
      };
    },
    summary: (p: LLMChatParams) => ({
      ...toShardRoutingSummary(resolveShardChannelRouting(p.channelId)),
      ...(p.companionId?.trim() ? { companionId: p.companionId.trim() } : {}),
      model: p.model,
      stream: p.stream,
      ...toSummaryCorrelation(buildCorrelation({
        ...p,
        turnId: p.turnId,
        requestId: p.requestId,
        channelId: p.channelId,
        callType: p.callType ?? (resolveShardChannelRouting(p.channelId) ? 'tool' : 'chat'),
        originType: p.originType,
        originStage: p.originStage,
        toolName: p.toolName,
        toolCallId: p.toolCallId,
        purpose: normalizePurpose(p.purpose) ?? (resolveShardChannelRouting(p.channelId) ? 'shard.execution' : 'chat'),
        telemetryVisibility: p.telemetryVisibility,
      })),
    }),
  }),
  defineCancellableLlmMethod({
    name: 'llm.complete',
    decode: (params) => normalizeLlmMessages(params, gatewayMethodParamDecoders['llm.complete']),
    handler: async (params: LLMCompleteParams, runtime, signal) => {
      const eligibilityCompanionId = runtime.authenticatedCompanionId();
      params = await authorizeIcpCorrelation(params, runtime);
      const workSpec = await resolveRpcWorkSpec(params.workSpec, runtime);
      const messages = resolveRetainedImageReferences(params, runtime);
      const shardRouting = resolveShardChannelRouting(params.channelId);
      const inferredCallType = inferCallType(params.purpose, params.channelId);
      const modelHint = normalizeModelHint(params, OPTIONAL_MODEL_HINT_NORMALIZATION);
      const accounting = normalizeLLMCallAccountingContext(params.accounting);
      const correlation = buildCorrelation({
        ...params,
        turnId: params.turnId,
        requestId: params.requestId ?? params.turnId,
        channelId: params.channelId,
        callType: params.callType ?? (shardRouting && inferredCallType === 'chat'
          ? 'tool'
          : inferredCallType),
        originType: params.originType,
        originStage: params.originStage,
        toolName: params.toolName,
        toolCallId: params.toolCallId,
        purpose: params.purpose,
        telemetryVisibility: params.telemetryVisibility,
      });
      const captured = await withGatewayLLMCostCapture(
        async () => await exposeModelCallGateBlocks(async () => await runtime.llmProvider.complete(
          {
            systemPrompt: params.systemPrompt,
            messages,
            ...(params.videoInput ? { videoInput: params.videoInput } : {}),
            ...(params.promptCacheBoundaries ? { promptCacheBoundaries: params.promptCacheBoundaries } : {}),
            ...(modelHint ? { modelHint } : {}),
            ...(accounting ? { accounting } : {}),
            correlation,
          },
          params.purpose,
          // d8vq.2 work spec + an52.3 server-injected eligibility identity;
          // see llm.chat above.
          buildProviderCallOptions(workSpec, eligibilityCompanionId, signal),
        )),
      );
      throwIfCancellableLlmRequestAborted(signal);
      const response = applyGatewayCapturedProviderCost(
        captured.result,
        captured.finalAttemptProviderCostEvidence,
      );
      return {
        content: response.content,
        ...(response.reasoning ? { reasoning: response.reasoning } : {}),
        ...(response.providerObservability ? { providerObservability: response.providerObservability } : {}),
        model: response.model,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        ...(response.usageDetails ? { usageDetails: response.usageDetails } : {}),
        stopReason: response.stopReason,
      };
    },
    summary: (p: LLMCompleteParams) => ({
      ...toShardRoutingSummary(resolveShardChannelRouting(p.channelId)),
      ...(p.companionId?.trim() ? { companionId: p.companionId.trim() } : {}),
      purpose: p.purpose,
      ...toSummaryCorrelation(buildCorrelation({
        ...p,
        turnId: p.turnId,
        requestId: p.requestId ?? p.turnId,
        channelId: p.channelId,
        callType: p.callType ?? (() => {
          const shardRouting = resolveShardChannelRouting(p.channelId);
          const inferred = inferCallType(p.purpose, p.channelId);
          if (shardRouting && inferred === 'chat') return 'tool';
          return inferred;
        })(),
        originType: p.originType,
        originStage: p.originStage,
        toolName: p.toolName,
        toolCallId: p.toolCallId,
        purpose: p.purpose,
        telemetryVisibility: p.telemetryVisibility,
      })),
    }),
  }),
  defineCancellableLlmMethod({
    name: 'llm.embed',
    decode: gatewayMethodParamDecoders['llm.embed'],
    // zn2iy: route llm.embed through the SAME governed cancellation registry as
    // llm.chat/llm.complete so an aborted or disconnected agent connection tears
    // down the upstream embedding provider instead of leaving a zombie that
    // finishes and records cost after the caller is gone. Connection close fires
    // the registry's abortAll (the dominant split-runtime protection, needing no
    // caller signal); an explicit caller abort additionally routes llm.cancel.
    handler: async (params: LLMEmbedParams, runtime, signal): Promise<{ embeddings: number[][] }> => {
      const startedAtMs = Date.now();
      const logicalCallId = `embedding:${randomUUID()}`;
      const recordsUsageInternally = embeddingRecordsUsageInternally(runtime);
      const nativeParams = stripChargeAttribution(params);
      const usageProvenance = nativeParams.usageProvenance;
      const correlation = buildCorrelation({
        ...nativeParams,
        ...(usageProvenance ?? {}),
        callType: usageProvenance?.callType ?? nativeParams.callType ?? 'memory',
        purpose: usageProvenance?.purpose ?? nativeParams.purpose ?? 'embedding',
        originType: usageProvenance?.originType ?? nativeParams.originType ?? 'memory',
        originStage: usageProvenance?.originStage ?? nativeParams.originStage ?? 'embedding',
      });
      let result: EmbeddingBatchProviderUsageResult;
      try {
        result = await runWithRequestContext(
          correlation,
          async () => await embedBatchWithProviderUsage(
            runtime,
            params.texts,
            signal,
            usageProvenance,
          ),
        );
      } catch (error) {
        if (!recordsUsageInternally) {
          recordEmbeddingUsage(
            runtime,
            nativeParams,
            logicalCallId,
            startedAtMs,
            'failure',
            extractProviderAttemptUsageDetails(error),
            error,
          );
        }
        throw error;
      }
      // zn2iy: a provider that ignores the signal can resolve under an already-
      // aborted request. Surface the cancellation BEFORE recording success so no
      // late success/cost telemetry is written for a request whose caller is
      // gone (embed takes no ICP reservation, so there is nothing to strand).
      throwIfCancellableLlmRequestAborted(signal);
      if (!recordsUsageInternally) {
        recordEmbeddingUsage(
          runtime,
          nativeParams,
          logicalCallId,
          startedAtMs,
          'success',
          result.usageDetails,
        );
      }
      return { embeddings: result.embeddings.map(e => Array.from(e)) };
    },
    summary: (p: LLMEmbedParams) => ({ textCount: p.texts.length }),
  }),
];

const llmDescriptors: AuditedMethodDescriptor[] = [
  defineAuditedMethod({
    // oetdv: route llm.cancel through the same audited wrapper as its siblings
    // (audit-then-act, real durationMs, runtime-health tracking, durable audit
    // even under an audit-store outage) instead of the previous raw addMethod
    // that acted first and fired-and-forgot the audit. The summary lifts the
    // cancellationId into the audit row so the record identifies what was
    // killed, and invalid input throws a typed JSON-RPC error inside the
    // GatewayErrors block rather than a bare Error flattened to code 0.
    name: 'llm.cancel',
    decode: gatewayMethodParamDecoders['llm.cancel'],
    handler: async (params: LLMCancelParams, runtime): Promise<LLMCancelResult> => {
      try {
        return { cancelled: runtime.llmRequestCancellation.cancel(params.cancellationId) };
      } catch (error) {
        throw new JSONRPCErrorException(
          error instanceof Error ? error.message : 'Invalid llm.cancel request',
          GatewayErrors.INVALID_LLM_CANCELLATION,
        );
      }
    },
    summary: (params: LLMCancelParams) => ({ cancellationId: params.cancellationId }),
  }),
  defineAuditedMethod({
    name: 'llm.discover_models',
    decode: gatewayMethodParamDecoders['llm.discover_models'],
    handler: async (_params: LLMDiscoverModelsParams, runtime): Promise<LLMDiscoverModelsResult> => {
      const discovery = requireModelDiscovery(runtime);
      return {
        models: await discovery.getAvailableModels(),
      };
    },
  }),
  defineAuditedMethod({
    name: 'llm.invalidate_model_discovery',
    decode: gatewayMethodParamDecoders['llm.invalidate_model_discovery'],
    handler: async (
      _params: LLMInvalidateModelDiscoveryParams,
      runtime,
    ): Promise<LLMInvalidateModelDiscoveryResult> => {
      const discovery = requireModelDiscovery(runtime);
      discovery.invalidateCache();
      return { success: true };
    },
  }),
];

export function registerLLMMethods(runtime: GatewayMethodRuntime): void {
  for (const descriptor of cancellableLlmDescriptors) {
    runtime.target.addMethod(descriptor.name, (params: unknown) => {
      let cancellationId: string | undefined;
      try {
        const decoded = descriptor.decode(params);
        cancellationId = isRecord(decoded)
          ? (decoded as { cancellationId?: string }).cancellationId
          : undefined;
      } catch {
        cancellationId = undefined;
      }
      return runtime.llmRequestCancellation.run(cancellationId, signal => {
        const auditedHandler = runtime.audited(
          descriptor.name,
          (raw: unknown) => descriptor.handler(descriptor.decode(raw), runtime, signal),
          (raw: unknown) => summarizeDecodedParams(descriptor.decode, descriptor.summary, raw),
        );
        return auditedHandler(params);
      });
    });
  }
  registerAuditedDescriptors(runtime, llmDescriptors);
}

function throwIfCancellableLlmRequestAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw abortError(signal.reason, 'Gateway LLM request aborted');
}

function resolveRetainedImageReferences(
  params: LLMChatParams | LLMCompleteParams,
  runtime: GatewayMethodRuntime,
): ContextMessage[] {
  try {
    const resolved = resolveGatewayInlineImageReferences(
      params.messages,
      runtime.inlineImageRetention,
      params.turnId,
    );
    // The gateway wire admits structured provider blocks while the legacy
    // LLMContext contract still types `content` as text-only.
    return resolved as unknown as ContextMessage[];
  } catch (error) {
    if (error instanceof GatewayInlineImageRetentionMissError) {
      throw new JSONRPCErrorException(error.message, GatewayErrors.INLINE_IMAGE_RETENTION_MISS);
    }
    throw error;
  }
}

function requireModelDiscovery(
  runtime: GatewayMethodRuntime,
): NonNullable<GatewayMethodRuntime['modelDiscovery']> {
  if (!runtime.modelDiscovery) {
    throw new JSONRPCErrorException(
      'Gateway model discovery is unavailable.',
      GatewayErrors.MODEL_DISCOVERY_UNCONFIGURED,
    );
  }
  return runtime.modelDiscovery;
}

function buildCorrelation(params: GatewayCorrelationParams & {
  callType: ObservabilityCallType;
  purpose: string;
  telemetryVisibility?: CorrelationMetadata['telemetryVisibility'];
}): CorrelationMetadata {
  return resolveCorrelationMetadata(
    {
      ...params,
      callType: params.callType,
      purpose: params.purpose,
      ...(params.telemetryVisibility ? { telemetryVisibility: params.telemetryVisibility } : {}),
    },
    undefined,
    params.purpose === 'chat' ? 'chat' : 'background',
  );
}

function inferCallType(
  purpose: CompletionPurpose,
  channelId: string | undefined,
): ObservabilityCallType {
  return inferCorrelationCallType(purpose, channelId);
}

interface EmbeddingBatchProviderUsageResult {
  embeddings: Float32Array[];
  usageDetails?: LLMUsageDetails;
}

function embeddingRecordsUsageInternally(runtime: GatewayMethodRuntime): boolean {
  return (runtime.embeddingService as { recordsModelUsageInternally?: unknown })
    .recordsModelUsageInternally === true;
}

async function embedBatchWithProviderUsage(
  runtime: GatewayMethodRuntime,
  texts: string[],
  signal: AbortSignal | undefined,
  usageProvenance?: EmbeddingUsageProvenance,
): Promise<EmbeddingBatchProviderUsageResult> {
  const provider = runtime.embeddingService as GatewayMethodRuntime['embeddingService'] & {
    embedBatchWithUsage?: (
      input: string[],
      options?: EmbeddingProviderCallOptions,
    ) => Promise<EmbeddingBatchProviderUsageResult>;
  };
  const options: EmbeddingProviderCallOptions | undefined = signal || usageProvenance
    ? {
        ...(signal ? { signal } : {}),
        ...(usageProvenance ? { usageProvenance } : {}),
      }
    : undefined;
  if (provider.embedBatchWithUsage) {
    return await provider.embedBatchWithUsage(texts, options);
  }
  return { embeddings: await provider.embedBatch(texts, options) };
}

function recordEmbeddingUsage(
  runtime: GatewayMethodRuntime,
  params: LLMEmbedParams,
  logicalCallId: string,
  startedAtMs: number,
  status: 'success' | 'failure',
  usageDetails?: LLMUsageDetails,
  error?: unknown,
): void {
  const recorder = runtime.modelUsageRecorder;
  if (!recorder) return;
  const usageProvenance = params.usageProvenance;
  const completedAtMs = Date.now();
  const embeddingMetadata = runtime.embeddingService as unknown as { kind?: unknown; model?: unknown };
  const provider = typeof embeddingMetadata.kind === 'string'
    ? embeddingMetadata.kind
    : 'embedding';
  const model = typeof embeddingMetadata.model === 'string'
    ? embeddingMetadata.model
    : `dims:${runtime.embeddingService.dims}`;
  bookModelUsage(recorder, {
    logicalCallId,
    attempt: 1,
    recordedAtMs: completedAtMs,
    startedAtMs,
    completedAtMs,
    durationMs: Math.max(0, completedAtMs - startedAtMs),
    status,
    settlement: usageDetails
      ? (hasProviderCostEvidenceConflict(usageDetails.raw) ? 'partial' : 'complete')
      : 'unknown',
    callKind: 'embedding',
    telemetryVisibility: params.telemetryVisibility === 'companion_private'
      ? 'companion_private'
      : 'operator_visible',
    attribution: {
      ...(params.companionId ? { companionId: params.companionId } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.channelId ? { channelId: params.channelId } : {}),
      ...(params.channelType ? { channelType: params.channelType } : {}),
      callType: usageProvenance?.callType ?? params.callType ?? 'memory',
      purpose: usageProvenance?.purpose ?? params.purpose ?? 'embedding',
      originType: usageProvenance?.originType ?? params.originType ?? 'memory',
      originStage: usageProvenance?.originStage ?? params.originStage ?? 'embedding',
      service: usageProvenance?.service ?? params.service ?? 'memory',
      process: usageProvenance?.process ?? params.process ?? 'embedding',
      ...(params.turnId ? { turnId: params.turnId } : {}),
      ...(params.requestId ? { requestId: params.requestId } : {}),
      ...(params.toolName ? { toolName: params.toolName } : {}),
      ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
      ...(params.shardId ? { shardId: params.shardId } : {}),
      ...(params.subagentId ? { subagentId: params.subagentId } : {}),
      ...(params.conversationId ? { conversationId: params.conversationId } : {}),
      ...(params.rootInitiationId ? { rootInitiationId: params.rootInitiationId } : {}),
      ...(usageProvenance?.runtimeLaneClass
        ? { runtimeLaneClass: usageProvenance.runtimeLaneClass }
        : {}),
      ...(usageProvenance?.workloadType
        ? { workloadType: usageProvenance.workloadType }
        : (params.workloadType ? { workloadType: params.workloadType } : {})),
      ...(usageProvenance?.workloadId
        ? { workloadId: usageProvenance.workloadId }
        : (params.workloadId ? { workloadId: params.workloadId } : {})),
    },
    provider,
    model,
    requestedProvider: provider,
    requestedModel: model,
    inputTokens: usageDetails?.input ?? 0,
    outputTokens: usageDetails?.output ?? 0,
    cacheReadTokens: usageDetails?.cacheRead ?? 0,
    cacheWriteTokens: usageDetails?.cacheWrite ?? 0,
    totalTokens: usageDetails?.totalTokens ?? 0,
    ...(usageDetails?.cost ? { providerCost: usageDetails.cost } : {}),
    ...(error
      ? {
          errorCode: error instanceof Error ? error.name : 'EmbeddingError',
          errorMessage: error instanceof Error ? error.message : String(error),
        }
      : {}),
    metadata: {
      textCount: params.texts.length,
      totalInputChars: params.texts.reduce((total, text) => total + text.length, 0),
      dims: runtime.embeddingService.dims,
      ...(usageDetails?.raw ? { rawUsage: usageDetails.raw } : {}),
    },
  });
}

function toSummaryCorrelation(
  correlation: CorrelationMetadata,
): Record<string, unknown> {
  return {
    ...(correlation.turnId ? { turnId: correlation.turnId } : {}),
    ...(correlation.requestId ? { requestId: correlation.requestId } : {}),
    ...(correlation.channelId ? { channelId: correlation.channelId } : {}),
    callType: correlation.callType,
    ...(correlation.originType ? { originType: correlation.originType } : {}),
    ...(correlation.originStage ? { originStage: correlation.originStage } : {}),
    ...(correlation.toolName ? { toolName: correlation.toolName } : {}),
    ...(correlation.toolCallId ? { toolCallId: correlation.toolCallId } : {}),
    purpose: correlation.purpose,
  };
}

function resolveShardChannelRouting(
  channelId: string | undefined,
): { shardId: string } | null {
  const normalized = channelId?.trim();
  if (!normalized || !normalized.startsWith('shard:')) {
    return null;
  }

  const shardId = normalized.slice('shard:'.length).trim();
  if (!shardId) {
    throw new Error('Shard channel routing requires a non-empty shard identifier.');
  }
  return { shardId };
}

function toShardRoutingSummary(
  shardRouting: { shardId: string } | null,
): Record<string, string> {
  if (!shardRouting) {
    return {};
  }
  return {
    routingTarget: 'shard',
    shardId: shardRouting.shardId,
  };
}

function normalizePurpose(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
