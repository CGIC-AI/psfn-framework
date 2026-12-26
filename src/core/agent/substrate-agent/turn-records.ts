import { createHash } from 'node:crypto';
import type { AgentMessage } from '../../../boundary/pi-agent/index.js';
import type { AssistantMessage, TextContent, ToolResultMessage } from '@earendil-works/pi-ai';
import type { SessionManager } from '../../session/manager.js';
import type { AgentResponse, Attachment, MessagePromptOverrideMode, ParentTurnContinuationStop, RuntimeFallbackProvenance, SubstrateMessage, TurnID, TurnRecord, TurnRecordAuditPrivacy, TurnRecordToolCall, TurnUsage } from '../../../shared/contracts/runtime.js';
import type { TurnCallOffReason } from '../../../shared/contracts/turn-call-off.js';
import type { TrustLevel } from '../../../system/trust/types.js';
import { normalizeChannelPrivacy } from '../../../system/trust/context-envelope.js';
import type { ChannelMeta } from '../../../system/trust/policy.js';
import type { TurnSnapshot } from '../../turns/snapshot.js';
import type { TurnObservabilityRecord, TurnSnapshotRecord } from '../../turns/observability.js';
import { cloneTurnObservabilityRecord, cloneUnknownValue } from '../../turns/observability.js';
import { deriveProviderWireMessagesForTurnSnapshot } from './turn-execution/prompt-invocation-history.js';
import type { EmotionStateSnapshot } from '../../emotion/state.js';
import { buildSessionMetadataWithEmotionState } from '../../emotion/session-metadata.js';
import { buildSessionMetadataWithReplyAttachments } from '../../session/recorded-reply.js';
import { buildSessionMetadataWithRuntimeFallbackProvenance } from '../../session/runtime-fallback-provenance.js';
import type { TurnToolSummary } from '../../../shared/contracts/skills-runtime-port.js';
import { normalizeRoleEnvelopeRefs } from '../../internal-role-envelopes/projections.js';
import { normalizeToolArguments } from '../../../shared/tool-argument-normalization.js';
import { EMBODY_TOOL_NAME } from '../../session/body-movement.js';
import { buildSessionMetadataWithIcpCorrelation } from '../../session/icp-correlation-metadata.js';
import { buildSessionMetadataWithReflectionTurn } from '../../session/reflection-turn-provenance.js';
import { buildSessionMetadataWithTestingHarnessProvenance } from '../../session/testing-harness-provenance.js';
import { buildSessionMetadataWithSpeakerAttribution } from '../../session/speaker-attribution.js';
import type { SessionActorKind } from '../../session/turn-provenance.js';
import type { IntrospectionTurnSensitivityDecision } from '../../../faculties/introspection/turn-sensitivity.js';
import { resolveMessagePlaceId } from './message-location.js';
import type { TurnSessionIdentity } from './turn-execution/contracts.js';
import type { IntakeEnvelopeSnapshot } from '../../../shared/contracts/intake-envelope.js';
import {
  toolResultLineageRef,
  type ToolResultCustodyEdge,
} from '../../../shared/contracts/tool-result-custody.js';
import type { TurnToolResultCustodyRecord } from './turn-tool-result-custody.js';
import {
  isToolCallErrorOutcome,
  isToolCallOutcome,
} from '../../../shared/contracts/tool-call-outcome.js';
import { buildTurnRecordInternalStateSnapshotRef } from '../../../shared/contracts/turn-record-internal-state-ref.js';
import { isRecord } from '../../../shared/utils/types.js';
import {
  getToolResultIntakeScreening,
  getToolResultInvocationAudit,
  redactSecretBearingToolArguments,
} from '../tool-call-scheduler.js';
import { attachToolResultInvocationAudit } from '../tool-result-invocation-audit.js';
import type { CodeModeInnerToolCallSummary } from '../../tools/code-mode-execute.js';

export type TurnSessionWriteManager = Pick<
  SessionManager,
  | 'recordUserMessage'
  | 'recordAssistantMessage'
  | 'recordToolObservation'
  | 'recordSystemMessage'
  | 'findRecordedSourceMessageEntry'
>;

const INTERNAL_SHARD_SOURCE_PARAM = '__psfnShardSource';
const REASONING_PLACEHOLDER_VALUES = new Set(['none', 'null', 'n/a', 'na', 'nil', 'undefined']);
const REASONING_CONTAMINATION_PATTERNS = [
  /\[scratchpad\]/i,
  /working notes \(short-term, may be stale; verify before acting\)/i,
  /runtime\.scratchpad/i,
  /internal-only thinking/i,
  /hidden reasoning/i,
  /candidate failed; trying fallback/i,
  /please write a ```repl code block/i,
  /toolset with action/i,
  /```/,
];

function resolveSessionChannelMeta(message: SubstrateMessage): ChannelMeta | undefined {
  const privacyLevel = normalizeChannelPrivacy(message.routing?.channelPrivacy);
  if (message.isDirectMessage === undefined && !privacyLevel) return undefined;
  return {
    ...(message.isDirectMessage !== undefined ? { isDirectMessage: message.isDirectMessage } : {}),
    ...(privacyLevel ? { privacyLevel } : {}),
  };
}

