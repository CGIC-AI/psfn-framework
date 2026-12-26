import { replaceAgentTranscript, type AgentMessage } from '../../../../boundary/pi-agent/index.js';
import { isAgentRunActive } from '../../../../boundary/pi-agent/agent-loop-patch.js';
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai';
import { enforceUntrustedCompactionGuard } from '../../../identity/prompt-composer.js';
import {
  formatAttributedSystemContent,
  formatGroupUserMessageContent,
} from '../../../session/entry-attribution.js';
import { runWithVisionToolRequestContext } from '../../../../primitives/images/request-context.js';
import { runWithRequestContext } from '../../../../primitives/llm/request-context.js';
import {
  contextMessagesToPiMessages,
} from '../../../../primitives/llm/message-conversion.js';
import type {
  AgentResponse,
  CorrelationMetadata,
  LLMCapturedProviderWirePayload,
  ObservabilityCallType,
  RuntimeFallbackProvenance,
  RuntimeFallbackStrategy,
  SubstrateMessage,
  TurnID,
  TurnUsage,
} from '../../../../shared/contracts/runtime.js';
import { createComponentLogger } from '../../../../shared/logger.js';
import { sanitizeDiagnosticText } from '../../../../shared/diagnostics/redaction.js';
import { toErrorMessage } from '../../../../shared/utils/errors.js';
import { monotonicEpochNowMs } from '../../../../shared/telemetry/turn-performance.js';
import type { TurnSnapshot, TurnPromptResponseSnapshot } from '../../../turns/snapshot.js';
import { MESSAGE_CLASSES } from '../../message-classes.js';
import type { SystemNoteMessage } from '../../messages.js';
import type { ToolTurnOutcome } from '../tool-runtime-contracts.js';
import {
  cloneObservedAdaptiveToolSnapshot,
  readActiveTurnToolSchemas,
} from '../turn-tool-context.js';
import {
  buildRuntimeDatetimeContradictionSystemNote,
  buildRuntimeDatetimeCorrectionNote,
  buildRuntimeDatetimeDetectionContext,
  detectRuntimeDatetimeContradiction,
  isDoubtAboutSomethingElse,
} from '../runtime-datetime-contradiction-guard.js';
import {
  dropPseudoToolCallsBeforeTools,
  findUnmadeToolCalls,
  joinReplyParts,
  rewriteReplyParts,
  type ReplyPart,
} from '../reply-parts.js';
import { resolveAppearanceContextFromTemplateVariables } from '../runtime-context.js';
import { RUNTIME_FALLBACK_NOTICE_TEMPLATES } from '../../../../shared/runtime-fallback-provenance.js';
import { sanitizePersistedReasoningText } from '../turn-records.js';
import {
  buildPersistedVisionUnavailableUserContent,
  buildTurnUserContent,
  countVisionTurnImageInputs,
  currentPhotoSources,
  hasVisionTurnInputs,
} from '../vision-attachments.js';
import {
  buildMoaPrompt,
  resolveMoaSettings,
  runMoaTurn,
} from '../moa-turn.js';
import type { TurnExecutionObservability } from './observability.js';
import {
  rebuildProviderWireMessagesForPrompt,
} from './prompt-invocation-history.js';
import type { TurnExecutionRuntime, TurnSessionIdentity } from './contracts.js';
import { runCorrectivePromptLifecycle } from './corrective-prompt-lifecycle.js';
import {
  buildPseudoToolCallCorrectionNote,
  PSEUDO_TOOL_CALL_CORRECTION,
  takeStreamedText,
} from '../../pseudo-tool-call-guard.js';
import {
  buildMissingImageToolCorrectionContent,
  detectsUnbackedSelfieRoleplay,
  hasImageGenerationToolCallInTurn,
  rejectsMissingImageAttachmentClaim,
} from '../../../../primitives/images/attachment-claim-guard.js';
import { listPendingPaidDeliverables } from '../../../../shared/paid-deliverable-tracking.js';
import { CANONICAL_FIRST_PARTY_TOOL_SURFACES } from '../../tool-surface/registry.js';
import type { CapturedSessionReads } from '../../../session/manager/captured-session-owner.js';
import { isIntakeEnforcingMode } from '../../../../system/config/intake-policy-config.js';
import {
  resolveVisionTurnDeadlineAt,
  runWithVisionTurnTimeout,
  VISION_TURN_TIMEOUT_MS,
} from './vision-turn-deadline.js';
import type { StagedTurnPerception } from './perception-staging.js';

const log = createComponentLogger('SubstrateAgent');
const VISION_RECOVERY_REPLAY_MAX_ATTEMPTS = 3;
const RUNTIME_FALLBACK_MODEL = 'runtime-fallback';
const observedProviderModels = new Set<string>();
const VISION_CONTENT_BUILD_FAILURE_DIAGNOSTIC = 'Vision content build failed.';
const VISION_PROMPT_FAILURE_DIAGNOSTIC = 'Vision prompt failed.';
const VISION_RECOVERY_FAILURE_DIAGNOSTIC = 'Vision recovery replay failed.';
type RuntimeContradictionDiagnostic = NonNullable<
NonNullable<AgentResponse['metadata']['diagnostics']>['runtimeContradiction']
>;

export interface AgentInvocationMutableState {
  turnMessages: AgentMessage[];
  turnStartMessageIndex: number | null;
  /** A call to one of these that the model writes as text is not shown to anybody. */
  registeredToolNames: readonly string[];
  /** What a reader has seen of the first run's words, once it has ended. Any other run corrects it. */
  firstReply?: string;
}

export interface AgentInvocationResult {
  firstTokenAt: number | null;
  turnMessages: AgentMessage[];
  turnUsage: TurnUsage;
  responseModel: string;
  /** The parts of her reply, for the checks that follow. */
  replyParts: ReplyPart[];
  fallbackDiagnostics: AgentResponse['metadata']['diagnostics'] | undefined;
  runtimeContradictionDiagnostics: NonNullable<AgentResponse['metadata']['diagnostics']> | undefined;
  runtimeFallbackProvenance?: RuntimeFallbackProvenance;
  turnIntent: string | null;
  persistedUserMessageContent?: string;
}

/** Observability stage of the one corrective prompt after a pseudo tool call. */
const PSEUDO_TOOL_CALL_CORRECTION_STAGE = 'agent.turn.pseudo_tool_call_correction';
/** Observability stage of the one corrective prompt after an unbacked image claim or selfie roleplay. */
const IMAGE_TOOL_CORRECTION_STAGE = 'agent.turn.image_tool_correction';

