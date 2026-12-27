import type { CompanionSight } from '../../../embodiment/sight.js';
import type { ReplyPart } from '../reply-parts.js';
import type { Agent, AgentMessage, AgentTool } from '../../../../boundary/pi-agent/index.js';
import type { ScratchpadViewer } from '../../../../faculties/memory/scratchpad-visibility.js';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { EventBus, EventMap } from '../../../../shared/event-bus.js';
import type { CostTelemetryPort } from '../../../../shared/telemetry/cost-telemetry-port.js';
import type {
  DurableRunChargeProbe,
  DurableRunChargeRecorder,
} from '../../../../shared/telemetry/run-charge.js';
import type { ComposeContext } from '../../../identity/prompt-types.js';
import type { ImageVisionReviewer } from '../../../../shared/contracts/image-vision-review.js';
import type { GeneratedImageAssetPreparer } from '../../../../primitives/images/generated-media.js';
import type { VisionIntakeImageScreenerPort } from '../vision-attachments.js';
import type { SessionManager } from '../../../session/manager.js';
import type { CapturedSessionReads } from '../../../session/manager/captured-session-owner.js';
import type { TurnToolResultCustodyRecord } from '../turn-tool-result-custody.js';
import type { DisclosureLineage } from '../../../cogsec/disclosure/contracts.js';
import type { ActiveTurnEgressCustody } from '../../../cogsec/disclosure/egress-delivery-record.js';
import type { EgressDeliveryRecorder } from '../../../cogsec/disclosure/egress-delivery-recorder.js';
import type { ToolResultCustodyEdge } from '../../../../shared/contracts/tool-result-custody.js';
import type { ContextSourceManifestBlockInput } from '../../../cogsec/disclosure/context-source-manifest.js';
import type { MetacognitiveFlag } from '../../../self-model/metacognition.js';
import type { InternalState } from '../../../self-model/state.js';
import type {
  SkillsRuntimePromptPort,
  TurnToolSummary,
} from '../../../../shared/contracts/skills-runtime-port.js';
import type { ChannelMeta } from '../../../../system/trust/policy.js';
import type { TrustLevel } from '../../../../system/trust/types.js';
import type { SatellitePresencePort } from '../../satellite-adapter-port.js';
import type { CompanionPresenceTurnPort } from '../../companion-presence-runtime.js';
import type {
  AgentResponse,
  Attachment,
  CorrelationMetadata,
  InferredPostTurnAction,
  MessagePromptOverride,
  MessagePromptOverrideMode,
  ObservabilityCallType,
  ParentTurnContinuationStop,
  ResponseStyle,
  SubstrateMessage,
  TurnCustodySnapshotOutcome,
  TurnID,
  TurnModelLane,
  TurnRecord,
  TurnUsage,
} from '../../../../shared/contracts/runtime.js';
import type { CoreSubstrateConfig } from '../../../../system/config/runtime-config-contracts.js';
import type { ContextBudgetTurnCharacteristics } from '../../../../shared/context-budget.js';
import type { ObserverEvalSidecarRuntime } from '../../../eval/observer-sidecar/types.js';
import type { ContextManifest } from '../../../session/context-manifest.js';
import type { TurnObservabilityRecord } from '../../../turns/observability.js';
import type { TurnPromptSnapshot, TurnSnapshot } from '../../../turns/snapshot.js';
import type { EventBridge } from '../../event-bridge.js';
import type { ToolWiringValidationMode } from '../../tool-wiring-validator.js';
import type {
  LLMProviderPort,
  MemoryExtractor,
  MemoryProvider,
  WikiRetrievalPort,
} from '../../contracts.js';
import type { FatigueBudgetPort } from '../../fatigue/fatigue-budget.js';
import type { HumanAttentionPressurePort } from '../../fatigue/human-attention-pressure.js';
import type { IcpFatigueRegulationReservationPort } from '../../fatigue/regulation-reservation.js';
import type { AdaptiveToolRuntimeState } from '../../adaptive-tools-telemetry.js';
import type { EmotionSelfModelRuntime } from '../emotion-self-model-runtime.js';
import type {
  ParticipantRelationshipEdgeInput,
  ResolvedAuthorContext,
  UserRuntimeProfile,
} from '../runtime-context.js';
import type { ToolTurnOutcome } from '../tool-runtime-contracts.js';
import type { ApprovalQueuePort } from '../../../../system/capabilities/approval-queue-port.js';
import type { NotificationPort } from '../../../../shared/contracts/notification-port.js';
import type { TurnCallOffReason } from '../../../../shared/contracts/turn-call-off.js';
import type { ArtifactEgressDestination } from '../../../artifacts/sensitivity-egress.js';
import type { OwnConversation } from '../../../../shared/contracts/own-conversation.js';
import type { PromptCacheTurnRuntime } from './prompt-cache-runtime.js';
import type { CompletionNoticeBuffer } from '../../completion-notices.js';
import type { ProviderRuntime } from '../../../../primitives/llm/provider-runtime.js';
import type { SessionActorKind } from '../../../session/turn-provenance.js';
import type { ConversationScopeSpeaker } from '../../../session/conversation-scope.js';
import type { ViewerCeiling } from '../../../session/viewer-ceiling.js';
import type { IntakeFirewallMode } from '../../../../system/config/intake-policy-config.js';
import type { ForegroundWorkLease } from '../../background-work/supervisor.js';
import type { EnqueueBackgroundWorkInput } from '../../background-work/types.js';