export function resolveTurnRecordAuditPrivacy(
  message: SubstrateMessage,
  turnId: TurnID,
  requestId: string,
  trustedDecision?: IntrospectionTurnSensitivityDecision,
): TurnRecordAuditPrivacy {
  const channelPrivacy = normalizeChannelPrivacy(message.routing?.channelPrivacy);
  const decisionMatchesTurn = trustedDecision?.actor.kind === 'companion'
    && trustedDecision.actor.turnId === turnId
    && trustedDecision.actor.requestId === requestId;
  const contentSensitivity = decisionMatchesTurn
    ? trustedDecision.sensitivity
    : 'ambiguous';
  const contentSensitivityActor = decisionMatchesTurn ? trustedDecision.actor : undefined;
  if (message.isDirectMessage === true) {
    return {
      schemaVersion: 1,
      contentMode: 'emotional_signal_only',
      ...(channelPrivacy ? { channelPrivacy } : {}),
      contentSensitivity,
      ...(contentSensitivityActor ? { contentSensitivityActor } : {}),
      reason: 'direct_message',
    };
  }
  if (
    channelPrivacy === 'public'
    && message.isDirectMessage === false
    && contentSensitivity === 'non_intimate'
  ) {
    return {
      schemaVersion: 1,
      contentMode: 'verbatim_public',
      channelPrivacy,
      contentSensitivity,
      ...(contentSensitivityActor ? { contentSensitivityActor } : {}),
      reason: 'explicit_public_non_dm',
    };
  }
  if (contentSensitivity === 'intimate') {
    return {
      schemaVersion: 1,
      contentMode: 'emotional_signal_only',
      ...(channelPrivacy ? { channelPrivacy } : {}),
      contentSensitivity,
      ...(contentSensitivityActor ? { contentSensitivityActor } : {}),
      reason: 'intimate_content',
    };
  }
  if (contentSensitivity === 'ambiguous') {
    return {
      schemaVersion: 1,
      contentMode: 'emotional_signal_only',
      ...(channelPrivacy ? { channelPrivacy } : {}),
      contentSensitivity,
      reason: 'missing_or_ambiguous_content_sensitivity',
    };
  }
  if (channelPrivacy) {
    return {
      schemaVersion: 1,
      contentMode: 'emotional_signal_only',
      channelPrivacy,
      contentSensitivity,
      ...(contentSensitivityActor ? { contentSensitivityActor } : {}),
      reason: 'non_public_channel',
    };
  }
  return {
    schemaVersion: 1,
    contentMode: 'emotional_signal_only',
    contentSensitivity,
    ...(contentSensitivityActor ? { contentSensitivityActor } : {}),
    reason: 'missing_or_ambiguous_privacy',
  };
}

export function recordUserMessage(input: {
  sessionManager: TurnSessionWriteManager;
  message: SubstrateMessage;
  turnSessionIdentity: TurnSessionIdentity;
  turnId: TurnID;
  requestId: string;
  trustLevel: TrustLevel;
  continuityUserId?: string;
  contentOverride?: string;
  actorKind: SessionActorKind;
  /** Proven canonical contact of the speaker (bs4m0); absent when unresolved. */
  speakerContactId?: string;
}): number | null {
  if (input.message.routing?.redelivered) {
    // The person said it once: the row of the interrupted attempt is this turn's row.
    const recorded = input.sessionManager.findRecordedSourceMessageEntry(
      input.turnSessionIdentity.logicalSessionId,
      input.message.id,
    );
    if (recorded?.role === 'user') return recorded.id;
  }
  const content = input.contentOverride ?? input.message.content;
  // htm9.3: intake-envelope snapshots screened by the channel adapter ride
  // the routing metadata; persisting them onto the session entry lets the
  // prompt_assembly and memory_write sink gates consult them downstream.
  const intakeEnvelopes = input.message.routing?.intakeEnvelopes;
  let metadata = input.message.routing?.icpCorrelation
    ? buildSessionMetadataWithIcpCorrelation(undefined, input.message.routing.icpCorrelation)
    : undefined;
  if (input.message.routing?.testingHarness) {
    metadata = buildSessionMetadataWithTestingHarnessProvenance(
      metadata,
      input.message.routing.testingHarness,
    );
  }
  if (input.speakerContactId) {
    metadata = buildSessionMetadataWithSpeakerAttribution(metadata, input.speakerContactId);
  }
  const recordOptions = {
    trustLevel: input.trustLevel,
    turnId: input.turnId,
    requestId: input.requestId,
    sourceMessageId: input.message.id,
    actorKind: input.actorKind,
    ...(input.message.replyToMessageId
      ? { replyToMessageId: input.message.replyToMessageId }
      : {}),
    ...(input.message.routing?.addressing
      ? { addressing: input.message.routing.addressing }
      : {}),
    channelMeta: resolveSessionChannelMeta(input.message),
    ...(metadata ? { metadata } : {}),
    ...(intakeEnvelopes && intakeEnvelopes.length > 0 ? { intakeEnvelopes } : {}),
  };
  if (input.continuityUserId) {
    return input.sessionManager.recordUserMessage(
      input.turnSessionIdentity.logicalSessionId,
      content,
      input.message.authorId,
      input.message.authorName,
      input.message.isDirectMessage,
      input.continuityUserId,
      { ...recordOptions, sourceChannelId: input.turnSessionIdentity.sourceChannelId },
    );
  }

  return input.sessionManager.recordUserMessage(
    input.turnSessionIdentity.logicalSessionId,
    content,
    input.message.authorId,
    input.message.authorName,
    input.message.isDirectMessage,
    undefined,
    { ...recordOptions, sourceChannelId: input.turnSessionIdentity.sourceChannelId },
  );
}