function buildPromptMessage(
  message: SubstrateMessage,
  speakerRole: 'user' | 'system',
  content: UserMessage['content'],
): UserMessage | SystemNoteMessage {
  // A private ICP trigger is an internal instruction that asks the companion
  // to produce the first peer-facing message. Keep its durable actor
  // attribution as system-owned, but put the instruction in the provider's
  // user lane. Otherwise an empty/new companion channel can produce an
  // assistant-only transcript, which OpenAI-compatible providers may reject.
  if (message.routing?.privateTurnTrigger === true) {
    return {
      role: 'user',
      content: typeof content === 'string'
        ? formatAttributedSystemContent(content, message.authorName)
        : content,
      timestamp: Date.now(),
    } satisfies UserMessage;
  }

  if (speakerRole !== 'system') {
    return {
      role: 'user',
      content: formatCurrentTurnUserContentForPrompt(message, content),
      timestamp: Date.now(),
    } satisfies UserMessage;
  }

  if (typeof content !== 'string') {
    return {
      role: 'user',
      content,
      timestamp: Date.now(),
    } satisfies UserMessage;
  }

  return {
    role: 'custom',
    type: 'systemNote',
    messageClass: MESSAGE_CLASSES.systemNote,
    content: formatAttributedSystemContent(content, message.authorName),
    timestamp: Date.now(),
  } satisfies SystemNoteMessage;
}

function shouldRenderCurrentTurnGroupAttribution(message: SubstrateMessage): boolean {
  if (message.isDirectMessage === true) return false;
  if (message.isDirectMessage === false) return true;
  const explicitChannelVisibility = message.routing?.channelPrivacy;
  return explicitChannelVisibility !== undefined && explicitChannelVisibility !== 'private';
}

function formatCurrentTurnUserContentForPrompt(
  message: SubstrateMessage,
  content: string,
): string;
function formatCurrentTurnUserContentForPrompt(
  message: SubstrateMessage,
  content: UserMessage['content'],
): UserMessage['content'];
function formatCurrentTurnUserContentForPrompt(
  message: SubstrateMessage,
  content: UserMessage['content'],
): UserMessage['content'] {
  if (!shouldRenderCurrentTurnGroupAttribution(message)) return content;
  const attribution = {
    authorId: message.authorId,
    authorName: message.authorName,
    source: message.channelType,
  };
  if (typeof content === 'string') {
    return formatGroupUserMessageContent(content, attribution);
  }

  const firstTextIndex = content.findIndex(block => block.type === 'text');
  if (firstTextIndex < 0) {
    return [
      { type: 'text', text: formatGroupUserMessageContent('', attribution) },
      ...content,
    ];
  }

  return content.map((block, index) => {
    if (index !== firstTextIndex || block.type !== 'text') return block;
    return {
      ...block,
      text: formatGroupUserMessageContent(block.text, attribution),
    };
  });
}

function accumulateProviderCacheUsage(
  messages: AgentMessage[],
): { cacheReadTokens: number; cacheWriteTokens: number } | null {
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let assistantMessages = 0;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    // Loose read: runtime-fallback and test-fixture assistant messages may
    // omit usage even though the wire type declares it.
    const usage = (message as { usage?: AssistantMessage['usage'] }).usage;
    if (!usage) continue;
    assistantMessages += 1;
    cacheReadTokens += Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0;
    cacheWriteTokens += Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : 0;
  }
  if (assistantMessages === 0) return null;
  return { cacheReadTokens, cacheWriteTokens };
}

function readAssistantReasoning(message: AssistantMessage | null): string | undefined {
  if (!message || !Array.isArray(message.content)) return undefined;
  const reasoningBlocks: string[] = [];
  for (const block of message.content) {
    if ((block as { type?: unknown }).type !== 'thinking') {
      continue;
    }
    const thinking = (block as { thinking?: unknown }).thinking;
    if (typeof thinking === 'string' && thinking.trim().length > 0) {
      reasoningBlocks.push(thinking.trim());
    }
  }
  const reasoning = reasoningBlocks.join('\n\n');
  return sanitizePersistedReasoningText(reasoning);
}

function countAssistantToolCalls(message: AssistantMessage | null): number | undefined {
  if (!message || !Array.isArray(message.content)) return undefined;
  const count = message.content.filter((block: unknown) => (
    typeof block === 'object'
    && block !== null
    && (block as { type?: unknown }).type === 'toolCall'
  )).length;
  return count > 0 ? count : undefined;
}

