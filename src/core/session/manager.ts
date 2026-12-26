import { randomUUID } from 'node:crypto';
import { createEventBusForeignSessionReadAuditSink } from './manager/foreign-session-read-audit-sink.js';
import { getRequestContext } from '../../primitives/llm/request-context.js';
import type { AgentResponse, LLMContext, TurnRecord } from '../../shared/contracts/runtime.js';
import type { SessionRestartBehavior, SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { MemoryScopeQuery } from '../../faculties/memory/types.js';
import type { LLMProviderPort } from '../agent/contracts.js';
import type {
  SessionStore,
  SessionActivitySummary,
  SessionStoredPrivacy,
  LegacyChatImportRequest,
  LegacyChatImportResult,
  LegacyChatImportRange,
} from '../../persistence/sessions/store.js';
import type { JournalSessionGroup } from '../../persistence/sessions/store/session-index-keys.js';
import { foldStoredChannelPrivacy } from '../../persistence/sessions/store/session-cache-metadata.js';
import {
  createUserContinuityPort,
  createMissingCrossChannelContinuityPort,
  type CrossChannelContinuityHealth,
  type CrossChannelContinuityPort,
} from './cross-channel-continuity-port.js';
import type { TranscriptSearchPort } from '../../persistence/sessions/transcript-search-port.js';
import type { TranscriptSearchOptions } from '../../persistence/sessions/transcript-projection-port.js';
import type {
  CorruptTurnRecordRecoveryEvidenceSkip,
  TurnRecordRecoveryEvidenceSkip,
} from '../agent/background-work/recovery-contract.js';
import type { UserContinuityStore } from './continuity.js';
import type { SessionEntry, SessionEntryRole } from './types.js';
import { detectInternalOriginForUserAttribution } from './entry-attribution.js';
import {
  buildSessionMetadataWithConversationOrigin,
  resolveSessionConversationOrigin,
} from './conversational-activity.js';
import type { SessionSearchHit } from '../../persistence/sessions/transcript-projection-port.js';
import {
  resolveLatestCompactionSourceRange,
  type LatestCompactionSourceRange,
} from './compaction-source-range.js';
import type { EventBus } from '../../shared/event-bus.js';
import type { InternalRoleEnvelopeLedger } from '../internal-role-envelopes/types.js';
import { classifyChannelEnvelope, type ChannelMeta } from '../../system/trust/policy.js';
import type { ChannelPrivacy } from '../../system/trust/context-envelope.js';
import { createComponentLogger } from '../../shared/logger.js';
import {
  COMPACTION_SUMMARY_PROMPT_KEY,
  getDefaultPromptText,
} from '../identity/prompt-registry.js';
import type { PromptRegistryStatePort } from '../identity/prompt-state-port.js';
import type { CoreMemoryFormatContext } from '../../faculties/core-memory/store.js';
import {
  resolveCompanionChatAudience,
  resolveConversationScopeFromMetadata,
  type ConversationScope,
  type ConversationScopeContact,
  type ConversationScopeSpeaker,
} from './conversation-scope.js';
import {
  resolveSessionHistoryBudget,
  type ContextBudgetTurnCharacteristics,
} from '../../shared/context-budget.js';
import {
  shouldPersistSessionChannel,
  createCompactionBoundaryStore,
} from './manager/compaction-boundary-store.js';
import { createIcpDeliveryProjectionStore } from './manager/icp-delivery-projection-store.js';
import { createSessionTailReadStore } from './manager/session-tail-read-store.js';
import {
  collectRecentEntriesWithinTokenBudget,
  isNonConversationalSessionEntry,
  type SessionMessageRecordOptions,
} from './manager-primitives.js';
import { isRuntimeAuthoredFallbackSessionEntry } from './runtime-fallback-provenance.js';
import { bodyMovementLine, newestWithBodyMovements } from './body-movement.js';
import {
  bootstrapImportedHistory,
  type ImportedHistoryBootstrapChunk,
  type ImportedHistoryBootstrapResult,
} from './manager/import-bootstrap.js';
import { TESTING_HARNESS_API_PRINCIPAL_ID } from '../../shared/contracts/runtime-base.js';
import {
  mirrorMessageToActiveSessions,
} from './manager/mirroring.js';
import {
  buildSessionContext,
  captureTurnSessionContext,
} from './manager/context-builder.js';
import {
  buildSessionMetadataWithTurn,
  buildSessionMetadataWithRoleEnvelopePreview,
  resolveSessionEntryRoleEnvelopePreview,
  resolveSessionEntryTurnContext,
} from './turn-provenance.js';
import {
  parseSessionIcpCorrelation,
  parseSessionIcpRecoveryResponse,
} from './icp-correlation-metadata.js';
import {
  isIcpDeliveryObservationCandidate,
  parseIcpDeliveryObservation,
  serializeIcpDeliveryObservation,
  withIcpRecoveryResponse,
  type IcpDeliveryObservation,
  type RecordedCompanionSourceMessage,
} from './icp-delivery-recovery.js';
import {
  deriveIcpTransportMessageId,
  type IcpConversationCorrelation,
} from '../../shared/contracts/icp-autonomy.js';
import type {
  PreCompactionExtractionContext,
  PreCompactionExtractionHandler,
} from './manager/contracts.js';
import { AutoCompactionLane } from './manager/auto-compaction-lane.js';
import type { TurnSessionContextSnapshot } from '../turns/snapshot.js';
import type { ActiveTemporalFrameConfig } from './active-temporal-frame.js';
import type { BondedChannelReads } from './channel-bond.js';
import { OwnConversationResolver } from './own-conversation.js';
import {
  buildToolObservationMetadata,
  normalizeToolObservation,
  type ToolObservationInput,
} from './tool-observation.js';
import {
  buildSessionMetadataWithIntakeScreening,
  resolveIntakeScreeningSessionOutcome,
} from './intake-screening-metadata.js';
import { buildSessionMetadataWithMessageAddressing } from './message-addressing.js';
import type { IntakeEnvelopeSnapshot } from '../../shared/contracts/intake-envelope.js';
// Type-only structural port: the session layer never imports cogsec runtime code.
import type { IntakeScreeningService } from '../../shared/contracts/intake-screening-port.js';
import type { IntakeSinkGate } from '../../shared/contracts/intake-sink-gate-port.js';
import {
  applyPromptAssemblySinkGate,
  type PromptAssemblyGateSummary,
} from './intake-sink-gating.js';
import type { ContextManifestMemorySeed } from './context-manifest.js';
import {
  FocusKnowledgeStore,
  type FocusProjectContextSummary,
} from './focus-knowledge.js';
import {
  FocusSessionRuntime,
  type FocusSessionCompletionResult,
  type FocusSessionContextSnapshot,
  type FocusSessionSnapshot,
} from './manager/focus-session-runtime.js';
import { BackgroundWorkHandoffRecovery } from './manager/background-work-handoff-recovery.js';
import {
  assertNoCapturedSessionOwner,
  CapturedSessionOwnerInvariantError,
  CapturedSessionReads,
  getCapturedSessionOwnerIdentity,
  type CapturedSessionOwnerIdentity,
  type CapturedSessionReadOperations,
} from './manager/captured-session-owner.js';
import { inferSessionChannelType, isTestingSessionId } from './session-id.js';
import {
  resolveCompressionFailureLogPath,
  resolveCompressionGuidelinePath,
  resolveConfiguredCompanionDataDir,
  resolveFocusKnowledgePath,
  resolveSessionRoutesPath,
  resolveSessionContinuityArtifactsDir,
} from '../../persistence/layout.js';
import {
  CompressionFailureLogStore,
  CompressionGuidelineRuntime,
  CompressionGuidelineStore,
  type CompressionGuidelineUpdateResult,
} from './compression-guideline.js';
import { resolveRoleEnvelopeRef } from '../internal-role-envelopes/projections.js';
import {
  SessionContinuityArtifactStore,
  type SessionContinuityArtifact,
  type SessionContinuityArtifactInput,
  type SessionContinuityArtifactListOptions,
} from './continuity-artifacts.js';
import {
  SessionRouteStore,
  type SessionRouteResetInput,
  type SessionRouteResetResult,
  type SourceChannelSessionRoute,
} from './session-routes.js';
import {
  type RoomContentWindow,
  type RoomContentWindowPort,
} from './room-content-window.js';
import type {
  AutoCompactionBetweenTurnsParams,
  AutoCompactionRecentEntriesCaptureParams,
  BoundedSnapshotOptions,
  SessionManagerTypeSurface,
  TurnSessionContextCaptureParams,
} from './manager/session-manager-type-surface.js';

export type {
  FocusSessionCompletionResult,
  FocusSessionContextSnapshot,
  FocusSessionSnapshot,
  ImportedHistoryBootstrapChunk,
  ImportedHistoryBootstrapResult,
  PreCompactionExtractionContext,
  PreCompactionExtractionHandler,
  AutoCompactionBetweenTurnsParams,
  AutoCompactionRecentEntriesCaptureParams,
  TurnSessionContextCaptureParams,
};

const log = createComponentLogger('SessionManager');

const BOUNDED_SNAPSHOT_SCAN_BATCH = 64;

function isCountableConversationalSnapshotEntry(entry: SessionEntry): boolean {
  return (entry.role === 'user' || entry.role === 'assistant')
    && !isNonConversationalSessionEntry(entry)
    && !isRuntimeAuthoredFallbackSessionEntry(entry);
}

/**
 * Initial per-channel scan depth used by listRecentlyActiveChannels to confirm
 * genuine partner activity within the lookback window. Deep enough to see past a
 * burst of recent companion/system entries to the partner's last turn in the
 * common case; the scan grows (see RECENT_ACTIVE_CHANNEL_PARTNER_SCAN_CEILING)
 * only when a channel's in-window history is deeper than this, so a
 * companion-chatty channel whose partner turn sits behind a long assistant/system
 * tail is not missed (bead 2x37.9 item 3).
 */
const RECENT_ACTIVE_CHANNEL_PARTNER_SCAN_LIMIT = 128;

/**
 * Hard ceiling on the growing partner-activity scan. A channel with this many
 * in-window entries and zero partner turns behind them is degenerate: the
 * partner has been silent under a very long companion/system tail, so treating
 * it as not-a-wake-target is the correct fail-closed outcome. Bounds worst-case
 * work per tick regardless of history depth.
 */
const RECENT_ACTIVE_CHANNEL_PARTNER_SCAN_CEILING = 8192;

/** The gateway may date a message by another clock than the one that dates the stored lines. */
const MESSAGE_CLOCK_TOLERANCE_MS = 60 * 60_000;

/**
 * A line about a message cannot be older than the message, so a lookup ends
 * there and an unknown id does not have the whole conversation read. Pass
 * `sinceMs` only when it is a time the sender cannot choose and that stays the
 * same when the message is delivered again.
 */
function noOlderThanMessage(sinceMs: number | undefined): { stopBeforeTimestamp?: number } {
  return sinceMs === undefined ? {} : { stopBeforeTimestamp: sinceMs - MESSAGE_CLOCK_TOLERANCE_MS };
}

export interface LegacyChatImportRunRequest extends LegacyChatImportRequest {
  canonicalContactId?: string;
  bootstrap?: boolean;
  bootstrapMaxChunkTokens?: number;
}

export interface LegacyChatImportRunResult {
  importResult: LegacyChatImportResult;
  bootstrapResult: ImportedHistoryBootstrapResult | null;
}

export interface StartupSessionMetadata {
  sessionId: string;
  /**
   * The real channel this session belongs to. A channel split over several
   * journal chains, or reset by the operator, has session ids that no router,
   * approval or channel label knows (ik47b.8).
   */
  channelId: string;
  /** Type of `channelId`. */
  channelType?: string;
  /** Timestamp of the session index's latest entry, regardless of role. */
  timestamp: number;
  /** Role of the session-index entry at `timestamp`; absent for fresh sessions. */
  lastRole?: SessionEntry['role'];
}

export interface SessionCoreMemoryProvider {
  formatForContext(context?: CoreMemoryFormatContext): string;
}

/**
 * Result of recording a tool observation. `entryId` is the persisted session
 * entry id (or null when the channel is not persisted). `intakeSnapshot` is the
 * content-free intake-firewall verdict for the tool output (htm9.2), surfaced so
 * the outbound disclosure seam (jp36.1.1.3) can gate a tool result fail-closed
 * without re-running the side-effecting `screenSync`; null when the firewall did
 * not screen the result.
 */
export interface RecordToolObservationResult {
  entryId: number | null;
  intakeSnapshot: IntakeEnvelopeSnapshot | null;
}


export class SessionManager implements SessionManagerTypeSurface {
  private store: SessionStore;
  private transcriptSearch: TranscriptSearchPort;
  private deliveryProjectionStore: SessionStore;
  private compactionBoundaryStore: SessionStore;
  private readonly bondedChannelReads: BondedChannelReads;
  private readonly ownConversationResolver: OwnConversationResolver;
  private config: SubstrateConfig;
  private eventBus: EventBus | null;
  private promptRegistry: PromptRegistryStatePort | null;
  private focusKnowledgeStore: FocusKnowledgeStore;
  private focusSessionRuntime: FocusSessionRuntime;
  private continuityArtifactStore: SessionContinuityArtifactStore;
  private sessionRouteStore: SessionRouteStore;
  private compressionGuidelineRuntime: CompressionGuidelineRuntime;
  private readonly autoCompactionLane: AutoCompactionLane;
  private preCompactionExtractionHandler: PreCompactionExtractionHandler | null;
  private coreMemoryProvider: SessionCoreMemoryProvider | null;
  /**
   * Presence-windowed room content gate (bead s10rm). Null (the
   * default) means every channel is unwindowed — byte-identical behavior.
   */
  private roomContentWindowPort: RoomContentWindowPort | null = null;
  /**
   * Intake firewall screening for persisted tool observations (htm9.2).
   * Assigned by composition (agent main) from intake-policy.json; null means
   * the firewall is off or predates this wiring — recording is unchanged.
   * Must be an L1-only (synchronous) service: recordToolObservation is sync.
   */
  intakeScreening: IntakeScreeningService | null = null;
  /**
   * Intake sink gate (htm9.3). Assigned by composition from
   * intake-policy.json alongside `intakeScreening`; null means the firewall
   * is off. Consumed at context build (prompt_assembly sink: entries whose
   * intake envelopes fail the gate render as the withheld placeholder in
   * enforce mode) and read by downstream memory-write gating through
   * `sessionManager.intakeSinkGate`.
   */
  intakeSinkGate: IntakeSinkGate | null = null;
  private internalRoleEnvelopeLedger: InternalRoleEnvelopeLedger | null;
  private activeContextSessionId: string | null = null;
  private pendingAutoCompactions = new Map<string, Promise<void>>();
  private backgroundWorkHandoffRecovery: BackgroundWorkHandoffRecovery;
  private continuityStoreRef: UserContinuityStore | null = null;
  private activeTemporalFrameConfig: ActiveTemporalFrameConfig | null = null;
  crossChannelContinuity: CrossChannelContinuityPort = createMissingCrossChannelContinuityPort();
  /** Character name from identity card (e.g. 'Companion'). Used for display labels in context. */
  characterName: string | undefined;
  constructor(
    store: SessionStore,
    config: SubstrateConfig,
    eventBus?: EventBus,
    promptRegistry?: PromptRegistryStatePort | null,
    transcriptSearch?: TranscriptSearchPort,
  ) {
    this.store = store;
    this.backgroundWorkHandoffRecovery = new BackgroundWorkHandoffRecovery(store);
    this.transcriptSearch = transcriptSearch ?? store;
    this.deliveryProjectionStore = createIcpDeliveryProjectionStore(store);
    this.compactionBoundaryStore = createCompactionBoundaryStore(this.deliveryProjectionStore);
    this.bondedChannelReads = {
      ownChannels: store,
      rooms: this.compactionBoundaryStore,
      resolveCurrentSessionId: channelId => this.resolveStoredSessionId(channelId),
    };
    this.ownConversationResolver = new OwnConversationResolver({
      store,
      listSessionRoutes: () => this.listSessionRoutes(),
      resolveRoomContentWindow: channelId => this.resolveRoomContentWindow(channelId),
    });
    this.config = config;
    this.eventBus = eventBus ?? null;
    this.promptRegistry = promptRegistry ?? null;
    const companionDataDir = resolveConfiguredCompanionDataDir(config);
    this.focusKnowledgeStore = new FocusKnowledgeStore(resolveFocusKnowledgePath(companionDataDir));
    this.focusSessionRuntime = new FocusSessionRuntime({
      store: this.store,
      focusKnowledgeStore: this.focusKnowledgeStore,
      resolveSessionChannelId: (channelId) => this.resolveSessionChannelId(channelId),
    });
    this.continuityArtifactStore = new SessionContinuityArtifactStore(
      resolveSessionContinuityArtifactsDir(companionDataDir),
    );
    this.sessionRouteStore = new SessionRouteStore(resolveSessionRoutesPath(companionDataDir));
    this.compressionGuidelineRuntime = new CompressionGuidelineRuntime(
      new CompressionGuidelineStore(resolveCompressionGuidelinePath(companionDataDir)),
      new CompressionFailureLogStore(resolveCompressionFailureLogPath(companionDataDir)),
    );
    this.preCompactionExtractionHandler = null;
    this.coreMemoryProvider = null;
    this.internalRoleEnvelopeLedger = null;
    // Between-turns auto-compaction lane (charter 12.1 split, emh3p.3).
    this.autoCompactionLane = new AutoCompactionLane({
      config: this.config,
      eventBus: this.eventBus,
      promptRegistry: this.promptRegistry,
      compactionBoundaryStore: this.compactionBoundaryStore,
      pendingAutoCompactions: this.pendingAutoCompactions,
      getPreCompactionExtractionHandler: () => this.preCompactionExtractionHandler,
      compressionGuidelineRuntime: this.compressionGuidelineRuntime,
      getCoreMemoryProvider: () => this.coreMemoryProvider,
      assertMutableSessionReadAllowed: (callSite) => this.assertMutableSessionReadAllowed(callSite),
      resolveStoredSessionId: (sessionId) => this.resolveStoredSessionId(sessionId),
      resolveCompactionPromptText: (basePrompt) => this.resolveCompactionPromptText(basePrompt),
      buildCoreMemoryFormatContext: (scope) => this.buildCoreMemoryFormatContext(scope),
      resolveConversationScopeForResolvedChannel: (resolvedChannelId, input) => this.resolveConversationScopeForResolvedChannel(resolvedChannelId, input),
      getFocusCompactionRanges: (channelId) => this.getFocusCompactionRanges(channelId),
      resolveRoomContentWindow: (resolvedChannelId) => this.resolveRoomContentWindow(resolvedChannelId),
      log,
    });
  }

  private resolveContextCharacterName(): string | undefined {
    const runtimeName = this.characterName?.trim();
    if (runtimeName) return runtimeName;
    const configuredName = typeof this.config.characterName === 'string'
      ? this.config.characterName.trim()
      : '';
    return configuredName || undefined;
  }

  get continuityStore(): UserContinuityStore | null {
    return this.continuityStoreRef;
  }

  set continuityStore(store: UserContinuityStore | null) {
    this.continuityStoreRef = store;
    this.crossChannelContinuity = store
      ? createUserContinuityPort(
        store,
        (channelId, minId, maxId) => this.store.getEntriesInRange(channelId, minId, maxId),
        () => false,
      )
      : createMissingCrossChannelContinuityPort();
  }

  getCrossChannelContinuityHealth(): CrossChannelContinuityHealth {
    return this.crossChannelContinuity.getHealth();
  }

  private resolveCompactionPromptText(basePrompt: string): string {
    return this.compressionGuidelineRuntime.buildCompactionPrompt(basePrompt);
  }

  /**
   * Whether messages on this channel are recorded in the session the companion
   * switched to. Only such a session may become the active one: every message
   * the others hold was written for the people in that one conversation
   * (psfn-framework-2dkv1).
   */
  followsActiveContext(channelId: string): boolean {
    // The explicitly configured testing-harness principal is a durable API
    // room, not a transient API request that may inherit mutable UI context.
    if (channelId === `api:${TESTING_HARNESS_API_PRINCIPAL_ID}`) return false;
    return channelId.startsWith('api:') || channelId.startsWith('terminal:');
  }

  private assertMutableSessionReadAllowed(callSite: string): void {
    assertNoCapturedSessionOwner(this, callSite);
  }

  private resolveOriginChannelId(channelId: string, resolvedChannelId: string): string | undefined {
    const normalized = channelId.trim();
    return normalized && normalized !== resolvedChannelId ? normalized : undefined;
  }

  private resolveSessionWriteTarget(
    channelId: string,
    explicitSourceChannelId?: string,
  ): {
    resolvedChannelId: string;
    sourceChannelId: string;
    originChannelId: string | undefined;
  } {
    const normalizedExplicitSource = explicitSourceChannelId?.trim();
    if (explicitSourceChannelId !== undefined && !normalizedExplicitSource) {
      throw new Error('Session write physical source channel must not be empty');
    }
    const normalizedChannelId = channelId.trim();
    if (explicitSourceChannelId !== undefined && !normalizedChannelId) {
      throw new Error('Session write logical owner must not be empty');
    }
    // An explicit physical source means the caller has already captured both
    // halves of the immutable write identity. Do not send that logical owner
    // back through mutable source-route or API active-context resolution.
    const resolvedChannelId = explicitSourceChannelId === undefined
      ? this.resolveSessionChannelId(channelId)
      : normalizedChannelId;
    const inferredOriginChannelId = this.resolveOriginChannelId(channelId, resolvedChannelId);
    const sourceChannelId = normalizedExplicitSource ?? inferredOriginChannelId ?? resolvedChannelId;
    return {
      resolvedChannelId,
      sourceChannelId,
      originChannelId: sourceChannelId !== resolvedChannelId ? sourceChannelId : undefined,
    };
  }

  private resolveSourceChannelId(channelId: string): string {
    return this.sessionRouteStore.resolveSourceChannelId(channelId);
  }

  private describeSourceChannel(
    indexedChannelId: string,
  ): Pick<StartupSessionMetadata, 'channelId' | 'channelType'> {
    const channelId = this.resolveSourceChannelId(indexedChannelId);
    return { channelId, channelType: inferSessionChannelType(channelId) };
  }

  /**
   * The session an id names, which is what reads and notes go by. An id names
   * itself, with two exceptions: a channel that was reset names its current
   * session, and the channel of the turn in progress names the session that
   * turn was admitted to. The active context `session new|resume` sets is not
   * one of them. It steers ingress alone, so a workset item, an episode span or
   * a wake target never turns into the session the companion last switched to
   * (psfn-framework-5qipi, -sjc5b).
   */
  resolveStoredSessionId(sessionId: string): string {
    const routedSessionId = this.sessionRouteStore.resolve(sessionId);
    if (routedSessionId) return routedSessionId;
    const capturedOwner = getCapturedSessionOwnerIdentity(this);
    return capturedOwner?.sourceChannelId === sessionId ? capturedOwner.logicalSessionId : sessionId;
  }

  /**
   * The session a message arriving on this channel belongs to right now.
   * Mutable active-context resolution is an ingress operation: admitted work
   * receives CapturedSessionReads instead and cannot call this through its
   * narrowed turn-runtime contract.
   */
  resolveSessionForIngress(channelId: string): string {
    assertNoCapturedSessionOwner(this, 'SessionManager.resolveSessionForIngress');
    return this.resolveSessionChannelId(channelId);
  }

  /**
   * The session that holds what was last said on a physical channel. After
   * `session new|resume` an API or terminal channel is recorded in the session
   * the companion switched to, and that stays true after a restart has cleared
   * the active context, so the channel's newest turn record is what knows it (a
   * turn counts once its reply is out). A reset is a fresh start: a retired
   * session never answers for the channel.
   */
  resolveSessionOfSourceChannel(sourceChannelId: string): string {
    this.assertMutableSessionReadAllowed('SessionManager.resolveSessionOfSourceChannel');
    const routedSessionId = this.sessionRouteStore.resolve(sourceChannelId);
    if (routedSessionId) return routedSessionId;
    if (!this.followsActiveContext(sourceChannelId)) return sourceChannelId;
    const latestSessionId = this.store.getRecentSourceTurnRecords(sourceChannelId, 1).at(-1)?.sessionId;
    return latestSessionId && !this.isSessionRetiredOrQuarantined(latestSessionId)
      ? latestSessionId
      : sourceChannelId;
  }

  resolveSessionChannelId(channelId: string): string {
    const routedSessionId = this.sessionRouteStore.resolve(channelId);
    if (routedSessionId) return routedSessionId;
    // Deterministic session-route resolution is scope-independent and returns
    // above. Mutable active-context resolution is not: under an admitted turn
    // the captured owner is the ONLY authoritative logical session, so applying
    // `activeContextSessionId` here would silently attribute the owner's work to
    // whatever session happens to be active-context (the 9syj.9 wrong-session
    // bug). Fail closed instead — the owner channel resolves to itself, any
    // other override-eligible channel throws at the call site, and only
    // resolveSessionForIngress and the CapturedSessionReads escape hatch reach
    // mutable resolution under a captured owner.
    const capturedOwner = getCapturedSessionOwnerIdentity(this);
    if (capturedOwner) {
      if (
        channelId === capturedOwner.logicalSessionId
        || channelId === capturedOwner.sourceChannelId
      ) {
        return capturedOwner.logicalSessionId;
      }
      if (this.followsActiveContext(channelId)) {
        throw new CapturedSessionOwnerInvariantError(
          'SessionManager.resolveSessionChannelId cannot apply mutable '
          + `active-context resolution for "${channelId}" during an admitted `
          + `turn owned by "${capturedOwner.logicalSessionId}"; resolve through `
          + 'CapturedSessionReads (owner-bound) or '
          + 'resolveForeignSessionForTurn(reason, channelId, operation)',
        );
      }
      return channelId;
    }
    if (isTestingSessionId(channelId)) return channelId;
    if (!this.activeContextSessionId) return channelId;
    if (!this.followsActiveContext(channelId)) return channelId;
    return this.activeContextSessionId;
  }

  /**
   * Capture an owner-bound read capability at admission or rehydrate one from
   * a durable payload's source.logicalSessionId + source channel.
   */
  createCapturedSessionReads(identity: CapturedSessionOwnerIdentity): CapturedSessionReads {
    assertNoCapturedSessionOwner(this, 'SessionManager.createCapturedSessionReads');
    return this.createCapturedSessionReadsInternal(identity);
  }

  private createCapturedSessionReadsInternal(
    identity: CapturedSessionOwnerIdentity,
  ): CapturedSessionReads {
    const logicalSessionId = identity.logicalSessionId.trim();
    const sourceChannelId = identity.sourceChannelId.trim();
    const owner = { logicalSessionId, sourceChannelId };
    const operations = this.createCapturedSessionReadOperations(owner);
    return new CapturedSessionReads(
      this,
      owner,
      operations,
      (channelId) => {
        const foreignOwner = {
          logicalSessionId: this.resolveSessionChannelId(channelId),
          sourceChannelId: channelId,
        };
        return {
          owner: foreignOwner,
          operations: this.createCapturedSessionReadOperations(foreignOwner),
        };
      },
      createEventBusForeignSessionReadAuditSink(this.eventBus),
    );
  }

  private createCapturedSessionReadOperations(
    owner: CapturedSessionOwnerIdentity,
  ): CapturedSessionReadOperations {
    const { logicalSessionId, sourceChannelId } = owner;
    return {
      buildContext: (...args) => this.buildContextForResolvedChannel(
        logicalSessionId,
        sourceChannelId,
        ...args,
      ),
      captureTurnSessionContext: (input) => this.captureTurnSessionContextForResolvedChannel(
        logicalSessionId,
        sourceChannelId,
        input,
      ),
      getRecentMessages: (limit) => this.getRecentMessagesForResolvedChannel(
        logicalSessionId,
        limit,
      ),
      getRecentMessagesAtOrBefore: (maxEntryId, limit, options) => (
        this.getRecentMessagesAtOrBeforeForResolvedChannel(logicalSessionId, maxEntryId, limit, options)
      ),
      getRoleEnvelopeRefsForEntries: (sessionEntryIds) => (
        this.getRoleEnvelopeRefsForEntriesForResolvedChannel(logicalSessionId, sessionEntryIds)
      ),
      scheduleAutoCompactionBetweenTurns: (params) => (
        this.autoCompactionLane.scheduleForResolvedChannel(logicalSessionId, params)
      ),
      captureAutoCompactionRecentEntries: (params) => (
        this.autoCompactionLane.captureForResolvedChannel(logicalSessionId, params)
      ),
      hasPendingAutoCompaction: () => this.pendingAutoCompactions.has(logicalSessionId),
      getActiveFocusMemoryScopeQuery: () => (
        this.focusSessionRuntime.getActiveFocusMemoryScopeQueryForResolvedChannel(logicalSessionId)
      ),
      getRecentConversationSpeakers: () => (
        this.scanRecentConversationSpeakers(logicalSessionId)
      ),
      getPrivateRelationshipActivity: (continuityUserId) => {
        const normalizedContinuityUserId = continuityUserId.trim();
        if (!normalizedContinuityUserId) return null;
        const latestPrivateActivity = this.crossChannelContinuity
          .getActiveChannels(normalizedContinuityUserId, {
            excludeChannelId: sourceChannelId,
            withinMs: 0,
          })
          .find(activity => (
            activity.channelVisibility === 'private'
            && Number.isSafeInteger(activity.lastTimestamp)
            && activity.lastTimestamp >= 0
          ));
        return latestPrivateActivity
          ? { lastDirectInteractionAtMs: latestPrivateActivity.lastTimestamp }
          : null;
      },
      getLatestMessageAt: (sessionIds) => (
        Math.max(0, ...sessionIds.map(id => this.store.getStoredConversation(id).lastMessageAt))
      ),
      getRoutedSessionId: () => this.sessionRouteStore.resolve(sourceChannelId) ?? sourceChannelId,
      resolveConversationScope: (input) => (
        this.resolveConversationScopeForResolvedChannel(logicalSessionId, input)
      ),
      resolveOwnConversation: (input) => this.ownConversationResolver.resolve({ ...owner, ...input }),
      recheckOwnConversation: (own) => this.ownConversationResolver.recheck(own),
      reconcileSessionChannelFromDisk: async () => (
        await this.store.reloadChannelFromDisk(logicalSessionId)
      ),
    };
  }

  listSessionRoutes(): SourceChannelSessionRoute[] {
    return this.sessionRouteStore.listRoutes();
  }

  getSessionRoute(sourceChannelId: string): SourceChannelSessionRoute | null {
    return this.sessionRouteStore.getRoute(sourceChannelId);
  }

  getSessionRouteForLogicalSession(logicalSessionId: string): SourceChannelSessionRoute | null {
    return this.sessionRouteStore.getRouteForLogicalSession(logicalSessionId);
  }

  getRetiredLogicalSessionIds(): Set<string> {
    return this.sessionRouteStore.getRetiredLogicalSessionIds();
  }

  isSessionRetiredOrQuarantined(logicalSessionId: string): boolean {
    return this.sessionRouteStore.isRetiredOrQuarantined(logicalSessionId);
  }

  resetSourceChannelSession(input: SessionRouteResetInput): SessionRouteResetResult {
    const result = this.sessionRouteStore.resetSourceChannel(input);
    this.focusSessionRuntime.deleteActiveSessionsForResolvedChannels([
      result.oldLogicalSessionId,
      result.newLogicalSessionId,
    ]);
    this.pendingAutoCompactions.delete(result.oldLogicalSessionId);
    this.pendingAutoCompactions.delete(result.newLogicalSessionId);
    void this.eventBus?.emit('session.route.reset', {
      sourceChannelId: result.sourceChannelId,
      oldLogicalSessionId: result.oldLogicalSessionId,
      newLogicalSessionId: result.newLogicalSessionId,
      routeGeneration: result.route.routeGeneration,
      mode: result.route.mode,
      actor: result.route.actor,
      reason: result.route.reason,
      timestamp: Date.now(),
    });
    return result;
  }

  setActiveContextSession(sessionId: string | null): void {
    const normalized = sessionId?.trim();
    this.activeContextSessionId = normalized ? normalized : null;
  }

  getActiveContextSession(): string | null {
    this.assertMutableSessionReadAllowed('SessionManager.getActiveContextSession');
    return this.activeContextSessionId;
  }

  /**
   * The turn's current logical session as an agent tool should see it. Inside an
   * admitted turn the captured owner is authoritative; outside a turn it is the
   * mutable active context. Unlike getActiveContextSession this is owner-aware
   * and does NOT trip the mutable-read guard, so a tool handler the model may
   * invoke mid-turn (inside the captured owner scope) resolves the owner's own
   * session instead of throwing. The mutable active context can never leak into
   * a captured turn through this path.
   */
  getActiveContextSessionForTool(): string | null {
    const capturedOwner = getCapturedSessionOwnerIdentity(this);
    if (capturedOwner) return capturedOwner.logicalSessionId;
    return this.activeContextSessionId;
  }

  /**
   * mmo9.4: report whether a durable auto-compaction job is in flight for the
   * turn's resolved channel. Foreground turns no longer await compaction; they
   * build context on the last-committed session revision and surface this as a
   * compactionPending marker (see buildContext -> compactionManifest.pending)
   * and the compaction_wait telemetry marker. Synchronous by design: a
   * pending-state probe, never a wait. The durable job (see
   * scheduleAutoCompactionBetweenTurns) runs to completion and commits
   * atomically regardless of foreground turns (welfare: never abandoned).
   */
  hasPendingAutoCompaction(channelId: string): boolean {
    this.assertMutableSessionReadAllowed('SessionManager.hasPendingAutoCompaction');
    return this.pendingAutoCompactions.has(this.resolveStoredSessionId(channelId));
  }

  listRecentSessions(limit?: number, offset = 0): SessionActivitySummary[] {
    if (limit === undefined) {
      return this.store.listSessionsByRecentActivity(20, offset);
    }
    return this.store.listSessionsByRecentActivity(limit, offset);
  }

  /**
   * Install scheduler.json's idle-frame policy at the session-context owner.
   * The frame is derived only while assembling a real turn; no scheduler tick
   * or inactive channel writes a session row.
   */
  configureActiveTemporalFrame(config: ActiveTemporalFrameConfig): void {
    if (!Number.isFinite(config.minIdleMs) || config.minIdleMs < 0) {
      throw new Error('Active temporal frame minIdleMs must be a finite non-negative number');
    }
    this.activeTemporalFrameConfig = {
      enabled: config.enabled,
      minIdleMs: Math.floor(config.minIdleMs),
    };
  }

  /**
   * Recently-active conversational channels for temporal wake-note fan-out
   * (bead psfn-framework-2x37.3). Returns every channel whose most recent
   * partner (role 'user') message falls within `lookbackMs`, ordered
   * most-recent-activity first (same order the store already sorts by).
   *
   * Bounded by the lookback break: `listSessionsByRecentActivity` is sorted by
   * last-activity descending, so this loop stops at the first channel whose
   * newest entry predates the lookback edge and never inspects the older tail
   * (bead 2x37.9 item 3). Each surviving candidate is confirmed by a
   * partner-activity scan for genuine partner (not just assistant/system)
   * activity — a channel where only the companion emitted something in-window is
   * not a fan-out target.
   *
   * Note (2x37.9 item 3, store-side materialization declined): the store still
   * builds every session summary before sorting, so passing MAX_SAFE_INTEGER
   * only affects the final slice, not the store's work. That is a store-level
   * concern (a lookback-aware `listSessionsByRecentActivity` API), deliberately
   * out of scope here and not a near-term performance problem; the manager loop
   * itself is already bounded by the break above, which is where the expensive
   * per-channel entry scans are gated.
   */
  listRecentlyActiveChannels(input: {
    lookbackMs: number;
    nowMs?: number;
  }): StartupSessionMetadata[] {
    const nowMs = input.nowMs ?? Date.now();
    const cutoffMs = nowMs - Math.max(0, input.lookbackMs);
    const active: StartupSessionMetadata[] = [];
    for (const summary of this.store.listSessionsByRecentActivity(Number.MAX_SAFE_INTEGER)) {
      // Store list is last-activity-desc: once a channel's newest entry is
      // older than the lookback edge, every remaining channel is too.
      if (summary.lastActivityAt < cutoffMs) break;
      if (!this.hasRecentPartnerActivity(summary.sessionId, cutoffMs)) continue;
      active.push({
        sessionId: summary.sessionId,
        ...this.describeSourceChannel(summary.channelId),
        timestamp: summary.lastActivityAt,
        lastRole: summary.lastRole,
      });
    }
    return active;
  }

  /**
   * Whether `sessionId` has genuine partner (role 'user') activity at or after
   * `cutoffMs`. Scans recent entries newest-first in geometrically growing
   * pages, terminating as soon as a partner turn in-window is found OR the page
   * reaches past the lookback edge — its oldest fetched entry predates `cutoffMs`,
   * so every remaining (older) entry is out-of-window and no in-window partner
   * turn can exist. This removes the fixed-cap miss where a partner turn sits
   * behind a long tail of in-window assistant/system entries (bead 2x37.9
   * item 3). Work is bounded by the channel's in-window entry count and the hard
   * ceiling, never by a magic shallow constant.
   */
  private hasRecentPartnerActivity(sessionId: string, cutoffMs: number): boolean {
    let pageSize = RECENT_ACTIVE_CHANNEL_PARTNER_SCAN_LIMIT;
    for (;;) {
      const entries = this.store.getRecent(sessionId, pageSize);
      if (entries.some(entry => entry.role === 'user' && entry.timestamp >= cutoffMs)) {
        return true;
      }
      // `getRecent` returns the newest `pageSize` entries in chronological order,
      // so entries[0] is the oldest of the fetched window. A short page means the
      // whole channel history is in hand (this also covers an empty page, which
      // short-circuits before the entries[0] read); a full page whose oldest
      // entry predates the cutoff already spans the in-window region. Either way,
      // and at the ceiling, no in-window partner turn exists.
      const oldestEntry = entries[0];
      if (
        entries.length < pageSize
        || oldestEntry === undefined
        || oldestEntry.timestamp < cutoffMs
        || pageSize >= RECENT_ACTIVE_CHANNEL_PARTNER_SCAN_CEILING
      ) {
        return false;
      }
      pageSize = Math.min(pageSize * 2, RECENT_ACTIVE_CHANNEL_PARTNER_SCAN_CEILING);
    }
  }

  /**
   * What has been written to the companion since `sinceMs`, in every session
   * whatever its channel. Each is read back as far as that time, so a line does
   * not get lost behind the ones that followed.
   */
  listUserEntriesSince(sinceMs: number): SessionEntry[] {
    const entries: SessionEntry[] = [];
    for (const summary of this.store.listSessionsByRecentActivity(Number.MAX_SAFE_INTEGER)) {
      if (summary.lastActivityAt < sinceMs) break;
      entries.push(...this.store.findLatestEntries(
        summary.sessionId,
        entry => entry.role === 'user',
        Number.MAX_SAFE_INTEGER,
        { stopBeforeTimestamp: sinceMs },
      ));
    }
    return entries;
  }

  getSessionActivity(sessionId: string): SessionActivitySummary | null {
    return this.store.getSessionActivity(sessionId);
  }

  /**
   * Stored privacy of the conversation behind the session `channelId` names,
   * which viewer gates ask about other conversations from inside a turn
   * (psfn-framework-bioqw). The mutable active context never answers for it.
   * It is the most private stamp over every session of that conversation: the
   * empty session an operator reset opens, or a journal chain that holds only
   * a runtime note, carries no stamp and would pass a private DM off as a room
   * (psfn-framework-w2ap8). The answer names the channel the conversation is
   * on, which is how a viewer knows its own.
   */
  getSessionStoredPrivacy(channelId: string): SessionStoredPrivacy | null {
    const sessionId = this.resolveStoredSessionId(channelId);
    const route = this.sessionRouteStore.getRouteForLogicalSession(sessionId);
    const logicalSessionIds = new Set([
      sessionId,
      ...(route ? [route.activeLogicalSessionId, ...route.retiredSessions.map(retired => retired.logicalSessionId)] : []),
    ]);
    const stored = [...logicalSessionIds]
      .flatMap(id => this.store.getJournalSessionGroup(id).sessionIds)
      .flatMap(id => this.store.getSessionStoredPrivacy(id) ?? []);
    const named = stored.at(0);
    return named ? {
      channelId: route?.sourceChannelId ?? named.channelId,
      storedChannelPrivacy: foldStoredChannelPrivacy(null, stored.map(session => session.storedChannelPrivacy)),
    } : null;
  }

  /**
   * What is known about the privacy of a session: what its entries say, else
   * its channel's classification. The derived default for a channel without a
   * label is a guess, and a stamp would turn it into a fact.
   */
  private resolveKnownPrivacy(sessionId: string): ChannelPrivacy | undefined {
    const stored = this.getSessionStoredPrivacy(sessionId);
    if (stored?.storedChannelPrivacy) return stored.storedChannelPrivacy;
    const classification = classifyChannelEnvelope(stored?.channelId ?? sessionId);
    if (classification.privacy === 'private') return 'private';
    const guessed = classification.needsReview
      || (classification.source === 'derived_default' && !classification.broadcast);
    return guessed ? undefined : classification.privacy;
  }

  /** Every journal session of the conversation `sessionId` belongs to (d5e0p.8). */
  getJournalSessionGroup(sessionId: string): JournalSessionGroup {
    return this.store.getJournalSessionGroup(sessionId);
  }

  recordSessionContinuityArtifact(input: SessionContinuityArtifactInput): SessionContinuityArtifact {
    return this.continuityArtifactStore.append(input);
  }

  listSessionContinuityArtifacts(
    sessionId: string,
    options?: SessionContinuityArtifactListOptions,
  ): SessionContinuityArtifact[] {
    return this.continuityArtifactStore.listRecent(sessionId, options);
  }

  private getFocusKnowledgeTexts(channelId: string): string[] {
    return this.focusSessionRuntime.getFocusKnowledgeTexts(channelId);
  }

  getProjectContextSummary(channelId: string, scope: string): FocusProjectContextSummary | null {
    return this.focusSessionRuntime.getProjectContextSummary(channelId, scope);
  }

  getActiveFocusMemoryScopeQuery(channelId: string): MemoryScopeQuery | null {
    this.assertMutableSessionReadAllowed('SessionManager.getActiveFocusMemoryScopeQuery');
    return this.focusSessionRuntime.getActiveFocusMemoryScopeQuery(channelId);
  }

  private getFocusCompactionRanges(channelId: string) {
    return this.focusSessionRuntime.getFocusCompactionRanges(channelId);
  }

  startFocusSession(channelId: string, scope: string): FocusSessionSnapshot {
    return this.focusSessionRuntime.startFocusSession(channelId, scope);
  }

  getActiveFocusSession(channelId: string): FocusSessionSnapshot | null {
    return this.focusSessionRuntime.getActiveFocusSession(channelId);
  }

  recordFocusEvidence(channelId: string, evidence: ReadonlyArray<unknown>): number {
    return this.focusSessionRuntime.recordFocusEvidence(channelId, evidence);
  }

  getFocusSessionContext(channelId: string): FocusSessionContextSnapshot | null {
    return this.focusSessionRuntime.getFocusSessionContext(channelId);
  }

  completeFocusSession(channelId: string, knowledge: string): FocusSessionCompletionResult {
    return this.focusSessionRuntime.completeFocusSession(channelId, knowledge);
  }

  recordUserMessage(
    channelId: string,
    content: string,
    authorId: string,
    authorName: string,
    isDirectMessage?: boolean,
    continuityUserId?: string,
    options: SessionMessageRecordOptions = {},
  ): number | null {
    const { resolvedChannelId, originChannelId, sourceChannelId } = this.resolveSessionWriteTarget(
      channelId,
      options.sourceChannelId,
    );
    const meta = options.channelMeta
      ?? (typeof isDirectMessage === 'boolean' ? { isDirectMessage } : undefined);
    const channelVisibility = classifyChannelEnvelope(sourceChannelId, meta).privacy;
    const timestamp = options.capturedAtMs ?? Date.now();
    const originMetadata = buildSessionMetadataWithConversationOrigin(
      options.metadata,
      resolveSessionConversationOrigin({
        logicalSessionId: resolvedChannelId,
        ...(meta?.isDirectMessage !== undefined ? { isDirectMessage: meta.isDirectMessage } : {}),
        channelVisibility,
      }),
    );
    const addressingMetadata = options.addressing
      ? buildSessionMetadataWithMessageAddressing(originMetadata, options.addressing)
      : originMetadata;
    const turnMetadata = options.turnId
      ? buildSessionMetadataWithTurn(addressingMetadata, {
        turnId: options.turnId,
        requestId: options.requestId ?? options.sourceMessageId ?? options.turnId,
        sourceMessageId: options.sourceMessageId,
        replyToMessageId: options.replyToMessageId,
        role: 'user',
        actorKind: options.actorKind ?? 'unknown',
      })
      : addressingMetadata;
    const previewMetadata = options.roleEnvelopePreview
      ? buildSessionMetadataWithRoleEnvelopePreview(turnMetadata, options.roleEnvelopePreview)
      : turnMetadata;
    // htm9.3: persist the message's intake-envelope snapshots (screened
    // upstream by the channel adapter, e.g. Discord document ingest) onto the
    // session entry, so context assembly and memory extraction can consult
    // the prompt_assembly / memory_write sink gates without re-screening.
    // Envelopes arriving with no screening service wired is an invariant
    // break (both derive from the same intake-policy.json) — fail closed.
    let metadata = previewMetadata;
    if (options.intakeEnvelopes && options.intakeEnvelopes.length > 0) {
      if (!this.intakeScreening) {
        throw new Error(
          'Session recording received intake envelope snapshots while intake screening is off; '
          + 'refusing to persist unattributable screening state (fail closed)',
        );
      }
      const screeningOutcome = resolveIntakeScreeningSessionOutcome(
        options.intakeEnvelopes,
        this.intakeScreening.mode,
      );
      metadata = buildSessionMetadataWithIntakeScreening(previewMetadata, {
        ...screeningOutcome,
        envelopes: options.intakeEnvelopes,
      });
    }
    const continuityKey = continuityUserId ?? authorId;

    // Authorship integrity guard (charter laws 17/19): internal-origin
    // messages must never persist as Participant speech. The read-time
    // normalizer already classifies these signatures as system; storing
    // them as user lets a future consumer or a missed normalization path
    // present them as the partner talking inside her head.
    const guardReason = detectInternalOriginForUserAttribution({
      channelId: resolvedChannelId,
      content,
      authorId,
      authorName,
      metadata,
      ...(options.requestId ? { requestId: options.requestId } : {}),
      ...(options.sourceMessageId ? { sourceMessageId: options.sourceMessageId } : {}),
    });
    const entryRole: SessionEntryRole = guardReason ? 'system' : 'user';
    if (guardReason) {
      log.warn('Authorship guard re-tagged internal-origin message submitted as user speech', {
        channelId: resolvedChannelId,
        reason: guardReason,
        authorId,
        authorName,
      });
      void this.eventBus?.emit('session.authorship_guard.retagged', {
        channelId: resolvedChannelId,
        reason: guardReason,
        authorId,
        authorName,
        timestamp,
      });
    }

    if (!shouldPersistSessionChannel(resolvedChannelId)) {
      if (continuityKey) {
        this.crossChannelContinuity.append({
          continuityUserId: continuityKey,
          sourcePersistence: 'non_persistent',
          entry: {
            channelId: resolvedChannelId,
            role: entryRole,
            content,
            authorId,
            authorName,
            timestamp,
            originChannelId: sourceChannelId,
            channelVisibility,
            ...(metadata ? { metadata } : {}),
          },
        });
      }
      return null;
    }

    const entryId = this.store.append({
      channelId: resolvedChannelId,
      role: entryRole,
      content,
      authorId,
      authorName,
      timestamp,
      channelVisibility,
      ...(originChannelId ? { originChannelId } : {}),
      ...(metadata ? { metadata } : {}),
    });

    if (continuityKey) {
      this.crossChannelContinuity.append({
        continuityUserId: continuityKey,
        sourceEntryId: entryId,
        entry: {
          channelId: resolvedChannelId,
          role: entryRole,
          content,
          authorId,
          authorName,
          timestamp,
          originChannelId: sourceChannelId,
          channelVisibility,
          ...(metadata ? { metadata } : {}),
        },
      });
    }

    if (!guardReason) {
      this.mirrorMessageToActiveSessions({
        continuityKey,
        sourceChannelId,
        sourceVisibility: channelVisibility,
        sourceRole: 'user',
        sourceAuthorName: authorName,
        content,
        trustLevel: options.trustLevel ?? 'regular',
        timestamp,
        mirrorEnabled: options.mirror !== false,
      });
    }
    return entryId;
  }

  recordAssistantMessage(
    channelId: string,
    content: string,
    forUserId?: string,
    isDirectMessage?: boolean,
    continuityUserId?: string,
    options: SessionMessageRecordOptions = {},
  ): number | null {
    const { resolvedChannelId, originChannelId, sourceChannelId } = this.resolveSessionWriteTarget(
      channelId,
      options.sourceChannelId,
    );
    const meta = options.channelMeta
      ?? (typeof isDirectMessage === 'boolean' ? { isDirectMessage } : undefined);
    const channelVisibility = classifyChannelEnvelope(sourceChannelId, meta).privacy;
    const timestamp = Date.now();
    const originMetadata = buildSessionMetadataWithConversationOrigin(
      options.metadata,
      resolveSessionConversationOrigin({
        logicalSessionId: resolvedChannelId,
        ...(meta?.isDirectMessage !== undefined ? { isDirectMessage: meta.isDirectMessage } : {}),
        channelVisibility,
      }),
    );
    const turnMetadata = options.turnId
      ? buildSessionMetadataWithTurn(originMetadata, {
        turnId: options.turnId,
        requestId: options.requestId ?? options.sourceMessageId ?? options.turnId,
        sourceMessageId: options.sourceMessageId,
        role: 'assistant',
        actorKind: 'machine_intelligence',
      })
      : originMetadata;
    const metadata = options.roleEnvelopePreview
      ? buildSessionMetadataWithRoleEnvelopePreview(turnMetadata, options.roleEnvelopePreview)
      : turnMetadata;
    const continuityKey = continuityUserId ?? forUserId;

    if (!shouldPersistSessionChannel(resolvedChannelId)) {
      if (continuityKey) {
        this.crossChannelContinuity.append({
          continuityUserId: continuityKey,
          sourcePersistence: 'non_persistent',
          entry: {
            channelId: resolvedChannelId,
            role: 'assistant',
            content,
            timestamp,
            originChannelId: sourceChannelId,
            channelVisibility,
            ...(metadata ? { metadata } : {}),
          },
        });
      }
      return null;
    }

    const entryId = this.store.append({
      channelId: resolvedChannelId,
      role: 'assistant',
      content,
      timestamp,
      channelVisibility,
      ...(originChannelId ? { originChannelId } : {}),
      ...(metadata ? { metadata } : {}),
    });

    if (continuityKey) {
      this.crossChannelContinuity.append({
        continuityUserId: continuityKey,
        sourceEntryId: entryId,
        entry: {
          channelId: resolvedChannelId,
          role: 'assistant',
          content,
          timestamp,
          originChannelId: sourceChannelId,
          channelVisibility,
          ...(metadata ? { metadata } : {}),
        },
      });
    }

    this.mirrorMessageToActiveSessions({
      continuityKey,
      sourceChannelId,
      sourceVisibility: channelVisibility,
      sourceRole: 'assistant',
      content,
      trustLevel: options.trustLevel ?? 'regular',
      timestamp,
      mirrorEnabled: options.mirror !== false,
    });
    return entryId;
  }

  recordSystemMessage(
    channelId: string,
    content: string,
    authorId: string,
    authorName: string,
    isDirectMessage?: boolean,
    continuityUserId?: string,
    options: SessionMessageRecordOptions = {},
  ): number | null {
    const { resolvedChannelId, originChannelId, sourceChannelId } = this.resolveSessionWriteTarget(
      channelId,
      options.sourceChannelId,
    );
    if (!shouldPersistSessionChannel(resolvedChannelId)) return null;
    const meta = options.channelMeta
      ?? (typeof isDirectMessage === 'boolean' ? { isDirectMessage } : undefined);
    const channelVisibility = classifyChannelEnvelope(sourceChannelId, meta).privacy;
    const timestamp = Date.now();
    const turnMetadata = options.turnId
      ? buildSessionMetadataWithTurn(options.metadata, {
        turnId: options.turnId,
        requestId: options.requestId ?? options.sourceMessageId ?? options.turnId,
        sourceMessageId: options.sourceMessageId,
        role: 'system',
        actorKind: 'system',
      })
      : options.metadata;
    const previewMetadata = options.roleEnvelopePreview
      ? buildSessionMetadataWithRoleEnvelopePreview(turnMetadata, options.roleEnvelopePreview)
      : turnMetadata;
    let metadata = previewMetadata;
    if (options.intakeEnvelopes && options.intakeEnvelopes.length > 0) {
      if (!this.intakeScreening) {
        throw new Error(
          'System session recording received intake envelope snapshots while intake screening is off; '
          + 'refusing to persist unattributable screening state (fail closed)',
        );
      }
      const screeningOutcome = resolveIntakeScreeningSessionOutcome(
        options.intakeEnvelopes,
        this.intakeScreening.mode,
      );
      metadata = buildSessionMetadataWithIntakeScreening(previewMetadata, {
        ...screeningOutcome,
        envelopes: options.intakeEnvelopes,
      });
    }
    const entryId = this.store.append({
      channelId: resolvedChannelId,
      role: 'system',
      content,
      authorId,
      authorName,
      timestamp,
      channelVisibility,
      ...(originChannelId ? { originChannelId } : {}),
      ...(metadata ? { metadata } : {}),
    });

    const continuityKey = continuityUserId ?? authorId;
    if (continuityKey) {
      this.crossChannelContinuity.append({
        continuityUserId: continuityKey,
        sourceEntryId: entryId,
        entry: {
          channelId: resolvedChannelId,
          role: 'system',
          content,
          authorId,
          authorName,
          timestamp,
          originChannelId: sourceChannelId,
          channelVisibility,
          ...(metadata ? { metadata } : {}),
        },
      });
    }

    return entryId;
  }

  scheduleAutoCompactionBetweenTurns(params: AutoCompactionBetweenTurnsParams): Promise<void> {
    return this.autoCompactionLane.scheduleBetweenTurns(params);
  }

  captureAutoCompactionRecentEntries(
    params: AutoCompactionRecentEntriesCaptureParams,
  ): SessionEntry[] {
    return this.autoCompactionLane.captureRecentEntries(params);
  }

  recordToolObservation(
    channelId: string,
    observation: ToolObservationInput,
    isDirectMessage?: boolean,
    options: SessionMessageRecordOptions = {},
  ): RecordToolObservationResult {
    const { resolvedChannelId, originChannelId, sourceChannelId } = this.resolveSessionWriteTarget(
      channelId,
      options.sourceChannelId,
    );
    if (!shouldPersistSessionChannel(resolvedChannelId)) return { entryId: null, intakeSnapshot: null };
    const meta = options.channelMeta
      ?? (typeof isDirectMessage === 'boolean' ? { isDirectMessage } : undefined);
    const channelVisibility = classifyChannelEnvelope(sourceChannelId, meta).privacy;
    const timestamp = Date.now();
    const turnMetadata = options.turnId
      ? buildSessionMetadataWithTurn(options.metadata, {
        turnId: options.turnId,
        requestId: options.requestId ?? options.sourceMessageId ?? options.turnId,
        sourceMessageId: options.sourceMessageId,
        role: 'tool',
        actorKind: 'system',
      })
      : options.metadata;
    const envelopeMetadata = options.roleEnvelopePreview
      ? buildSessionMetadataWithRoleEnvelopePreview(turnMetadata, options.roleEnvelopePreview)
      : turnMetadata;

    // htm9.2: screen the RAW tool output before it becomes persisted session
    // content. What lands in the entry is the screening's effectiveText —
    // shadow mode records the original (observe-only) while stamping the
    // envelope snapshot; enforce-mode quarantine records only the fixed
    // withheld-content placeholder, so raw hostile tool output never reaches
    // context assembly, memory extraction, or the emotion-appraisal feed.
    let observationForRecord = observation;
    let metadataBase = envelopeMetadata;
    let intakeSnapshot: IntakeEnvelopeSnapshot | null = null;
    if (this.intakeScreening) {
      const precomputed = options.precomputedToolIntakeScreening;
      if (precomputed) {
        // hrmrq.54: the scheduler seam already screened this result (the
        // observation content IS the effective text). Reuse its envelope and
        // marking instead of re-running the side-effecting screenSync, which
        // would journal a second envelope and double the quarantine hold.
        intakeSnapshot = precomputed.snapshot;
        metadataBase = buildSessionMetadataWithIntakeScreening(envelopeMetadata, {
          mode: precomputed.mode,
          withheld: precomputed.withheld,
          envelopes: [precomputed.snapshot],
          ...(precomputed.markingPlan ? { marking: precomputed.markingPlan } : {}),
        });
      } else {
        const toolCallSuffix = observation.toolCallId?.trim() ? `:${observation.toolCallId.trim()}` : '';
        const screened = this.intakeScreening.screenSync(observation.content, {
          sourceClass: 'tool_output',
          origin: {
            ref: `tool:${observation.toolName.trim()}${toolCallSuffix}`.slice(0, 2048),
            detail: `channel:${resolvedChannelId}`.slice(0, 512),
          },
          scope: 'context',
        });
        observationForRecord = { ...observation, content: screened.effectiveText };
        intakeSnapshot = screened.snapshot;
        metadataBase = buildSessionMetadataWithIntakeScreening(envelopeMetadata, {
          mode: screened.mode,
          withheld: screened.withheld,
          envelopes: [screened.snapshot],
          // htm9.13: the marking plan rides the metadata so prompt assembly can
          // apply it at read time (enforce) or audit it (shadow).
          ...(screened.markingPlan ? { marking: screened.markingPlan } : {}),
        });
      }
    }

    const normalizedObservation = normalizeToolObservation(observationForRecord);
    const metadata = buildToolObservationMetadata(
      metadataBase,
      normalizedObservation.metadata,
    );

    const entryId = this.store.append({
      channelId: resolvedChannelId,
      role: 'tool',
      content: normalizedObservation.content,
      authorId: `tool:${normalizedObservation.metadata.toolName}`,
      authorName: normalizedObservation.metadata.toolName,
      timestamp,
      channelVisibility,
      ...(originChannelId ? { originChannelId } : {}),
      metadata,
    });
    return { entryId, intakeSnapshot };
  }

  async recordTurn(record: TurnRecord): Promise<void> {
    await this.store.appendTurnRecord(record);
  }

  deferBackgroundWorkHandoffRecovery(record: TurnRecord): void {
    this.backgroundWorkHandoffRecovery.defer(record);
  }

  deferWorkerValidatedBackgroundWorkHandoffRecovery(record: TurnRecord): void {
    this.backgroundWorkHandoffRecovery.deferWorkerValidatedProjection(record);
  }

  /**
   * Drain at most `limit` live enqueue failures. Each candidate is re-read
   * from the canonical TurnRecord store while the same cross-process fence
   * used by redaction and duplicate-source mutations is held. Invalid sources
   * are retired without enqueue; failed enqueue attempts remain indexed.
   */
  async recoverPendingBackgroundWorkHandoffs(
    limit: number,
    operation: (record: TurnRecord) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<number> {
    return this.backgroundWorkHandoffRecovery.recover(limit, operation, signal);
  }

  hasRecordedTurn(channelId: string, turnId: string): boolean {
    const resolvedChannelId = this.resolveStoredSessionId(channelId);
    // Recovery markers must not age out behind an arbitrary recent-turn cap:
    // an old lost acknowledgement can replay after any number of newer turns.
    return this.store.findTurnRecord(resolvedChannelId, turnId)?.status === 'completed';
  }

  findRecordedTurn(channelId: string, turnId: string): TurnRecord | null {
    const resolvedChannelId = this.resolveStoredSessionId(channelId);
    return this.store.findTurnRecord(resolvedChannelId, turnId);
  }

  /**
   * Durable turns that originated in exactly `sourceChannelId`, read over the
   * same owned session-history window the companion's own context uses. The
   * read is channel-exact (never widened through an active-context or routed
   * logical session), so a caller authorized for one source channel never
   * reads another channel's transcript; tombstoned turns are excluded.
   */
  getSourceTurnRecordsInHistoryWindow(sourceChannelId: string): TurnRecord[] {
    return this.store.getRecentSourceTurnRecords(
      sourceChannelId,
      resolveSessionHistoryBudget(this.config).estimatedCount,
    );
  }

  findSourceRecordedTurn(
    sourceChannelId: string,
    logicalSessionId: string,
    turnId: string,
  ): TurnRecord | null {
    return this.store.findSourceTurnRecord(sourceChannelId, logicalSessionId, turnId);
  }

  async findUniqueSourceRecordedTurn(
    sourceChannelId: string,
    turnId: string,
  ): Promise<TurnRecord | null> {
    return await this.store.findUniqueSourceTurnRecord(sourceChannelId, turnId);
  }

  async findEligibleSourceRecordedTurn(
    sourceChannelId: string,
    logicalSessionId: string,
    turnId: string,
  ): Promise<TurnRecord | null> {
    return await this.store.findEligibleSourceTurnRecord(
      sourceChannelId,
      logicalSessionId,
      turnId,
    );
  }

  async lookupSourceRecordedTurnEligibility(
    sourceChannelId: string,
    logicalSessionId: string,
    turnId: string,
    purpose?: 'scratch_reflection_intention',
  ) {
    return await this.store.lookupSourceTurnRecordEligibility(
      sourceChannelId,
      logicalSessionId,
      turnId,
      undefined,
      purpose,
    );
  }

  async isSourceRecordedTurnEligible(
    sourceChannelId: string,
    logicalSessionId: string,
    turnId: string,
  ): Promise<boolean> {
    return await this.store.isSourceTurnRecordEligible(
      sourceChannelId,
      logicalSessionId,
      turnId,
    );
  }

  async withSourceRecordedTurnEligibilityFence<T>(
    sourceChannelId: string,
    logicalSessionId: string,
    turnId: string,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.store.withSourceTurnRecordEligibilityFence(
      sourceChannelId,
      logicalSessionId,
      turnId,
      operation,
      signal,
    );
  }

  async withStableRecordedTurnEligibilitySnapshot<T>(
    logicalSessionId: string,
    requiredTurnIds: readonly string[],
    readSnapshot: () => SessionEntry[],
    operation: (entries: readonly SessionEntry[]) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return await this.store.withStableTurnRecordEligibilitySnapshot(
      logicalSessionId,
      requiredTurnIds,
      readSnapshot,
      operation,
      signal,
    );
  }

  /**
   * One startup recovery view of record-first background handoffs. Exact source
   * eligibility is checked here so tombstoned or physically duplicated turns
   * never reach the queue replay path.
   */
  streamRecoverableBackgroundWorkTurnRecords(
    signal?: AbortSignal,
    onEvidenceOwnerSkipped?: (skip: TurnRecordRecoveryEvidenceSkip) => void,
  ): AsyncIterable<TurnRecord> {
    const sourceChannelIds = new Set<string>();
    for (const channel of this.store.listChannels()) {
      sourceChannelIds.add(channel.channelId);
      sourceChannelIds.add(channel.sessionId);
    }
    return this.store.streamRecoverableBackgroundWorkTurnRecords(
      [...sourceChannelIds],
      { onEvidenceOwnerSkipped, signal },
    );
  }

  async quarantineCorruptBackgroundWorkHandoffRecoveryOwner(
    skip: CorruptTurnRecordRecoveryEvidenceSkip,
  ): Promise<void> {
    await this.store.quarantineCorruptBackgroundWorkHandoffRecoveryOwner(skip);
  }

  getRoleEnvelopeRefsForEntries(channelId: string, sessionEntryIds: readonly number[]): string[] {
    this.assertMutableSessionReadAllowed('SessionManager.getRoleEnvelopeRefsForEntries');
    return this.getRoleEnvelopeRefsForEntriesForResolvedChannel(
      this.resolveStoredSessionId(channelId),
      sessionEntryIds,
    );
  }

  private getRoleEnvelopeRefsForEntriesForResolvedChannel(
    resolvedChannelId: string,
    sessionEntryIds: readonly number[],
  ): string[] {
    const refs: string[] = [];
    const requestedEntryIds: number[] = [];
    const seenEntryIds = new Set<number>();
    const seenRefs = new Set<string>();
    let rangeStartId = Number.POSITIVE_INFINITY;
    let rangeEndId = 0;

    for (const rawEntryId of sessionEntryIds) {
      if (!Number.isFinite(rawEntryId)) continue;
      const entryId = Math.floor(rawEntryId);
      if (entryId <= 0 || seenEntryIds.has(entryId)) continue;
      seenEntryIds.add(entryId);
      requestedEntryIds.push(entryId);
      rangeStartId = Math.min(rangeStartId, entryId);
      rangeEndId = Math.max(rangeEndId, entryId);
    }

    if (requestedEntryIds.length === 0) return refs;

    const entries = this.store.getEntriesInRange(resolvedChannelId, rangeStartId, rangeEndId);
    const entriesById = new Map<number, (typeof entries)[number]>();
    for (const entry of entries) {
      if (!seenEntryIds.has(entry.id) || entriesById.has(entry.id)) continue;
      entriesById.set(entry.id, entry);
    }

    for (const entryId of requestedEntryIds) {
      const entry = entriesById.get(entryId);
      if (!entry) continue;

      const preview = resolveSessionEntryRoleEnvelopePreview(entry);
      if (!preview) continue;

      const ref = resolveRoleEnvelopeRef(preview);
      if (seenRefs.has(ref)) continue;
      seenRefs.add(ref);
      refs.push(ref);
    }

    return refs;
  }

  private mirrorMessageToActiveSessions(params: {
    continuityKey?: string;
    sourceChannelId: string;
    sourceVisibility: ChannelPrivacy;
    sourceRole: 'user' | 'assistant';
    sourceAuthorName?: string;
    content: string;
    trustLevel: import('../../system/trust/types.js').TrustLevel;
    timestamp: number;
    mirrorEnabled: boolean;
  }): void {
    mirrorMessageToActiveSessions({
      config: this.config,
      store: this.store,
      crossChannelContinuity: this.crossChannelContinuity,
      characterName: this.resolveContextCharacterName(),
      ...params,
    });
  }

  /**
   * Force the session store to drop and reload the channel's in-memory view
   * from disk. Heal hook for a captured session window that is missing entries
   * the write path already assigned ids past (psfn-framework-hgw3.1).
   */
  async reconcileSessionChannelFromDisk(
    channelId: string,
  ): Promise<{ maxEntryId: number; lastMessageEntryId: number | null } | null> {
    this.assertMutableSessionReadAllowed('SessionManager.reconcileSessionChannelFromDisk');
    return await this.store.reloadChannelFromDisk(this.resolveStoredSessionId(channelId));
  }

  /**
   * Capture the turn's session-context snapshot through the single derivation
   * path (context-builder captureTurnSessionContext). The turn pipeline calls
   * this once pre-turn (feeding the retrieval query and the persisted
   * PromptPlan); buildContext captures inline for direct callers. There is no
   * parallel live re-derivation (E2.2).
   */
  async captureTurnSessionContext(
    input: TurnSessionContextCaptureParams,
  ): Promise<TurnSessionContextSnapshot> {
    this.assertMutableSessionReadAllowed('SessionManager.captureTurnSessionContext');
    const resolvedChannelId = this.resolveSessionChannelId(input.channelId);
    const { channelId: _channelId, ...capturedInput } = input;
    return await this.captureTurnSessionContextForResolvedChannel(
      resolvedChannelId,
      this.resolveSourceChannelId(resolvedChannelId),
      capturedInput,
    );
  }

  private async captureTurnSessionContextForResolvedChannel(
    resolvedChannelId: string,
    sourceChannelId: string,
    input: Omit<TurnSessionContextCaptureParams, 'channelId'>,
  ): Promise<TurnSessionContextSnapshot> {
    const baseCompactionPrompt = this.promptRegistry?.getPrompt(COMPACTION_SUMMARY_PROMPT_KEY)
      ?? getDefaultPromptText(COMPACTION_SUMMARY_PROMPT_KEY);
    // Shared hot tail (psfn-framework-hgw3.5): when the tail cache is enabled
    // and serves a validated window covering the just-recorded entry, the
    // capture's recent-window reads gap-fill from it — journal rows win on
    // any id overlap (the tail bypasses the journal HMAC chain); tail rows
    // are accepted only for ids newer than the journal window. Null keeps the
    // journal-only path byte-identical — including the tail-behind fallback
    // required by the hgw3.1 heal guard.
    const tailWindow = await this.store.fetchSessionTailWindow(resolvedChannelId, {
      ...(input.excludeSessionEntryId !== undefined
        ? { expectedMinEntryId: input.excludeSessionEntryId }
        : {}),
    });
    const tailReadStore = tailWindow
      ? createSessionTailReadStore(this.store, resolvedChannelId, tailWindow)
      : null;
    return captureTurnSessionContext({
      channelId: resolvedChannelId,
      sourceChannelId,
      userId: input.userId,
      channelMeta: input.channelMeta,
      continuityFallbackUserIds: input.continuityFallbackUserIds ?? [],
      turnBudgetCharacteristics: input.turnBudgetCharacteristics,
      config: this.config,
      store: tailReadStore
        ? createCompactionBoundaryStore(createIcpDeliveryProjectionStore(tailReadStore))
        : this.compactionBoundaryStore,
      crossChannelContinuity: this.crossChannelContinuity,
      focusCompactionRanges: this.getFocusCompactionRanges(resolvedChannelId),
      focusKnowledgeTexts: this.getFocusKnowledgeTexts(resolvedChannelId),
      wakeReturnArtifacts: this.listSessionContinuityArtifacts(resolvedChannelId, {
        kind: 'wake_return',
        limit: 2,
      }),
      compactionPromptText: this.resolveCompactionPromptText(baseCompactionPrompt),
      characterName: this.resolveContextCharacterName(),
      llmProvider: input.llmProvider,
      promptRegistry: this.promptRegistry,
      roomContentWindow: this.resolveRoomContentWindow(resolvedChannelId),
      ...(this.activeTemporalFrameConfig
        ? { activeTemporalFrame: this.activeTemporalFrameConfig }
        : {}),
      ...(input.excludeSessionEntryId !== undefined
        ? { excludeSessionEntryId: input.excludeSessionEntryId }
        : {}),
      ...(input.channelBond
        ? {
          channelBond: {
            input: input.channelBond,
            ...(input.ownConversation ? { ownConversation: input.ownConversation } : {}),
            reads: this.bondedChannelReads,
          },
        }
        : {}),
    });
  }

  async buildContext(
    channelId: string,
    systemPrompt: string,
    memoriesBlock: string,
    llmProvider?: LLMProviderPort,
    userId?: string,
    channelMeta?: ChannelMeta,
    continuityFallbackUserIds: string[] = [],
    turnSessionContext?: TurnSessionContextSnapshot,
    memoryManifestSeed?: ContextManifestMemorySeed,
    turnBudgetCharacteristics?: ContextBudgetTurnCharacteristics,
    conversationScope?: ConversationScope,
    excludeSessionEntryId?: number,
  ): Promise<LLMContext> {
    this.assertMutableSessionReadAllowed('SessionManager.buildContext');
    const resolvedChannelId = this.resolveSessionChannelId(channelId);
    return await this.buildContextForResolvedChannel(
      resolvedChannelId,
      this.resolveSourceChannelId(resolvedChannelId),
      systemPrompt,
      memoriesBlock,
      llmProvider,
      userId,
      channelMeta,
      continuityFallbackUserIds,
      turnSessionContext,
      memoryManifestSeed,
      turnBudgetCharacteristics,
      conversationScope,
      excludeSessionEntryId,
    );
  }

  private async buildContextForResolvedChannel(
    resolvedChannelId: string,
    sourceChannelId: string,
    systemPrompt: string,
    memoriesBlock: string,
    llmProvider?: LLMProviderPort,
    userId?: string,
    channelMeta?: ChannelMeta,
    continuityFallbackUserIds: string[] = [],
    turnSessionContext?: TurnSessionContextSnapshot,
    memoryManifestSeed?: ContextManifestMemorySeed,
    turnBudgetCharacteristics?: ContextBudgetTurnCharacteristics,
    conversationScope?: ConversationScope,
    excludeSessionEntryId?: number,
  ): Promise<LLMContext> {
    if (conversationScope && conversationScope.channelId !== resolvedChannelId) {
      throw new Error(
        `ConversationScope channel mismatch: scope is bound to "${conversationScope.channelId}" `
        + `but buildContext resolved "${resolvedChannelId}". The scope must be resolved for the `
        + 'same session channel as the context it feeds.',
      );
    }
    // The turn pipeline resolves the scope exactly once per turn and passes it
    // in; direct callers (tests, non-turn surfaces) resolve at this entry.
    const scope = conversationScope
      ?? this.resolveConversationScopeForResolvedChannel(resolvedChannelId, {
        ...(channelMeta ? { channelMeta } : {}),
        ...(userId ? { userId } : {}),
      });
    // Single derivation path: the turn pipeline passes the snapshot it captured
    // pre-turn (the one persisted in the PromptPlan turn snapshot); direct
    // callers capture inline through the same function.
    const sessionContext = turnSessionContext
      ?? await this.captureTurnSessionContextForResolvedChannel(
        resolvedChannelId,
        sourceChannelId,
        {
        userId,
        channelMeta,
        continuityFallbackUserIds,
        turnBudgetCharacteristics,
        llmProvider,
        ...(excludeSessionEntryId !== undefined ? { excludeSessionEntryId } : {}),
        },
      );
    const coreMemoryBlock = this.coreMemoryProvider
      ? this.coreMemoryProvider.formatForContext(
        this.buildCoreMemoryFormatContext(scope),
      )
      : '';
    const baseCompactionPrompt = this.promptRegistry?.getPrompt(COMPACTION_SUMMARY_PROMPT_KEY)
      ?? getDefaultPromptText(COMPACTION_SUMMARY_PROMPT_KEY);
    const compactionPromptText = sessionContext.compactionPromptText
      ?? this.resolveCompactionPromptText(baseCompactionPrompt);
    return buildSessionContext({
      channelId: resolvedChannelId,
      sourceChannelId,
      systemPrompt,
      coreMemoryBlock,
      memoriesBlock,
      compactionPromptText,
      llmProvider,
      userId,
      channelMeta,
      continuityFallbackUserIds,
      store: this.compactionBoundaryStore,
      config: this.config,
      eventBus: this.eventBus,
      promptRegistry: this.promptRegistry,
      preCompactionExtractionHandler: this.preCompactionExtractionHandler,
      onCompactionComplete: ({ channelId: compactedChannelId, originalContext, compressedContext, capturedAt }) => {
        this.compressionGuidelineRuntime.recordCompactionTrajectory({
          channelId: compactedChannelId,
          originalContext,
          compressedContext,
          capturedAt,
        });
      },
      characterName: this.resolveContextCharacterName(),
      turnSessionContext: sessionContext,
      ...(excludeSessionEntryId !== undefined ? { excludeSessionEntryId } : {}),
      memoryManifestSeed,
      turnBudgetCharacteristics,
      compactionMode: 'deferred',
      pendingCompaction: this.pendingAutoCompactions.has(resolvedChannelId),
      intakeSinkGate: this.intakeSinkGate,
    });
  }

  /** A note belongs in the session it was addressed to; only `record*` follows ingress. */
  private resolveNoteTarget(
    channelId: string,
    sourceChannelId: string | undefined,
  ): ReturnType<SessionManager['resolveSessionWriteTarget']> {
    return sourceChannelId === undefined
      ? this.resolveSessionWriteTarget(this.resolveStoredSessionId(channelId), channelId)
      : this.resolveSessionWriteTarget(channelId, sourceChannelId);
  }

  /** Append a system note to a session's internal lane. Hidden from ordinary context builds. */
  appendSystemNote(
    channelId: string,
    note: string,
    source = 'appendSystemNote',
    sourceChannelId?: string,
  ): void {
    const { resolvedChannelId, originChannelId } = this.resolveNoteTarget(channelId, sourceChannelId);
    if (!shouldPersistSessionChannel(resolvedChannelId)) return;
    this.appendInternalSystemNote(resolvedChannelId, note, source, originChannelId);
  }

  /**
   * Seed a newly generated explicit session without consulting mutable active
   * context. This narrow creation primitive is safe inside a captured turn:
   * the caller already owns the fresh opaque session ID, and the current
   * admitted owner remains authoritative for every ordinary read/write.
   */
  initializeExplicitSession(sessionId: string, note: string): void {
    const normalizedSessionId = sessionId.trim();
    if (!normalizedSessionId || !shouldPersistSessionChannel(normalizedSessionId)) {
      throw new Error(`Cannot initialize non-persistable session "${sessionId}"`);
    }
    this.appendInternalSystemNote(
      normalizedSessionId,
      note,
      'initializeExplicitSession',
    );
  }

  private appendInternalSystemNote(
    resolvedChannelId: string,
    note: string,
    source: string,
    originChannelId?: string,
  ): void {
    this.store.append({
      channelId: resolvedChannelId,
      role: 'system',
      content: note,
      authorId: 'system',
      authorName: 'System',
      timestamp: Date.now(),
      ...(originChannelId ? { originChannelId } : {}),
      metadata: JSON.stringify({
        sessionLane: {
          schemaVersion: 1,
          kind: 'internal',
          source,
        },
      }),
    });
  }

  /**
   * Append a context-visible system note (charter 6.17): an explicit
   * runtime-to-companion message that participates in ordinary context builds
   * as attributed system speech. Unlike appendSystemNote's internal journal
   * lane (sessionLane.kind 'internal'), these entries are rendered into the
   * assembled prompt via entriesToMessages with the `[SYSTEM: ...]` label, so
   * the companion actually sees them. They keep role 'system' / authorId
   * 'system', so the attribution guard can never present them as partner
   * speech, and partner-activity/idle accounting (user/assistant roles only)
   * is unaffected.
   */
  appendContextSystemNote(
    channelId: string,
    note: string,
    source = 'appendContextSystemNote',
    sourceChannelId?: string,
  ): void {
    const { resolvedChannelId, originChannelId } = this.resolveNoteTarget(channelId, sourceChannelId);
    if (!shouldPersistSessionChannel(resolvedChannelId)) return;
    const channelVisibility = this.resolveKnownPrivacy(resolvedChannelId);
    this.store.append({
      channelId: resolvedChannelId,
      role: 'system',
      content: note,
      authorId: 'system',
      authorName: 'System',
      timestamp: Date.now(),
      ...(channelVisibility ? { channelVisibility } : {}),
      ...(originChannelId ? { originChannelId } : {}),
      metadata: JSON.stringify({
        sessionLane: {
          schemaVersion: 1,
          kind: 'system_note',
          source,
        },
      }),
    });
  }

  getRecentSessionEntries(channelId: string, limit: number): SessionEntry[] {
    return this.store.getRecent(this.resolveStoredSessionId(channelId), limit);
  }

  /** The latest assistant entry recorded for the turn triggered by `sourceMessageId`. */
  findAssistantEntryForSourceMessage(
    channelId: string,
    sourceMessageId: string,
    sinceMs?: number,
  ): SessionEntry | null {
    return this.store.findLatestEntries(
      this.resolveStoredSessionId(channelId),
      (entry) => entry.role === 'assistant'
        && resolveSessionEntryTurnContext(entry).sourceMessageId === sourceMessageId,
      1,
      noOlderThanMessage(sinceMs),
    )[0] ?? null;
  }

  findRecordedIcpInitiation(
    channelId: string,
    sourceMessageId: string,
    sinceMs?: number,
  ): { content: string; correlation: IcpConversationCorrelation; recoveryResponse: AgentResponse } | null {
    const entries = this.store.findLatestEntries(
      this.resolveStoredSessionId(channelId),
      (entry) => entry.role === 'assistant'
        && resolveSessionEntryTurnContext(entry).sourceMessageId === sourceMessageId,
      1,
      noOlderThanMessage(sinceMs),
    );
    for (const entry of entries) {
      if (entry.role !== 'assistant') continue;
      const turn = resolveSessionEntryTurnContext(entry);
      if (turn.sourceMessageId !== sourceMessageId) continue;
      const correlation = parseSessionIcpCorrelation(entry.metadata);
      if (!correlation) {
        throw new Error('Recorded ICP initiation assistant entry is missing correlation metadata');
      }
      const recoveryResponse = parseSessionIcpRecoveryResponse(entry.metadata);
      if (!recoveryResponse) {
        throw new Error('Recorded ICP initiation assistant entry is missing recovery response metadata');
      }
      return { content: entry.content, correlation, recoveryResponse };
    }
    return null;
  }

  findIcpDeliveryObservation(
    channelId: string,
    sourceMessageId: string,
    sinceMs?: number,
  ): IcpDeliveryObservation | null {
    const resolvedChannelId = this.resolveStoredSessionId(channelId);
    const entries = this.store.findLatestEntries(
      resolvedChannelId,
      entry => entry.role === 'system'
        && isIcpDeliveryObservationCandidate(entry.content, sourceMessageId),
      1,
      noOlderThanMessage(sinceMs),
    );
    for (const entry of entries) {
      const observation = parseIcpDeliveryObservation(entry.content, {
        channelId: resolvedChannelId,
        sourceMessageId,
      });
      if (observation.recoveryResponse) return observation;
      // Without a response of its own it is about the one in the line of the reply.
      const reply = this.findRecordedIcpInitiation(channelId, sourceMessageId, sinceMs);
      if (!reply) throw new Error(`Recorded ${observation.status} ICP observation is missing recovery response`);
      return withIcpRecoveryResponse(observation, reply.recoveryResponse);
    }
    return null;
  }

  findRecordedCompanionSourceMessage(
    channelId: string,
    sourceMessageId: string,
  ): RecordedCompanionSourceMessage | null {
    const entry = this.findRecordedSourceMessageEntry(channelId, sourceMessageId);
    if (!entry) return null;
    const resolvedChannelId = this.resolveStoredSessionId(channelId);
    if (typeof entry.authorId !== 'string' || !entry.authorId.trim()
      || typeof entry.authorName !== 'string' || !entry.authorName.trim()
      || !Number.isFinite(entry.timestamp) || entry.timestamp <= 0) {
      throw new Error('Recorded companion source envelope is malformed');
    }
    const correlation = parseSessionIcpCorrelation(entry.metadata);
    if (correlation && (correlation.channelId !== resolvedChannelId
      || deriveIcpTransportMessageId(correlation) !== sourceMessageId)) {
      throw new Error('Recorded companion source envelope has mismatched ICP lineage');
    }
    return {
      channelId: resolvedChannelId,
      sourceMessageId,
      content: entry.content,
      authorId: entry.authorId.trim(),
      authorName: entry.authorName.trim(),
      timestampMs: entry.timestamp,
      ...(correlation ? { correlation } : {}),
    };
  }

  /** Exact persisted user/system source row for replay-safe ingress consumers. */
  findRecordedSourceMessageEntry(
    channelId: string,
    sourceMessageId: string,
    sinceMs?: number,
  ): SessionEntry | null {
    const entries = this.store.findLatestEntries(
      this.resolveStoredSessionId(channelId),
      (entry) => {
        if (entry.role !== 'user' && entry.role !== 'system') return false;
        if (!entry.metadata?.includes(sourceMessageId)) return false;
        return resolveSessionEntryTurnContext(entry).sourceMessageId === sourceMessageId;
      },
      1,
      noOlderThanMessage(sinceMs),
    );
    return entries.at(0) ?? null;
  }

  hasRecordedSourceMessage(channelId: string, sourceMessageId: string): boolean {
    return this.findRecordedCompanionSourceMessage(channelId, sourceMessageId) !== null;
  }

  recordIcpDeliveryObservation(observation: IcpDeliveryObservation): void {
    this.appendSystemNote(
      observation.channelId,
      serializeIcpDeliveryObservation(observation),
      'icp_delivery',
    );
  }

  setPreCompactionExtractionHandler(handler: PreCompactionExtractionHandler | null): void {
    this.preCompactionExtractionHandler = handler;
  }

  setCoreMemoryProvider(provider: SessionCoreMemoryProvider | null): void {
    this.coreMemoryProvider = provider;
  }

  /**
   * Wire the presence-windowed room content gate (bead s10rm).
   * Composition sets this only in multi-companion mode; unset, every channel
   * serves full history exactly as before.
   */
  setRoomContentWindowPort(port: RoomContentWindowPort | null): void {
    this.roomContentWindowPort = port;
  }

  /** Servable content window for a resolved channel (unwindowed without a port). */
  resolveRoomContentWindow(resolvedChannelId: string): RoomContentWindow {
    return this.roomContentWindowPort?.resolveWindow(resolvedChannelId)
      ?? { kind: 'unwindowed' };
  }

  /**
   * Resolve the ConversationScope for a conversation from ingress metadata.
   *
   * This is the single scope construction path: the turn pipeline calls it
   * exactly once per turn (turn-execution prepareTurnIdentityState) and
   * threads the resulting value object to every scope consumer. Non-turn
   * callers (between-turns compaction, direct buildContext callers) resolve
   * at their own entry with the same rule.
   *
   * Group/direct determination matches the runtime's existing detector
   * (resolveConversationChatType / message.isDirectMessage): only an explicit
   * `isDirectMessage === true` is a DM.
   */
  resolveConversationScope(input: {
    channelId: string;
    channelMeta?: ChannelMeta;
    userId?: string;
    contact?: ConversationScopeContact;
    /** Precomputed speaker window (single scan per turn); absent rescans. */
    recentSpeakers?: readonly ConversationScopeSpeaker[];
    /**
     * Recent speakers resolvable to contacts (E3.3 envelope derivation input,
     * supplied by turn ingress). Absent fails closed to 0 resolved.
     */
    resolvedSpeakerContactCount?: number;
  }): ConversationScope {
    this.assertMutableSessionReadAllowed('SessionManager.resolveConversationScope');
    return this.resolveConversationScopeForResolvedChannel(
      this.resolveSessionChannelId(input.channelId),
      input,
    );
  }

  private resolveConversationScopeForResolvedChannel(
    resolvedChannelId: string,
    input: {
      channelMeta?: ChannelMeta;
      userId?: string;
      contact?: ConversationScopeContact;
      recentSpeakers?: readonly ConversationScopeSpeaker[];
      resolvedSpeakerContactCount?: number;
    },
  ): ConversationScope {
    return resolveConversationScopeFromMetadata({
      channelId: resolvedChannelId,
      isDirectMessage: input.channelMeta?.isDirectMessage,
      ...(input.channelMeta ? { channelMeta: input.channelMeta } : {}),
      ...(input.contact ? { contact: input.contact } : {}),
      ...(input.userId ? { participantId: input.userId } : {}),
      ...(input.resolvedSpeakerContactCount !== undefined
        ? { resolvedSpeakerContactCount: input.resolvedSpeakerContactCount }
        : {}),
      recentSpeakers: input.recentSpeakers
        ?? this.scanRecentConversationSpeakers(resolvedChannelId),
    });
  }

  /**
   * Distinct recent user-role speakers in the session window (max 5) for a
   * channel. Public so turn ingress can scan ONCE, resolve speaker→contact
   * resolvability against the contact store, and feed both back into
   * resolveConversationScope (E3.3 envelope derivation).
   */
  getRecentConversationSpeakers(channelId: string): ConversationScopeSpeaker[] {
    this.assertMutableSessionReadAllowed('SessionManager.getRecentConversationSpeakers');
    return this.scanRecentConversationSpeakers(this.resolveSessionChannelId(channelId));
  }

  /**
   * Distinct recent user-role speakers in the session window (max 5). This is
   * the recent-participant scan that previously lived inside
   * buildCoreMemoryFormatContext; it now feeds ConversationScope construction.
   */
  private scanRecentConversationSpeakers(channelId: string): ConversationScopeSpeaker[] {
    const recentSpeakers: ConversationScopeSpeaker[] = [];
    const seenParticipantKeys = new Set<string>();
    for (const entry of this.store.getRecent(channelId, 50)) {
      if (entry.role !== 'user') continue;
      const key = entry.authorId?.trim() || entry.authorName?.trim() || '';
      if (!key || seenParticipantKeys.has(key)) continue;
      seenParticipantKeys.add(key);
      const name = entry.authorName?.trim() || entry.authorId?.trim();
      if (name) {
        recentSpeakers.push({ authorId: key, name });
      }
      if (recentSpeakers.length >= 5) break;
    }
    return recentSpeakers;
  }

  private buildCoreMemoryFormatContext(
    scope: ConversationScope,
  ): CoreMemoryFormatContext {
    // A turn that writes for a companion chat reads that chat's blocks: those of
    // its own channel may hold what a human said.
    const channelId = resolveCompanionChatAudience(scope) ?? scope.channelId;
    if (scope.kind === 'dm') {
      // DM scope: bind the canonical DM partner from the resolved scope, never
      // a history-derived speaker. The rendered block is named for the contact
      // (participant_context name=<contact>), so a relayed guest line in the
      // window can no longer flip the subject binding.
      const contactId = scope.contact.contactId;
      const participantName = scope.contact.displayName
        ?? scope.recentSpeakers.find(speaker => speaker.authorId === contactId)?.name;
      return {
        channelId,
        isDirectMessage: true,
        participantId: contactId,
        ...(participantName ? { participantName } : {}),
      };
    }
    // Group scope: NEVER a single-person binding. The block represents the room
    // (room identity + <=5 recently active speaker names); per-person detail
    // stays in per-contact Recent Contact Shapes and is never blended into this block.
    const activeParticipantNames = scope.recentSpeakers.map(speaker => speaker.name);
    return {
      channelId,
      isDirectMessage: false,
      ...(scope.roomName ? { roomName: scope.roomName } : {}),
      ...(scope.memberCountHint !== undefined ? { participantCount: scope.memberCountHint } : {}),
      ...(activeParticipantNames.length > 0 ? { activeParticipantNames } : {}),
    };
  }

  /**
   * Resolve the ConversationScope for a channel from its persisted session
   * state (the last user turn's author id and DM classification) and render the
   * scoped core-memory block through the same read path a turn uses. Startup
   * hydration calls this so the first post-restart prompt carries a non-empty
   * scoped block for recently active channels while async memory catches up.
   */
  renderActiveCoreMemoryBlock(channelId: string): string {
    if (!this.coreMemoryProvider) return '';
    const resolvedChannelId = this.resolveStoredSessionId(channelId);
    let userId: string | undefined;
    let channelVisibility: string | undefined;
    const recent = this.store.getRecent(resolvedChannelId, 50);
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const entry = recent[i];
      if (entry === undefined) continue;
      if (entry.role !== 'user') continue;
      userId = entry.authorId?.trim() || undefined;
      channelVisibility = entry.channelVisibility;
      break;
    }
    // The most authoritative persisted DM signal is the channelVisibility that
    // classifyChannel stamped on the recorded turn: 'private' is the honne DM
    // channel class. Group rooms carry any non-private visibility.
    const channelMeta: ChannelMeta | undefined = channelVisibility
      ? { isDirectMessage: channelVisibility === 'private' }
      : undefined;
    const scope = this.resolveConversationScopeForResolvedChannel(resolvedChannelId, {
      ...(channelMeta ? { channelMeta } : {}),
      ...(userId ? { userId } : {}),
    });
    return this.coreMemoryProvider.formatForContext(
      this.buildCoreMemoryFormatContext(scope),
    );
  }

  setInternalRoleEnvelopeLedger(ledger: InternalRoleEnvelopeLedger | null): void {
    this.internalRoleEnvelopeLedger = ledger;
  }

  getInternalRoleEnvelopeLedger(): InternalRoleEnvelopeLedger | null {
    return this.internalRoleEnvelopeLedger;
  }

  recordCompressionFailureFromResponse(
    channelId: string,
    sourceMessageId: string,
    assistantResponse: string,
  ): boolean {
    const entry = this.compressionGuidelineRuntime.captureFailureFromResponse({
      channelId: this.resolveSessionChannelId(channelId),
      sourceMessageId,
      assistantResponse,
    });
    return entry !== null;
  }

  runPeriodicCompressionGuidelineUpdate(
    llmProvider: LLMProviderPort,
  ): Promise<CompressionGuidelineUpdateResult> {
    return this.compressionGuidelineRuntime.runPeriodicGuidelineUpdate(llmProvider);
  }

  async importLegacyChatFromFile(request: LegacyChatImportRunRequest): Promise<LegacyChatImportRunResult> {
    const importResult = this.store.importLegacyChatFromFile(request);
    const shouldBootstrap = request.bootstrap !== false;
    if (!shouldBootstrap || importResult.manifest.importedRecordCount === 0) {
      return {
        importResult,
        bootstrapResult: null,
      };
    }

    const bootstrapResult = await this.bootstrapImportedHistory({
      channelId: request.channelId,
      entryRanges: importResult.manifest.entryRanges,
      canonicalContactId: request.canonicalContactId,
      maxChunkTokens: request.bootstrapMaxChunkTokens,
    });

    return {
      importResult,
      bootstrapResult,
    };
  }

  async bootstrapImportedHistory(params: {
    channelId: string;
    entryRanges: LegacyChatImportRange[];
    canonicalContactId?: string;
    maxChunkTokens?: number;
  }): Promise<ImportedHistoryBootstrapResult> {
    return bootstrapImportedHistory({
      store: this.store,
      channelId: params.channelId,
      entryRanges: params.entryRanges,
      canonicalContactId: params.canonicalContactId,
      maxChunkTokens: params.maxChunkTokens,
      preCompactionExtractionHandler: this.preCompactionExtractionHandler,
    });
  }

  getRecentMessages(channelId: string, limit?: number): SessionEntry[] {
    this.assertMutableSessionReadAllowed('SessionManager.getRecentMessages');
    return this.getRecentMessagesForResolvedChannel(
      this.resolveStoredSessionId(channelId),
      limit,
    );
  }

  /**
   * The latest conversation that came in on one physical channel, oldest first,
   * from the session that holds it. This is the read for a contact's channel:
   * the session may hold other people's words too, so every entry is checked
   * for the channel it came in on, before the limit applies.
   */
  getRecentSourceMessages(sourceChannelId: string, limit: number): SessionEntry[] {
    return this.findLatestSourceMessages(
      this.resolveSessionOfSourceChannel(sourceChannelId),
      sourceChannelId,
      limit,
    ).reverse();
  }

  private findLatestSourceMessages(
    sessionId: string,
    sourceChannelId: string,
    limit: number,
    window?: { fromMs: number; toMs: number },
  ): SessionEntry[] {
    // An entry without an origin came in on the channel its session belongs to.
    const sessionSourceChannelId = this.resolveSourceChannelId(sessionId);
    return this.deliveryProjectionStore.findLatestEntries(
      sessionId,
      entry => (
        entry.channelId === sessionId
        && (entry.originChannelId ?? sessionSourceChannelId) === sourceChannelId
        && (entry.role === 'user' || entry.role === 'assistant')
        && !isNonConversationalSessionEntry(entry)
        && entry.content.trim().length > 0
        && (!window || (entry.timestamp >= window.fromMs && entry.timestamp <= window.toMs))
      ),
      limit,
      { stopBeforeTimestamp: window?.fromMs },
    );
  }

  /**
   * Bounded, coverage-aware evidence read of a physical channel for time-window
   * summaries.
   *
   * The journal predicate runs before the match limit, so tool/system rows
   * cannot crowd conversational evidence out of the result. The backward scan
   * stops at the requested time boundary, returns at most `limit` rows, and
   * reports a sentinel match as saturation instead of implying an exact count.
   */
  getConversationEvidenceWindow(
    sourceChannelId: string,
    options: { fromMs: number; toMs: number; limit: number },
  ): {
    entries: SessionEntry[];
    saturated: boolean;
    promptAssemblyGate: PromptAssemblyGateSummary;
  } {
    this.assertMutableSessionReadAllowed('SessionManager.getConversationEvidenceWindow');
    if (!Number.isFinite(options.fromMs) || !Number.isFinite(options.toMs)) {
      throw new Error('Conversation evidence window bounds must be finite');
    }
    if (options.fromMs > options.toMs) {
      throw new Error('Conversation evidence window start must not exceed its end');
    }
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new Error('Conversation evidence window limit must be a positive safe integer');
    }

    const sessionId = this.resolveSessionOfSourceChannel(sourceChannelId);
    const matched = this.findLatestSourceMessages(sessionId, sourceChannelId, options.limit + 1, options);
    const saturated = matched.length > options.limit;
    const boundedEntries = matched
      .slice(0, options.limit)
      .sort((left, right) => left.timestamp - right.timestamp || left.id - right.id);
    const promptAssemblyGate = applyPromptAssemblySinkGate(
      boundedEntries,
      this.intakeSinkGate,
      {
        channelId: sessionId,
        attemptRef: getRequestContext()?.requestId
          ?? randomUUID(),
      },
    );
    return {
      entries: promptAssemblyGate.entries,
      saturated,
      promptAssemblyGate: promptAssemblyGate.summary,
    };
  }

  private getRecentMessagesForResolvedChannel(
    resolvedChannelId: string,
    limit?: number,
  ): SessionEntry[] {
    if (limit !== undefined) {
      return this.deliveryProjectionStore.getRecent(resolvedChannelId, limit)
        .filter(entry => !isNonConversationalSessionEntry(entry));
    }

    const historyBudget = resolveSessionHistoryBudget(this.config);
    return collectRecentEntriesWithinTokenBudget({
      store: this.deliveryProjectionStore,
      channelId: resolvedChannelId,
      estimatedCount: historyBudget.estimatedCount,
      tokenBudget: historyBudget.tokenBudget,
    }).entries;
  }

  /** `maxEntryId` is a revision in this session's entry-id space. */
  getRecentMessagesAtOrBefore(
    channelId: string,
    maxEntryId: number,
    limit: number,
    options?: BoundedSnapshotOptions,
  ): SessionEntry[] {
    this.assertMutableSessionReadAllowed('SessionManager.getRecentMessagesAtOrBefore');
    return this.getRecentMessagesAtOrBeforeForResolvedChannel(
      this.resolveStoredSessionId(channelId),
      maxEntryId,
      limit,
      options,
    );
  }

  private getRecentMessagesAtOrBeforeForResolvedChannel(
    resolvedChannelId: string,
    maxEntryId: number,
    limit: number,
    options?: BoundedSnapshotOptions,
  ): SessionEntry[] {
    if (!Number.isSafeInteger(maxEntryId) || maxEntryId < 1) {
      throw new Error('maxEntryId must be a positive safe integer');
    }
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('limit must be a positive safe integer');
    }
    // Non-countable rows (system ICP delivery records, tool rows, internal-lane
    // markers, runtime-authored fallbacks) must not consume conversational
    // snapshot slots and starve post-turn extraction (psfn-framework-d5e0p.13).
    const batchSize = Math.max(limit, BOUNDED_SNAPSHOT_SCAN_BATCH);
    let cursor = maxEntryId + 1;
    let countableCount = 0;
    let keptEntries: SessionEntry[] = [];
    let boundaryAnchorEntry: SessionEntry | undefined;

    while (cursor > 1 && countableCount < limit) {
      const page = this.deliveryProjectionStore.getEntriesBefore(
        resolvedChannelId,
        cursor,
        batchSize,
      );
      if (page.length === 0) break;
      const earliestEntry = page[0]!;
      if (earliestEntry.id >= cursor) {
        throw new Error('SessionStore getEntriesBefore returned a non-decreasing page');
      }

      const pageKept: SessionEntry[] = [];
      for (const entry of page) {
        if (isCountableConversationalSnapshotEntry(entry)) {
          pageKept.push(entry);
          countableCount += 1;
        } else if (options?.withBodyMovements && bodyMovementLine(entry) !== null) {
          pageKept.push(entry);
        } else if (entry.id === maxEntryId && !isNonConversationalSessionEntry(entry)) {
          boundaryAnchorEntry = entry;
        }
      }
      if (pageKept.length > 0) {
        keptEntries = [...pageKept, ...keptEntries];
      }
      cursor = earliestEntry.id;
      if (page.length < batchSize) break;
    }

    const bounded = newestWithBodyMovements(keptEntries, limit);
    if (boundaryAnchorEntry && !bounded.some(entry => entry.id === boundaryAnchorEntry.id)) {
      return [...bounded, boundaryAnchorEntry];
    }
    return bounded;
  }

  getMessageCount(channelId: string): number {
    return this.store.count(this.resolveStoredSessionId(channelId));
  }

  getLatestCompactionSourceRange(
    channelId: string,
    authorization: { currentChannelId: string },
  ): LatestCompactionSourceRange {
    const authorizedChannelId = this.resolveSessionChannelId(authorization.currentChannelId);
    let resolvedChannelId: string;
    try {
      resolvedChannelId = channelId === authorization.currentChannelId
        ? authorizedChannelId
        : this.resolveSessionChannelId(channelId);
    } catch {
      return {
        status: 'access_denied',
        channelId,
        reason: 'Latest compaction source access is restricted to the current channel.',
      };
    }
    if (resolvedChannelId !== authorizedChannelId) {
      return {
        status: 'access_denied',
        channelId: resolvedChannelId,
        reason: 'Latest compaction source access is restricted to the current channel.',
      };
    }
    return resolveLatestCompactionSourceRange(this.store, resolvedChannelId);
  }

  async searchByKeywords(
    query: string,
    limit?: number,
    options?: TranscriptSearchOptions,
  ): Promise<SessionSearchHit[]> {
    return options === undefined
      ? await this.transcriptSearch.searchByKeywords(query, limit)
      : await this.transcriptSearch.searchByKeywords(query, limit, options);
  }

  async searchTranscripts(query: string, limit?: number): Promise<SessionSearchHit[]> {
    return await this.searchByKeywords(query, limit);
  }

  resolveStartupSessionMetadata(
    behavior: SessionRestartBehavior = 'reuse_latest_session',
  ): StartupSessionMetadata | null {
    if (behavior === 'new_session') {
      const timestamp = Date.now();
      const channelId = `api:restart-${timestamp.toString(36)}-${randomUUID().slice(0, 8)}`;
      return { sessionId: channelId, channelId, channelType: 'api', timestamp };
    }

    const latest = this.store.getLatestSessionByTimestamp();
    if (!latest || this.store.count(latest.sessionId) <= 0) return null;
    return {
      sessionId: latest.sessionId,
      ...this.describeSourceChannel(latest.channelId),
      timestamp: latest.timestamp,
      lastRole: latest.lastRole,
    };
  }
}