export function recordAssistantMessage(input: {
  sessionManager: TurnSessionWriteManager;
  message: SubstrateMessage;
  turnSessionIdentity: TurnSessionIdentity;
  turnId: TurnID;
  requestId: string;
  responseText: string;
  trustLevel: TrustLevel;
  continuityUserId?: string;
  emotionSnapshot?: EmotionStateSnapshot | null;
  recoveryResponse?: AgentResponse;
  runtimeFallbackProvenance?: RuntimeFallbackProvenance;
  attachments?: readonly Attachment[];
}): number | null {
  let metadata = input.emotionSnapshot
    ? buildSessionMetadataWithEmotionState(undefined, input.emotionSnapshot)
    : undefined;
  if (input.runtimeFallbackProvenance) {
    metadata = buildSessionMetadataWithRuntimeFallbackProvenance(
      metadata,
      input.runtimeFallbackProvenance,
    );
  }
  if (input.attachments?.length) {
    metadata = buildSessionMetadataWithReplyAttachments(metadata, input.attachments);
  }
  if (input.message.routing?.icpCorrelation) {
    metadata = buildSessionMetadataWithIcpCorrelation(
      metadata,
      input.message.routing.icpCorrelation,
      {
        deliveryStatus: 'pending',
        ...(input.recoveryResponse ? { recoveryResponse: input.recoveryResponse } : {}),
      },
    );
  }
  if (input.message.routing?.reflectionTurn) {
    metadata = buildSessionMetadataWithReflectionTurn(
      metadata,
      input.message.routing.reflectionTurn,
    );
  }
  if (input.message.routing?.testingHarness) {
    metadata = buildSessionMetadataWithTestingHarnessProvenance(
      metadata,
      input.message.routing.testingHarness,
    );
  }

  if (input.continuityUserId) {
    return input.sessionManager.recordAssistantMessage(
      input.turnSessionIdentity.logicalSessionId,
      input.responseText,
      input.message.authorId,
      input.message.isDirectMessage,
      input.continuityUserId,
      {
        trustLevel: input.trustLevel,
        turnId: input.turnId,
        requestId: input.requestId,
        sourceMessageId: input.message.id,
        sourceChannelId: input.turnSessionIdentity.sourceChannelId,
        ...(metadata ? { metadata } : {}),
        channelMeta: resolveSessionChannelMeta(input.message),
      },
    );
  }

  return input.sessionManager.recordAssistantMessage(
    input.turnSessionIdentity.logicalSessionId,
    input.responseText,
    input.message.authorId,
    input.message.isDirectMessage,
    undefined,
    {
      trustLevel: input.trustLevel,
      turnId: input.turnId,
      requestId: input.requestId,
      sourceMessageId: input.message.id,
      sourceChannelId: input.turnSessionIdentity.sourceChannelId,
      ...(metadata ? { metadata } : {}),
      channelMeta: resolveSessionChannelMeta(input.message),
    },
  );
}

/**
 * Records every tool-result message as a session tool observation AND returns
 * the content-free outbound-disclosure sources for those results (jp36.1.1.3).
 * The disclosure verdict rides the intake-firewall snapshot the same
 * `recordToolObservation` call already computed (htm9.2) — never a second,
 * side-effecting `screenSync`. A result without a released, non-untrusted intake
 * snapshot fails closed at the disclosure seam (§9.0/§9.5).
 */
