import type { ReasoningEffortRuntime } from '../agent/reasoning-effort/runtime.js';
import type {
  PostTurnActionCandidate,
  SubstrateMessage,
} from '../../shared/contracts/runtime.js';
import type { DecisionRuntime } from '../../primitives/llm/decision/decide.js';
import type { RetryConfig } from '../../primitives/llm/retry.js';
import type { ConcernCandidateReviewPort, PendingConcernCandidate } from '../intention/concern-candidate-prompt.js';
import type { CapabilityTier } from '../../system/capabilities/tier-types.js';
import type { CompositionalPolicyConfig } from '../../system/config/runtime-config-contracts.js';
import type {
  EpisodeSynthesisLaneConfig,
  EpisodicProcessingRestWindowConfig,
  NearTurnMemoryCadenceConfig,
  OrientationRewriteGateConfig,
  ReflectionNoveltyGateConfig,
} from '../../system/config/scheduler-config.js';
import type { EventBus } from '../../shared/event-bus.js';
import type { ToolCallOutcomeCounts } from '../../shared/contracts/tool-call-outcome.js';
import type { LLMProviderPort } from '../agent/contracts.js';
import type { PostTurnActionInferer } from '../agent/substrate-agent.js';
import type { MemoryWriter } from '../../faculties/memory/writer.js';
import type { MemoryStorePort } from '../../faculties/memory/memory-store-port.js';
import type { EpisodicSynthesizer } from '../../faculties/memory/episodic/synthesis.js';
import type { SleepCycleEpisodeConsolidator } from '../../faculties/memory/episodic/sleep-consolidation.js';
import type { EpisodeArcWeaver } from '../../faculties/memory/episodic/arc-formation.js';
import type { DreamMeaningPass } from '../../faculties/memory/episodic/dream-meaning-pass.js';
import type { SleeptimeWikiPassPort } from '../../shared/contracts/wiki-context.js';
import type { AutomataClassLifecycleRuntime } from '../../faculties/automata/bus/class-lifecycle.js';
import type { NearTurnMemoryScopeClassifierPort } from '../../faculties/memory/near-turn-memory-lane.js';
import type { RecoverableConversationalActivityWorksetPort } from '../session/conversational-activity-workset.js';
import type { FleetMaintenanceCoordinator } from './fleet-maintenance-coordinator.js';
import type { FleetSlotStagger } from './types.js';
import type { ProactiveOutboundDispatcher } from '../intention/proactive-outbound.js';
import type { OutreachOutboxStore } from '../intention/outreach-outbox.js';
import type { SocialDesireOutboundRuntime } from '../intention/social-desire-outreach.js';
import type { SocialDesireHumanDeliveryPolicy } from '../intention/social-desire-human-policy.js';
import type {
  EpisodicStorePort,
} from '../../faculties/memory/episodic/store-port.js';
import type { ReflectionMetacognitionJournalStore } from '../../persistence/journals/reflection-metacognition-journal.js';
import type { SessionManager } from '../session/manager.js';
import type { CoreMemoryStore } from '../../faculties/core-memory/store.js';
import type { EmotionStateSnapshot } from '../emotion/state.js';
import type { ContactStorePort } from '../contacts/contact-store-port.js';
import type { DyadRelationshipAdvisoryProvider } from '../../shared/contracts/dyad-relationship-advisory.js';
import type {
  ActiveConcernSnapshot,
  IntentionActionDecision,
} from '../intention/appraisal.js';
import type { PendingFollowUp } from '../intention/pending-follow-ups.js';
import type {
  IntentionFollowUpDisposition,
  LongHorizonFollowUpInput,
} from '../intention/runtime-wiring.js';
import type { PendingFollowUpStorePort } from '../intention/pending-follow-up-store-port.js';
import type { IntentionFollowUpDestinationResolver } from '../intention/follow-up-destination.js';
import type { CareReminderStorePort } from '../intention/care-reminders.js';
import type { ConcernStorePort } from '../intention/concern-store-port.js';
import type { ScheduledPromptStorePort } from './scheduled-prompt-store-port.js';
import type { PostTurnActionRuntime } from '../agent/post-turn-action-runtime.js';
import type { BackgroundMaintenanceRegistrar } from './background-maintenance.js';
import type { IcpIntentionCandidateAdapter } from '../icp/intention-candidate-adapter.js';
import type { InternalState } from '../self-model/state.js';
import type { MemoryExtractor } from '../agent/contracts.js';
import type { PromptRegistryStatePort } from '../identity/prompt-state-port.js';
import type { OutboundReplyGuardPort } from '../../system/lifecycle/outbound-reply-dedupe.js';
import type {
  DriftVelocityEvidencePort,
  DriftVelocityWatermarkStore,
} from '../cogsec/drift/drift-review-lane.js';
import type { SecondArrowEvidencePort } from '../cogsec/drift/second-arrow-review-lane.js';
import type { DriftReviewCardStore } from '../cogsec/drift/drift-review-card-store.js';
import type {
  IntakeDriftDetectionPolicyConfig,
  IntakeSecondArrowPolicyConfig,
} from '../../system/config/intake-policy-config.js';