function buildPromptResponseSnapshot(input: {
  assistantMessage: AssistantMessage | null;
  content: string;
  model: string | null;
  stopReason?: string;
}): TurnPromptResponseSnapshot {
  const reasoning = readAssistantReasoning(input.assistantMessage);
  const toolCallCount = countAssistantToolCalls(input.assistantMessage);
  return {
    content: input.content,
    ...(input.model ? { model: input.model } : {}),
    ...(input.assistantMessage?.stopReason
      ? { stopReason: input.assistantMessage.stopReason }
      : input.stopReason
        ? { stopReason: input.stopReason }
        : {}),
    ...(input.assistantMessage?.errorMessage
      ? { errorMessage: sanitizeDiagnosticText(input.assistantMessage.errorMessage) }
      : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(toolCallCount !== undefined ? { toolCallCount } : {}),
  };
}

function stringifyPromptContentForSnapshot(
  content: UserMessage['content'],
  persistedUserContent?: string,
): string {
  if (persistedUserContent !== undefined) {
    return persistedUserContent;
  }
  if (typeof content === 'string') {
    return content;
  }
  return content
    .map((block) => {
      if (block.type === 'text') {
        return block.text;
      }
      return `[${block.type}]`;
    })
    .join('\n\n');
}

function countImageAttachments(message: SubstrateMessage): number {
  return message.attachments?.filter((attachment) => {
    const type = attachment.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    return type.startsWith('image/')
      || /\.(?:png|jpe?g|gif|webp|bmp|avif)(?:[?#].*)?$/i.test(attachment.name)
      || /\.(?:png|jpe?g|gif|webp|bmp|avif)(?:[?#].*)?$/i.test(attachment.url);
  }).length ?? 0;
}

function buildVisionUnavailablePromptContent(input: {
  message: SubstrateMessage;
}): UserMessage['content'] {
  const imageCount = countImageAttachments(input.message);
  const semanticText = input.message.content.trim();
  const note = [
    '[Runtime note]',
    `The current Participant turn included ${imageCount || 'one or more'} image attachment(s), but runtime image inspection failed for this turn.`,
    'You cannot reliably see the current image contents.',
    'Do not pretend you saw them.',
    'Reply to the Participant from the text that is available, acknowledge that image inspection failed, and ask them to resend the image if visual details matter.',
    'Vision pipeline status: unavailable after runtime inspection attempts.',
  ].join(' ');

  return semanticText.length > 0
    ? `${note}\n\nParticipant text: ${semanticText}`
    : note;
}

function buildVisionUnavailableAssistantReply(message: SubstrateMessage): string {
  // Fixed runtime-authored notice templates (psfn-framework-zagpk): the
  // wording lives in shared/runtime-fallback-provenance.ts so the CogSec
  // memory-candidacy gate can key on the same signature phrase and keep
  // runtime-authored fallback text out of companion self-report memory.
  const hasText = message.content.trim().length > 0;
  return hasText
    ? RUNTIME_FALLBACK_NOTICE_TEMPLATES.visionUnavailableWithText
    : RUNTIME_FALLBACK_NOTICE_TEMPLATES.visionUnavailableImageOnly;
}

function buildRuntimeFallbackProvenance(
  strategy: RuntimeFallbackStrategy,
): RuntimeFallbackProvenance {
  return {
    schemaVersion: 1,
    authoredBy: 'runtime',
    model: RUNTIME_FALLBACK_MODEL,
    strategy,
  };
}

/**
 * End the turn with a reply the runtime wrote itself. Whoever reads or hears the
 * reply live follows the deltas and never gets the final message, so it is
 * streamed too, as a paragraph of its own after what she has written.
 */
function appendRuntimeFallbackAssistantMessage(
  runtime: TurnExecutionRuntime,
  channelId: string,
  correlation: CorrelationMetadata,
  { turnStartMessageIndex, registeredToolNames }: AgentInvocationMutableState,
  content: string,
): void {
  const hasWritten = runtime.agent.state.messages.slice(turnStartMessageIndex ?? 0).some(written => (
    written.role === 'assistant' && written.content.some(block => (
      block.type === 'text' && takeStreamedText(block.text, registeredToolNames).trim().length > 0
    ))
  ));
  const message: AssistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: content }],
    api: 'runtime',
    provider: 'runtime',
    model: RUNTIME_FALLBACK_MODEL,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
  runtime.agent.state.messages = [...runtime.agent.state.messages, message];
  void runtime.eventBus.emit('agent.stream.delta', {
    ...runtime.withCorrelationPurpose(correlation, 'agent.turn.runtime_fallback'),
    channelId,
    text: hasWritten ? `\n\n${content}` : content,
  });
}

export async function invokeAgentForTurn(input: {
  runtime: TurnExecutionRuntime;
  message: SubstrateMessage;
  turnSessionIdentity: TurnSessionIdentity;
  context: Awaited<ReturnType<CapturedSessionReads['buildContext']>>;
  authoritativeSystemPrompt: string;
  providerSystemPrompt: string;
  piMessages: ReturnType<typeof contextMessagesToPiMessages>;
  startTime: number;
  promptStageStart: number;
  turnId: TurnID;
  requestId: string;
  taskKind: string | undefined;
  turnCallType: ObservabilityCallType;
  turnCorrelationBase: CorrelationMetadata;
  viewerRequestContext: Partial<CorrelationMetadata>;
  baseVisionToolRequestContext: {
    userMessageText: string;
    imageAttachmentUrls: string[];
  };
  toolTurnOutcome: ToolTurnOutcome;
  turnSnapshot: TurnSnapshot;
  templateVariables: Record<string, string>;
  speakerRole: 'user' | 'system';
  mutableState: AgentInvocationMutableState;
  /**
   * lpxg3.1: perception already staged before pre-turn retrieval. When present
   * the vision review is NOT re-run here — the staged build (or its failure) is
   * reused, so the vision model is called exactly once per turn.
   */
  stagedPerception?: StagedTurnPerception | null;
  observability: Pick<
    TurnExecutionObservability,
    'emitObservedTurnStage' | 'emitPerformanceStage' | 'emitTurnSnapshotInBackground' | 'emitTurnSnapshot'
  >;
}): Promise<AgentInvocationResult> {
  const {
    runtime,
    message,
    turnSessionIdentity,
    context,
    authoritativeSystemPrompt,
    providerSystemPrompt,
    piMessages,
    startTime,
    promptStageStart,
    turnId,
    requestId,
    taskKind,
    turnCallType,
    turnCorrelationBase,
    viewerRequestContext,
    baseVisionToolRequestContext,
    toolTurnOutcome,
    turnSnapshot,
    templateVariables,
    speakerRole,
    mutableState,
    stagedPerception,
    observability,
  } = input;

  let firstTokenAt: number | null;
  let turnUsage: TurnUsage;
  let replyParts: ReplyPart[];
  let responseModel = runtime.agent.state.model.id;
  let fallbackDiagnostics: AgentResponse['metadata']['diagnostics'] | undefined;
  let runtimeContradictionDiagnostics: NonNullable<AgentResponse['metadata']['diagnostics']> | undefined;
  let runtimeFallbackProvenance: RuntimeFallbackProvenance | undefined;
  let runtimeContradictionDiagnostic: RuntimeContradictionDiagnostic | undefined;
  const turnIntent: string | null = toolTurnOutcome.intent;
  const isVisionTurn = hasVisionTurnInputs(message);
  // Anchored at prompt-stage start, which is where it has always been anchored.
  // Perception staging (lpxg3.1) runs BEFORE this on its own budget: sharing one
  // window across vision review, retrieval, prompt assembly and the answer call
  // let a slow-but-successful vision turn have its real answer discarded and
  // replaced with a "vision unavailable" notice that misnamed the failure.
  const visionTurnDeadlineAt = resolveVisionTurnDeadlineAt({
    hasVisionInputs: isVisionTurn,
    anchorMs: promptStageStart,
  });
  let providerRequestAt: number | null = null;
  let providerWarmState: 'warm' | 'cold' = 'cold';
  const markProviderRequest = (): void => {
    if (providerRequestAt !== null) return;
    providerRequestAt = monotonicEpochNowMs();
    const providerModelKey = `${runtime.agent.state.model.provider}:${runtime.agent.state.model.id}`;
    providerWarmState = observedProviderModels.has(providerModelKey) ? 'warm' : 'cold';
    observedProviderModels.add(providerModelKey);
    observability.emitPerformanceStage('provider_request', {
      monotonicAtMs: providerRequestAt,
      model: runtime.agent.state.model.id,
      provider: runtime.agent.state.model.provider,
      warmState: providerWarmState,
    });
  };
  const markProviderFirstToken = (event: {
    kind: 'text' | 'thinking' | 'tool';
    monotonicAtMs: number;
    provider: string;
    model: string;
  }): void => {
    observability.emitPerformanceStage('provider_first_token', {
      monotonicAtMs: event.monotonicAtMs,
      ...(providerRequestAt !== null
        ? { durationMs: Math.max(0, event.monotonicAtMs - providerRequestAt) }
        : {}),
      model: event.model,
      provider: event.provider,
      providerOutputKind: event.kind,
      warmState: providerWarmState,
    });
  };
  let providerCompleteEmitted = false;
  const markProviderComplete = (model: string): void => {
    if (providerCompleteEmitted || providerRequestAt === null) return;
    providerCompleteEmitted = true;
    const completedAt = monotonicEpochNowMs();
    observability.emitPerformanceStage('provider_complete', {
      monotonicAtMs: completedAt,
      durationMs: Math.max(0, completedAt - providerRequestAt),
      model,
      provider: runtime.agent.state.model.provider,
      warmState: providerWarmState,
    });
  };

  const moaSettings = resolveMoaSettings(runtime.config, log);
  if (moaSettings) {
    const moaCurrentTurn = {
      role: speakerRole,
      content: speakerRole === 'system'
        ? formatAttributedSystemContent(message.content, message.authorName)
        : formatCurrentTurnUserContentForPrompt(message, message.content),
    };
    const moaProviderPrompt = buildMoaPrompt(context, moaCurrentTurn);
    markProviderRequest();
    const moaResult = await runWithVisionTurnTimeout({
      channelId: message.channelId,
      deadlineAt: visionTurnDeadlineAt,
      stage: 'moa_turn',
      run: () => runMoaTurn({
        llmClient: runtime.llmClient,
        context,
        message,
        prompt: moaProviderPrompt,
        authoritativeSystemPrompt,
        settings: moaSettings,
        config: runtime.config,
        turnId,
        requestId,
        callType: turnCallType,
        correlation: turnCorrelationBase,
        contextWindow: runtime.resolveContextWindow(),
        emitTelemetry: (eventName, payload) => runtime.emitTelemetry(eventName, payload),
      }),
    });
    firstTokenAt = null;
    observability.emitObservedTurnStage('prompt', {
      durationMs: Date.now() - promptStageStart,
      mode: 'moa',
      rounds: moaResult.rounds,
      stopReason: moaResult.stopReason,
    });
    turnUsage = moaResult.turnUsage;
    responseModel = moaResult.model;
    replyParts = [{ text: moaResult.output }];
    markProviderComplete(responseModel);
    if (turnSnapshot.promptContext) {
      turnSnapshot.promptContext.currentTurnInput = moaCurrentTurn.content;
      if (turnSnapshot.promptContext.providerObservability) {
        turnSnapshot.promptContext.providerObservability.backendModel = moaResult.model;
        turnSnapshot.promptContext.providerObservability.providerWireMessages = [{
          role: 'user',
          source: 'message',
          content: moaProviderPrompt,
        }];
      }
      turnSnapshot.promptContext.response = {
        content: moaResult.output,
        model: moaResult.model,
        stopReason: moaResult.stopReason,
      };
      turnSnapshot.capturedAt = Date.now();
      observability.emitTurnSnapshotInBackground(turnSnapshot);
    }
    return {
      firstTokenAt,
      turnMessages: mutableState.turnMessages,
      turnUsage,
      responseModel,
      replyParts,
      fallbackDiagnostics,
      runtimeContradictionDiagnostics,
      turnIntent,
      ...(isVisionTurn ? { persistedUserMessageContent: buildPersistedVisionUnavailableUserContent(message) } : {}),
    };
  }

  const adaptiveToolSnapshot = cloneObservedAdaptiveToolSnapshot(
    runtime.getAdaptiveToolRuntimeState().lastSnapshot,
  );
  const activeTools = readActiveTurnToolSchemas({
    state: { tools: runtime.getActiveTurnTools() },
  });
  const registeredToolNames = [...new Set([
    ...activeTools.map(tool => tool.name),
    ...CANONICAL_FIRST_PARTY_TOOL_SURFACES.map(tool => tool.name),
  ])];
  mutableState.registeredToolNames = registeredToolNames;
  if (turnSnapshot.plan) {
    // Bind resolved tool definitions to the assembled context plan before the
    // snapshot is (re-)emitted and persisted. The current message is supplied
    // separately through agent.prompt below.
    turnSnapshot.plan.toolDefinitions = activeTools;
  }
  if (activeTools.length > 0 || adaptiveToolSnapshot) {
    turnSnapshot.toolContext = {
      activeTools,
      ...(adaptiveToolSnapshot
        ? { adaptiveSnapshot: adaptiveToolSnapshot }
        : {}),
    };
    turnSnapshot.capturedAt = Date.now();
    observability.emitTurnSnapshotInBackground(turnSnapshot);
  }

  const agentMessages: AgentMessage[] = piMessages;

  let promptVisionDeadlineAt = visionTurnDeadlineAt;
  let runtimeFallbackModel: string | null = null;
  let turnUserContentBuildResult: Awaited<ReturnType<typeof buildTurnUserContent>>;
  try {
    if (stagedPerception) {
      if (!stagedPerception.outcome.ok) throw stagedPerception.outcome.error;
      turnUserContentBuildResult = stagedPerception.outcome.build;
    } else {
      turnUserContentBuildResult = await runWithVisionTurnTimeout({
        channelId: message.channelId,
        deadlineAt: visionTurnDeadlineAt,
        stage: 'build_turn_user_content',
        run: () => buildTurnUserContent({
          message,
          llmClient: runtime.llmClient,
          runtimeMode: runtime.runtimeMode,
          logger: log,
          visionReviewer: runtime.imageVisionReviewer,
          visionIntakeScreener: runtime.visionIntakeScreener,
          visionIntakeEnforcing: isIntakeEnforcingMode(runtime.cogSecMode),
          imageRetentionScope: turnId,
        }),
      });
    }
  } catch (error) {
    if (!isVisionTurn) throw error;
    const errorMessage = sanitizeDiagnosticText(toErrorMessage(error));
    log.warn('Vision content build failed; falling back to a text-only unavailable-image prompt', {
      channelId: message.channelId,
      channelType: message.channelType,
      error: errorMessage,
    });
    promptVisionDeadlineAt = null;
    fallbackDiagnostics = {
      fallback: {
        code: 'vision_content_unavailable',
        strategy: 'text_only_unavailable_notice',
        attempts: 0,
        finalContentEmpty: false,
        previousErrorMessage: VISION_CONTENT_BUILD_FAILURE_DIAGNOSTIC,
      },
    };
    turnUserContentBuildResult = {
      content: buildVisionUnavailablePromptContent({
        message,
      }),
      persistedUserContent: buildPersistedVisionUnavailableUserContent(message),
      // Honest uncertainty, never a fabricated description (AC5): the content
      // build did not happen, so nothing was perceived on this turn.
      perception: {
        imageCount: countVisionTurnImageInputs(message),
        withheldCount: 0,
        reviewedImageCount: 0,
        semanticText: '',
        visionSummary: null,
        status: stagedPerception?.outcome.ok === false && stagedPerception.outcome.timedOut
          ? 'timed_out'
          : 'failed',
        embodiment: null,
        // Nothing was delivered, so the firewall interposed on nothing.
        enforcing: false,
      },
    };
  }
  const currentPromptMessage = buildPromptMessage(
    message,
    speakerRole,
    turnUserContentBuildResult.content,
  );
  const historyMessages = agentMessages.slice();
  // Concurrent ordinary turns share this pi Agent and only the run owner may
  // write its state. A turn that is not the owner must fail here, BEFORE it
  // replaces the running turn's system prompt and transcript; replacing them
  // emptied the running turn's recorded tool calls, so the success-claim guard
  // rejected true completions (psfn-framework-97epu). No await separates this
  // check from agent.prompt(), which claims the run synchronously. The stream
  // bridge and the active turn context belong to the run as well: a refused
  // turn that had entered them received the rest of the running turn's reply.
  if (isAgentRunActive(runtime.agent)) {
    throw new Error('Agent is already processing.');
  }
  replaceAgentTranscript(
    runtime.agent,
    historyMessages,
    enforceUntrustedCompactionGuard(providerSystemPrompt),
  );
  const turnStartMessageIndex = runtime.agent.state.messages.length;
  mutableState.turnStartMessageIndex = turnStartMessageIndex;
  // A correction goes on with the messages of the turn. One that is stopped half-way has done its work all the same.
  const exitCorrection = (): void => {
    runtime.clearActiveTurnContext();
    mutableState.turnMessages = runtime.agent.state.messages.slice(turnStartMessageIndex);
  };
  if (turnSnapshot.promptContext?.providerObservability?.providerWireMessages) {
    // Live captures always carry the wire messages (prompt-assembly seeds them
    // from the serialized plan). Preserve absence rather than coercing to [].
    const providerObservability = turnSnapshot.promptContext.providerObservability;
    providerObservability.providerWireMessages = rebuildProviderWireMessagesForPrompt(
      providerObservability.providerWireMessages ?? [],
      historyMessages,
      currentPromptMessage,
    );
  }
  const selfieAppearanceContext = activeTools.some((tool) => tool.name === 'selfie_create')
    ? resolveAppearanceContextFromTemplateVariables(templateVariables)
    : undefined;
  const editSources = speakerRole === 'user' ? currentPhotoSources(turnUserContentBuildResult) : [];
  const visionToolRequestContext = {
    ...(editSources.length ? { editSources } : {}),
    ...baseVisionToolRequestContext,
    ...(selfieAppearanceContext !== undefined
      ? { appearanceContext: selfieAppearanceContext }
      : {}),
    ...(turnUserContentBuildResult.currentTurnVisionReview
      ? { currentTurnVisionReview: turnUserContentBuildResult.currentTurnVisionReview }
      : {}),
  };
  if (turnSnapshot.promptContext) {
    turnSnapshot.promptContext.currentTurnInput = stringifyPromptContentForSnapshot(
      turnUserContentBuildResult.content,
      turnUserContentBuildResult.persistedUserContent,
    );
    turnSnapshot.capturedAt = Date.now();
    observability.emitTurnSnapshotInBackground(turnSnapshot);
  }
  let providerFirstOutputAt: number | null = null;
  const unsubscribeFirstToken = runtime.eventBus.on('agent.provider.first_output', (event) => {
    if (event.requestId !== requestId
      || (event.channelId !== undefined && event.channelId !== message.channelId)
      || providerFirstOutputAt != null) return;
    providerFirstOutputAt = event.timestampMs;
    markProviderFirstToken(event);
    observability.emitObservedTurnStage('first-token', {
      ttftMs: Math.max(0, event.timestampMs - startTime),
      source: 'stream',
    });
  });

  // The true provider wire body captured as-sent (bead hgw3-80f6). Keep the
  // FIRST provider call of this turn — it carries the full initial context
  // (system + history + current message + tools) that the recorded wire view
  // represents; later tool-loop calls and the runtime-contradiction retry
  // (a distinct requestId) are ignored.
  let capturedWirePayload: LLMCapturedProviderWirePayload | undefined;
  const unsubscribePayloadCaptured = runtime.eventBus.on('agent.provider.payload_captured', (event) => {
    if (event.requestId !== requestId
      || (event.channelId !== undefined && event.channelId !== message.channelId)
      || capturedWirePayload !== undefined) return;
    capturedWirePayload = event.payload;
  });

  const bridgeToken = runtime.bridge.setChannel(message.channelId, {
    turnId,
    requestId,
    callType: turnCallType,
    originType: turnCallType,
    originStage: 'agent.turn.prompt',
    purpose: 'agent.turn.prompt',
  }, registeredToolNames);
  runtime.setActiveTurnContext(
    turnCorrelationBase,
    taskKind ?? null,
    toolTurnOutcome.intent,
    turnSessionIdentity,
  );
  try {
    markProviderRequest();
    await runWithVisionTurnTimeout({
      channelId: message.channelId,
      deadlineAt: promptVisionDeadlineAt,
      stage: 'agent_prompt',
      onTimeout: () => runtime.agent.abort(),
      run: () => runWithRequestContext(
        {
          ...runtime.withCorrelationPurpose(turnCorrelationBase, 'agent.turn.prompt'),
          ...viewerRequestContext,
        },
        async () => runWithVisionToolRequestContext(
          visionToolRequestContext,
          async () => runtime.agent.prompt(currentPromptMessage),
        ),
      ),
    });
  } catch (error) {
    if (!isVisionTurn || runtime.calledOff.aborted) {
      throw error;
    }
    const errorMessage = sanitizeDiagnosticText(toErrorMessage(error));
    log.warn('Vision prompt failed; emitting non-fabricating runtime fallback reply', {
      channelId: message.channelId,
      channelType: message.channelType,
      error: errorMessage,
    });
    appendRuntimeFallbackAssistantMessage(
      runtime, message.channelId, turnCorrelationBase, mutableState, buildVisionUnavailableAssistantReply(message),
    );
    runtimeFallbackModel = RUNTIME_FALLBACK_MODEL;
    runtimeFallbackProvenance = buildRuntimeFallbackProvenance('runtime_nonfabricating_notice');
    fallbackDiagnostics = {
      fallback: {
        code: 'vision_prompt_unavailable',
        strategy: 'runtime_nonfabricating_notice',
        attempts: 0,
        finalContentEmpty: false,
        previousErrorMessage: VISION_PROMPT_FAILURE_DIAGNOSTIC,
        runtimeFallbackApplied: true,
      },
    };
  } finally {
    unsubscribeFirstToken();
    unsubscribePayloadCaptured();
    runtime.bridge.clearChannel(bridgeToken);
    runtime.clearActiveTurnContext();
  }
  mutableState.turnMessages = runtime.agent.state.messages.slice(mutableState.turnStartMessageIndex);
  turnUsage = runtime.accumulateTurnUsage(mutableState.turnMessages);
  responseModel = runtimeFallbackModel ?? runtime.agent.state.model.id;
  firstTokenAt = providerFirstOutputAt;

  const firstParts = runtime.extractReply();
  const firstReply = joinReplyParts(firstParts);
  replyParts = firstParts;
  mutableState.firstReply = joinReplyParts(
    rewriteReplyParts(firstParts, text => takeStreamedText(text, registeredToolNames)),
  );
  // Each part is read alone: a time in one is no sign that the next is about the
  // clock. The correction asks for the whole reply again, so no part is lost.
  const detectDatetimeContradiction = (parts: readonly ReplyPart[]) => {
    const promptContext = buildRuntimeDatetimeDetectionContext({
      plan: turnSnapshot.plan,
      promptContext: turnSnapshot.promptContext,
    });
    const doubts = parts
      .map(({ text }) => detectRuntimeDatetimeContradiction(promptContext, text))
      .filter(({ contradictionDetected }) => contradictionDetected);
    return {
      contradictionDetected: doubts.length > 0,
      matchedSignals: [...new Set(doubts.flatMap(({ matchedSignals }) => matchedSignals))],
    };
  };
  const runtimeContradictionDetection = detectDatetimeContradiction(replyParts);
  if (runtimeContradictionDetection.contradictionDetected) {
    runtimeContradictionDiagnostic = {
      code: 'runtime_datetime_anchor_contradiction',
      anchorDetected: true,
      matchedSignals: [...runtimeContradictionDetection.matchedSignals],
      attempts: 1,
      retryAttempted: true,
      retrySucceeded: false,
      refusalApplied: false,
    };
    runtimeContradictionDiagnostics = {
      runtimeContradiction: runtimeContradictionDiagnostic,
    };
    log.warn('Runtime datetime contradiction detected; sending one corrective prompt', {
      channelId: message.channelId,
      matchedSignals: runtimeContradictionDetection.matchedSignals,
    });
    void runtime.eventBus.emit('agent.datetime_guard.activation', {
      channelId: message.channelId,
      turnId,
      stage: 'initial',
      outcome: 'retry_scheduled',
      matchedSignals: [...runtimeContradictionDetection.matchedSignals],
      attempts: 1,
      timestamp: Date.now(),
    });

    await runCorrectivePromptLifecycle({
      bridge: runtime.bridge,
      channelId: message.channelId,
      turnId,
      requestId: `${requestId}:runtime-contradiction-retry`,
      callType: turnCallType,
      originStage: 'agent.turn.runtime_contradiction_retry',
      registeredToolNames,
      timeoutStage: 'agent_turn_runtime_contradiction_retry',
      deadlineAt: visionTurnDeadlineAt,
      onTimeout: () => runtime.agent.abort(),
      requestContext: {
        ...runtime.withCorrelationPurpose(turnCorrelationBase, 'agent.turn.runtime_contradiction_retry'),
        ...viewerRequestContext,
      },
      visionToolRequestContext,
      enterActiveTurn: () => runtime.setActiveTurnContext(
        turnCorrelationBase,
        taskKind ?? null,
        toolTurnOutcome.intent,
        turnSessionIdentity,
      ),
      exitActiveTurn: exitCorrection,
      invokePrompt: () => runtime.agent.prompt(buildRuntimeDatetimeCorrectionNote(firstReply)),
      runWithVisionTurnTimeout,
    });

    mutableState.turnMessages = runtime.agent.state.messages.slice(mutableState.turnStartMessageIndex);
    turnUsage = runtime.accumulateTurnUsage(mutableState.turnMessages);
    responseModel = runtime.agent.state.model.id;
    const correctedParts = runtime.extractReply();
    // Silence takes nothing back: the reply has been seen and heard, and stands.
    if (joinReplyParts(correctedParts).trim()) replyParts = correctedParts;

    const retryContradictionDetection = detectDatetimeContradiction(replyParts);
    if (retryContradictionDetection.contradictionDetected && !isDoubtAboutSomethingElse({
      firstReply,
      correctedReply: joinReplyParts(replyParts),
      matchedSignals: retryContradictionDetection.matchedSignals,
    })) {
      runtimeContradictionDiagnostic = {
        ...runtimeContradictionDiagnostic,
        attempts: 2,
        retrySucceeded: false,
        refusalApplied: false,
      };
      runtimeContradictionDiagnostics = {
        runtimeContradiction: runtimeContradictionDiagnostic,
      };
      runtime.sessionManager.appendContextSystemNote(
        turnSessionIdentity.logicalSessionId,
        buildRuntimeDatetimeContradictionSystemNote(),
        'runtime_datetime_contradiction_guard',
      );
      void runtime.eventBus.emit('agent.datetime_guard.activation', {
        channelId: message.channelId,
        turnId,
        stage: 'retry',
        outcome: 'system_note_appended',
        matchedSignals: [...retryContradictionDetection.matchedSignals],
        attempts: 2,
        timestamp: Date.now(),
      });
    } else {
      runtimeContradictionDiagnostic = {
        ...runtimeContradictionDiagnostic,
        attempts: 2,
        retrySucceeded: true,
        refusalApplied: false,
      };
      runtimeContradictionDiagnostics = {
        runtimeContradiction: runtimeContradictionDiagnostic,
      };
      void runtime.eventBus.emit('agent.datetime_guard.activation', {
        channelId: message.channelId,
        turnId,
        stage: 'retry',
        outcome: 'retry_cleared',
        matchedSignals: [],
        attempts: 2,
        timestamp: Date.now(),
      });
    }
  }
  // psfn-framework-mv4xr: a reply that writes a registered tool call as text
  // gets one corrective prompt in the SAME turn (history is not reset, so
  // calls that already ran are never replayed). Text is never executed; a
  // second pseudo call is replaced by a non-fabricating runtime notice. Only her
  // last words are asked for again: what came before a tool, she went on from.
  const pseudoToolCalls = runtimeFallbackModel === null
    ? findUnmadeToolCalls(replyParts, mutableState.turnMessages, registeredToolNames)
    : [];
  if (pseudoToolCalls.length > 0) {
    log.warn('Assistant reply wrote a tool call as text; sending one corrective prompt', {
      channelId: message.channelId,
      turnId,
      requestId,
      toolNames: pseudoToolCalls,
    });
    const correctiveNote = buildPseudoToolCallCorrectionNote(pseudoToolCalls);
    await runCorrectivePromptLifecycle({
      bridge: runtime.bridge,
      channelId: message.channelId,
      turnId,
      requestId: `${requestId}:pseudo-tool-call-correction`,
      callType: turnCallType,
      originStage: PSEUDO_TOOL_CALL_CORRECTION_STAGE,
      registeredToolNames,
      timeoutStage: PSEUDO_TOOL_CALL_CORRECTION_STAGE,
      deadlineAt: visionTurnDeadlineAt,
      onTimeout: () => runtime.agent.abort(),
      requestContext: {
        ...runtime.withCorrelationPurpose(turnCorrelationBase, PSEUDO_TOOL_CALL_CORRECTION_STAGE),
        ...viewerRequestContext,
      },
      visionToolRequestContext,
      enterActiveTurn: () => runtime.setActiveTurnContext(
        turnCorrelationBase,
        taskKind ?? null,
        toolTurnOutcome.intent,
        turnSessionIdentity,
      ),
      exitActiveTurn: exitCorrection,
      invokePrompt: () => runtime.agent.prompt(correctiveNote),
      runWithVisionTurnTimeout,
    });
    responseModel = runtime.agent.state.model.id;
    replyParts = runtime.extractReply();
    const retryCleared = findUnmadeToolCalls(replyParts, mutableState.turnMessages, registeredToolNames).length === 0;
    if (!retryCleared) {
      appendRuntimeFallbackAssistantMessage(
        runtime, message.channelId, turnCorrelationBase, mutableState, PSEUDO_TOOL_CALL_CORRECTION,
      );
      runtimeFallbackModel = RUNTIME_FALLBACK_MODEL;
      runtimeFallbackProvenance = buildRuntimeFallbackProvenance('runtime_nonfabricating_notice');
      responseModel = RUNTIME_FALLBACK_MODEL;
      replyParts = runtime.extractReply();
    }
    // The corrective prompt continued the turn's own message list, so one
    // pass over it counts every provider call exactly once.
    mutableState.turnMessages = runtime.agent.state.messages.slice(mutableState.turnStartMessageIndex);
    turnUsage = runtime.accumulateTurnUsage(mutableState.turnMessages);
    runtime.emitTelemetry('agent.pseudo_tool_call.corrected', {
      channelId: message.channelId,
      turnId,
      requestId,
      toolNames: pseudoToolCalls,
      outcome: retryCleared ? 'retry_cleared' : 'runtime_notice',
      ...runtime.withCorrelationPurpose(turnCorrelationBase, 'agent.pseudo_tool_call.corrected'),
    });
  }
  const withoutPseudoToolCalls = (parts: readonly ReplyPart[]): ReplyPart[] => (
    dropPseudoToolCallsBeforeTools(parts, mutableState.turnMessages, registeredToolNames)
  );
  replyParts = withoutPseudoToolCalls(replyParts);
  // psfn-framework-t2tph: when a live participant turn ends with zero image-generation
  // tool calls while selfie_create or generate_image is active, yet the reply
  // claims an attachment, prints an unbacked generated hash filename, or
  // roleplays taking/sending a requested selfie, give the model ONE corrective
  // note in the SAME turn (without replaying already-run tools) so it can make
  // the real tool call and deliver the image. Only her last words are asked for
  // again; a claim in an earlier part is corrected where it stands, at the end.
  const activeImageTools = activeTools
    .map(tool => tool.name)
    .filter(name => name === 'selfie_create' || name === 'generate_image');
  const hasImageGenerationInTurn = (): boolean => (
    hasImageGenerationToolCallInTurn(mutableState.turnMessages)
    || listPendingPaidDeliverables().some(
      deliverable => deliverable.surface === 'paidImageGeneration' && deliverable.artifactKind === 'image',
    )
  );
  const lastWords = (): string => replyParts.at(-1)?.text ?? '';
  const imageToolCorrectionReason: 'attachment_claim' | 'selfie_roleplay' | null = (
    runtimeFallbackModel === null
    && speakerRole === 'user'
    && activeImageTools.length > 0
    && lastWords().trim().length > 0
    && !hasImageGenerationInTurn()
  )
    ? rejectsMissingImageAttachmentClaim({ responseText: lastWords(), attachmentCount: 0 })
      ? 'attachment_claim'
      : activeImageTools.includes('selfie_create')
        && detectsUnbackedSelfieRoleplay({
          requestText: message.content,
          responseText: lastWords(),
          requestAuthoredByUser: true,
        })
        ? 'selfie_roleplay'
        : null
    : null;
  if (imageToolCorrectionReason !== null) {
    log.warn('Assistant reply claimed or roleplayed an image without calling an image tool; sending one corrective prompt', {
      channelId: message.channelId,
      turnId,
      requestId,
      reason: imageToolCorrectionReason,
      availableImageTools: activeImageTools,
    });
    const correctiveNote: SystemNoteMessage = {
      role: 'custom',
      type: 'systemNote',
      messageClass: MESSAGE_CLASSES.systemNote,
      content: buildMissingImageToolCorrectionContent({
        availableImageTools: activeImageTools,
        reason: imageToolCorrectionReason,
      }),
      timestamp: Date.now(),
    };
    await runCorrectivePromptLifecycle({
      bridge: runtime.bridge,
      channelId: message.channelId,
      turnId,
      requestId: `${requestId}:image-tool-correction`,
      callType: turnCallType,
      originStage: IMAGE_TOOL_CORRECTION_STAGE,
      registeredToolNames,
      timeoutStage: IMAGE_TOOL_CORRECTION_STAGE,
      deadlineAt: visionTurnDeadlineAt,
      onTimeout: () => runtime.agent.abort(),
      requestContext: {
        ...runtime.withCorrelationPurpose(turnCorrelationBase, IMAGE_TOOL_CORRECTION_STAGE),
        ...viewerRequestContext,
      },
      visionToolRequestContext,
      enterActiveTurn: () => runtime.setActiveTurnContext(
        turnCorrelationBase,
        taskKind ?? null,
        toolTurnOutcome.intent,
        turnSessionIdentity,
      ),
      exitActiveTurn: exitCorrection,
      invokePrompt: () => runtime.agent.prompt(correctiveNote),
      runWithVisionTurnTimeout,
    });
    responseModel = runtime.agent.state.model.id;
    // Continued the turn's own message list so every provider call is counted once.
    mutableState.turnMessages = runtime.agent.state.messages.slice(mutableState.turnStartMessageIndex);
    replyParts = withoutPseudoToolCalls(runtime.extractReply());
    turnUsage = runtime.accumulateTurnUsage(mutableState.turnMessages);
    const toolCalledOnRetry = hasImageGenerationInTurn();
    const retryCleared = toolCalledOnRetry
      || (
        !rejectsMissingImageAttachmentClaim({ responseText: lastWords(), attachmentCount: 0 })
        && !detectsUnbackedSelfieRoleplay({
          requestText: message.content,
          responseText: lastWords(),
          requestAuthoredByUser: true,
        })
      );
    runtime.emitTelemetry('agent.image_tool_claim.corrected', {
      channelId: message.channelId,
      turnId,
      requestId,
      reason: imageToolCorrectionReason,
      availableImageTools: activeImageTools,
      outcome: toolCalledOnRetry ? 'tool_called' : retryCleared ? 'retry_cleared' : 'unresolved',
      ...runtime.withCorrelationPurpose(turnCorrelationBase, 'agent.image_tool_claim.corrected'),
    });
  }
  // One part with words is a reply: a replay would do again what her tools did.
  const isReplyEmpty = (): boolean => joinReplyParts(replyParts).trim().length === 0;
  // Replaying a photo request after the image tool ran could pay for a
  // second edit and replace the transcript that carries the first attachment.
  if (isVisionTurn && isReplyEmpty() && !hasImageGenerationInTurn()) {
    const assistantMessage = runtime.getLatestAssistantMessage();
    log.warn('Vision turn produced empty assistant text; attempting non-fabricating recovery replay', {
      channelId: message.channelId,
      model: runtime.agent.state.model.id,
      stopReason: assistantMessage?.stopReason ?? null,
      errorMessage: assistantMessage?.errorMessage ?? null,
    });

    // The replay is the text alone, so the chat lane answers it.
    const modelLane = runtime.ensureModel();
    responseModel = runtime.agent.state.model.id;
    replaceAgentTranscript(runtime.agent, historyMessages);
    mutableState.turnStartMessageIndex = runtime.agent.state.messages.length;

    const replayTransportContent = message.content.trim();
    let recoveryAttempts = 0;
    let recoveryErrorMessage: string | undefined;
    const runVisionRecoveryPrompt = async (
      content: UserMessage['content'],
      requestSuffix: string,
      originStage: string,
    ): Promise<void> => {
      await runCorrectivePromptLifecycle({
        bridge: runtime.bridge,
        channelId: message.channelId,
        turnId,
        requestId: `${requestId}:${requestSuffix}`,
        callType: turnCallType,
        originStage,
        registeredToolNames,
        timeoutStage: originStage,
        deadlineAt: Date.now() + VISION_TURN_TIMEOUT_MS,
        onTimeout: () => runtime.agent.abort(),
        requestContext: {
          ...runtime.withCorrelationPurpose(turnCorrelationBase, originStage),
          ...viewerRequestContext,
          modelLane,
        },
        visionToolRequestContext,
        enterActiveTurn: () => runtime.setActiveTurnCorrelation(turnCorrelationBase),
        exitActiveTurn: () => runtime.setActiveTurnCorrelation(null),
        invokePrompt: () => runtime.agent.prompt(buildPromptMessage(message, speakerRole, content)),
        runWithVisionTurnTimeout,
      });
    };

    try {
      if (replayTransportContent.length > 0) {
        for (let attempt = 1; attempt <= VISION_RECOVERY_REPLAY_MAX_ATTEMPTS; attempt += 1) {
          const isRetry = attempt > 1;
          await runVisionRecoveryPrompt(
            replayTransportContent,
            isRetry ? `vision-recovery-retry-${attempt}` : 'vision-recovery',
            isRetry ? 'agent.turn.vision_recovery_retry' : 'agent.turn.vision_recovery',
          );
          recoveryAttempts += 1;

          mutableState.turnMessages = runtime.agent.state.messages.slice(mutableState.turnStartMessageIndex);
          turnUsage = runtime.accumulateTurnUsage(mutableState.turnMessages);
          responseModel = runtime.agent.state.model.id;
          replyParts = withoutPseudoToolCalls(runtime.extractReply());
          if (!isReplyEmpty() || hasImageGenerationInTurn()) {
            break;
          }
          if (attempt < VISION_RECOVERY_REPLAY_MAX_ATTEMPTS) {
            log.warn('Vision recovery replay remained empty; retrying with same transport content', {
              channelId: message.channelId,
              model: runtime.agent.state.model.id,
              attempt,
              maxAttempts: VISION_RECOVERY_REPLAY_MAX_ATTEMPTS,
            });
          }
        }
      } else {
        log.warn('Vision recovery replay skipped because transport-normalized content was empty', {
          channelId: message.channelId,
        });
      }
    } catch (error) {
      if (runtime.calledOff.aborted) throw error;
      const sanitizedRecoveryError = sanitizeDiagnosticText(toErrorMessage(error));
      recoveryErrorMessage = VISION_RECOVERY_FAILURE_DIAGNOSTIC;
      log.warn('Vision recovery replay failed; applying runtime fallback reply', {
        channelId: message.channelId,
        error: sanitizedRecoveryError,
      });
    }

    let runtimeFallbackApplied = false;
    if (isReplyEmpty() && !hasImageGenerationInTurn()) {
      log.warn('Vision turn remained empty after non-fabricating recovery replay; applying runtime fallback reply', {
        channelId: message.channelId,
        model: runtime.agent.state.model.id,
      });
      appendRuntimeFallbackAssistantMessage(
        runtime, message.channelId, turnCorrelationBase, mutableState, buildVisionUnavailableAssistantReply(message),
      );
      runtimeFallbackApplied = true;
      runtimeFallbackModel = RUNTIME_FALLBACK_MODEL;
      runtimeFallbackProvenance = buildRuntimeFallbackProvenance('runtime_nonfabricating_notice');
      mutableState.turnMessages = runtime.agent.state.messages.slice(mutableState.turnStartMessageIndex);
      turnUsage = runtime.accumulateTurnUsage(mutableState.turnMessages);
      responseModel = RUNTIME_FALLBACK_MODEL;
      replyParts = withoutPseudoToolCalls(runtime.extractReply());
    }

    const finalContentEmpty = isReplyEmpty();
    const previousErrorMessage = assistantMessage?.errorMessage
      ? 'Vision model returned an error.'
      : recoveryErrorMessage;
    fallbackDiagnostics = {
      fallback: {
        code: 'vision_empty_response',
        strategy: runtimeFallbackApplied ? 'runtime_nonfabricating_notice' : 'replay_transport_content',
        attempts: recoveryAttempts,
        finalContentEmpty,
        ...(assistantMessage?.stopReason ? { previousStopReason: assistantMessage.stopReason } : {}),
        ...(previousErrorMessage ? { previousErrorMessage } : {}),
        ...(runtimeFallbackApplied ? { runtimeFallbackApplied: true } : {}),
      },
    };
    runtime.emitTelemetry('agent.turn.fallback', {
      channelId: message.channelId,
      channelType: message.channelType,
      ...fallbackDiagnostics.fallback,
      ...runtime.withCorrelationPurpose(turnCorrelationBase, 'agent.turn.fallback'),
    });

  }
  // Provider-reported prompt-cache usage (E2.4): recorded into the turn's
  // promptCaching observability so telemetry reflects what the provider
  // actually served from cache.
  const providerCacheUsage = accumulateProviderCacheUsage(mutableState.turnMessages);
  if (providerCacheUsage && turnSnapshot.promptContext?.providerObservability) {
    turnSnapshot.promptContext.providerObservability.promptCaching = {
      ...turnSnapshot.promptContext.providerObservability.promptCaching,
      usage: providerCacheUsage,
    };
  }
  // Attach the true provider wire body captured as-sent (bead hgw3-80f6) so the
  // Loom renders the raw wire view (tools included, counted once) instead of the
  // pre-call reconstruction. Absence is a valid signal (e.g. the MoA path, which
  // does not stream through the agent loop) — the read path then falls back.
  if (capturedWirePayload && turnSnapshot.promptContext?.providerObservability) {
    turnSnapshot.promptContext.providerObservability.capturedWirePayload = capturedWirePayload;
  }
  observability.emitObservedTurnStage('prompt', {
    durationMs: Date.now() - promptStageStart,
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- listener closure mutation is invisible to narrowing
    ...(providerFirstOutputAt !== null
      ? { ttftMs: Math.max(0, providerFirstOutputAt - startTime) }
      : {}),
    ...(providerCacheUsage
      ? {
        cacheReadTokens: providerCacheUsage.cacheReadTokens,
        cacheWriteTokens: providerCacheUsage.cacheWriteTokens,
      }
      : {}),
    ...(runtimeContradictionDiagnostic
      ? {
        runtimeContradictionRetry: true,
        runtimeContradictionAttempts: runtimeContradictionDiagnostic.attempts,
      }
      : {}),
  });
  if (turnSnapshot.promptContext) {
    turnSnapshot.promptContext.response = buildPromptResponseSnapshot({
      assistantMessage: runtime.getLatestAssistantMessage(),
      content: joinReplyParts(replyParts),
      model: responseModel,
    });
    turnSnapshot.capturedAt = Date.now();
    await observability.emitTurnSnapshot(turnSnapshot);
  }

  markProviderComplete(responseModel);

  return {
    firstTokenAt,
    turnMessages: mutableState.turnMessages,
    turnUsage,
    responseModel,
    replyParts,
    fallbackDiagnostics,
    runtimeContradictionDiagnostics,
    ...(runtimeFallbackProvenance ? { runtimeFallbackProvenance } : {}),
    turnIntent,
    ...(turnUserContentBuildResult.persistedUserContent
      ? { persistedUserMessageContent: turnUserContentBuildResult.persistedUserContent }
      : {}),
  };
}