export function recordToolObservations(input: {
  sessionManager: TurnSessionWriteManager;
  message: SubstrateMessage;
  turnSessionIdentity: TurnSessionIdentity;
  turnId: TurnID;
  requestId: string;
  turnMessages: AgentMessage[];
  trustLevel: TrustLevel;
}): TurnToolResultCustodyRecord[] {
  const custodyRecords: TurnToolResultCustodyRecord[] = [];
  for (const entry of input.turnMessages) {
    if (!isToolResultAgentMessage(entry)) continue;
    const outcome = resolveToolResultMessageOutcome(entry);
    // hrmrq.54: a result screened at the scheduler seam carries its outcome
    // (envelope snapshot + marking) on the message; recording reuses it so
    // the SAME envelope lands in the session metadata without a second,
    // side-effecting screen (and without doubling a quarantine hold).
    const schedulerScreening = getToolResultIntakeScreening(entry);
    const invocationAudit = getToolResultInvocationAudit(entry);
    const testingHarnessMetadata = input.message.routing?.testingHarness
      ? buildSessionMetadataWithTestingHarnessProvenance(
          undefined,
          input.message.routing.testingHarness,
        )
      : undefined;
    const result = input.sessionManager.recordToolObservation(
      input.turnSessionIdentity.logicalSessionId,
      {
        toolName: entry.toolName,
        content: extractToolResultText(entry),
        ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
        ...(outcome
          ? { outcome, isError: isToolCallErrorOutcome(outcome) }
          : typeof entry.isError === 'boolean'
            ? { isError: entry.isError }
            : {}),
        ...(invocationAudit ? { invocationAudit } : {}),
      },
      input.message.isDirectMessage,
      {
        trustLevel: input.trustLevel,
        turnId: input.turnId,
        requestId: input.requestId,
        sourceMessageId: input.message.id,
        sourceChannelId: input.turnSessionIdentity.sourceChannelId,
        channelMeta: resolveSessionChannelMeta(input.message),
        ...(testingHarnessMetadata ? { metadata: testingHarnessMetadata } : {}),
        ...(schedulerScreening
          ? {
            precomputedToolIntakeScreening: {
              mode: schedulerScreening.mode,
              withheld: schedulerScreening.withheld,
              snapshot: schedulerScreening.snapshot,
              ...(schedulerScreening.markingPlan
                ? { markingPlan: schedulerScreening.markingPlan }
                : {}),
            },
          }
          : {}),
      },
    );
    const ref = toolResultLineageRef(entry.toolName, entry.toolCallId);
    const snapshot = result.intakeSnapshot;
    custodyRecords.push({
      ref,
      disclosureSource: {
        ref,
        ...(snapshot
          ? { intakeState: snapshot.state, sourceRiskTier: snapshot.sourceRiskTier }
          : {}),
      },
      ...(snapshot ? { intakeEnvelope: snapshot } : {}),
      custody: buildToolResultCustodyEdge(entry, snapshot, schedulerScreening),
    });
  }
  return custodyRecords;
}

/**
 * The custody edge for one observed tool result.
 *
 * - Enforce-mode quarantine at the scheduler seam replaced the result BEFORE
 *   the model saw it, so the message text is the fixed withheld placeholder.
 *   Hashing it would record boilerplate as evidence of what the model consumed,
 *   so the withheld state is recorded instead (ccgdz.5 acceptance).
 * - With no envelope at all there is no admission identity to bind a hash to,
 *   and a bare hash could later read as custody where there is none; the gap is
 *   named explicitly rather than left as silence.
 * - Otherwise the hash is over the exact post-scheduler message text — the
 *   bytes the model actually consumed, not the raw tool output.
 *
 * The envelope is always the one THIS result's own session write returned, so a
 * result can never borrow another call's admission identity.
 */
function buildToolResultCustodyEdge(
  entry: ToolResultMessage,
  snapshot: IntakeEnvelopeSnapshot | null,
  schedulerScreening: ReturnType<typeof getToolResultIntakeScreening>,
): ToolResultCustodyEdge {
  if (!snapshot) return { absenceReason: 'unscreened' };
  if (schedulerScreening?.withheld === true) {
    return { envelopeId: snapshot.envelopeId, absenceReason: 'withheld' };
  }
  return {
    envelopeId: snapshot.envelopeId,
    contentSha256: createHash('sha256')
      .update(extractToolResultText(entry), 'utf8')
      .digest('hex'),
  };
}