/**
 * Persisted post-turn action kind. The value deliberately keeps the legacy
 * `heartbeat.run_template` spelling because durable queue rows may already
 * contain it. Renaming the source symbol must not strand those actions.
 */
export const DEFERRED_REFLECTION_ACTION_KIND = 'heartbeat.run_template';

export interface ReflectionAgent {
  handleMessage(message: SubstrateMessage): Promise<{
    content: string;
    metadata?: {
      internalState?: InternalState;
      internalStateSnapshotRef?: string;
      metacognitiveFlags?: unknown;
      retrievalProvenanceRefs?: string[];
      /**
       * Content-free census of what this turn's tool calls returned
       * (psfn-framework-lpxg3.2). A protected reflection reads it to learn that
       * an optional read was withheld, unverdictable, or partial.
       */
      toolCallOutcomes?: ToolCallOutcomeCounts;
    };
  }>;
  followUp?(message: SubstrateMessage): void;
  memoryExtractor?: MemoryExtractor | null;
  waitForIdle?(): Promise<void>;
  registerPostTurnActionInferer?(inferer: PostTurnActionInferer): () => void;
  getCurrentInternalState?(): InternalState | null;
  getCurrentInternalStateSnapshotRef?(): string | null;
  getCurrentMetacognitiveFlags?(): unknown;
  /** Latest assembled default prompt-stack/runtime prefix, before session and provider-only blocks. */
  getCurrentAuthoritativeSystemPrompt?(): string | null;
}