export interface TurnSessionIdentity {
  readonly sourceChannelId: string;
  readonly logicalSessionId: string;
}

export type TurnSessionManager = Pick<
  SessionManager,
  | 'findUniqueSourceRecordedTurn'
  | 'recordTurn'
  | 'deferBackgroundWorkHandoffRecovery'
  | 'appendSystemNote'
  | 'appendContextSystemNote'
>;

export type TurnAdmissionSessionManager = TurnSessionManager & Pick<
  SessionManager,
  | 'resolveSessionForIngress'
  | 'createCapturedSessionReads'
>;

export interface TurnExecutionRuntime {
  /** Aborts when somebody stops or withdraws this turn; its reason is a TurnCallOffReason where the caller gave one. */
  calledOff: AbortSignal;
  eventBus: EventBus;
  costTelemetry: CostTelemetryPort;
  durableChargeRecorder?: DurableRunChargeRecorder | null;
  durableChargeProbe?: DurableRunChargeProbe | null;
  fatigueBudget?: FatigueBudgetPort | null;
  humanAttentionPressure?: HumanAttentionPressurePort | null;
  fatigueRegulationReservations?: IcpFatigueRegulationReservationPort | null;
  satellitePresence: SatellitePresencePort;
  /**
   * Cross-companion presence (sprint 10, W5a). Absent/null (single-companion,
   * flag-off) skips the per-turn presence write entirely.
   */
  companionPresence?: CompanionPresenceTurnPort | null;
  llmClient: LLMProviderPort;
  runtime: ProviderRuntime;
  imageVisionReviewer: ImageVisionReviewer | null;
  /** What a page shows her this turn; absent or null where she has no eyes. */
  sight?: Pick<CompanionSight, 'contextBlock' | 'isShown'> | null;
  /** Host-owned generated-image asset preparation; null withholds generated images. */
  generatedImageAssetPreparer?: GeneratedImageAssetPreparer | null;
  /** htm9.8 vision intake screener; null when the firewall is not wired. */
  visionIntakeScreener: VisionIntakeImageScreenerPort | null;
  cogSecMode: IntakeFirewallMode;
  /**
   * Deliberately excludes owner-sensitive reads and general mutable resolution.
   * Admitted code receives CapturedSessionReads explicitly.
   */
  sessionManager: TurnSessionManager;
  config: CoreSubstrateConfig;
  runtimeMode: ToolWiringValidationMode;
  agent: Agent;
  bridge: EventBridge;
  systemPrompt: string;
  /** Prompt-cache directive holder + prefix-stability tracker (E2.4). */
  promptCacheRuntime: PromptCacheTurnRuntime;
  /** Ephemeral background-completion notices rendered once into the next prompt. */
  completionNotices: Pick<CompletionNoticeBuffer, 'drain'>;
  /** This turn answers nobody: what only she was told in it waits for the next one of the conversation. */
  returnPrivateNotes: () => void;
  memoryProvider: MemoryProvider | null;
  artifactApprovalQueue?: ApprovalQueuePort | null;
  artifactApprovalNotifier?: NotificationPort | null;
  shareApprovedArtifacts?: (
    attachments: readonly Attachment[],
    destination: ArtifactEgressDestination,
  ) => Promise<void>;
  memoryExtractor: MemoryExtractor | null;
  calendarStore?: import('../../../scheduler/calendar.js').CalendarStore;
  /** E8.3: supplemental wiki RAG provider; null until the projection is wired. */
  wikiRetrieval: WikiRetrievalPort | null;
  /**
   * W5b: places soft-registry threaded from startup, used to resolve the
   * companion's current site for wiki shared-world scope. Optional/undefined
   * behaves as no situated site (personal-only retrieval).
   */
  placesRegistry?: import('../../../../shared/contracts/places-registry.js').PlacesRegistryConfig | undefined;
  /**
   * Fallback situated place for a placeless turn — dual-presence aware
   * (vinz.29): a deliberate virtual `move` (vinz.26), else on mindspace
   * (plain-chat) turns the twin of the durable last-known physical room, else
   * the active physical emanation. Takes the turn message because the mode is
   * classified per turn from its routing origin. Keeps the wiki shared-world
   * scope and the mindspace presence write in lockstep with the rendered
   * situated block. Absent ⇒ turn-message resolution only.
   */
  resolveSituatedFallbackPlaceId?: (message: SubstrateMessage) => string | undefined;
  /**
   * Virtual-activity presence follow (vinz.21): evaluated once per turn on
   * the pre-turn path AFTER author/trust resolution. When the trusted partner
   * is active in a place-bound virtual companion-room the companion is not
   * present at, this pulls her virtual presence there through the same port
   * path a deliberate move uses (arrival semantics + room-entry note).
   * Never throws (the follower fails closed internally). Absent ⇒ no
   * evaluation (minimal runtimes/tests).
   */
  followVirtualRoomActivity?: (
    message: SubstrateMessage,
    author: import('../../virtual-room-follow.js').VirtualFollowAuthorContext,
  ) => Promise<void>;
  skillsRuntime: SkillsRuntimePromptPort | null;
  evaluateReflectionNudge: (toolSummary: TurnToolSummary) => string | null;
  emotionSelfModelRuntime: EmotionSelfModelRuntime;
  observerEvalSidecar?: ObserverEvalSidecarRuntime | null;
  backgroundWorkMaxAttempts: number;
  beginForegroundBackgroundWork: (logicalSessionId: string) => ForegroundWorkLease | null;
  endForegroundBackgroundWork: (lease: ForegroundWorkLease | null) => Promise<void>;
  enqueuePostTurnBackgroundWork: (
    inputs: readonly EnqueueBackgroundWorkInput[],
  ) => Promise<void>;
  resolveTaskKind: (message: SubstrateMessage) => string | undefined;
  buildTurnBudgetCharacteristics: (
    message: SubstrateMessage,
    taskKind?: string,
  ) => ContextBudgetTurnCharacteristics;
  resolveTurnCallType: (
    message: SubstrateMessage,
    taskKind: string | undefined,
  ) => ObservabilityCallType;
  buildTurnCorrelation: (
    message: SubstrateMessage,
    callType: ObservabilityCallType,
    turnId: TurnID,
    requestId: string,
    logicalSessionId: string,
  ) => CorrelationMetadata;
  withCorrelationPurpose: (
    correlation: CorrelationMetadata,
    purpose: string,
  ) => CorrelationMetadata;
  resolveAuthorContext: (message: SubstrateMessage) => Promise<ResolvedAuthorContext>;
  /**
   * The delegating conversation's viewer ceiling for a subagent or shard
   * (psfn-framework-mzytp); null for an ordinary agent.
   */
  viewerCeiling: () => ViewerCeiling | null;
  /**
   * E3.3 envelope derivation input: how many of the recent-speaker window's
   * distinct speakers resolve to contacts. Fail closed: lookup failures count
   * as unresolved, never resolved.
   */
  countResolvableSpeakerContacts: (
    message: SubstrateMessage,
    speakers: readonly ConversationScopeSpeaker[],
  ) => Promise<number>;
  /**
   * E4.4 orchestrator fetch: pre-prompt lookup of live, high-confidence
   * relationship edges between currently listed participants. Group turns only;
   * fails closed to an empty set. The producer renders; this never renders.
   */
  resolveParticipantRelationships: (
    message: SubstrateMessage,
    conversationScope: import('../../../session/conversation-scope.js').ConversationScope,
    trustLevel: TrustLevel,
  ) => Promise<ParticipantRelationshipEdgeInput[]>;
  emitTurnStage: (
    message: SubstrateMessage,
    turnStartMs: number,
    turnId: TurnID,
    requestId: string,
    stage: 'trust' | 'memory' | 'fatigue' | 'context' | 'first-token' | 'prompt' | 'end',
    callType: ObservabilityCallType,
    payload: Record<string, unknown>,
  ) => EventMap['agent.turn.stage'];
  recordUserMessage: (
    message: SubstrateMessage,
    turnSessionIdentity: TurnSessionIdentity,
    turnId: TurnID,
    requestId: string,
    trustLevel: TrustLevel,
    continuityUserId?: string,
    contentOverride?: string,
    actorKind?: SessionActorKind,
    speakerContactId?: string,
  ) => number | null;
  recordSystemMessage: (
    message: SubstrateMessage,
    turnSessionIdentity: TurnSessionIdentity,
    turnId: TurnID,
    requestId: string,
    content: string,
    continuityUserId?: string,
  ) => number | null;
  resolveChannelType: (message: SubstrateMessage) => string | undefined;
  /** Mounts the model of a turn, or of chat without a message, and names the lane that answers with it. */
  ensureModel: (message?: SubstrateMessage) => TurnModelLane | undefined;
  captureTurnPromptSnapshot: (ctx: ComposeContext) => TurnPromptSnapshot;
  captureAuthoritativeSystemPrompt?: (systemPrompt: string) => void;
  buildScratchpadContextBlock: (viewer: ScratchpadViewer) => string;
  normalizeTurnPromptOverride: (message: SubstrateMessage) => MessagePromptOverride;
  resolveResponseStyle: (
    message: SubstrateMessage,
    channelType: string | undefined,
    channelMeta: ChannelMeta,
  ) => ResponseStyle;
  buildPromptTemplateVariables: (
    message: SubstrateMessage,
    resolvedUserName: string,
    trustLevel: TrustLevel,
    channelType: string | undefined,
    canonicalContactKey: string | undefined,
    subjectIdentityKey: string | undefined,
    now: Date,
  ) => Record<string, string>;
  buildDynamicPromptTemplateVariables: (
    message: SubstrateMessage,
    resolvedUserName: string,
    trustLevel: TrustLevel,
    relationshipType: ResolvedAuthorContext['relationshipType'] | undefined,
    channelType: string | undefined,
    canonicalContactKey: string | undefined,
    subjectIdentityKey: string | undefined,
    responseStyle: ResponseStyle,
    now: Date,
    taskKind: string | undefined,
    templateVariables: Record<string, string>,
    internalState: InternalState,
    metacognitiveFlags: readonly MetacognitiveFlag[],
    emotionAppraisalChain: readonly import('../../../emotion/appraisal.js').EmotionAppraisalEntry[],
    currentUserRuntimeProfile: UserRuntimeProfile | undefined,
    conversationScope: import('../../../session/conversation-scope.js').ConversationScope,
    participantRelationshipEdges: readonly ParticipantRelationshipEdgeInput[],
    // Owner-bound recent-message reads for the admitted turn. The dynamic-
    // variable builder must read recent history through this facade, never the
    // raw SessionManager: it runs inside the captured owner scope where mutable
    // reads fail closed (assertMutableSessionReadAllowed).
    capturedSessionReads: CapturedSessionReads,
    ownConversation: OwnConversation | undefined,
  ) => Promise<Record<string, string>>;
  setCurrentSelfModelState: (
    state: InternalState,
    snapshotRef: string,
    metacognitiveFlags: readonly MetacognitiveFlag[],
  ) => Promise<void>;
  /**
   * Publish the per-turn outbound disclosure lineage (jp36.1.3) so the egress
   * tool guard composes the destination check over it for the rest of the turn.
   */
  setCurrentTurnDisclosureLineage: (lineage: DisclosureLineage) => void;
  getCurrentTurnDisclosureLineage: () => DisclosureLineage | undefined;
  /**
   * Persist the folded lineage as a durable custody snapshot
   * (psfn-framework-ccgdz.1) and return its resolvable ref (`turn:<turnId>`),
   * or a NAMED absence reason when no custody store is wired, the write failed,
   * or the stored snapshot disagreed with this fold. Never throws: a
   * custody-store outage must not convert into a turn failure.
   */
  recordTurnCustodySnapshot: (input: {
    lineage: DisclosureLineage;
    turnId: TurnID;
    requestId: string;
    toolResultEdges?: ReadonlyMap<string, ToolResultCustodyEdge>;
  }) => Promise<TurnCustodySnapshotOutcome>;
  /**
   * Persist the assembled prompt plan's per-block source manifest
   * (psfn-framework-ccgdz.4) and return its resolvable ref (`turn:<turnId>`),
   * or undefined when no store is wired or the write failed visibly. Never
   * throws, for the same reason the snapshot write does not.
   */
  recordTurnContextManifest: (input: {
    turnId: TurnID;
    requestId: string;
    blocks: readonly ContextSourceManifestBlockInput[];
  }) => Promise<string | undefined>;
  /**
   * Publish this turn's egress custody state (psfn-framework-ccgdz.6). It is
   * called TWICE: once with the correlation alone before generation starts, so
   * a model-invoked egress inside the tool loop can key its delivery record to
   * this turn, and again with the durable proof once the record-first snapshot
   * write settles, so a post-fold deliverer can cite it. `null` clears it (fail
   * closed: no proof published means no proof claimed).
   */
  setCurrentTurnEgressCustody: (custody: ActiveTurnEgressCustody | null) => void;
  /** Durable egress delivery-record sink; null when no custody store is wired. */
  getEgressDeliveryRecorder: () => EgressDeliveryRecorder | null;
  buildRuntimeContext: (
    message: SubstrateMessage,
    resolvedUserName: string,
    trustLevel: TrustLevel,
    relationshipType: ResolvedAuthorContext['relationshipType'] | undefined,
    channelType: string | undefined,
    canonicalContactKey: string | undefined,
    subjectIdentityKey: string | undefined,
    responseStyle: ResponseStyle,
    now: Date,
    taskKind: string | undefined,
    templateVariables: Record<string, string>,
    internalState: InternalState,
    metacognitiveFlags: readonly MetacognitiveFlag[],
    emotionAppraisalChain: readonly import('../../../emotion/appraisal.js').EmotionAppraisalEntry[],
    conversationScope?: import('../../../session/conversation-scope.js').ConversationScope,
  ) => string;
  buildPromptPrefixCacheKey: (
    message: SubstrateMessage,
    channelType: string | undefined,
    canonicalContactKey: string | undefined,
    subjectIdentityKey: string | undefined,
  ) => string;
  buildStaticPromptSettingsHash: (
    templateVariables: Record<string, string>,
    staticPrefixTemplate?: string,
  ) => string;
  resolveStaticPromptPrefix: (params: {
    cacheKey: string;
    staticPrefixTemplate: string;
    staticHash: string;
    settingsHash: string;
    now: Date;
    variables: Record<string, string>;
  }) => Promise<string>;
  hashPromptText: (text: string) => string;
  getPersonaAdaptation: (
    trustLevel: TrustLevel,
    internalState: InternalState,
    metacognitiveFlags: readonly MetacognitiveFlag[],
    templateVariables?: Record<string, string>,
  ) => string | null;
  resolveContextWindow: () => number;
  resolveToolTurnOutcome: (
    message: SubstrateMessage,
    taskKind: string | undefined,
  ) => ToolTurnOutcome;
  getAdaptiveToolRuntimeState: () => AdaptiveToolRuntimeState;
  getActiveTurnTools: () => readonly AgentTool<any>[];
  applyActiveToolsToAgentForTurn: (
    message: SubstrateMessage,
    taskKind: string | undefined,
    callType: ObservabilityCallType,
    correlation: CorrelationMetadata,
    toolTurnOutcome: ToolTurnOutcome,
  ) => void;
  setActiveTurnContext: (
    correlation: CorrelationMetadata,
    taskKind: string | null,
    intent: string | null,
    turnSessionIdentity: TurnSessionIdentity,
  ) => void;
  clearActiveTurnContext: () => void;
  setActiveTurnCorrelation: (correlation: CorrelationMetadata | null) => void;
  extractReply: () => ReplyPart[];
  getLatestAssistantMessage: () => AssistantMessage | null;
  accumulateTurnUsage: (messages: AgentMessage[]) => TurnUsage;
  recordToolObservations: (
    message: SubstrateMessage,
    turnSessionIdentity: TurnSessionIdentity,
    turnId: TurnID,
    requestId: string,
    turnMessages: AgentMessage[],
    trustLevel: TrustLevel,
  ) => TurnToolResultCustodyRecord[];
  recordAssistantMessage: (
    message: SubstrateMessage,
    turnSessionIdentity: TurnSessionIdentity,
    turnId: TurnID,
    requestId: string,
    responseText: string,
    trustLevel: TrustLevel,
    continuityUserId?: string,
    emotionSnapshot?: import('../../../emotion/state.js').EmotionStateSnapshot | null,
    recoveryResponse?: AgentResponse,
    runtimeFallbackProvenance?: import('../../../../shared/contracts/runtime.js').RuntimeFallbackProvenance,
    attachments?: AgentResponse['attachments'],
  ) => number | null;
  buildTurnToolSummary: (turnMessages: AgentMessage[]) => TurnToolSummary;
  inferPostTurnActions: (context: {
    message: SubstrateMessage;
    response: AgentResponse;
    turnMessages: AgentMessage[];
    turnId: TurnID;
    completedAt: number;
    contextManifest?: ContextManifest;
    canonicalContactKey?: string;
    capturedSessionReads: CapturedSessionReads;
  }) => Promise<InferredPostTurnAction[]>;
  buildTurnRecord: (input: {
    message: SubstrateMessage;
    turnSessionIdentity: TurnSessionIdentity;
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
    turnSnapshot?: TurnSnapshot;
    turnObservability?: TurnObservabilityRecord;
    internalStateSnapshotRef?: string;
    persistedUserMessageContent?: string;
    custodySnapshotRef?: string;
    custodySnapshotAbsence?: TurnRecord['custodySnapshotAbsence'];
    contextManifestRef?: string;
    toolResultCustody?: ReadonlyMap<string, TurnToolResultCustodyRecord>;
  }, sessionReads: CapturedSessionReads) => TurnRecord;
  emitTelemetry: (event: string, payload: Record<string, unknown>) => void;
  consumeIntentionalNoReplyDecision: (turnId: TurnID) => AgentResponse['metadata']['noReply'] | null;
  runIntentionPostTurnHooks: (context: {
    message: SubstrateMessage;
    response: AgentResponse;
    turnMessages: AgentMessage[];
    turnId: TurnID;
    completedAt: number;
    canonicalContactKey?: string;
    icpCorrelation?: import('../../../../shared/contracts/icp-autonomy.js').IcpConversationCorrelation;
  }) => Promise<void>;
}

/**
 * Mutable session resolution is admitted only at the outer turn boundary.
 * Once the owner facade is captured, the narrower TurnExecutionRuntime is
 * threaded through every admitted helper.
 */
export type TurnAdmissionRuntime = Omit<TurnExecutionRuntime, 'sessionManager'> & {
  sessionManager: TurnAdmissionSessionManager;
};