export function buildTurnRecord(input: {
  message: SubstrateMessage;
  sessionId?: string;
  turnId: TurnID;
  requestId: string;
  startedAt: number;
  completedAt: number;
  userSessionEntryId: number | null;
  assistantSessionEntryId: number | null;
  response?: AgentResponse;
  model?: string;
  assistantMessageContent?: string;
  turnMessages: AgentMessage[];
  status?: TurnRecord['status'];
  continuationStop?: ParentTurnContinuationStop;
  calledOff?: TurnCallOffReason;
  promptMode: MessagePromptOverrideMode;
  promptText: string;
  trustLevel: TrustLevel;
  speakerRole: 'user' | 'system';
  canonicalContactKey?: string;
  retrievalProvenanceRefs: string[];
  roleEnvelopeRefs?: string[];
  turnSnapshot?: TurnSnapshot;
  turnObservability?: TurnObservabilityRecord;
  internalStateSnapshotRef?: string;
  persistedUserMessageContent?: string;
  hashPromptText: (text: string) => string;
  introspectionSensitivityDecision?: IntrospectionTurnSensitivityDecision;
  /** Resolvable ref to this turn's durable custody snapshot (ccgdz.1). */
  custodySnapshotRef?: string;
  /** Why there is no such ref, when there is none. */
  custodySnapshotAbsence?: TurnRecord['custodySnapshotAbsence'];
  /**
   * Resolvable ref to this turn's durable context source manifest (ccgdz.4).
   * Absent when no manifest was recorded — which is the honest state, unlike
   * the synthesized `session:<channelId>|messages:<n>|memory_chars:<n>` display
   * string this replaced, which always looked like a reference and resolved to
   * nothing.
   *
   * On a `diverged` same-turn re-assembly this ref is still produced and points
   * at a SIBLING FOLD of the same turn (see the caveat on
   * `TurnRecord.contextManifestRef` in shared/contracts/runtime.ts, 8nq3h).
   */
  contextManifestRef?: string;
  /** Per-tool-result custody edges, keyed by lineage ref (ccgdz.5). */
  toolResultCustody?: ReadonlyMap<string, TurnToolResultCustodyRecord>;
}): TurnRecord {
  const toolCalls = buildTurnToolCalls(input.turnMessages, input.toolResultCustody);
  const roleEnvelopeRefs = normalizeRoleEnvelopeRefs(input.roleEnvelopeRefs);
  const provenanceRefs = [...new Set([
    `turn:${input.turnId}`,
    ...input.retrievalProvenanceRefs,
  ])];
  const status = input.status ?? 'completed';
  const assistantMessageContent = (input.assistantMessageContent ?? input.response?.content ?? '').trim();
  const authorName = input.message.authorName.trim();
  const model = input.response?.metadata.model ?? input.model?.trim();
  if (!model) {
    throw new Error('Turn record requires response metadata model or explicit model');
  }

  const observability = cloneTurnObservabilityForRecord(input.turnObservability);

  // Durable room/satellite place origin. Fail-closed: only recorded when the
  // authoritative routing envelope carried a non-empty placeId.
  const satelliteRouting = input.message.routing?.satellite;
  const boundPlaceId = resolveMessagePlaceId(input.message);
  const channelPrivacy = normalizeChannelPrivacy(input.message.routing?.channelPrivacy);
  const location = boundPlaceId
    ? {
      placeId: boundPlaceId,
      ...(satelliteRouting?.satelliteId.trim()
        ? { satelliteId: satelliteRouting.satelliteId.trim() }
        : {}),
    }
    : undefined;

  return {
    schemaVersion: 1,
    turnId: input.turnId,
    requestId: input.requestId,
    ...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim() } : {}),
    channelId: input.message.channelId,
    channelType: input.message.channelType,
    startedAt: input.startedAt,
    completedAt: Math.max(input.startedAt, input.completedAt),
    status,
    ...(input.continuationStop ? { continuationStop: { ...input.continuationStop } } : {}),
    ...(input.calledOff ? { calledOff: input.calledOff } : {}),
    ...(location ? { location } : {}),
    auditPrivacy: resolveTurnRecordAuditPrivacy(
      input.message,
      input.turnId,
      input.requestId,
      input.introspectionSensitivityDecision,
    ),
    ...(channelPrivacy ? { channelPrivacy } : {}),
    // Text and name as the store keeps them: the background queue binds its jobs
    // to this record and refuses a stored one that reads differently.
    userMessage: {
      role: input.speakerRole,
      content: (input.persistedUserMessageContent ?? input.message.content).trim(),
      timestamp: input.message.timestamp.getTime(),
      sourceMessageId: input.message.id,
      authorId: input.message.authorId,
      ...(authorName ? { authorName } : {}),
      ...(input.message.replyToMessageId
        ? { replyToMessageId: input.message.replyToMessageId }
        : {}),
      ...(input.userSessionEntryId != null ? { sessionEntryId: input.userSessionEntryId } : {}),
    },
    ...(assistantMessageContent
      ? {
        assistantMessage: {
          role: 'assistant' as const,
          content: assistantMessageContent,
          timestamp: Math.max(input.startedAt, input.completedAt),
          sourceMessageId: input.message.id,
          ...(input.assistantSessionEntryId != null ? { sessionEntryId: input.assistantSessionEntryId } : {}),
          ...(input.response?.metadata.runtimeFallbackProvenance
            ? { runtimeFallbackProvenance: input.response.metadata.runtimeFallbackProvenance }
            : {}),
        },
      }
      : {}),
    toolCalls,
    ...(input.contextManifestRef ? { contextManifestRef: input.contextManifestRef } : {}),
    ...(input.custodySnapshotRef ? { custodySnapshotRef: input.custodySnapshotRef } : {}),
    ...(input.custodySnapshotAbsence ? { custodySnapshotAbsence: input.custodySnapshotAbsence } : {}),
    internalStateSnapshotRef: buildTurnRecordInternalStateSnapshotRef({
      trust: input.trustLevel,
      contact: input.canonicalContactKey,
      prompt: input.turnSnapshot?.prompt?.versionPointer,
      memory: input.turnSnapshot?.memory?.versionPointer,
      session: input.turnSnapshot?.sessionContext?.versionPointer,
      self: input.internalStateSnapshotRef,
    }),
    extractedMemoryIds: [],
    concernDeltaRefs: [],
    contactDeltaRefs: [],
    ...(roleEnvelopeRefs.length > 0 ? { roleEnvelopeRefs } : {}),
    ...(observability
      ? { observability }
      : {}),
    versionPointers: {
      model,
      promptMode: input.promptMode,
      promptHash: input.hashPromptText(input.promptText),
      ...(input.turnSnapshot?.prompt?.versionPointer
        ? { promptStack: input.turnSnapshot.prompt.versionPointer }
        : {}),
      ...(input.turnSnapshot?.memory?.versionPointer
        ? { memoryState: input.turnSnapshot.memory.versionPointer }
        : {}),
      ...(input.turnSnapshot?.sessionContext?.versionPointer
        ? { sessionState: input.turnSnapshot.sessionContext.versionPointer }
        : {}),
    },
    provenanceRefs,
    ...(input.message.routing?.icpCorrelation
      ? { icpCorrelation: input.message.routing.icpCorrelation }
      : {}),
  };
}