export interface ReflectionRuntimeOptions {
  eventBus?: EventBus;
  /**
   * Governed Automata Bus lifecycle shared by every eligible class. Absent only
   * where no durable Automata runtime is composed; the scheduler lanes then run
   * their unchanged worker logic Bus-blind rather than failing.
   */
  automataClassLifecycle?: AutomataClassLifecycleRuntime | null;
  llmProvider?: LLMProviderPort;
  /**
   * The reflection lane's reasoning effort for deliberation calls
   * (psfn-framework-xzt46), and the routed per-call budgets its run caps are
   * sized from (psfn-framework-cdqin).
   */
  reasoningEffort?: Pick<ReasoningEffortRuntime, 'resolveModelHint' | 'completionBudget'>;
  /**
   * erv1q: the owner-file LLM retry policy (retryMaxAttempts / retryBaseDelayMs).
   * It bounds re-sending a deliberation call that a model-call gate preemption
   * interrupted, on the same model, without losing the completed voices.
   */
  llmRetry?: RetryConfig;
  /** Typed decisions for opt-in post-turn pre-gates (epic 4lf3r). */
  decisionRuntime?: Pick<DecisionRuntime, 'decide' | 'siteSettings'>;
  capabilityTier?: CapabilityTier;
  compositionalPolicy?: CompositionalPolicyConfig;
  characterPromptVariablesProvider?: () => Record<string, string>;
  memoryWriter?: Pick<MemoryWriter, 'write'>;
  promptRegistry?: PromptRegistryStatePort | null;
  reflectionStore?: ReflectionMetacognitionJournalStore;
  sessionManager?: Pick<
    SessionManager,
    | 'resolveSessionChannelId'
    | 'resolveSessionOfSourceChannel'
    | 'getSessionRoute'
    | 'getRecentSourceMessages'
    | 'getConversationEvidenceWindow'
    | 'getRecentMessages'
    | 'getRecentMessagesAtOrBefore'
    | 'getJournalSessionGroup'
    | 'getSessionStoredPrivacy'
  > & Partial<Pick<SessionManager, 'recordSystemMessage' | 'recordAssistantMessage'>>;
  conversationalActivityWorkset?: RecoverableConversationalActivityWorksetPort;
  emotionState?: { getState(): EmotionStateSnapshot };
  contactStore?: Pick<ContactStorePort, 'getById' | 'getEmotionalSnapshot' | 'getEmotionalTimeSeries'>
    & Partial<Pick<
      ContactStorePort,
      | 'getByChannelIdentity'
      | 'getByDiscordUserId'
      | 'listAll'
      | 'listRoomRoster'
      | 'countVerifiedIdentityLinks'
      | 'getContactMaintenanceWatermark'
      | 'setContactMaintenanceWatermark'
    >>;
  getActiveConcerns?: (input: {
    channelId: string;
    canonicalContactKey?: string;
  }) => Promise<readonly ActiveConcernSnapshot[]> | readonly ActiveConcernSnapshot[];
  /**
   * Durable concern candidates still waiting for a decision (vcq8v.5). Scheduled
   * reflection, heartbeat check-ins, free time, and sleeptime show them to the
   * companion so reviewing them is part of work that already happens.
   */
  listPendingConcernCandidates?: () => Promise<readonly PendingConcernCandidate[]>;
  /** Lets the nightly sleeptime review keep or let go of pending candidates (vcq8v.5). */
  concernCandidateReview?: ConcernCandidateReviewPort;
  getRecentResolvedConcerns?: (input: {
    channelId: string;
    canonicalContactKey?: string;
  }) => Promise<readonly ActiveConcernSnapshot[]> | readonly ActiveConcernSnapshot[];
  onIntentionConcernDecision?: (input: {
    decision: IntentionActionDecision;
    channelId: string;
    canonicalContactKey?: string;
    sourceMessageId: string;
    formationVAD?: { valence: number; arousal: number; dominance: number };
    originIcpRootInitiationId?: string;
  }) => Promise<void> | void;
  onIntentionFollowUpDecision?: (input: {
    decision: IntentionActionDecision;
    channelId: string;
    channelType: SubstrateMessage['channelType'];
    canonicalContactKey?: string;
    sourceMessageId: string;
    formationVAD?: { valence: number; arousal: number; dominance: number };
    originIcpRootInitiationId?: string;
  }) => Promise<IntentionFollowUpDisposition | undefined> | IntentionFollowUpDisposition | undefined;
  resolveIntentionFollowUpDestination?: IntentionFollowUpDestinationResolver;
  getPendingFollowUpsForResurfacing?: (input: {
    channelId: string;
    /** Last session reset of that channel; earlier follow-ups stay retired. */
    channelResetAt?: string;
    canonicalContactKey?: string;
    sourceMessageId: string;
    isBackgroundTurn: boolean;
    now: number;
    motivationSignals?: readonly string[];
    currentMoodValence?: number | null;
  }) => Promise<readonly PendingFollowUp[]> | readonly PendingFollowUp[];
  onIntentionFollowUpActivated?: (input: {
    pendingFollowUpId: string;
    activationReason?: string;
  }) => Promise<boolean | void | undefined> | boolean | void | undefined;
  onIntentionFollowUpDampened?: (input: {
    pendingFollowUpId: string;
    dampeningReason: string;
  }) => Promise<boolean | void | undefined> | boolean | void | undefined;
  onIntentionReminderDecision?: (input: {
    decision: IntentionActionDecision;
    channelId: string;
    channelType: SubstrateMessage['channelType'];
    canonicalContactKey?: string;
    sourceMessageId: string;
  }) => Promise<string | undefined> | string | undefined;
  onIntentionReminderTriggered?: (input: {
    reminderId: string;
  }) => Promise<{
    reminderId: string;
    content: string;
    channelId: string;
    channelType: SubstrateMessage['channelType'];
    authorId: string;
    authorName: string;
    nextDueAt?: string;
  } | undefined> | {
    reminderId: string;
    content: string;
    channelId: string;
    channelType: SubstrateMessage['channelType'];
    authorId: string;
    authorName: string;
    nextDueAt?: string;
  } | undefined;
  pendingFollowUpStore?: PendingFollowUpStorePort | null;
  intentionFollowUpHorizonMs?: number;
  routeLongHorizonFollowUp?: (input: LongHorizonFollowUpInput) => Promise<string>;
  icpIntentionCandidateAdapter?: IcpIntentionCandidateAdapter | null;
  careReminderStore?: CareReminderStorePort | null;
  scheduledPromptStore?: ScheduledPromptStorePort | null;
  onBehavioralPatternOutcome?: (input: {
    channelId: string;
    canonicalContactKey?: string;
    sourceMessageId: string;
    emotionSnapshot: EmotionStateSnapshot;
    observedAtMs?: number;
  }) => Promise<void> | void;
  coreMemoryStore?: Pick<CoreMemoryStore, 'getSnapshot' | 'rethink'>;
  resolvedConcernStore?: Pick<ConcernStorePort, 'listRecentlyResolvedConcerns'>;
  /** JSON-owned near-turn lane cadence (scheduler.json `nearTurnMemory`). */
  nearTurnMemoryCadence?: NearTurnMemoryCadenceConfig;
  /**
   * Canonical group-memory scope classifier (ObservedGroupMemoryScheduler)
   * so the near-turn and episode-synthesis lanes share the memoryMode/topology
   * detection used by group extraction instead of duplicating it.
   */
  memoryScopeClassifier?: NearTurnMemoryScopeClassifierPort | null;
  /** Gate + tuning config for the candidate-episode synthesis lane. */
  episodeSynthesis?: EpisodeSynthesisLaneConfig;
  /**
   * Deterministic novelty gate for cadence-fired reflection templates
   * (scheduler.json `reflectionNovelty`). Manual run_template invocations
   * bypass the gate.
   */
  reflectionNoveltyGate?: ReflectionNoveltyGateConfig;
  /**
   * Watermark store for the episode-synthesis lane's deterministic gates and
   * the reflection-template novelty watermark ("entries since last
   * reflection" per template/scope).
   */
  episodicWatermarkStore?: Pick<
    EpisodicStorePort,
    | 'getProcessingWatermark'
    | 'upsertProcessingWatermark'
    | 'getEpisodesByIds'
    | 'listEpisodeArcsForEpisodes'
  > | null;
  /** System-scoped scheduling authority for private heavy maintenance drains. */
  fleetMaintenance?: {
    coordinator: FleetMaintenanceCoordinator;
    leaseDurationMs: number;
    retryDelayMs: number;
  };
  /** Stable fleet position for lightweight wall-clock task spreading. */
  fleetScheduleStagger?: FleetSlotStagger;
  /** Companion UUID used to distinguish peer companion identities on companion-dm sessions. */
  companionId?: string;
  /** Companion aliases for deterministic relevance classification. */
  companionNames?: readonly string[];
  /** Companion author ids (e.g. Discord bot id) for mention detection. */
  companionAuthorIds?: readonly string[];
  episodicSynthesizer?: Pick<EpisodicSynthesizer, 'run'> | null;
  sleepConsolidator?: Pick<SleepCycleEpisodeConsolidator, 'run'> | null;
  arcWeaver?: Pick<EpisodeArcWeaver, 'run'> | null;
  dreamMeaningPass?: Pick<DreamMeaningPass, 'run'> | null;
  /** Day's-episodes reader for her sleeptime end-of-day review (1gpol). */
  episodicReviewStore?: Pick<EpisodicStorePort, 'searchByTime'> | null;
  /** Sleeptime wiki update pass (E8.2): runs inside the sleeptime stack after settling. */
  sleeptimeWikiPass?: SleeptimeWikiPassPort | null;
  proactiveOutbound?: Pick<ProactiveOutboundDispatcher, 'dispatch'> | null;
  /**
   * Shared outbound-reply dedupe guard. When present, an internal continuation
   * continuation consults it before delivering its reply and suppresses (with a
   * loud WARN) a message identical to one already delivered to the channel by
   * the primary turn — preventing the double-reply loop (psfn-framework-mdxu).
   */
  outboundReplyGuard?: OutboundReplyGuardPort | null;
  outreachOutbox?: OutreachOutboxStore | null;
  /**
   * Consented social-desire outbound acceptance (bead oth4.2). Wired ONLY when
   * scheduler.json socialDesire.enabled is true; absent ⇒ the outbound gate
   * fails closed for any payload carrying social-desire provenance, so the
   * whole desire lane is inert when disabled.
   */
  socialDesireOutbound?: SocialDesireOutboundRuntime | null;
  /** Live human-contact trust/channel/local-time revalidation on every attempt. */
  socialDesireHumanDeliveryPolicy?: SocialDesireHumanDeliveryPolicy | null;
  /**
   * Live personal-project provenance verifier (hrmrq.85). Returns true only
   * when the project exists and is still resumable (active/paused). Unwired
   * while a payload carries personalProjectId → the outbound gate fails
   * closed ('personal_project_runtime_unavailable').
   */
  verifyPersonalProjectLive?: ((projectId: string) => Promise<boolean>) | null;
  memoryMaintenanceStore?: Pick<
    MemoryStorePort,
    | 'upsertMemoryMaintenanceReview'
    | 'listActiveMemories'
    | 'listActiveMemoriesInWindow'
    | 'getById'
    | 'getMemoryMaintenanceDiagnostics'
  > | null;
  episodicDiagnosticsStore?: Pick<EpisodicStorePort, 'getMaintenanceDiagnostics'> | null;
  episodicProcessingRestWindow?: EpisodicProcessingRestWindowConfig;
  /**
   * Per-recipient timezone resolver for the intention-outbound quiet-hours gate
   * (bead 2tli). Called with the outbound channelId; wire to the
   * contact bound to that channel so quiet hours evaluate in the recipient's
   * local time. Optional; when absent or returning null the gate falls back to
   * the global window's zone.
   */
  resolveContactTimeZone?: (channelId: string) => Promise<string | null>;
  /**
   * Read-only advisory over the emo_sim affect model's directed relationship
   * reading (oth4.6). Fed into the nightly contact trust/relationship review as
   * ADVISORY context the companion weighs — never an automatic promoter/demoter
   * and it mutates no state. Absent ⇒ the review omits the signal (the sidecar
   * is disabled, has no persistence, or exposes no companion agent name).
   */
  dyadRelationshipAdvisoryProvider?: DyadRelationshipAdvisoryProvider | null;
  /**
   * Slow-poisoning drift-velocity review lane (htm9.14): pre-bound evidence
   * reads, the operator review-card store, the intake-policy `driftDetection`
   * knobs, and the durable daily watermark. Absent ⇒ the lane is not wired
   * (logged, never silent).
   */
  driftVelocityReview?: {
    evidence: DriftVelocityEvidencePort;
    cardStore: DriftReviewCardStore;
    config: IntakeDriftDetectionPolicyConfig;
    watermarks: DriftVelocityWatermarkStore;
  } | null;
  /**
   * Second-arrow rumination review lane (htm9.15): pre-bound evidence reads
   * (memory embeddings, concerns, affect series), the SAME operator review-
   * card store as the drift-velocity lane, the `driftDetection.secondArrow`
   * knobs, and the durable daily watermark (own processor id). Absent ⇒ the
   * lane is not wired (logged, never silent).
   */
  secondArrowReview?: {
    evidence: SecondArrowEvidencePort;
    cardStore: DriftReviewCardStore;
    config: IntakeSecondArrowPolicyConfig;
    watermarks: DriftVelocityWatermarkStore;
  } | null;
  orientationRewriteGate?: OrientationRewriteGateConfig;
  intentionAppraisalEnabled?: boolean;
  postTurnActions?: PostTurnActionRuntime;
  /** Shared scheduler.json-owned tick for cheap background eligibility checks. */
  backgroundMaintenance?: BackgroundMaintenanceRegistrar;
  vaultAutoPublisher?: { publishReflection(input: {
    templateId: string;
    templateName: string;
    reflection: string;
    mode: 'agent' | 'deliberation';
    createdAt: Date;
  }): Promise<void> };
}

export interface ReflectionRunTemplateResult {
  templateId: string;
  templateName: string;
  reflection: string;
  /**
   * Set when a cadence-fired run was skipped by the reflection novelty gate
   * (insufficient new scope entries since the template's last reflection).
   * Manual run_template invocations never carry this flag.
   */
  noveltyGateSkipped?: boolean;
  /**
   * Set when the template requires InternalState but startup deliberately did
   * not rehydrate a stale snapshot. This is a truthful skipped run, not a
   * scheduler failure that should be retried until it crash-loops.
   */
  internalStateUnavailableSkipped?: boolean;
  queued?: boolean;
  queuedVia?: 'scheduler' | 'post_turn';
  deferredAction?: PostTurnActionCandidate;
}
