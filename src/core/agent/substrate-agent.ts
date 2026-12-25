// ── SubstrateAgent ──
// Wraps pi-agent-core's Agent class, replacing the manual streamWithToolLoop
// from the legacy in-house loop implementation. pi-agent-core handles tool
// calling/execution/looping
// internally — we just configure it and subscribe to events for streaming.
//
// Provider interfaces (LLMProviderPort, MemoryProvider,
// MemoryExtractor) are re-exported here for callers that import contracts
// from the SubstrateAgent module.

import { resolveUncontextedTurnChargeLane } from './worker-lanes.js';
import { resolveTurnCallType } from './substrate-agent/turn-observability.js';
import {
  buildSessionMetadataWithSpeakerAttribution,
  resolveProvenSpeakerContactId,
} from '../session/speaker-attribution.js';
import { Agent } from '../../boundary/pi-agent/index.js';
import type { AgentTool, SubstrateStreamFn } from '../../boundary/pi-agent/index.js';
import type { UserMessage } from '@earendil-works/pi-ai';
import type { EventBus } from '../../shared/event-bus.js';
import { createEventBusCostTelemetryPort } from '../../shared/telemetry/cost-telemetry-port.js';
import {
  getRunChargeContext,
  runWithChargeContext,
  type DurableRunChargeProbe,
  type DurableRunChargeRecorder,
} from '../../shared/telemetry/run-charge.js';
import { createMemoryAppCache } from '../../shared/cache/memory-cache.js';
import type { AppCache } from '../../shared/cache/types.js';
import { RUNTIME_LAYOUT_MODE, resolveRuntimeLayoutMode } from '../../persistence/layout.js';
import type { SessionManager } from '../session/manager.js';
import { formatAttributedSystemContent } from '../session/entry-attribution.js';
import type { AgentResponse, Attachment, CorrelationMetadata, MessagePromptOverride, ResponseStyle, SubstrateMessage } from '../../shared/contracts/runtime.js';
import { resolveHealthEventOwner } from '../../shared/contracts/health-event.js';
import type { PlacesRegistryConfig } from '../../shared/contracts/places-registry.js';
import type { CapabilityTier, CoreSubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { ContactStorePort } from '../contacts/contact-store-port.js';
import { resolveIcpAutonomyCandidateSchedulerOrigin } from '../icp/candidate-scheduler-origin.js';
import type { ContactTrackingGate } from '../contacts/tracking-gate.js';
import type { ImageVisionReviewer } from '../../shared/contracts/image-vision-review.js';
import type { GeneratedImageAssetPreparer } from '../../primitives/images/generated-media.js';
import type { VisionIntakeImageScreenerPort } from './substrate-agent/vision-attachments.js';
import type { LLMProviderPort, MemoryProvider, MemoryExtractor, ScratchpadProvider, WikiRetrievalPort } from './contracts.js';
import {
  resolveChannelResponseStyle,
  type ChannelMeta,
} from '../../system/trust/policy.js';
import type { DisclosureLineage } from '../cogsec/disclosure/contracts.js';
import type { CustodySnapshotStorePort } from '../cogsec/disclosure/custody-snapshot.js';
import type {
  ActiveTurnEgressCustody,
  CompletedTurnEgressCustody,
  CompletedTurnEgressCustodyCapture,
  EgressDeliveryRecordStorePort,
} from '../cogsec/disclosure/egress-delivery-record.js';
import { EgressDeliveryRecorder } from '../cogsec/disclosure/egress-delivery-recorder.js';
import { applyAdmittedToolResultDisclosureFloor } from '../cogsec/disclosure/mcp-turn-context.js';
import type {
  ChannelPromptRegistryPort,
  MessageHandlerOptions,
} from '../../shared/contracts/channel-prompt-port.js';
import type { PromptComposer } from '../identity/prompt-composer.js';
import {
  createSubstrateStreamFn,
  type SubstrateStreamTransport,
  type SubstrateStreamRuntimeOptions,
} from './stream-adapter.js';
import type { ProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import { PiProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import { createActiveEmanationSatellitePresencePort } from './satellite-adapter-port.js';
import {
  abortActiveAgentRun,
  preemptActiveAgentRun,
  installAgentToolSchedulerPatch,
  type AgentRunAbortResult,
} from '../../boundary/pi-agent/agent-loop-patch.js';
import type { ToolCallEvidenceDependency } from '../../shared/contracts/tool-call-outcome.js';
import { PromptCacheTurnRuntime } from './substrate-agent/turn-execution/prompt-cache-runtime.js';
import { TurnRunReservation } from './substrate-agent/turn-run-reservation.js';
import { TurnQueueIngressCoordinator } from './substrate-agent/turn-queue-ingress.js';
import { convertToLlm } from './messages.js';
import { createEventBridge, withPrivateThinking, type EventBridge } from './event-bridge.js';
import { createComponentLogger } from '../../shared/logger.js';
import { ReasoningEffortRuntime } from './reasoning-effort/runtime.js';
import { isOwnTimeReasoningLane, resolveReasoningEffortLane } from './reasoning-effort/lanes.js';
import { resolveRoutingCandidates } from '../../primitives/llm/routing.js';
import type {
  ReflectionNudgePort,
  SkillsRuntimePromptPort,
} from '../../shared/contracts/skills-runtime-port.js';
import type { IntrospectionTurnSensitivityDecisions } from '../../faculties/introspection/turn-sensitivity.js';
import type { ToolCategory } from './tool-registrar.js';
import {
  gateToolWithCapabilities,
  type CapabilityAccess,
  type EgressToolGuard,
} from '../../system/capabilities/gate.js';
import type { PreToolHookGate } from '../../system/capabilities/pre-tool-hook.js';
import { assertToolCapabilityRequirementDeclared } from '../../system/capabilities/requirements.js';
import { isCanonicalFirstPartyToolName } from './tool-surface/registry.js';
import type { ToolUsageRanking } from './tool-surface/usage-ranking.js';
import type { IntakeSinkGate } from '../../shared/contracts/intake-sink-gate-port.js';
import { classifyToolResultCogSecProvenance } from '../cogsec/intake/tool-result-provenance.js';
import type { IntakeEnvelopeSnapshot } from '../../shared/contracts/intake-envelope.js';
import { CapabilityRuntime } from '../../system/capabilities/runtime.js';
import type { CapabilityGrantSnapshot } from '../../system/capabilities/access.js';
import { normalizeCapabilityTier, resolveTierCapabilityTokens } from '../../system/capabilities/tiers.js';
import type { CapabilityToken } from '../../system/capabilities/tokens.js';
import {
  canonicalizeDisabledTools,
  getDisabledToolsFromAccess,
} from '../../system/capabilities/tool-overrides.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import {
  type GatewayToolMetadataCoverage,
  type ToolWiringValidationMode,
} from './tool-wiring-validator.js';
import type { AdaptiveToolRuntimeState } from './adaptive-tools-telemetry.js';
import type { RuntimeToolCatalogSnapshot } from './tool-catalog.js';
import { createTurnId } from '../turns/id.js';
import { EmotionState, type VADVector } from '../emotion/state.js';
import type { EmotionObserver } from '../emotion/observer.js';
import { EmotionAppraisal } from '../emotion/appraisal.js';
import type { CompanionSight } from '../embodiment/sight.js';
import type { AvatarMotions } from '../embodiment/avatar-motions.js';
import type { SocialDesireFeltSignalWriter } from '../intention/social-desire-felt-signal.js';
import type { ActiveConcernContextProvider } from '../intention/concern-store-port.js';
import type { PendingFollowUpContextProvider } from '../intention/pending-follow-ups.js';
import type { BehavioralPatternContextProvider } from '../intention/patterns.js';
import {
  cloneMetacognitiveFlags,
  type MetacognitiveFlag,
} from '../self-model/metacognition.js';
import {
  cloneInternalState,
  type InternalState,
  type SituatedLocation,
} from '../self-model/state.js';
import {
  type InternalStateContinuityGap,
  type InternalStateStorePort,
  type PersistedInternalStateRecord,
} from '../self-model/internal-state-persistence.js';
import {
  buildPromptPrefixCacheKey as buildPromptPrefixCacheKeyForTurn,
  buildStaticPromptSettingsHash as buildStaticPromptSettingsHashForTurn,
  captureTurnPromptSnapshot as captureTurnPromptSnapshotForTurn,
  hashPromptText as hashPromptTextForTurn,
  resolveStaticPromptPrefixFromAppCache as resolveStaticPromptPrefixForTurn,
} from './substrate-agent/prompt-lifecycle.js';
import {
  invalidateStaticPromptPrefixCache,
  logStaticPromptPrefixCacheEvent,
  resolveConfiguredCharacterName,
} from './substrate-agent/prompt-runtime-helpers.js';
import {
  countResolvableSpeakerContactsForTurn,
  resolveParticipantRelationshipsForTurn,
} from './substrate-agent/participant-relationships.js';
import {
  type IntentionPostTurnHook,
  type PostTurnActionInferer,
} from './substrate-agent/post-turn-actions.js';
import { resolveTurnSituatedFallbackPlaceId } from './substrate-agent/runtime-context-sections/turn-presence-mode.js';
import type { CompanionPresenceTurnPort } from './companion-presence-runtime.js';
import { SessionPresenceOverrideState } from './session-presence-override.js';
import {
  resolveContinuitySubjectKey,
  type CompanionSubstrateHealthContext,
} from './substrate-agent/runtime-context.js';
import { SituatedEmanationTracker } from './substrate-agent/runtime-context-sections/situated-emanation.js';
import {
  isPlacelessSatelliteTurn,
  resolveDeicticSituatedPlaceId,
  resolveTurnOwnPlaceId,
} from './substrate-agent/runtime-context-sections/turn-presence-mode.js';
import type { WorldPlaneMapReader } from '../../shared/contracts/world-plane-map.js';
import type { WorldNotesReader } from '../../shared/contracts/world-notes.js';
import { createVirtualRoomFollower, type VirtualRoomFollower } from './virtual-room-follow.js';
import { installContextCoherenceMonitor } from './context-coherence-monitor.js';
import { EmotionSelfModelRuntime } from './substrate-agent/emotion-self-model-runtime.js';
import { PromptContextBuilder } from './substrate-agent/prompt-context-builder.js';
import { FollowUpIngressRouter } from './substrate-agent/follow-up-ingress.js';
import { buildEgressToolGuard as buildEgressToolGuardForTurn } from './substrate-agent/egress-tool-guard.js';
import {
  handleMessageForTurn,
  type TurnDeliveryLifecycle,
} from './substrate-agent/turn-execution-runtime.js';
import type { TurnSessionIdentity } from './substrate-agent/turn-execution/contracts.js';
import type { HumanAttentionPressurePort } from './fatigue/human-attention-pressure.js';
import { createTurnExecutionRuntimeAdapter } from './substrate-agent/turn-execution-adapter.js';
import type { BackgroundWorkRuntimeTuning } from './background-work/config.js';
import {
  CompletionNoticeBuffer,
  type CompletionNotice,
  type CompletionNoticeDeliveryDisposition,
  type CompletionNoticeDeliveryInput,
} from './completion-notices.js';
import {
  refreshModelFromConfig as refreshModelFromConfigForRuntime,
} from './substrate-agent/model-runtime.js';
import {
  buildTurnBudgetCharacteristics as buildTurnBudgetCharacteristicsForRuntime,
  resolveChannelType as resolveChannelTypeForRuntime,
  resolveTaskKind as resolveTaskKindForRuntime,
} from './substrate-agent/channel-routing-runtime.js';
import {
  deriveCharacterName as deriveCharacterNameForRuntime,
  extractResponseText as extractResponseTextForRuntime,
  extractWholeReplyText as extractWholeReplyTextForRuntime,
  getLatestAssistantMessage as getLatestAssistantMessageForRuntime,
  resolveContextWindow as resolveContextWindowForRuntime,
} from './substrate-agent/agent-state-runtime.js';
import {
  ToolRuntimeFacade,
  type PromotedToolMutationResult,
} from './substrate-agent/tool-runtime-facade.js';
import { createResponseControlTool } from './no-reply-tool.js';
import type { ApprovalQueuePort } from '../../system/capabilities/approval-queue-port.js';
import type { NotificationPort } from '../../shared/contracts/notification-port.js';
import type { ArtifactEgressDestination } from '../artifacts/sensitivity-egress.js';
import { TurnSupportRuntime } from './substrate-agent/turn-support-runtime.js';
import {
  BackgroundWorkSupervisor,
  type BackgroundWorkAutomataLifecyclePort,
  type BackgroundWorkExecutionScope,
} from './background-work/supervisor.js';
import type {
  BackgroundWorkStorePort,
  BackgroundWorkSupervisorWelfarePolicy,
} from './background-work/store-port.js';
import type { BackgroundWorkGovernedClassRunner } from './background-work/types.js';
import { executePostTurnBackgroundWork } from './background-work/post-turn-runtime.js';
import { runBackgroundWorkTick } from './background-work/tick-runtime.js';
import { BackgroundWorkHandoffRecoveryRuntime } from './background-work/handoff-recovery-runtime.js';
import type { ObserverEvalSidecarRuntime } from '../eval/observer-sidecar/types.js';
import type { FatigueBudgetPort } from './fatigue/fatigue-budget.js';
import type { IcpFatigueRegulationReservationPort } from './fatigue/regulation-reservation.js';
import type { RuntimeServiceHealthStatus } from '../../shared/contracts/runtime-service-health.js';
import type { IntakeFirewallMode } from '../../system/config/intake-policy-config.js';
import type { ViewerCeiling } from '../session/viewer-ceiling.js';

import {
  BackgroundTurnPreemption,
  resolveTurnRunLaneClass,
} from './substrate-agent/background-run-preemption.js';
const log = createComponentLogger('SubstrateAgent');

export type {
  LLMProviderPort,
  MemoryProvider,
  MemoryExtractor,
  ScratchpadProvider,
} from './contracts.js';
export type {
  PostTurnActionInferer,
  IntentionPostTurnHookContext,
  IntentionPostTurnHookEffects,
  IntentionPostTurnHook,
} from './substrate-agent/post-turn-actions.js';
export type {
  PromotedToolMutationErrorCode,
  PromotedToolMutationResult,
} from './substrate-agent/tool-runtime-facade.js';

export interface EmotionRuntimeWiring {
  state?: EmotionState;
  observer?: EmotionObserver;
  appraisal?: EmotionAppraisal;
  requireWiring?: boolean;
}

export interface SelfModelRuntimeWiring {
  requireWiring?: boolean;
}

export interface SubstrateAgentOptions {
  streamFn?: SubstrateStreamFn;
  streamRuntimeOptions?: Omit<SubstrateStreamRuntimeOptions, 'transport'>;
  runtime?: ProviderRuntime;
  characterName?: string;
  characterPromptVariables?: Record<string, string>;
  characterPromptVariablesProvider?: () => Record<string, string>;
  runtimeMode?: ToolWiringValidationMode;
  emotionRuntime?: EmotionRuntimeWiring;
  selfModelRuntime?: SelfModelRuntimeWiring;
  observerEvalSidecar?: ObserverEvalSidecarRuntime;
  fatigueBudget?: FatigueBudgetPort | null;
  humanAttentionPressure?: HumanAttentionPressurePort | null;
  fatigueRegulationReservations?: IcpFatigueRegulationReservationPort | null;
  streamTransport?: SubstrateStreamTransport;
  appCache?: AppCache;
  /** Contact-tracking policy gate (E3.4). Absent gate behaves as 'auto' everywhere. */
  contactTrackingGate?: ContactTrackingGate | null;
  /**
   * Places soft-registry (S10). Absent/undefined behaves as an empty registry,
   * so a runtime with no `places.json` renders byte-identically.
   */
  placesRegistryConfig?: PlacesRegistryConfig;
  backgroundWorkStore?: BackgroundWorkStorePort;
  /** Required scheduler.json-owned tuning whenever durable background work is enabled. */
  backgroundWorkTuning?: BackgroundWorkRuntimeTuning;
  /** Explicitly omit post-turn jobs for ephemeral/test agents with no durable owner. */
  backgroundWorkDisabled?: boolean;
  /**
   * Transport-only policy for a denied capability whose privileged boundary
   * performs the real grant. It never changes the advertised/granted tokens.
   */
  allowCapabilityDeniedTransport?: import('../../system/capabilities/gate.js').CapabilityDeniedTransportPolicy;
  /** Anti-starvation welfare policy (mmo9.7.4), owner-file backed (scheduler.json). */
  backgroundWorkWelfare?: Partial<BackgroundWorkSupervisorWelfarePolicy>;
  /** Canonical lifecycle binding for eligible durable background automata. */
  backgroundWorkAutomataLifecycle?: BackgroundWorkAutomataLifecyclePort;
  /** Governed Automata Bus lifecycle for the intention post-turn hooks class. */
  intentionHooksAutomataRunner?: BackgroundWorkGovernedClassRunner;
  /** Durable creation gate that must complete before any raw session append. */
  classifySessionAtCreation?: (message: SubstrateMessage) => Promise<void>;
  /**
   * Durable per-turn custody snapshot sink (psfn-framework-ccgdz.1). Absent,
   * the folded disclosure lineage stays in-process exactly as before.
   */
  custodySnapshotStore?: CustodySnapshotStorePort;
  /**
   * Durable egress delivery-record sink (psfn-framework-ccgdz.6). Absent, no
   * delivery record is written and the custody hold stays inert — the runtime
   * behaves exactly as before this bead.
   */
  egressDeliveryRecordStore?: EgressDeliveryRecordStorePort;
}

function requireBackgroundWorkTuning(
  tuning: BackgroundWorkRuntimeTuning | undefined,
): BackgroundWorkRuntimeTuning {
  if (!tuning) {
    throw new Error('SubstrateAgent requires scheduler-owned durable background work tuning');
  }
  return tuning;
}

function requireBackgroundWorkWelfare(
  welfare: Partial<BackgroundWorkSupervisorWelfarePolicy> | undefined,
): BackgroundWorkSupervisorWelfarePolicy {
  if (welfare?.deferThreshold === undefined
    || welfare.ageThresholdMs === undefined
    || welfare.reserveSlots === undefined
    || welfare.maxDefers === undefined) {
    throw new Error('SubstrateAgent requires scheduler-owned durable background work welfare policy');
  }
  return {
    deferThreshold: welfare.deferThreshold,
    ageThresholdMs: welfare.ageThresholdMs,
    reserveSlots: welfare.reserveSlots,
    maxDefers: welfare.maxDefers,
  };
}

const DEFAULT_TOOL_SCHEDULER_MAX_PARALLEL = 5;

export type SubstrateAgentAbortResult = AgentRunAbortResult;

// ── SubstrateAgent ──

export class SubstrateAgent {
  private agent: Agent;
  private eventBus: EventBus;
  private llmClient: LLMProviderPort;
  private runtime: ProviderRuntime;
  private readonly reasoningEffortRuntime: ReasoningEffortRuntime;
  private sessionManager: SessionManager;
  private systemPrompt: string;
  private characterName: string;
  private resolveCharacterPromptVariables: () => Record<string, string>;
  private config: CoreSubstrateConfig;
  private readonly classifySessionAtCreation:
    | ((message: SubstrateMessage) => Promise<void>)
    | undefined;
  private modelResolved = false;
  private modelSignature: string | null = null;
  private bridge: EventBridge;
  private channelRegistry: ChannelPromptRegistryPort = new Map();
  private capabilityRuntime: CapabilityRuntime | null = null;
  /**
   * Explicit injected capability access (mus2.1). When set, it is the single
   * authority for tool gates, prompt tool availability, and audit fields —
   * taking precedence over any disk-backed CapabilityRuntime and over the
   * tier-name default path. This is the seam a derived immutable shard access
   * uses so a `custom` grant governs the agent without an owner file.
   */
  private explicitCapabilityAccess: CapabilityAccess | null = null;
  private viewerCeiling: ViewerCeiling | null = null;
  private readonly allowCapabilityDeniedTransport:
    | import('../../system/capabilities/gate.js').CapabilityDeniedTransportPolicy
    | undefined;
  private gatedToolCache = new WeakMap<AgentTool<any>, AgentTool<any>>();
  /**
   * Synchronous pre_tool_use hook gate (bead 7ym.3). Late-bound after
   * construction (the operator hook runtime is wired later in startup); gated
   * tool wrappers read it lazily, so cached wrappers pick up a later binding.
   */
  private preToolHookGate: PreToolHookGate | null = null;
  private readonly appCache: AppCache;
  private readonly promptCacheRuntime = new PromptCacheTurnRuntime();
  private readonly turnRunReservation = new TurnRunReservation();
  /**
   * z4vhu: a person's turn preempts background reflection turns (sleeptime,
   * dream pass, heartbeat) instead of being rejected agent_busy.
   */
  private readonly backgroundTurnPreemption = new BackgroundTurnPreemption({
    preemptActiveRun: (shouldPreempt) => preemptActiveAgentRun(this.agent, shouldPreempt),
    currentTurnMessageId: () => this.turnRunReservation.getCurrentOwnerAttribution()?.sourceId ?? null,
    onPreempted: (event) => {
      log.info('Foreground turn preempted a background turn', { ...event });
    },
  });
  private readonly turnQueueIngress: TurnQueueIngressCoordinator;
  readonly completionNotices = new CompletionNoticeBuffer();
  private readonly turnSupportRuntime: TurnSupportRuntime;
  private readonly backgroundWorkSupervisor: BackgroundWorkSupervisor | null;
  private readonly backgroundWorkHandoffRecoveryRuntime: BackgroundWorkHandoffRecoveryRuntime;
  private readonly toolRuntimeFacade: ToolRuntimeFacade;
  private readonly satellitePresencePort = createActiveEmanationSatellitePresencePort();
  private selfModelRuntimeRequired = false;
  private readonly emotionSelfModelRuntime: EmotionSelfModelRuntime;
  private readonly fatigueBudget: FatigueBudgetPort | null;
  private readonly humanAttentionPressure: HumanAttentionPressurePort | null;
  private readonly fatigueRegulationReservations: IcpFatigueRegulationReservationPort | null;
  private readonly promptContextBuilder: PromptContextBuilder;
  private readonly followUpIngress: FollowUpIngressRouter;
  private durableChargeRecorder: DurableRunChargeRecorder | null = null;
  private durableChargeProbe: DurableRunChargeProbe | null = null;
  private currentInternalState: InternalState | null = null;
  private currentInternalStateSnapshotRef: string | null = null;
  private currentMetacognitiveFlags: MetacognitiveFlag[] = [];
  private currentAuthoritativeSystemPrompt: string | null = null;
  private internalStateStore: InternalStateStorePort | null = null;
  private internalStateContinuityGap: InternalStateContinuityGap | null = null;
  private internalStateContinuityGapRenderCount = 0;
  private companionSubstrateHealthContext: CompanionSubstrateHealthContext | null = null;
  private runtimeMode: ToolWiringValidationMode;

  private get activeTurnCorrelation(): CorrelationMetadata | null {
    return this.turnSupportRuntime.getActiveTurnCorrelation();
  }

  private set activeTurnCorrelation(correlation: CorrelationMetadata | null) {
    this.turnSupportRuntime.setActiveTurnCorrelation(correlation);
  }

  private get activeTurnTaskKind(): string | null {
    return this.turnSupportRuntime.getActiveTurnTaskKind();
  }

  private set activeTurnTaskKind(taskKind: string | null) {
    this.turnSupportRuntime.setActiveTurnTaskKind(taskKind);
  }

  private get activeTurnIntent(): string | null {
    return this.turnSupportRuntime.getActiveTurnIntent();
  }

  private set activeTurnIntent(intent: string | null) {
    this.turnSupportRuntime.setActiveTurnIntent(intent);
  }

  // Pluggable memory — null until memory system is wired
  memoryProvider: MemoryProvider | null = null;
  artifactApprovalQueue: ApprovalQueuePort | null = null;
  artifactApprovalNotifier: NotificationPort | null = null;
  shareApprovedArtifacts: ((
    attachments: readonly Attachment[],
    destination: ArtifactEgressDestination,
  ) => Promise<void>) | null = null;
  memoryExtractor: MemoryExtractor | null = null;
  // E8.3: supplemental wiki RAG — null until the pgvector projection is wired.
  wikiRetrieval: WikiRetrievalPort | null = null;
  scratchpadProvider: ScratchpadProvider | null = null;
  /** The motions of her avatar, for turns whose screen shows her. Null until her body is wired. */
  avatarMotions: AvatarMotions | null = null;
  /** Her eyes on what a page shows her. Null until something can look for her. */
  sight: CompanionSight | null = null;
  /**
   * Social-desire felt-signal writer (psfn-framework-hrmrq.85), assigned by
   * composition when the social-desire lane is enabled. The post-turn
   * emotion_appraisal background job records each turn's deterministic felt
   * social signal through it; null keeps accumulation inert (lane disabled).
   */
  socialDesireFeltSignals: SocialDesireFeltSignalWriter | null = null;
  /**
   * Intake sink gate (htm9.3), assigned by composition alongside the session
   * manager's. Drives the tool-egress sink: per-invocation lethal-trifecta
   * checks over the current turn's intake envelopes. Null = firewall off.
   */
  intakeSinkGate: IntakeSinkGate | null = null;
  /**
   * Intake envelopes riding the CURRENT turn's message routing metadata
   * (htm9.3). Set for the duration of handleMessage (same lifetime pattern as
   * currentInternalState) so the egress guard sees the turn's intake context
   * at tool-invocation time; empty outside a turn.
   */
  private currentTurnIntakeEnvelopes: readonly IntakeEnvelopeSnapshot[] = [];
  /** The current turn's own bound place (satellite claim placeId), for tool deictic defaults; unset outside a turn. */
  private currentTurnOwnPlaceId: string | undefined;
  private currentTurnPlacelessSatellite = false;
  /**
   * Per-turn outbound disclosure lineage (bible §9.2), set once the generation
   * context is folded and cleared at turn end. The egress tool guard composes
   * `assessDisclosure` over this against a derived social destination (jp36.1.3).
   * Undefined until built — an outward social send with no lineage fails closed.
   */
  private currentTurnDisclosureLineage: DisclosureLineage | undefined;
  /**
   * The turn's egress custody state (psfn-framework-ccgdz.6). The correlation
   * (`turnId`) is published BEFORE generation starts, so a model-invoked egress
   * mid-turn can key its delivery record to the turn that produced the bytes;
   * the durable `proof` is added once the record-first custody-snapshot write
   * settles. The egress tool guard reads both to hold an outward send whose
   * chain of custody is incomplete. Cleared at turn end.
   */
  private currentTurnEgressCustody: ActiveTurnEgressCustody | null = null;
  /** Durable egress delivery-record sink; null when no custody store is wired. */
  private readonly egressDeliveryRecorder: EgressDeliveryRecorder | null;
  /**
   * Whether the turn in flight declared its read-only evidence edges optional
   * (psfn-framework-lpxg3.2). Only the protected reflection tool-grounding stage
   * does: it exists to GATHER optional evidence and can complete honestly from
   * bounded starter evidence, so one withheld or unverdictable read must not
   * abandon the rest of its sequential batch. Every other turn keeps the
   * conservative `required` posture, and a real tool failure stays terminal in
   * both.
   */
  private currentTurnEvidenceDependency: ToolCallEvidenceDependency = 'required';
  /**
   * mmo9.6.1: transport-agnostic cancellation identity of the CURRENT active
   * turn (from `message.routing.cancellationId` or the dispatch options).
   * CLAIMED by a turn only when it carries an id AND the slot is unregistered,
   * and cleared in the finally only by the turn that claimed it, so concurrent
   * ordinary turns (granted as overlapping shared readers by the turn-run
   * reservation) cannot overwrite or null it. {@link cancelTurn} can abort IFF
   * the caller names the turn that is actually running. A stale/mismatched id is
   * a no-op — it must never abort a newer turn (critical for rapid voice segment
   * turns, mmo9.8).
   */
  private activeTurnCancellation: {
    readonly id: string;
    readonly requestId: string;
    readonly callOff: AbortController;
  } | null = null;
  /**
   * What calls off each turn under way, by message id. A model runs for only a
   * part of a turn: one that is called off before or between its runs has no
   * run to abort, and must not begin the next one.
   */
  private readonly turnCallOffs = new Map<string, AbortController>();
  activeConcernProvider: ActiveConcernContextProvider | null = null;
  pendingFollowUpProvider: PendingFollowUpContextProvider | null = null;
  behavioralPatternProvider: BehavioralPatternContextProvider | null = null;

  // Trust resolution — null until contacts are wired
  contactStore: ContactStorePort | null = null;

  // Contact-tracking policy gate (E3.4) — null behaves as 'auto' everywhere
  private readonly contactTrackingGate: ContactTrackingGate | null;

  // Cross-companion presence (sprint 10, W5a) — null (single-companion /
  // flag-off) leaves every turn byte-identical: no writes, no co-presence.
  // Wired from the agent entrypoint after persistence bootstrap, like
  // memoryProvider/contactStore above.
  companionPresence: CompanionPresenceTurnPort | null = null;

  // Places soft-registry (S10) — undefined behaves as an empty registry
  private readonly placesRegistryConfig: PlacesRegistryConfig | undefined;
  /** Validated per-logical-session narrative location assertions (vinz.29). */
  private readonly sessionPresenceOverrideState: SessionPresenceOverrideState;

  // Handoff-aware active-emanation tracker (S10 B2) — remembers the companion's
  // current physical room and any deliberate virtual move. Plain-chat turns
  // consume its physical room only through the authored twin mapping.
  private readonly situatedEmanationTracker = new SituatedEmanationTracker();
  /** What the world published for its plane (gs899, g8xyn); set by composition when a Hub is wired. */
  private worldPlaneMap: WorldPlaneMapReader | null = null;
  /** The companion's own notes on each world (2nsfo); set by composition when the wiki is wired. */
  private worldNotes: WorldNotesReader | null = null;

  // Virtual-activity presence follow (vinz.21): pulls the companion's virtual
  // presence to a place-bound companion-room when the trusted partner is
  // active there. Constructed in the constructor (needs sessionManager /
  // registry); invoked from the pre-turn path after author/trust resolution.
  private readonly virtualRoomFollower: VirtualRoomFollower;

  /**
   * Deliberate virtual navigation (vinz.26): the world tool's `move` action
   * applies its LOCAL situated effect through this seam. The virtual overlay
   * never touches the physical emanation; a later place-bearing turn
   * supersedes it (see SituatedEmanationTracker.moveToVirtualPlace).
   */
  applyDeliberateVirtualMove(placeId: string): void {
    this.situatedEmanationTracker.moveToVirtualPlace(placeId);
  }

  /**
   * Set or clear a partner-asserted physical location for the logical session
   * owning `channelId`. This is the deterministic intake seam; free-text
   * extraction is intentionally not performed in the turn path.
   */
  setSessionPresenceOverride(channelId: string, physicalPlaceId: string | null): void {
    const logicalSessionId = this.sessionManager.resolveSessionChannelId(channelId);
    this.sessionPresenceOverrideState.set(logicalSessionId, physicalPlaceId);
  }

  /**
   * The companion's current situated place, as the situated block foregrounds
   * it on a placeless turn (deliberate virtual move, else active emanation).
   * Serves the world tool's deictic defaults (perceive/list without placeId).
   */
  resolveCurrentSituatedPlaceId(): string | undefined {
    // The current turn's own bound place outranks the remembered emanation:
    // a world-plane turn perceives its world, not the last physical room
    // (the tracker deliberately ignores world turns, u2dx3/gs899).
    return resolveDeicticSituatedPlaceId({
      turnOwnPlaceId: this.currentTurnOwnPlaceId,
      placelessSatelliteTurn: this.currentTurnPlacelessSatellite,
      trackerPlaceId: () => this.situatedEmanationTracker.resolvePlaceId(),
    });
  }

  /**
   * Dual-presence situated fallback for a turn (vinz.29, decisions 9-13): the
   * place foregrounded when the turn carries no place binding of its own.
   * Physical-origin turns keep the legacy chain (deliberate virtual move →
   * active emanation); mindspace turns (plain chat) use a session assertion's
   * twin, then the durable last-known physical room's twin, still outranked by
   * a deliberate virtual move. Single seam for the situated block, co-presence read, wiki
   * shared-world scope, and the mindspace presence write — they must all agree
   * on where the companion is.
   */
  resolveSituatedFallbackPlaceIdForTurn(message: SubstrateMessage): string | undefined {
    const logicalSessionId = this.sessionManager.resolveSessionChannelId(message.channelId);
    const virtualMovePlaceId = this.situatedEmanationTracker.resolveVirtualMovePlaceId();
    const sessionOverridePhysicalPlaceId = this.sessionPresenceOverrideState
      .resolvePhysicalPlaceId(logicalSessionId);
    const emanationPlaceId = this.situatedEmanationTracker.snapshot()?.placeId;
    return resolveTurnSituatedFallbackPlaceId({
      message,
      ...(this.placesRegistryConfig ? { placesRegistry: this.placesRegistryConfig } : {}),
      ...(virtualMovePlaceId ? { virtualMovePlaceId } : {}),
      ...(sessionOverridePhysicalPlaceId ? { sessionOverridePhysicalPlaceId } : {}),
      ...(emanationPlaceId ? { emanationPlaceId } : {}),
      durableLocation: this.emotionSelfModelRuntime.getCurrentSituatedLocation(),
    });
  }

  // Prompt composition — null falls back to static systemPrompt
  promptComposer: PromptComposer | null = null;

  // SKILL.md runtime — null until skills system is wired
  skillsRuntime: SkillsRuntimePromptPort | null = null;
  reflectionNudge: ReflectionNudgePort | null = null;
  imageVisionReviewer: ImageVisionReviewer | null = null;
  /** Host-owned generated-image asset preparation; null withholds generated images. */
  generatedImageAssetPreparer: GeneratedImageAssetPreparer | null = null;
  /** htm9.8 vision intake screener (gateway-backed); null when not wired. */
  visionIntakeScreener: VisionIntakeImageScreenerPort | null = null;
  /** Canonical global CogSec mode; defaults to shadow until composition arms it. */
  cogSecMode: IntakeFirewallMode = 'shadow';
  observerEvalSidecar: ObserverEvalSidecarRuntime | null = null;

  constructor(
    eventBus: EventBus,
    llmClient: LLMProviderPort,
    sessionManager: SessionManager,
    systemPrompt: string,
    config: CoreSubstrateConfig,
    options?: SubstrateAgentOptions,
  ) {
    const backgroundWorkStore = options?.backgroundWorkStore;
    if (!backgroundWorkStore && options?.backgroundWorkDisabled !== true) {
      throw new Error('SubstrateAgent requires a durable background work store');
    }
    const backgroundWorkTuning = backgroundWorkStore
      ? requireBackgroundWorkTuning(options.backgroundWorkTuning)
      : null;
    const backgroundWorkWelfare = backgroundWorkStore
      ? requireBackgroundWorkWelfare(options.backgroundWorkWelfare)
      : null;
    this.eventBus = eventBus;
    this.llmClient = llmClient;
    this.runtime = options.runtime ?? new PiProviderRuntime();
    this.reasoningEffortRuntime = new ReasoningEffortRuntime({
      getSettings: () => this.config.reasoningEffort,
      catalogue: this.runtime,
      resolvePurposeCandidate: (purpose) => resolveRoutingCandidates(this.config, purpose)[0],
      logger: log,
      onChange: (change) => {
        void this.eventBus.emit('agent.reasoning_effort.changed', change);
      },
    });
    this.sessionManager = sessionManager;
    this.systemPrompt = systemPrompt;
    this.characterName = options.characterName?.trim()
      || resolveConfiguredCharacterName(config)
      || deriveCharacterNameForRuntime(systemPrompt);
    const fallbackPromptVariables = { ...(options.characterPromptVariables ?? {}) };
    this.resolveCharacterPromptVariables = options.characterPromptVariablesProvider
      ?? (() => fallbackPromptVariables);
    this.config = config;
    this.classifySessionAtCreation = options.classifySessionAtCreation;
    this.runtimeMode = options.runtimeMode ?? 'gateway';
    this.allowCapabilityDeniedTransport = options.allowCapabilityDeniedTransport;
    this.appCache = options.appCache ?? createMemoryAppCache({ name: 'substrate-agent-prompt-cache' });
    this.selfModelRuntimeRequired = options.selfModelRuntime?.requireWiring ?? false;
    this.observerEvalSidecar = options.observerEvalSidecar ?? null;
    this.fatigueBudget = options.fatigueBudget ?? null;
    this.humanAttentionPressure = options.humanAttentionPressure ?? null;
    this.fatigueRegulationReservations = options.fatigueRegulationReservations ?? null;
    this.contactTrackingGate = options.contactTrackingGate ?? null;
    this.placesRegistryConfig = options.placesRegistryConfig;
    this.sessionPresenceOverrideState = new SessionPresenceOverrideState(this.placesRegistryConfig);
    this.virtualRoomFollower = createVirtualRoomFollower({
      ...(this.placesRegistryConfig ? { placesRegistry: this.placesRegistryConfig } : {}),
      getCompanionPresence: () => this.companionPresence,
      applyVirtualMove: (placeId) => this.applyDeliberateVirtualMove(placeId),
      resolveSituatedFallbackPlaceId: (message) => this.resolveSituatedFallbackPlaceIdForTurn(message),
      roomEntryNoteSink: this.sessionManager,
      eventBus: this.eventBus,
    });
    this.emotionSelfModelRuntime = new EmotionSelfModelRuntime({
      sessionManager: this.sessionManager,
      llmProvider: this.llmClient,
      ...(this.config.companionId ? { companionId: this.config.companionId } : {}),
      emotionRuntime: options.emotionRuntime,
      ...(config.emotionScoping ? { emotionScopingConfig: config.emotionScoping } : {}),
      ...(config.narrativeEmotionAppraisal
        ? { narrativeEmotionAppraisalConfig: config.narrativeEmotionAppraisal }
        : {}),
      getActiveConcernProvider: () => this.activeConcernProvider,
      getPendingFollowUpProvider: () => this.pendingFollowUpProvider,
      getContactStore: () => this.contactStore,
      getSelfModelRuntimeRequired: () => this.selfModelRuntimeRequired,
      getPlacesRegistry: () => this.placesRegistryConfig,
      logger: log,
      onEmotionAppraisalGateEvent: (event) => {
        this.eventBus.emit('emotion.appraisal.gate', event).catch((error) => {
          log.warn('Failed to emit emotion appraisal gate telemetry', {
            error: toErrorMessage(error),
          });
        });
      },
    });
    this.emotionSelfModelRuntime.assertEmotionRuntimeConfigured();

    if (backgroundWorkStore && backgroundWorkTuning && backgroundWorkWelfare) {
      this.backgroundWorkSupervisor = new BackgroundWorkSupervisor({
        ...backgroundWorkTuning.supervisor,
        store: backgroundWorkStore,
        eventBus: this.eventBus,
        welfare: backgroundWorkWelfare,
        // Terminal background-work failures enter the health plane owned by
        // the companion this agent serves.
        healthEventOwner: resolveHealthEventOwner(this.config.companionId),
        ...(options.backgroundWorkAutomataLifecycle
          ? { automataLifecycle: options.backgroundWorkAutomataLifecycle }
          : {}),
        onTerminalFailure: ({ jobId, payload, reasonCode }) => {
          if (payload.kind !== 'emotion_appraisal') return;
          const released = this.emotionSelfModelRuntime.releaseNarrativeEmotionAppraisal({
            sessionChannelId: payload.emotionSessionId,
            driftDecision: payload.driftDecision,
          });
          log.debug('Terminal emotion appraisal reservation resolved', {
            jobId,
            reasonCode,
            released,
          });
        },
        executor: (input) => executePostTurnBackgroundWork(input, {
          sessionManager: this.sessionManager,
          llmProvider: this.llmClient,
          getMemoryExtractor: () => this.memoryExtractor,
          runIntentionPostTurnHooks: (context, runOptions) => this.turnSupportRuntime
            .runIntentionPostTurnHooks(context, runOptions),
          emotionRuntime: this.emotionSelfModelRuntime,
          getEmotionTemplateVariables: () => this.resolveCharacterPromptVariables(),
          tuning: backgroundWorkTuning.postTurn,
          // Read at execution time (not construction) because composition
          // assigns the writer after the agent is built (hrmrq.85).
          ...(this.socialDesireFeltSignals
            ? { socialDesireFeltSignals: this.socialDesireFeltSignals }
            : {}),
          ...(options.intentionHooksAutomataRunner
            ? { intentionHooksAutomataRunner: options.intentionHooksAutomataRunner }
            : {}),
        }),
      });
    } else {
      this.backgroundWorkSupervisor = null;
    }
    this.backgroundWorkHandoffRecoveryRuntime = new BackgroundWorkHandoffRecoveryRuntime(
      this.sessionManager,
    );

    const defaultStreamTransport = options.streamTransport ?? {
      stream: this.llmClient.stream.bind(this.llmClient),
    };
    const configuredProviderFirstOutput = options.streamRuntimeOptions?.onProviderFirstOutput;
    const configuredProviderPayloadCaptured = options.streamRuntimeOptions?.onProviderPayloadCaptured;

    const streamFn = options.streamFn ?? createSubstrateStreamFn(config, {
      ...(options.streamRuntimeOptions ?? {}),
      onProviderFirstOutput: async (event) => {
        await this.eventBus.emit('agent.provider.first_output', event);
        await configuredProviderFirstOutput?.(event);
      },
      onProviderPayloadCaptured: async (event) => {
        await this.eventBus.emit('agent.provider.payload_captured', event);
        await configuredProviderPayloadCaptured?.(event);
      },
      reasoningEffort: this.reasoningEffortRuntime,
      transport: defaultStreamTransport,
    });
    this.agent = new Agent({
      // Only the scheduled loop calls this function. pi's stock loop, which would
      // pass a folded transcript instead, is replaced by installAgentToolSchedulerPatch.
      streamFn: streamFn as unknown as ConstructorParameters<typeof Agent>[0]['streamFn'],
      convertToLlm,
    });
    this.turnQueueIngress = new TurnQueueIngressCoordinator({
      agent: this.agent,
      resolveOwner: () => this.turnRunReservation.getCurrentOwnerAttribution(),
      runFreshOrdinary: async (message) => {
        await this.handleMessageUnderReservation(message);
      },
    });
    this.agent.subscribe((event) => this.turnQueueIngress.observeAgentEvent(event));
    this.turnSupportRuntime = new TurnSupportRuntime({
      eventBus: this.eventBus,
      sessionManager: this.sessionManager,
      backgroundWorkSupervisor: this.backgroundWorkSupervisor,
      ...(backgroundWorkTuning
        ? { backgroundWorkMaxAttempts: backgroundWorkTuning.postTurn.maxAttempts }
        : {}),
      backgroundWorkDisabled: options.backgroundWorkDisabled === true,
      hashPromptText: hashPromptTextForTurn,
      resolveContextWindow: () => resolveContextWindowForRuntime(
        this.config,
        this.agent.state.model as { contextWindow?: unknown } | undefined,
      ),
      companionId: this.config.companionId,
      ...(options.custodySnapshotStore
        ? { custodySnapshotStore: options.custodySnapshotStore }
        : {}),
    });
    // ccgdz.6: one recorder shared by every egress surface this agent owns, so
    // a turn's tool sends and artifact shares land in the same delivery ledger.
    // The posture is read live from the CogSec mode, never snapshotted here.
    this.egressDeliveryRecorder = options.egressDeliveryRecordStore
      ? new EgressDeliveryRecorder({
        store: options.egressDeliveryRecordStore,
        companionId: this.config.companionId,
        getCogSecMode: () => this.cogSecMode,
      })
      : null;
    installContextCoherenceMonitor({
      eventBus: this.eventBus,
      getRecentSessionEntries: (channelId, limit) => this.sessionManager.getRecentSessionEntries(channelId, limit),
    });
    this.toolRuntimeFacade = new ToolRuntimeFacade({
      config: this.config,
      agent: this.agent,
      resolveCapabilityAccess: () => this.resolveCapabilityAccess(),
      withCapabilityGates: (tools) => this.withCapabilityGates(tools),
      withAdaptiveCorrelation: (correlation, purpose) => this.turnSupportRuntime.withAdaptiveCorrelation(correlation, purpose),
      emitAdaptiveToolDecision: (payload) => this.turnSupportRuntime.emitAdaptiveToolDecision(payload),
      emitTelemetry: (event, payload) => this.turnSupportRuntime.emitTelemetry(event, payload),
      getActiveTurnCorrelation: () => this.turnSupportRuntime.getActiveTurnCorrelation(),
      getActiveTurnTaskKind: () => this.turnSupportRuntime.getActiveTurnTaskKind(),
    });
    // hrmrq.54 + b3h5p.4: shared CogSec screener, disclosure lineage hook, and
    // telemetry emitter used by BOTH the top-level tool scheduler and inner
    // `execute` REPL SDK calls so every tool result is screened and tracked
    // identically regardless of invocation path.
    const toolResultScreener = ({
      toolName,
      toolCallId,
      arguments: toolArguments,
      text,
    }: {
      toolName: string;
      toolCallId: string;
      arguments: unknown;
      text: string;
    }) => {
      const screening = this.sessionManager.intakeScreening;
      if (!screening) return null;
      const sourceChannelId = this.turnSupportRuntime.getActiveTurnCorrelation()?.channelId?.trim();
      const toolCallSuffix = toolCallId.trim() ? `:${toolCallId.trim()}` : '';
      const screened = screening.screenSync(text, {
        sourceClass: 'tool_output',
        toolResultProvenance: { toolName, arguments: toolArguments },
        // Structural clean-bubble provenance: derived from the tool NAME only
        // (unforgeable by content/model args), so boundary-mode internal
        // tool results make zero semantic-screening calls.
        structuralProvenance: classifyToolResultCogSecProvenance(toolName),
        origin: {
          ref: `tool:${toolName.trim()}${toolCallSuffix}`.slice(0, 2048),
          detail: 'seam:tool-scheduler',
        },
        scope: 'context',
        ...(sourceChannelId ? { sourceChannelId } : {}),
      });
      return {
        mode: screened.mode,
        withheld: screened.withheld,
        effectiveText: screened.effectiveText,
        snapshot: screened.snapshot,
        ...(screened.markingPlan ? { markingPlan: screened.markingPlan } : {}),
      };
    };
    const onToolResultAdmitted = (input: { toolName: string; arguments: unknown }) => {
      // Discovery/release metadata preserves the admitted context's
      // sensitivity; remote call results and other tool outputs retain the
      // disclosure generation's confidential result floor.
      this.currentTurnDisclosureLineage = applyAdmittedToolResultDisclosureFloor(
        this.currentTurnDisclosureLineage,
        input,
      );
    };
    const onToolExecutionTelemetry = (eventName: string, payload: Record<string, unknown>) => {
      this.turnSupportRuntime.emitTelemetry(eventName, {
        ...this.turnSupportRuntime.withAdaptiveCorrelation(
          this.turnSupportRuntime.getActiveTurnCorrelation() ?? undefined,
          eventName,
        ),
        timestamp: Date.now(),
        taskKind: this.turnSupportRuntime.getActiveTurnTaskKind(),
        intent: this.turnSupportRuntime.getActiveTurnIntent(),
        ...payload,
      });
    };

    /** Of the run that is under way. A turn whose time is up gives up its context before its run has ended. */
    let conversation: string | undefined;
    installAgentToolSchedulerPatch(this.agent, {
      maxParallelToolCalls: DEFAULT_TOOL_SCHEDULER_MAX_PARALLEL,
      resolveEvidenceDependency: () => this.currentTurnEvidenceDependency,
      toolResultScreener,
      onToolResultAdmitted,
      onTelemetry: onToolExecutionTelemetry,
    }, {
      resolvePromptCacheBoundaries: (systemPrompt) => this.promptCacheRuntime.resolveBoundariesFor(systemPrompt),
      resolveTurnTools: () => this.toolRuntimeFacade.resolveOwnedTurnTools(),
      resolveProviderWireTools: () => this.toolRuntimeFacade.resolveOwnedTurnProviderWireTools(),
    }, undefined, {
      // z4vhu: a preempted background turn never takes the run slot afterwards.
      isCurrentTurnPreempted: () => this.backgroundTurnPreemption.isCurrentTurnPreempted(),
      isCurrentTurnCalledOff: () => {
        const turn = this.turnRunReservation.getCurrentOwnerAttribution()?.sourceId;
        return turn !== undefined && this.turnCallOffs.get(turn)?.signal.aborted === true;
      },
      onRunStart: () => {
        conversation = this.turnSupportRuntime.getActiveTurnSessionIdentity()?.sourceChannelId;
        if (conversation !== undefined) this.turnQueueIngress.beginRun(conversation);
      },
      onRunEnd: (unread) => {
        if (conversation !== undefined) this.turnQueueIngress.endRun(conversation, unread);
        else if (unread.length > 0) log.warn('Dropped messages of a run that names no conversation', { count: unread.length });
      },
    });

    this.installRuntimeHooks();

    // Persistent event bridge: pi-agent-core events → EventBus
    this.bridge = createEventBridge(this.agent, eventBus);

    // Register the core response/discovery, Hybrid Code Mode REPL, and tool control tools.
    this.registerTool(createResponseControlTool((input) => (
      this.turnSupportRuntime.recordIntentionalNoReplyDecision(input)
    )), 'core');
    this.registerTool(this.toolRuntimeFacade.createToolSearchTool(), 'core');
    this.registerTool(this.toolRuntimeFacade.createCodeModeExecuteTool({
      toolResultScreener,
      onToolResultAdmitted,
      onTelemetry: onToolExecutionTelemetry,
    }), 'core');
    this.registerTool(this.toolRuntimeFacade.createToolsetTool(), 'core');

    // Eagerly resolve the model. Continuous/test runtimes may defer a failed
    // resolution until the first turn, while production startup fails closed.
    try {
      this.refreshModelFromConfig('startup', undefined, 'propagate');
    } catch (error) {
      log.warn('Model resolution failed at startup', { error: toErrorMessage(error) });
      const layoutMode = resolveRuntimeLayoutMode({
        mode: process.env.PSFN_RUNTIME_LAYOUT_MODE,
        nodeEnv: process.env.NODE_ENV,
      });
      if (layoutMode === RUNTIME_LAYOUT_MODE.PRODUCTION) {
        throw error;
      }
    }

    // Per-turn prompt/context input assembly (charter 12.1 split, emh3p.2).
    this.promptContextBuilder = new PromptContextBuilder({
      config: this.config,
      resolveCharacterPromptVariables: this.resolveCharacterPromptVariables,
      getAgentModelId: () => this.agent.state.model.id,
      getAgentModelContextWindow: () => this.agent.state.model as { contextWindow?: unknown } | undefined,
      getAgentUserFacingBoundaryIndex: () => (this.agent.state as { userFacingBoundaryIndex?: unknown }).userFacingBoundaryIndex,
      getCharacterName: () => this.characterName,
      setCharacterName: (name) => {
        this.characterName = name;
      },
      toolRuntimeFacade: this.toolRuntimeFacade,
      getInternalStateContinuityGap: () => this.internalStateContinuityGap,
      noteInternalStateContinuityGapRendered: () => {
        this.internalStateContinuityGapRenderCount += 1;
      },
      getSkillsRuntime: () => this.skillsRuntime,
      getCompanionPresence: () => this.companionPresence,
      placesRegistryConfig: this.placesRegistryConfig,
      getChannelRegistry: () => this.channelRegistry,
      emotionSelfModelRuntime: this.emotionSelfModelRuntime,
      getCompanionSubstrateHealthContext: () => this.companionSubstrateHealthContext,
      situatedEmanationTracker: this.situatedEmanationTracker,
      getWorldPlaneMap: () => this.worldPlaneMap,
      getWorldNotes: () => this.worldNotes,
      getAvatarMotions: () => this.avatarMotions,
      resolveSituatedFallbackPlaceIdForTurn: (message) => this.resolveSituatedFallbackPlaceIdForTurn(message),
      getActiveConcernProvider: () => this.activeConcernProvider,
      getBehavioralPatternProvider: () => this.behavioralPatternProvider,
      getScratchpadProvider: () => this.scratchpadProvider,
      getContactStore: () => this.contactStore,
      contactTrackingGate: this.contactTrackingGate,
      snapshotCapabilityGrant: () => this.snapshotCapabilityGrant(),
      getViewerCeiling: () => this.viewerCeiling,
      log,
    });
    // Queued follow-up ingress + completion-notice routing (emh3p.2).
    this.followUpIngress = new FollowUpIngressRouter({
      agent: this.agent,
      turnRunReservation: this.turnRunReservation,
      turnQueueIngress: this.turnQueueIngress,
      turnSupportRuntime: this.turnSupportRuntime,
      completionNotices: this.completionNotices,
      requireActiveTurnSessionIdentity: () => this.requireActiveTurnSessionIdentity(),
      resolveAuthorContext: (message) => this.promptContextBuilder.resolveAuthorContext(message),
    });
  }

  /** Ensure the model is resolved before calling agent.prompt() */
  private ensureModel(message?: SubstrateMessage): void {
    this.refreshModelFromConfig('turn-start', message);
  }

  /**
   * Re-resolve the chat model from current config.
   * Safe for runtime updates: if a new model cannot be resolved, keep the last working model.
   */
  refreshRuntimeModels(): void {
    this.refreshModelFromConfig('settings-update');
  }

  private installRuntimeHooks(): void {
    const existingHooks = this.config.runtimeHooks ?? {};
    const priorRefreshModels = existingHooks.refreshModels;
    const priorRefreshCapabilities = existingHooks.refreshCapabilities;
    const priorInvalidatePromptPrefixCache = existingHooks.invalidatePromptPrefixCache;
    this.config.runtimeHooks = {
      ...existingHooks,
      refreshModels: () => {
        priorRefreshModels?.();
        this.refreshRuntimeModels();
        invalidateStaticPromptPrefixCache(this.appCache, 'runtime.refreshModels', log);
      },
      refreshCapabilities: () => {
        priorRefreshCapabilities?.();
        this.refreshCapabilityRuntime();
        invalidateStaticPromptPrefixCache(this.appCache, 'runtime.refreshCapabilities', log);
      },
      invalidatePromptPrefixCache: (reason = 'runtime.invalidatePromptPrefixCache') => {
        priorInvalidatePromptPrefixCache?.(reason);
        invalidateStaticPromptPrefixCache(this.appCache, reason, log);
      },
    };
  }

  private refreshCapabilityRuntime(): void {
    if (this.explicitCapabilityAccess) {
      // Explicit access is an immutable launch artifact: it never re-reads
      // disk, and owner-file churn must not widen or narrow it (mus2.1).
      this.config.capabilityTier = this.explicitCapabilityAccess.getTier();
      this.config.disabledTools = [...getDisabledToolsFromAccess(this.explicitCapabilityAccess)];
      this.toolRuntimeFacade.refreshActiveTools();
      return;
    }

    if (this.capabilityRuntime) {
      const refreshed = this.capabilityRuntime.refreshFromDisk();
      this.config.capabilityTier = refreshed.tier;
      this.config.disabledTools = [...refreshed.disabledTools];
      this.toolRuntimeFacade.refreshActiveTools();
      return;
    }

    this.config.capabilityTier = this.resolveCapabilityTier();
    this.toolRuntimeFacade.refreshActiveTools();
  }

  private resolveCapabilityTier(): CapabilityTier {
    return normalizeCapabilityTier(this.config.capabilityTier);
  }

  private resolveCapabilityAccess(): CapabilityAccess {
    if (this.explicitCapabilityAccess) return this.explicitCapabilityAccess;
    if (this.capabilityRuntime) return this.capabilityRuntime;

    const tier = this.resolveCapabilityTier();
    const grantedTokens = new Set(resolveTierCapabilityTokens(tier));
    const disabledTools = new Set(
      this.config.disabledTools
        ? canonicalizeDisabledTools(this.config.disabledTools, 'disabledTools')
        : [],
    );
    return {
      getTier: () => tier,
      getGrantedTokens: () => grantedTokens,
      has: (token: CapabilityToken) => grantedTokens.has(token),
      getDisabledTools: () => disabledTools,
      isToolDisabled: (toolName: string) => disabledTools.has(toolName),
    };
  }

  /**
   * Capture the tier, effective grant, and tool overrides once for prompt
   * assembly. The mutable disk-backed runtime uses its authoritative atomic
   * snapshot; the other access variants are immutable for their lifetime, so
   * copying their one resolved grant preserves the same prompt/tool-gate
   * semantics.
   */
  private snapshotCapabilityGrant(): Pick<CapabilityGrantSnapshot, 'tier' | 'grantedTokens' | 'disabledTools'> {
    if (!this.explicitCapabilityAccess && this.capabilityRuntime) {
      return this.capabilityRuntime.snapshotOwnerGrant();
    }

    const access = this.resolveCapabilityAccess();
    const disabledTools = Object.freeze(
      [...getDisabledToolsFromAccess(access)].sort((left, right) => left.localeCompare(right)),
    );
    return Object.freeze({
      tier: access.getTier(),
      grantedTokens: Object.freeze([...access.getGrantedTokens()]),
      ...(disabledTools.length > 0 ? { disabledTools } : {}),
    });
  }

  /**
   * Late-bind the synchronous pre_tool_use hook gate (bead 7ym.3). Called
   * during startup once the operator hook runtime exists. Gated tools consult
   * this lazily, so previously cached wrappers observe the binding too.
   */
  setPreToolHookGate(gate: PreToolHookGate | null): void {
    this.preToolHookGate = gate;
  }

  private withCapabilityGates(tools: AgentTool<any>[]): AgentTool<any>[] {
    return tools.map((tool) => {
      const cached = this.gatedToolCache.get(tool);
      if (cached) return cached;
      // Fail closed at registration for audited first-party tools that forgot to
      // declare a capability requirement (02-M2). Third-party/plugin tools are
      // still refused, but at gate-evaluation time so one bad plugin cannot take
      // down the whole runtime at startup.
      if (isCanonicalFirstPartyToolName(tool.name)) {
        assertToolCapabilityRequirementDeclared(tool);
      }
      const wrapped = gateToolWithCapabilities(
        tool,
        () => this.resolveCapabilityAccess(),
        () => this.buildEgressToolGuard(),
        this.allowCapabilityDeniedTransport,
        () => this.preToolHookGate,
      );
      this.gatedToolCache.set(tool, wrapped);
      return wrapped;
    });
  }

  /**
   * Tool-egress sink guard (htm9.3). Applies only to egress-capable
   * invocations (INTAKE_EGRESS_CAPABILITY_TOKENS). Two checks, both audited
   * by the gate: the tool_egress sink-access gate over the turn's intake
   * envelopes (deny labels like exfil/canary_leak; explicit unscreened
   * default when the turn carries none), then the lethal-trifecta invariant.
   * `privateDataInPath` is structurally true for companion turns: core
   * memory, persona, and session history are always assembled into the
   * prompt, so any enveloped external content plus egress completes the
   * trifecta. Hard tiers deny; soft tiers pass with a review-flagged audit.
   */
  private buildEgressToolGuard(): EgressToolGuard | null {
    return buildEgressToolGuardForTurn({
      intakeSinkGate: this.intakeSinkGate,
      getActiveTurnIntakeEnvelopes: () => this.getActiveTurnIntakeEnvelopes(),
      getCurrentTurnDisclosureLineage: () => this.currentTurnDisclosureLineage,
      getActiveTurnSessionIdentity: () => this.turnSupportRuntime.getActiveTurnSessionIdentity(),
      getCurrentTurnCustodyProof: () => this.currentTurnEgressCustody?.proof,
      getActiveTurnId: () => this.currentTurnEgressCustody?.turnId,
      egressDeliveryRecorder: this.egressDeliveryRecorder,
    });
  }

  private normalizeTurnPromptOverride(message: SubstrateMessage): MessagePromptOverride {
    const raw = message.routing?.promptOverride;
    if (!raw) {
      return { mode: 'default' };
    }

    if (raw.mode === 'none') return { mode: 'none' };
    if (raw.mode === 'custom') {
      const prompt = raw.systemPrompt?.trim();
      if (prompt) return { mode: 'custom', systemPrompt: prompt };
      return { mode: 'none' };
    }
    return { mode: 'default' };
  }

  private normalizeTurnResponseStyleOverride(message: SubstrateMessage): ResponseStyle | null {
    const raw = message.routing?.responseStyle;
    return raw === 'concise' || raw === 'expressive'
      ? raw
      : null;
  }

  private resolveResponseStyle(
    message: SubstrateMessage,
    channelType: string | undefined,
    channelMeta: ChannelMeta,
  ): ResponseStyle {
    const turnOverride = this.normalizeTurnResponseStyleOverride(message);
    if (turnOverride) return turnOverride;

    return resolveChannelResponseStyle(message.channelId, {
      channelType,
      meta: channelMeta,
      overrides: this.config.responseStyleOverrides,
      ownTime: isOwnTimeReasoningLane(resolveReasoningEffortLane({ channelId: message.channelId })),
    });
  }

  private refreshModelFromConfig(
    reason: 'startup' | 'turn-start' | 'settings-update',
    message?: SubstrateMessage,
    resolutionFailurePolicy: 'retain-current' | 'propagate' = 'retain-current',
  ): void {
    const nextState = refreshModelFromConfigForRuntime({
      reason,
      config: this.config,
      runtime: this.runtime,
      state: {
        modelResolved: this.modelResolved,
        modelSignature: this.modelSignature,
      },
      message,
      resolutionFailurePolicy,
      setAgentModel: model => { this.agent.state.model = model; },
      getCurrentModelId: () => this.agent.state.model.id,
      logger: log,
    });
    this.modelResolved = nextState.modelResolved;
    this.modelSignature = nextState.modelSignature;
  }

  registerTool(tool: AgentTool<any>, category: ToolCategory = 'core'): void {
    this.toolRuntimeFacade.registerTool(tool, category);
  }

  /**
   * Live per-turn outbound disclosure lineage (bible §9.2), or undefined outside
   * a folded turn. Read-only accessor so runtime-authority consumers (the
   * jp36.7.3 companion publication tool) can derive a share candidate's
   * effective sensitivity, provenance, and subject contacts from the runtime's
   * folded lineage at tool-invocation time — the model never self-asserts that
   * disclosure metadata. Undefined ⇒ fail closed (no attestable provenance).
   */
  getCurrentTurnDisclosureLineage(): DisclosureLineage | undefined {
    return this.currentTurnDisclosureLineage;
  }

  /**
   * The turn's custody state REDUCED to a folded proof, or null when this turn
   * has not folded one. Out-of-turn deliverers (the speaking arbiter's
   * autonomous reply sender) run post-fold, so the pre-generation correlation
   * alone must read to them exactly like no custody at all — otherwise the
   * shape that legitimately releases a mid-turn tool send would also release an
   * autonomous reply for a turn that never proved its provenance.
   */
  private foldedTurnEgressCustody(): CompletedTurnEgressCustody | null {
    const custody = this.currentTurnEgressCustody;
    if (!custody?.proof) return null;
    return { turnId: custody.turnId, proof: custody.proof };
  }

  /**
   * The durable egress delivery-record sink (psfn-framework-ccgdz.6), or null
   * when no custody store is wired. Exposed so out-of-turn deliverers of this
   * agent's output — the speaking arbiter's autonomous reply sender — record
   * into the SAME ledger, under the same companion ownership and the same live
   * enforcement posture, as the in-turn tool and artifact surfaces.
   */
  getEgressDeliveryRecorder(): EgressDeliveryRecorder | null {
    return this.egressDeliveryRecorder;
  }

  getPromotedExtendedToolsLimit(): number {
    return this.toolRuntimeFacade.getPromotedExtendedToolsLimit();
  }

  getPromotedExtendedTools(): readonly string[] {
    return this.toolRuntimeFacade.getPromotedExtendedTools();
  }

  addPromotedExtendedTool(toolName: string): Promise<PromotedToolMutationResult> {
    return this.toolRuntimeFacade.addPromotedExtendedTool(toolName);
  }

  removePromotedExtendedTool(toolName: string): Promise<PromotedToolMutationResult> {
    return this.toolRuntimeFacade.removePromotedExtendedTool(toolName);
  }

  swapPromotedExtendedTools(fromSlot: number, toSlot: number): Promise<PromotedToolMutationResult> {
    return this.toolRuntimeFacade.swapPromotedExtendedTools(fromSlot, toSlot);
  }

  getToolCatalog(): { core: readonly AgentTool<any>[]; extended: readonly AgentTool<any>[] } {
    return this.toolRuntimeFacade.getToolCatalog();
  }

  /** The companion's reasoning-effort runtime: lane baselines and its own choices. */
  getReasoningEffortRuntime(): ReasoningEffortRuntime {
    return this.reasoningEffortRuntime;
  }

  getGatedRegisteredTools(): readonly AgentTool<any>[] {
    return this.toolRuntimeFacade.getGatedRegisteredTools();
  }

  /**
   * Refresh the durable-usage presentation-ordering signal (psfn-framework-b0yl.5).
   * Fed by the periodic tool-usage evaluator; presentation-only, never gates callability.
   */
  /** World-plane tool policy (S13, psfn-framework-u2dx3): which places are on a world plane. */
  setWorldPlanePlaceResolver(resolver: ((placeId: string) => boolean) | null): void {
    this.toolRuntimeFacade.setWorldPlanePlaceResolver(resolver);
  }

  /** The per-world map the world tool keeps fresh (gs899, g8xyn); the situated block reads it. */
  setWorldPlaneMap(reader: WorldPlaneMapReader | null): void {
    this.worldPlaneMap = reader;
  }

  /** The companion's own notes on each world (2nsfo); the situated block reads them. */
  setWorldNotes(reader: WorldNotesReader | null): void {
    this.worldNotes = reader;
  }

  setToolUsageRanking(ranking: ToolUsageRanking | null): void {
    this.toolRuntimeFacade.setToolUsageRanking(ranking);
  }

  getAdaptiveToolRuntimeState(): AdaptiveToolRuntimeState {
    return this.toolRuntimeFacade.getAdaptiveToolRuntimeState();
  }

  getActiveTurnTools(): readonly AgentTool<any>[] {
    return this.toolRuntimeFacade.getActiveTurnTools();
  }

  /**
   * Intake envelopes for the exact async-local tool turn. Empty outside a
   * turn; safe when ordinary turns overlap.
   */
  getActiveTurnIntakeEnvelopes(): readonly IntakeEnvelopeSnapshot[] {
    return this.toolRuntimeFacade.getActiveTurnIntakeEnvelopes();
  }

  /** Content-free route identity for sink-denial correlation during the active turn. */
  getActiveTurnSessionIdentity(): TurnSessionIdentity | null {
    return this.turnSupportRuntime.getActiveTurnSessionIdentity();
  }

  getToolCatalogSnapshot(): RuntimeToolCatalogSnapshot {
    return this.toolRuntimeFacade.getToolCatalogSnapshot();
  }

  getToolHealthStatusByName(): ReadonlyMap<string, RuntimeServiceHealthStatus> {
    return this.toolRuntimeFacade.getToolHealthStatusByName();
  }

  setCompanionSubstrateHealthContext(context: CompanionSubstrateHealthContext | null): void {
    this.companionSubstrateHealthContext = context;
  }

  validateToolWiring(
    mode: ToolWiringValidationMode,
    gatewayClient?: object,
    requiredGatewayMetadataCoverage?: GatewayToolMetadataCoverage,
  ): void {
    this.toolRuntimeFacade.validateToolWiring(mode, gatewayClient, requiredGatewayMetadataCoverage);
  }

  setChannelRegistry(registry: ChannelPromptRegistryPort): void {
    this.channelRegistry = registry;
    invalidateStaticPromptPrefixCache(this.appCache, 'channel-registry-updated', log);
  }

  setCapabilityRuntime(runtime: CapabilityRuntime | null): void {
    this.capabilityRuntime = runtime;
    this.gatedToolCache = new WeakMap<AgentTool<any>, AgentTool<any>>();
    this.refreshCapabilityRuntime();
  }

  /**
   * Inject an explicit capability access (mus2.1), e.g. an immutable derived
   * shard access from `deriveShardCapabilityGrant`. While set, it governs tool
   * gates, prompt tool availability, and audit tier fields, and it takes
   * precedence over any disk-backed CapabilityRuntime — a shard agent must not
   * re-resolve authority from an owner file or a tier name. Pass `null` to
   * remove it and fall back to the runtime/tier resolution order.
   */
  setCapabilityAccess(access: CapabilityAccess | null): void {
    this.explicitCapabilityAccess = access;
    this.gatedToolCache = new WeakMap<AgentTool<any>, AgentTool<any>>();
    this.refreshCapabilityRuntime();
  }

  /**
   * Hold every turn of this agent to a delegating conversation's viewer
   * (psfn-framework-mzytp): a subagent or shard never reads as a more trusted
   * viewer, or from a more private room, than the conversation that spawned
   * it.
   */
  setViewerCeiling(ceiling: ViewerCeiling): void {
    this.viewerCeiling = ceiling;
  }

  // ── Steering + follow-up + lifecycle ──

  /** Whether the agent is currently processing a prompt */
  get isStreaming(): boolean {
    return this.agent.state.isStreaming;
  }

  /**
   * Inject a steering message mid-run. Delivered after current tool execution,
   * remaining tool calls are skipped, and the message is added to context
   * before the next LLM call. When no ordinary run can accept it, the message
   * starts a fresh ordinary turn under its own reservation owner.
   * Input arriving during an exclusive candidate turn is deferred as a fresh
   * ordinary turn so it cannot steer the candidate-owned provider loop.
   */
  async steer(message: SubstrateMessage): Promise<void> {
    return this.turnRunReservation.runIngress({
      kind: 'queued-ingress',
      sourceId: message.id,
      ingress: 'steer',
    }, async ({ deferredFromExclusive }) => {
      // Claim the fresh-ordinary FIFO slot synchronously, before author
      // resolution, so concurrent idle inputs cannot invert arrival order.
      const slot = this.turnQueueIngress.reserveFreshOrdinarySlot();
      try {
        if (!deferredFromExclusive && await this.trySteerActiveRun(message)) return;
        await slot.run(message);
      } finally {
        slot.dispose();
      }
    });
  }

  private async trySteerActiveRun(message: SubstrateMessage): Promise<boolean> {
    const authorContext = await this.promptContextBuilder.resolveAuthorContext(message);
    if (!this.turnQueueIngress.canQueueIntoActiveOrdinaryRun()) return false;
    // A steer joins only a run of its own conversation (psfn-framework-o5wf5).
    if (this.turnSupportRuntime.getActiveTurnSessionIdentity()?.sourceChannelId !== message.channelId) return false;
    const turnSessionIdentity = this.requireActiveTurnSessionIdentity();
    this.turnSupportRuntime.recordUserMessage(
      message,
      turnSessionIdentity,
      createTurnId(),
      message.id,
      authorContext.trustLevel,
      authorContext.subjectIdentityKey ?? authorContext.canonicalContactKey,
      undefined,
      authorContext.actorKind,
      resolveProvenSpeakerContactId(authorContext),
    );
    this.agent.steer({
      role: 'user',
      content: message.content,
      timestamp: Date.now(),
    } satisfies UserMessage);
    log.debug('Steered message', { channelId: message.channelId, content: message.content.slice(0, 80) });
    return true;
  }

  /**
   * Queue a follow-up message processed after the agent finishes current work.
   * Non-interrupting — waits for idle before delivery.
   *
   * Intention appraisal follow-ups are injected as internal Whisper notes to self
   * and are never persisted into the external session journal.
   * Input arriving during an exclusive candidate turn is deferred as a fresh
   * ordinary turn rather than entering the candidate follow-up queue.
   */
  async followUp(message: SubstrateMessage): Promise<void> {
    return this.followUpIngress.followUp(message);
  }

  /**
   * Route a terminal child result to its originating companion context.
   * A matching active parent turn receives a private internal whisper; idle or
   * differently-scoped work is buffered by logical session for the next
   * ordinary turn. Neither path creates conversational speech or outbound IO.
   */
  async deliverCompletionNotice(
    input: CompletionNoticeDeliveryInput,
  ): Promise<CompletionNoticeDeliveryDisposition> {
    return this.followUpIngress.deliverCompletionNotice(input);
  }

  private requireActiveTurnSessionIdentity(): TurnSessionIdentity {
    const identity = this.turnSupportRuntime.getActiveTurnSessionIdentity();
    if (!identity) {
      throw new Error('Active ordinary run is missing its captured session identity');
    }
    return identity;
  }

  /**
   * Record a message as observed context without invoking the model or adding an
   * assistant response. Used for ambient channel traffic that should be visible
   * in later turns but must not itself trigger a reply.
   */
  async observeMessage(message: SubstrateMessage): Promise<void> {
    await this.classifySessionAtCreation?.(message);
    return this.turnRunReservation.runIngress({
      kind: 'queued-ingress',
      sourceId: message.id,
      ingress: 'observation',
    }, () => this.observeMessageUnderReservation(message));
  }

  private async observeMessageUnderReservation(message: SubstrateMessage): Promise<void> {
    // mmo9.4: observations record onto the last-committed session without
    // blocking on pending auto-compaction. The durable compaction job commits
    // atomically via append-only insertCompaction and does not conflict with a
    // concurrently appended observation entry.
    const turnId = createTurnId();
    const requestId = message.id;
    const observationMetadata = JSON.stringify({
      type: 'observed_message',
      source: message.routing?.source ?? message.channelType,
      responseMode: message.routing?.responseMode ?? 'observe',
    });
    const recordOptions = {
      turnId,
      requestId,
      sourceMessageId: message.id,
      ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
      ...(message.routing?.addressing ? { addressing: message.routing.addressing } : {}),
      metadata: observationMetadata,
      channelMeta: {
        isDirectMessage: message.isDirectMessage ?? false,
      },
    };

    if (message.authorId.startsWith('system:')) {
      this.sessionManager.recordSystemMessage(
        message.channelId,
        formatAttributedSystemContent(message.content, message.authorName),
        message.authorId,
        message.authorName,
        message.isDirectMessage,
        undefined,
        recordOptions,
      );
      return;
    }

    const authorContext = await this.promptContextBuilder.resolveAuthorContext(message);
    const continuitySubjectKey = resolveContinuitySubjectKey({
      canonicalContactKey: authorContext.canonicalContactKey,
      subjectIdentityKey: authorContext.subjectIdentityKey,
      authorId: message.authorId,
    });
    const speakerContactId = resolveProvenSpeakerContactId(authorContext);
    this.sessionManager.recordUserMessage(
      message.channelId,
      message.content,
      message.authorId,
      message.authorName,
      message.isDirectMessage,
      continuitySubjectKey,
      {
        ...recordOptions,
        ...(speakerContactId
          ? { metadata: buildSessionMetadataWithSpeakerAttribution(recordOptions.metadata, speakerContactId) }
          : {}),
        trustLevel: authorContext.trustLevel,
        // htm9.3: observed (no-turn) messages persist their adapter-screened
        // intake envelopes too, so later context builds gate them.
        ...(message.routing?.intakeEnvelopes && message.routing.intakeEnvelopes.length > 0
          ? { intakeEnvelopes: message.routing.intakeEnvelopes }
          : {}),
      },
    );
    log.debug('Observed message without model turn', {
      channelId: message.channelId,
      messageId: message.id,
      authorId: message.authorId,
    });
  }

  /** Wait for the model engine and every owned outer turn callback to settle. */
  async waitForIdle(): Promise<void> {
    await Promise.all([
      this.agent.waitForIdle(),
      this.turnRunReservation.waitForIdle(),
    ]);
  }

  setActiveConcernProvider(provider: ActiveConcernContextProvider | null): void {
    this.activeConcernProvider = provider;
  }

  setPendingFollowUpProvider(provider: PendingFollowUpContextProvider | null): void {
    this.pendingFollowUpProvider = provider;
  }

  setBehavioralPatternProvider(provider: BehavioralPatternContextProvider | null): void {
    this.behavioralPatternProvider = provider;
  }

  /** Late-wired by the agent entrypoint before any message callback is exposed. */
  setDurableChargeRecorder(
    recorder: DurableRunChargeRecorder,
    probe: DurableRunChargeProbe,
  ): void {
    this.durableChargeRecorder = recorder;
    this.durableChargeProbe = probe;
  }

  setSelfModelRuntimeRequired(required: boolean): void {
    this.selfModelRuntimeRequired = required;
  }

  getCurrentInternalState(): InternalState | null {
    if (!this.currentInternalState) return null;
    return cloneInternalState(this.currentInternalState);
  }

  /** Route one immutable concern-resolution appraisal into the scoped state. */
  applyConcernResolutionDelta(
    contactId: string | undefined,
    generationId: string,
    delta: VADVector,
  ): 'applied' | 'duplicate' | 'deferred' | 'unavailable' {
    return this.emotionSelfModelRuntime.applyConcernResolutionDelta(
      contactId,
      generationId,
      delta,
    );
  }

  getCurrentInternalStateSnapshotRef(): string | null {
    return this.currentInternalStateSnapshotRef;
  }

  getCurrentMetacognitiveFlags(): MetacognitiveFlag[] {
    return cloneMetacognitiveFlags(this.currentMetacognitiveFlags);
  }

  getCurrentAuthoritativeSystemPrompt(): string | null {
    return this.currentAuthoritativeSystemPrompt;
  }

  setInternalStateStore(store: InternalStateStorePort | null): void {
    this.internalStateStore = store;
  }

  setIntrospectionTurnSensitivityDecisions(
    decisions: IntrospectionTurnSensitivityDecisions | null,
  ): void {
    this.turnSupportRuntime.setIntrospectionTurnSensitivityDecisions(decisions);
  }

  /** Restores a validated persisted snapshot as the current running state (startup rehydration). */
  restorePersistedInternalState(record: PersistedInternalStateRecord): void {
    this.currentInternalState = cloneInternalState(record.state);
    this.currentInternalStateSnapshotRef = record.snapshotRef;
    this.currentMetacognitiveFlags = cloneMetacognitiveFlags(record.metacognitiveFlags);
    this.internalStateContinuityGap = null;
    this.internalStateContinuityGapRenderCount = 0;
    // S10 B3: seed the durable situated location so a restored location survives
    // a continuity gap (reload) and carries forward until a new routing signal.
    this.emotionSelfModelRuntime.restoreSituatedLocation(this.currentInternalState.situated.location);
  }

  /**
   * Restores the durable last-known place independently of time-sensitive
   * affect/attention state. Startup uses this when the Postgres InternalState
   * snapshot is too old to revive wholesale but its situated evidence remains
   * the canonical source for plain-channel mindspace resolution.
   */
  restorePersistedSituatedLocation(location: SituatedLocation): void {
    this.emotionSelfModelRuntime.restoreSituatedLocation({ ...location });
  }

  /** Records that persisted state was too stale to restore; surfaced to her on the next turn. */
  noteInternalStateContinuityGap(gap: InternalStateContinuityGap): void {
    this.internalStateContinuityGap = gap;
    this.internalStateContinuityGapRenderCount = 0;
  }

  getInternalStateContinuityGap(): InternalStateContinuityGap | null {
    return this.internalStateContinuityGap;
  }

  private async persistCurrentInternalState(): Promise<void> {
    if (!this.internalStateStore || !this.currentInternalState || !this.currentInternalStateSnapshotRef) {
      return;
    }
    const record: PersistedInternalStateRecord = {
      state: cloneInternalState(this.currentInternalState),
      snapshotRef: this.currentInternalStateSnapshotRef,
      metacognitiveFlags: cloneMetacognitiveFlags(this.currentMetacognitiveFlags),
      savedAt: new Date().toISOString(),
    };
    try {
      await this.internalStateStore.save(record);
    } catch (error) {
      log.error('Failed to persist current internal state', {
        error: toErrorMessage(error),
        snapshotRef: record.snapshotRef,
      });
      throw error;
    }
  }

  registerPostTurnActionInferer(inferer: PostTurnActionInferer): () => void {
    return this.turnSupportRuntime.registerPostTurnActionInferer(inferer);
  }

  registerIntentionPostTurnHook(hook: IntentionPostTurnHook): () => void {
    return this.turnSupportRuntime.registerIntentionPostTurnHook(hook);
  }

  hasDurableBackgroundWorkSupervisor(): boolean {
    return this.backgroundWorkSupervisor !== null;
  }

  async tickBackgroundWork(): Promise<void> {
    const supervisor = this.backgroundWorkSupervisor;
    if (!supervisor) {
      throw new Error('Durable background work supervisor is not configured');
    }
    await runBackgroundWorkTick({
      recoverHandoffs: () => this.backgroundWorkHandoffRecoveryRuntime.recover(
        input => supervisor.recoverHandoff(input),
      ),
      tick: () => supervisor.tick(),
    });
  }

  setBackgroundWorkExecutionScope(scope: BackgroundWorkExecutionScope): void {
    const supervisor = this.backgroundWorkSupervisor;
    if (!supervisor) {
      throw new Error('Durable background work supervisor is not configured');
    }
    supervisor.setExecutionScope(scope);
  }

  async stopBackgroundWork(): Promise<void> {
    this.backgroundWorkHandoffRecoveryRuntime.abort();
    await this.backgroundWorkSupervisor?.stop();
  }

  /**
   * Synchronously latch recovery cancellation before the scheduler drains.
   * The latch closes the race where an in-flight scheduler tick has started but
   * has not yet installed its recovery AbortController.
   */
  abortBackgroundWorkRecovery(): void {
    this.backgroundWorkHandoffRecoveryRuntime.abort();
  }

  /** Abort the expected request's prompt and report whether its signal was actually tripped. */
  abort(expectedRequestId?: string): SubstrateAgentAbortResult {
    this.turnRunReservation.assertActiveRunMutationAllowed('abort');
    return abortActiveAgentRun(this.agent, expectedRequestId);
  }

  /**
   * mmo9.6.1: identity-guarded turn cancellation. Aborts the active turn IFF
   * its cancellation identity matches `cancellationId`. A cancel that names a
   * turn which is no longer active (already finished, or superseded by a newer
   * turn) is a deliberate no-op — it returns `owner_mismatch`/`not_active` and
   * never aborts whatever turn is currently running. This is the seam voice
   * barge-in and preemptive control frames route through so a late interrupt
   * cannot kill the next turn.
   */
  cancelTurn(cancellationId: string): SubstrateAgentAbortResult {
    if (!cancellationId) {
      return { status: 'owner_mismatch' };
    }
    if (this.activeTurnCancellation === null) {
      return { status: 'not_active' };
    }
    if (this.activeTurnCancellation.id !== cancellationId) {
      return { status: 'owner_mismatch' };
    }
    const { callOff, requestId } = this.activeTurnCancellation;
    callOff.abort();
    // While this turn is still being prepared, the run is none or somebody else's.
    this.abort(requestId);
    return { status: 'signaled' };
  }

  async handleMessage(
    message: SubstrateMessage,
    deliveryLifecycle?: TurnDeliveryLifecycle,
    turnControl?: MessageHandlerOptions,
    /** One-shot snapshot captured before live tool-egress lineage is cleared. */
    captureCompletedDisclosureLineage?: (lineage: DisclosureLineage | undefined) => void,
    /**
     * One-shot capture of this turn's egress custody proof (ccgdz.6), taken at
     * the same point and for the same reason: an out-of-turn deliverer needs
     * the proof after the turn's live state is cleared, and the proof is not
     * durable state to be carried on the response.
     */
    captureCompletedTurnEgressCustody?: CompletedTurnEgressCustodyCapture,
  ): Promise<AgentResponse> {
    await this.classifySessionAtCreation?.(message);
    const laneClass = resolveTurnRunLaneClass(message);
    const runTurn = (): Promise<AgentResponse> => this.turnRunReservation.runShared(
      { kind: 'ordinary-turn', sourceId: message.id },
      () => this.handleMessageUnderReservation(
        message,
        deliveryLifecycle,
        turnControl,
        captureCompletedDisclosureLineage,
        captureCompletedTurnEgressCustody,
      ),
    );
    if (this.backgroundTurnPreemption.isPreemptableLane(laneClass)) {
      return this.backgroundTurnPreemption.track({ messageId: message.id, laneClass }, runTurn);
    }
    // A higher-priority turn clears lower-priority background turns off the
    // agent BEFORE it touches agent state (z4vhu).
    const preempting = this.backgroundTurnPreemption.preemptFor({ messageId: message.id, laneClass });
    if (preempting === null) return runTurn();
    await preempting;
    return runTurn();
  }

  private async handleMessageUnderReservation(
    message: SubstrateMessage,
    deliveryLifecycle?: TurnDeliveryLifecycle,
    turnControl?: MessageHandlerOptions,
    captureCompletedDisclosureLineage?: (lineage: DisclosureLineage | undefined) => void,
    captureCompletedTurnEgressCustody?: CompletedTurnEgressCustodyCapture,
  ): Promise<AgentResponse> {
    const cancellationId = turnControl?.cancellationId ?? message.routing?.cancellationId ?? null;
    // mmo9.6.1: register this turn's cancellation identity for the lifetime of
    // the run and wire the dispatch AbortSignal to the identity-guarded cancel
    // so aborting the signal cancels THIS turn and no other.
    //
    // handleMessage dispatches ordinary turns through `turnRunReservation.runShared`,
    // a reader-writer lock that grants consecutive ordinary turns CONCURRENTLY
    // (see turn-run-reservation.ts drain: `while (queue[0]?.mode === 'shared')`).
    // Only ONE of those overlapping turns becomes the pi-agent `activeRun`; every
    // other concurrent dispatch throws 'Agent is already processing' and is a
    // throw-away. A throw-away turn MUST NOT overwrite — or null — the running
    // turn's cancellation identity, or a voice barge-in silently no-ops
    // (psfn-framework-mmo9.6.1): a concurrent scheduler/heartbeat/API turn carries
    // no cancellationId and, under the old unconditional assignment, reset the
    // field to null while a voice turn was mid-generation. So a turn CLAIMS the
    // identity only when it carries one AND none is currently registered, and it
    // CLEARS only the identity it itself registered — leaving the genuinely
    // active run the sole owner of the cancellation identity.
    const callOff = new AbortController();
    this.turnCallOffs.set(message.id, callOff);
    if (cancellationId !== null) {
      this.activeTurnCancellation ??= { id: cancellationId, requestId: message.id, callOff };
    }
    let detachCancelSignal: (() => void) | null = null;
    if (turnControl?.signal) {
      const signal = turnControl.signal;
      const onAbort = (): void => {
        callOff.abort(signal.reason);
        if (cancellationId !== null) this.cancelTurn(cancellationId);
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
        detachCancelSignal = () => signal.removeEventListener('abort', onAbort);
      }
    }
    try {
      return await this.handleMessageUnderReservationInner(
        message,
        callOff.signal,
        deliveryLifecycle,
        turnControl?.conversationScope,
        turnControl?.precomputedNoReplyDisposition,
        captureCompletedDisclosureLineage,
        captureCompletedTurnEgressCustody,
      );
    } finally {
      detachCancelSignal?.();
      // Clear only the identity THIS turn registered. A concurrent throw-away
      // turn that never claimed the field must not clear the active turn's id.
      if (this.activeTurnCancellation?.callOff === callOff) this.activeTurnCancellation = null;
      if (this.turnCallOffs.get(message.id) === callOff) this.turnCallOffs.delete(message.id);
      this.turnQueueIngress.settleTurn(message.id);
    }
  }

  private async handleMessageUnderReservationInner(
    message: SubstrateMessage,
    calledOff: AbortSignal,
    deliveryLifecycle?: TurnDeliveryLifecycle,
    conversationScope?: import('../session/conversation-scope.js').ConversationScope,
    precomputedNoReplyDisposition?: import('../../shared/contracts/participation-types.js').PrecomputedNoReplyDisposition,
    captureCompletedDisclosureLineage?: (lineage: DisclosureLineage | undefined) => void,
    captureCompletedTurnEgressCustody?: CompletedTurnEgressCustodyCapture,
  ): Promise<AgentResponse> {
    const readNotices = new Map<string, CompletionNotice[]>();
    const run = async (): Promise<AgentResponse> => handleMessageForTurn(createTurnExecutionRuntimeAdapter({
      calledOff,
      eventBus: this.eventBus,
      costTelemetry: createEventBusCostTelemetryPort(this.eventBus),
      durableChargeRecorder: this.durableChargeRecorder,
      durableChargeProbe: this.durableChargeProbe,
      fatigueBudget: this.fatigueBudget,
      humanAttentionPressure: this.humanAttentionPressure,
      fatigueRegulationReservations: this.fatigueRegulationReservations,
      satellitePresence: this.satellitePresencePort,
      companionPresence: this.companionPresence,
      llmClient: this.llmClient,
      runtime: this.runtime,
      imageVisionReviewer: this.imageVisionReviewer,
      sight: this.sight,
      generatedImageAssetPreparer: this.generatedImageAssetPreparer,
      visionIntakeScreener: this.visionIntakeScreener,
      cogSecMode: this.cogSecMode,
      sessionManager: this.sessionManager,
      config: this.config,
      runtimeMode: this.runtimeMode,
      agent: this.agent,
      bridge: this.sight?.isShown(message.id) ? withPrivateThinking(this.bridge) : this.bridge,
      systemPrompt: this.systemPrompt,
      memoryProvider: this.memoryProvider,
      artifactApprovalQueue: this.artifactApprovalQueue,
      artifactApprovalNotifier: this.artifactApprovalNotifier,
      ...(this.shareApprovedArtifacts
        ? { shareApprovedArtifacts: this.shareApprovedArtifacts }
        : {}),
      memoryExtractor: this.memoryExtractor,
      wikiRetrieval: this.wikiRetrieval,
      placesRegistry: this.placesRegistryConfig,
      resolveSituatedFallbackPlaceId: (message) => this.resolveSituatedFallbackPlaceIdForTurn(message),
      followVirtualRoomActivity: (message, author) => this.virtualRoomFollower.maybeFollow(message, author),
      skillsRuntime: this.skillsRuntime,
      evaluateReflectionNudge: (toolSummary) => this.reflectionNudge?.evaluate(toolSummary) ?? null,
      emotionSelfModelRuntime: this.emotionSelfModelRuntime,
      observerEvalSidecar: this.observerEvalSidecar,
      turnSupportRuntime: this.turnSupportRuntime,
      toolRuntimeFacade: this.toolRuntimeFacade,
      promptCacheRuntime: this.promptCacheRuntime,
      completionNotices: {
        drain: (session) => {
          const notices = this.completionNotices.drain(session);
          readNotices.set(session, [...readNotices.get(session) ?? [], ...notices]);
          return notices;
        },
      },
      returnPrivateNotes: () => {
        for (const [session, notices] of readNotices) this.completionNotices.putBack(session, notices);
        readNotices.clear();
        this.turnQueueIngress.returnNotes(message.id, message.channelId);
      },
      callbacks: {
        resolveTaskKind: (turnMessage) => resolveTaskKindForRuntime(turnMessage, this.channelRegistry),
        buildTurnBudgetCharacteristics: (turnMessage, taskKind) => buildTurnBudgetCharacteristicsForRuntime(
          turnMessage,
          taskKind,
        ),
        resolveAuthorContext: (turnMessage) => this.promptContextBuilder.resolveAuthorContext(turnMessage),
        viewerCeiling: () => this.viewerCeiling,
        countResolvableSpeakerContacts: (turnMessage, speakers) => countResolvableSpeakerContactsForTurn({
          message: turnMessage,
          speakers,
          contactStore: this.contactStore,
        }),
        resolveParticipantRelationships: (turnMessage, scope, trustLevel) => resolveParticipantRelationshipsForTurn({
          message: turnMessage,
          conversationScope: scope,
          trustLevel,
          contactStore: this.contactStore,
        }),
        resolveChannelType: (turnMessage) => resolveChannelTypeForRuntime(turnMessage, this.channelRegistry),
        ensureModel: (turnMessage) => this.ensureModel(turnMessage),
        captureTurnPromptSnapshot: (ctx) => captureTurnPromptSnapshotForTurn({
          promptComposer: this.promptComposer,
          composeContext: ctx,
          systemPrompt: this.systemPrompt,
        }),
        captureAuthoritativeSystemPrompt: (systemPrompt) => {
          this.currentAuthoritativeSystemPrompt = systemPrompt.trim() || null;
        },
        buildScratchpadContextBlock: (viewer) => this.promptContextBuilder.buildScratchpadContextBlock(viewer),
        normalizeTurnPromptOverride: (turnMessage) => this.normalizeTurnPromptOverride(turnMessage),
        resolveResponseStyle: (turnMessage, channelType, channelMeta) => this.resolveResponseStyle(
          turnMessage,
          channelType,
          channelMeta,
        ),
        buildPromptTemplateVariables: (
          turnMessage,
          resolvedUserName,
          trustLevel,
          channelType,
          canonicalContactKey,
          subjectIdentityKey,
          now,
        ) => this.promptContextBuilder.buildPromptTemplateVariables(
          turnMessage,
          resolvedUserName,
          trustLevel,
          channelType,
          canonicalContactKey,
          subjectIdentityKey,
          now,
        ),
        buildDynamicPromptTemplateVariables: (
          turnMessage,
          resolvedUserName,
          trustLevel,
          relationshipType,
          channelType,
          canonicalContactKey,
          subjectIdentityKey,
          responseStyle,
          now,
          taskKind,
          templateVariables,
          internalState,
          metacognitiveFlags,
          emotionAppraisalChain,
          currentUserRuntimeProfile,
          conversationScope,
          participantRelationshipEdges,
          capturedSessionReads,
        ) => this.promptContextBuilder.buildDynamicPromptTemplateVariables(
          turnMessage,
          resolvedUserName,
          trustLevel,
          relationshipType,
          channelType,
          canonicalContactKey,
          subjectIdentityKey,
          responseStyle,
          now,
          taskKind,
          templateVariables,
          internalState,
          metacognitiveFlags,
          emotionAppraisalChain,
          currentUserRuntimeProfile,
          conversationScope,
          participantRelationshipEdges,
          capturedSessionReads,
        ),
        setCurrentSelfModelState: async (state, snapshotRef, metacognitiveFlags) => {
          this.currentInternalState = state;
          this.currentInternalStateSnapshotRef = snapshotRef;
          this.currentMetacognitiveFlags = cloneMetacognitiveFlags(metacognitiveFlags);
          // A continuity gap stays visible for the first turn after restart
          // (state is recomputed before the prompt renders), then clears.
          if (this.internalStateContinuityGap && this.internalStateContinuityGapRenderCount > 0) {
            this.internalStateContinuityGap = null;
          }
          await this.persistCurrentInternalState();
        },
        setCurrentTurnDisclosureLineage: (lineage) => {
          this.currentTurnDisclosureLineage = lineage;
        },
        getCurrentTurnDisclosureLineage: () => this.currentTurnDisclosureLineage,
        setCurrentTurnEgressCustody: (custody) => {
          this.currentTurnEgressCustody = custody;
        },
        getEgressDeliveryRecorder: () => this.egressDeliveryRecorder,
        buildRuntimeContext: (
          turnMessage,
          resolvedUserName,
          trustLevel,
          relationshipType,
          channelType,
          canonicalContactKey,
          subjectIdentityKey,
          responseStyle,
          now,
          taskKind,
          templateVariables,
          internalState,
          metacognitiveFlags,
          emotionAppraisalChain,
          conversationScope,
        ) => this.promptContextBuilder.buildRuntimeContext(
          turnMessage,
          resolvedUserName,
          trustLevel,
          relationshipType,
          channelType,
          canonicalContactKey,
          subjectIdentityKey,
          responseStyle,
          now,
          taskKind,
          templateVariables,
          internalState,
          metacognitiveFlags,
          emotionAppraisalChain,
          conversationScope,
        ),
        buildPromptPrefixCacheKey: buildPromptPrefixCacheKeyForTurn,
        buildStaticPromptSettingsHash: buildStaticPromptSettingsHashForTurn,
        resolveStaticPromptPrefix: (params) => resolveStaticPromptPrefixForTurn({
          cache: this.appCache,
          cacheKey: params.cacheKey,
          staticPrefixTemplate: params.staticPrefixTemplate,
          staticHash: params.staticHash,
          settingsHash: params.settingsHash,
          now: params.now,
          variables: params.variables,
          onCacheEvent: event => logStaticPromptPrefixCacheEvent(this.appCache, event, log),
        }),
        hashPromptText: hashPromptTextForTurn,
        getPersonaAdaptation: (
          trustLevel,
          internalState,
          metacognitiveFlags,
          templateVariables,
        ) => this.promptContextBuilder.getPersonaAdaptation(
          trustLevel,
          internalState,
          metacognitiveFlags,
          templateVariables,
        ),
        resolveContextWindow: () => resolveContextWindowForRuntime(
          this.config,
          this.agent.state.model as { contextWindow?: unknown } | undefined,
        ),
        extractResponseText: (shown = text => text) => {
          const messages = this.agent.state.messages;
          const upperBoundExclusive = this.promptContextBuilder.getUserFacingBoundaryIndex();
          return message.routing?.companionUiPage
            ? extractWholeReplyTextForRuntime({ messages, upperBoundExclusive, logger: log, shown })
            : shown(extractResponseTextForRuntime({
              assistantMessage: getLatestAssistantMessageForRuntime(messages, upperBoundExclusive),
              logger: log,
            }));
        },
        getLatestAssistantMessage: () => getLatestAssistantMessageForRuntime(
          this.agent.state.messages,
          this.promptContextBuilder.getUserFacingBoundaryIndex(),
        ),
      },
    }), message, deliveryLifecycle, conversationScope, precomputedNoReplyDisposition);

    return this.toolRuntimeFacade.runWithTurnToolContext(message, async () => {
      // htm9.3: expose the message's intake envelopes to the egress tool guard
      // for the duration of this turn (cleared in finally — never leaks into
      // the next turn).
      this.currentTurnIntakeEnvelopes = message.routing?.intakeEnvelopes ?? [];
      this.currentTurnOwnPlaceId = resolveTurnOwnPlaceId(message);
      this.currentTurnPlacelessSatellite = isPlacelessSatelliteTurn(message);
      this.currentTurnEvidenceDependency = resolveTurnEvidenceDependency(message);
      // Fail closed: no lineage is published until the generation context is
      // folded this turn, so a social send before then is denied outward.
      this.currentTurnDisclosureLineage = undefined;
      // Same fail-closed posture for the custody proof: the turn correlation is
      // published when generation starts and the proof only once the
      // record-first custody write settles this turn.
      this.currentTurnEgressCustody = null;
      try {
        let response: AgentResponse;
        if (!this.config.chargePolicy || getRunChargeContext()) {
          response = await run();
        } else {
          response = await runWithChargeContext({
            chargePolicy: this.config.chargePolicy,
            eventBus: this.eventBus,
            lane: resolveUncontextedTurnChargeLane({
              channelId: message.channelId,
              workerExecution: message.routing?.workerExecution !== undefined,
              callType: resolveTurnCallType(message, undefined),
            }),
            runId: message.id,
            correlation: {
              requestId: message.id,
              channelId: message.channelId,
            },
          }, run);
        }
        captureCompletedDisclosureLineage?.(this.currentTurnDisclosureLineage);
        captureCompletedTurnEgressCustody?.(this.foldedTurnEgressCustody());
        return response;
      } finally {
        this.currentTurnIntakeEnvelopes = [];
        this.currentTurnOwnPlaceId = undefined;
        this.currentTurnPlacelessSatellite = false;
        this.currentTurnDisclosureLineage = undefined;
        this.currentTurnEgressCustody = null;
        this.currentTurnEvidenceDependency = 'required';
      }
    });
  }

  async handleIcpAutonomyCandidateTurn(message: SubstrateMessage): Promise<AgentResponse> {
    return this.turnRunReservation.runExclusive({
      kind: 'candidate-turn',
      sourceId: message.id,
    }, async () => {
      this.turnQueueIngress.assertCandidateQueueEmpty();
      const candidateOrigin = resolveIcpAutonomyCandidateSchedulerOrigin(message);
      if (!candidateOrigin) {
        throw new Error('Trusted ICP autonomy candidate turn requires a validated scheduler origin');
      }
      return this.toolRuntimeFacade.runWithIcpAutonomyCandidateNotifyScope(
        message,
        () => this.handleMessageUnderReservation(message),
      );
    });
  }

  /** Restart-safe recovery for a sender-side target-channel initiation turn. */
  findRecordedIcpInitiation(
    channelId: string,
    sourceMessageId: string,
  ): {
    content: string;
    correlation: import('../../shared/contracts/icp-autonomy.js').IcpConversationCorrelation;
    recoveryResponse: AgentResponse;
  } | null {
    return this.sessionManager.findRecordedIcpInitiation(channelId, sourceMessageId);
  }

  findIcpDeliveryObservation(
    channelId: string,
    sourceMessageId: string,
  ): import('../session/icp-delivery-recovery.js').IcpDeliveryObservation | null {
    return this.sessionManager.findIcpDeliveryObservation(channelId, sourceMessageId);
  }

  /** Durable recipient envelope used to bind restart replay to original L0 truth. */
  findRecordedCompanionSourceMessage(
    channelId: string,
    sourceMessageId: string,
  ): import('../session/icp-delivery-recovery.js').RecordedCompanionSourceMessage | null {
    return this.sessionManager.findRecordedCompanionSourceMessage(channelId, sourceMessageId);
  }

  /** Durable recipient-side source-id check; survives agent process restart. */
  hasRecordedSourceMessage(channelId: string, sourceMessageId: string): boolean {
    return this.sessionManager.hasRecordedSourceMessage(channelId, sourceMessageId);
  }

  /**
   * Records local transport truth in the channel journal's hidden system lane.
   * It never becomes peer speech and therefore cannot imply a failed send was
   * mutually witnessed.
   */
  recordIcpDeliveryObservation(
    observation: import('../session/icp-delivery-recovery.js').IcpDeliveryObservation,
  ): void {
    this.sessionManager.recordIcpDeliveryObservation(observation);
  }

}

/**
 * Which evidence-dependency posture a turn runs under (psfn-framework-lpxg3.2).
 *
 * Only the protected reflection TOOL-GROUNDING stage declares `optional`. That
 * stage's whole contract is "gather only additional evidence that materially
 * helps this private reflection", and the reflection template runtime already
 * knows how to continue from bounded starter evidence and record an explicit
 * degraded flag. Every other turn — including the reflection's own final output
 * stage — keeps `required`, so an unstated dependency never relaxes on its own.
 */
export function resolveTurnEvidenceDependency(
  message: SubstrateMessage,
): ToolCallEvidenceDependency {
  return message.routing?.reflectionTurn?.stage === 'tool_grounding'
    ? 'optional'
    : 'required';
}