/**
 * What a turn that somebody ended had done with her tools by then, for her
 * next one. A later prompt shows no tool results, and no words of hers tell of
 * these: she would do it all again. Names only, because this stands in her
 * conversation as a note of the runtime. Her movements are kept there already.
 */
export function noteWorkOfCalledOffTurn(turnMessages: AgentMessage[]): string | null {
  const used = buildTurnToolCalls(turnMessages)
    .filter(({ outcome, details }) => outcome !== 'dependency_skip' && !(isRecord(details) && details.notStarted === true))
    .flatMap(listWorkOfToolCall)
    .filter(({ name }) => name !== EMBODY_TOOL_NAME && /^[\w.:-]{1,64}$/u.test(name))
    .map(({ name, end }) => `${name}${end}`);
  return used.length === 0 ? null : (
    `That turn was cut short. By then you had used: ${[...new Set(used)].join(', ')}. What this did stays done.`
  );
}

/** A script of hers is one call. What it did are the calls inside, and it is worth a word itself only where it broke off. */
function listWorkOfToolCall({ toolName, isError, details }: TurnRecordToolCall): Array<{ name: string; end: string }> {
  const inner = isRecord(details) && Array.isArray(details.innerCalls)
    ? (details.innerCalls as CodeModeInnerToolCallSummary[])
      .map(({ tool, ok, withheld }) => ({ name: tool, end: ok || withheld ? '' : ' (failed)' }))
    : [];
  if (inner.length > 0 && isError === false) return inner;
  return [...inner, { name: toolName, end: isError ? ' (failed)' : isError === undefined ? ' (unfinished)' : '' }];
}

export function accumulateTurnUsage(messages: AgentMessage[], contextWindow: number): TurnUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let llmCalls = 0;
  let toolCalls = 0;
  let maxInputTokens = 0;
  let estimatedCostUsd = 0;

  for (const message of messages) {
    if (isAssistantAgentMessage(message)) {
      llmCalls += 1;
      inputTokens += message.usage.input;
      outputTokens += message.usage.output;
      cacheReadTokens += message.usage.cacheRead;
      maxInputTokens = Math.max(maxInputTokens, message.usage.input);
      estimatedCostUsd += message.usage.cost.total;
      continue;
    }

    if (isToolResultAgentMessage(message)) {
      toolCalls += 1;
    }
  }

  const contextUtilization = contextWindow > 0
    ? Math.min(100, (maxInputTokens / contextWindow) * 100)
    : 0;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    llmCalls,
    toolCalls,
    contextUtilization,
    ...(estimatedCostUsd > 0 ? { estimatedCostUsd } : {}),
  };
}

export function buildTurnToolSummary(turnMessages: AgentMessage[]): TurnToolSummary {
  let toolCalls = 0;
  let usedThinkTool = false;
  for (const msg of turnMessages) {
    if (isToolResultAgentMessage(msg)) {
      toolCalls += 1;
      if (msg.toolName === 'analysis_workbench') {
        usedThinkTool = true;
      }
    }
  }
  return { toolCalls, usedThinkTool };
}

export function isAssistantAgentMessage(message: AgentMessage): message is AssistantMessage {
  return (message as { role?: string }).role === 'assistant';
}

export function isToolResultAgentMessage(message: AgentMessage): message is ToolResultMessage {
  return (message as { role?: string }).role === 'toolResult';
}

export function sanitizePersistedReasoningText(reasoning: string | undefined): string | undefined {
  if (typeof reasoning !== 'string') return undefined;
  const normalized = reasoning
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n');
  if (!normalized) return undefined;
  if (REASONING_PLACEHOLDER_VALUES.has(normalized.toLowerCase())) return undefined;
  if (normalized.length > 280) return undefined;
  if (normalized.split('\n').length > 3) return undefined;
  if (REASONING_CONTAMINATION_PATTERNS.some(pattern => pattern.test(normalized))) return undefined;
  return normalized;
}

/** Copies for the record of a turn in which she was shown something: her thoughts repeat it. */
export function withoutThoughts(turnMessages: readonly AgentMessage[]): AgentMessage[] {
  return turnMessages.map((message) => {
    if (isAssistantAgentMessage(message)) {
      return { ...message, content: message.content.filter(block => block.type !== 'thinking') };
    }
    if (!isToolResultAgentMessage(message)) return message;
    const audit = getToolResultInvocationAudit(message);
    if (audit?.rationale === undefined) return message;
    const { rationale: _thoughts, ...kept } = audit;
    return attachToolResultInvocationAudit({ ...message }, kept);
  });
}

function buildTurnToolCalls(
  turnMessages: AgentMessage[],
  toolResultCustody?: ReadonlyMap<string, TurnToolResultCustodyRecord>,
): TurnRecordToolCall[] {
  const toolCalls: TurnRecordToolCall[] = [];
  const toolCallsById = new Map<string, TurnRecordToolCall>();
  for (const entry of turnMessages) {
    if (isAssistantAgentMessage(entry)) {
      const rationale = extractAssistantReasoning(entry);
      for (const toolCall of extractAssistantToolCalls(entry)) {
        const normalizedArguments = normalizeToolArguments(toolCall.name, toolCall.arguments);
        const provenanceRefs = collectToolProvenanceRefs({
          toolName: toolCall.name,
          toolCallId: toolCall.id,
          argumentsValue: normalizedArguments,
        });
        const record: TurnRecordToolCall = {
          toolName: toolCall.name,
          toolCallId: toolCall.id,
          ...(hasOwnKeys(normalizedArguments)
            ? { arguments: cloneUnknownValue(normalizedArguments) as Record<string, unknown> }
            : {}),
          ...(provenanceRefs.length > 0 ? { provenanceRefs } : {}),
          ...(rationale ? { rationale } : {}),
          ...(toolCall.thoughtSignature?.trim()
            ? { thoughtSignature: toolCall.thoughtSignature.trim() }
            : {}),
        };
        toolCalls.push(record);
        toolCallsById.set(toolCall.id, record);
      }
      continue;
    }

    if (!isToolResultAgentMessage(entry)) continue;
    const target = toolCallsById.get(entry.toolCallId);
    const invocationAudit = getToolResultInvocationAudit(entry);
    const fallbackArguments = invocationAudit
      ? redactSecretBearingToolArguments(
          normalizeToolArguments(entry.toolName, invocationAudit.arguments),
        )
      : undefined;
    const fallbackRationale = sanitizePersistedReasoningText(invocationAudit?.rationale);
    const fallbackThoughtSignature = invocationAudit?.thoughtSignature?.trim();
    const resultText = extractToolResultText(entry).trim();
    const outcome = resolveToolResultMessageOutcome(entry);
    const toolResultFields = {
      ...(outcome
        ? { outcome, isError: isToolCallErrorOutcome(outcome) }
        : typeof entry.isError === 'boolean'
          ? { isError: entry.isError }
          : {}),
      ...(resultText ? { resultText } : {}),
      ...(entry.details !== undefined ? { details: cloneUnknownValue(entry.details) } : {}),
    };
    const provenanceRefs = collectToolProvenanceRefs({
      toolName: entry.toolName,
      toolCallId: entry.toolCallId,
      argumentsValue: fallbackArguments,
      details: entry.details,
      existing: target?.provenanceRefs,
    });
    // ccgdz.5: the custody edge is LOOKED UP by the same lineage ref the
    // disclosure fold used, never recomputed from the message here. Keyed by
    // tool call id (via the ref), so two calls of the same tool never merge and
    // no call can borrow another's admission identity.
    const custodyRecord = toolResultCustody?.get(
      toolResultLineageRef(entry.toolName, entry.toolCallId),
    );
    const custodyFields = custodyRecord
      ? {
        ...(custodyRecord.intakeEnvelope
          ? { intakeEnvelope: custodyRecord.intakeEnvelope }
          : {}),
        resultCustody: custodyRecord.custody,
      }
      : {};

    if (target) {
      Object.assign(target, toolResultFields, custodyFields);
      if (provenanceRefs.length > 0) {
        target.provenanceRefs = provenanceRefs;
      }
      continue;
    }

    const fallbackRecord: TurnRecordToolCall = {
      toolName: entry.toolName,
      toolCallId: entry.toolCallId,
      ...(hasOwnKeys(fallbackArguments)
        ? { arguments: cloneUnknownValue(fallbackArguments) as Record<string, unknown> }
        : {}),
      ...(provenanceRefs.length > 0 ? { provenanceRefs } : {}),
      ...(fallbackRationale ? { rationale: fallbackRationale } : {}),
      ...(fallbackThoughtSignature ? { thoughtSignature: fallbackThoughtSignature } : {}),
      ...toolResultFields,
      ...custodyFields,
    };
    toolCalls.push(fallbackRecord);
    // ccgdz.5: a transcript with no assistant tool-call message (recovery,
    // synthetic replay) still owns exactly one record per tool call id, so a
    // repeated result for that id merges the way an assistant-carried one does.
    // Without this a retry would leave two entries under one id, each stamped
    // with the LAST result's custody edge — a duplicated, misattributed edge.
    if (entry.toolCallId.trim()) toolCallsById.set(entry.toolCallId, fallbackRecord);
  }
  return toolCalls;
}

function resolveToolResultMessageOutcome(entry: ToolResultMessage) {
  const outcome = (entry as ToolResultMessage & { outcome?: unknown }).outcome;
  return isToolCallOutcome(outcome) ? outcome : undefined;
}

type AssistantToolCall = Extract<AssistantMessage['content'][number], { type: 'toolCall' }>;

function extractAssistantToolCalls(message: AssistantMessage): AssistantToolCall[] {
  return message.content.filter((block): block is AssistantToolCall => block.type === 'toolCall');
}

function extractAssistantReasoning(message: AssistantMessage): string | undefined {
  const reasoning = message.content
    .filter((block): block is Extract<AssistantMessage['content'][number], { type: 'thinking' }> => (
      block.type === 'thinking' && typeof block.thinking === 'string'
    ))
    .map(block => block.thinking.trim())
    .filter(Boolean)
    .join('\n\n');
  return sanitizePersistedReasoningText(reasoning);
}

function cloneTurnObservabilityForRecord(
  turnObservability: TurnObservabilityRecord | undefined,
): TurnObservabilityRecord | undefined {
  if (!turnObservability) return undefined;
  const cloned = cloneTurnObservabilityRecord(turnObservability);
  const sanitizedReasoning = sanitizePersistedReasoningText(
    cloned.snapshot?.promptContext?.response?.reasoning,
  );
  if (cloned.snapshot?.promptContext?.response) {
    if (sanitizedReasoning) {
      cloned.snapshot.promptContext.response.reasoning = sanitizedReasoning;
    } else {
      delete cloned.snapshot.promptContext.response.reasoning;
    }
  }
  if (cloned.snapshot) {
    stripDerivableTurnSnapshotDuplicates(cloned.snapshot);
  }
  return cloned;
}

/**
 * Turn-record slimming (bead hgw3.3): the PERSISTED snapshot drops duplicated
 * data that is byte-derivable from the canonical PromptPlan at read time. The
 * LIVE snapshot on the event bus is untouched — this runs only on the cloned
 * record inside buildTurnRecord.
 *
 * - promptContext.providerObservability.providerWireMessages is removed only
 *   when byte-equal to the read-side derivation
 *   (deriveProviderWireMessagesForTurnSnapshot — the same function the Garden
 *   Loom uses). Turn shapes where the shipped current message diverges from
 *   currentTurnInput (group-attribution wrapping, system-speaker notes, MoA
 *   collapsed prompts, vision content blocks) fail the comparison and keep the
 *   embedded capture verbatim.
 * - toolContext.activeTools is removed only when byte-identical to
 *   plan.toolDefinitions (bound from the same array at write time); readers
 *   fall back to the plan.
 *
 * Absence is the signal ("derive from the plan") — fields are deleted, never
 * coerced to [].
 */
function stripDerivableTurnSnapshotDuplicates(snapshot: TurnSnapshotRecord): void {
  const plan = snapshot.plan;
  if (!plan) return;

  const promptContext = snapshot.promptContext;
  const providerObservability = promptContext?.providerObservability;
  if (promptContext && providerObservability?.providerWireMessages) {
    const derived = deriveProviderWireMessagesForTurnSnapshot({
      plan,
      transport: providerObservability.systemRole.transport,
      currentTurnInput: promptContext.currentTurnInput,
    });
    if (JSON.stringify(derived) === JSON.stringify(providerObservability.providerWireMessages)) {
      delete providerObservability.providerWireMessages;
    }
  }

  const toolContext = snapshot.toolContext;
  if (
    toolContext?.activeTools
    && JSON.stringify(toolContext.activeTools) === JSON.stringify(plan.toolDefinitions)
  ) {
    delete toolContext.activeTools;
    if (!toolContext.adaptiveSnapshot) {
      delete snapshot.toolContext;
    }
  }
}

function hasOwnKeys(value: Record<string, unknown> | undefined): boolean {
  return Object.keys(value ?? {}).length > 0;
}

function collectToolProvenanceRefs(input: {
  toolName: string;
  toolCallId?: string;
  argumentsValue?: Record<string, unknown>;
  details?: unknown;
  existing?: string[];
}): string[] {
  const refs = new Set<string>();
  for (const ref of input.existing ?? []) {
    const normalized = ref.trim();
    if (normalized) refs.add(normalized);
  }

  const invocationRef = buildToolInvocationProvenanceRef(
    input.toolName,
    input.toolCallId,
    input.argumentsValue,
  );
  if (invocationRef) refs.add(invocationRef);

  collectProvenanceRefsFromUnknown(input.details, refs, false);
  return [...refs];
}

function buildToolInvocationProvenanceRef(
  toolName: string,
  toolCallId: string | undefined,
  argumentsValue: Record<string, unknown> | undefined,
): string | undefined {
  const normalizedToolName = toolName.trim();
  const normalizedToolCallId = toolCallId?.trim();
  if (!normalizedToolName || !normalizedToolCallId) return undefined;
  const shardSource = normalizeShardSource(argumentsValue?.[INTERNAL_SHARD_SOURCE_PARAM]);
  if (shardSource) {
    return `source:${shardSource}|tool:${normalizedToolName}|invocation:${normalizedToolCallId}`;
  }
  return `source:tool:${normalizedToolName}|invocation:${normalizedToolCallId}`;
}

function normalizeShardSource(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function collectProvenanceRefsFromUnknown(
  value: unknown,
  refs: Set<string>,
  collectDirectString: boolean,
): void {
  if (typeof value === 'string') {
    if (!collectDirectString) return;
    const normalized = value.trim();
    if (normalized) refs.add(normalized);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectProvenanceRefsFromUnknown(entry, refs, collectDirectString);
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, entry] of Object.entries(value)) {
    const shouldCollectString = key === 'provenanceRef'
      || key === 'sourceRef'
      || key === 'provenanceRefs'
      || key === 'sourceRefs';
    collectProvenanceRefsFromUnknown(entry, refs, shouldCollectString);
  }
}

function extractToolResultText(message: ToolResultMessage): string {
  const content = message.content;
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    const textParts = content
      .filter((block): block is TextContent => block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('');
    if (textParts.trim()) {
      return textParts;
    }

    try {
      return JSON.stringify(content);
    } catch {
      return '';
    }
  }

  return '';
}
