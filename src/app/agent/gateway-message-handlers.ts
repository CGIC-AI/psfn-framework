import type { IcpActivityEndReasonCode } from '../../shared/contracts/icp-autonomy.js';
import { isAgentProcessingPromptError } from '../../system/lifecycle/turn-contention.js';
import type { AgentResponse, Attachment, SubstrateMessage } from '../../shared/contracts/runtime.js';
import { ObservedGroupMemoryLane, type ObservedGroupMemoryLaneScheduler } from './observed-group-memory-lane.js';
import {
  loadIcpAppraisalPrecedingContext,
  type IcpAppraisalContextSource,
} from '../../core/participation/icp-inbound-context.js';
import type { MessageHandlerOptions } from '../../shared/contracts/channel-prompt-port.js';
import type { EventBus } from '../../shared/event-bus.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { ShardExecutionPort } from '../../faculties/shards/port.js';
import type { SatelliteRoutingPort } from '../../core/agent/satellite-adapter-port.js';
import type {
  ParticipationAction,
  ParticipationAppraisalResult,
  ParticipationCandidate,
  PrecomputedNoReplyDisposition,
  PassiveNameCandidateDecision,
} from '../../core/participation/types.js';
import type {
  RoomParticipationDispositionInput,
  RoomParticipationDispositionOutcome,
} from '../../core/participation/room-participation-lease-coordinator.js';
import type {
  ReservationDecision,
  ReservationSignalContext,
} from '../../core/agent/arbiter/reservation-phase.js';
import type {
  EgressLeaseDecision,
  EgressReplyTrigger,
} from '../../core/agent/arbiter/egress-lease-phase.js';
import type { SpeakingReservationSnapshot } from '../../core/agent/arbiter/speaking-arbiter-store-port.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { toRecordView } from '../../shared/utils/types.js';
import { resolveCompanionIdFromConfig } from '../../core/identity/companion-runtime.js';
import type { OutboundReplyGuardPort } from '../../system/lifecycle/outbound-reply-dedupe.js';
import type {
  CompanionDeliveryFailureReason,
  CompanionMessageDeliveryFailureNotification,
  CompanionMessageFailureReportParams,
} from '../../boundary/gateway/protocol.js';
import {
  DISCORD_DELIVERY_FAILURE_NOTICE,
  createDiscordDeliveryCheckpoint,
  deliverDiscordReply,
  DiscordFailedDeliveryCache,
  type DiscordDeliveryCheckpoint,
  isReplyUndelivered,
} from './discord-reply-delivery.js';
import {
  createIcpTargetChannelInitiator,
  type IcpDeliveryObservation,
  type IcpTargetChannelInitiator,
  type RecordedIcpInitiationTurn,
} from './icp-target-channel-initiation.js';
import { createIcpTargetChannelContinuation, type IcpTargetChannelContinuation } from './icp-target-channel-continuation.js';
import {
  parseIcpConversationCorrelation,
  type IcpConversationCorrelation,
} from '../../shared/contracts/icp-autonomy.js';
import {
  createCompanionReplyDeliveryLifecycle,
} from './companion-reply-delivery-recovery.js';
import {
  finalizeCompanionDelivery,
  finalizeDiscordDelivery,
  handleCompanionTurnFailure,
  handleDiscordTurnFailure,
} from './delivery-pump-outcomes.js';
import {
  assertIcpRecoveryStatusBinding,
  parseIcpRecoveryResponse,
  type RecordedCompanionSourceMessage,
} from '../../core/session/icp-delivery-recovery.js';
import { assertCompanionRecoveryLineage } from './icp-recovery-lineage.js';
import {
  openSourceHumanRelayReturn,
  openTargetHumanRelayRequest,
  type HumanRelayTransportCustody,
} from './human-relay-response-path.js';
import { createInMemoryHumanRelayReplayGuard } from '../../core/icp/human-relay-capsule.js';
import type { DisclosureLineage } from '../../core/cogsec/disclosure/index.js';
import {
  emitTurnPerformance,
  monotonicEpochNowMs,
} from '../../shared/telemetry/turn-performance.js';
import type {
  CompanionProtectedMessageQueuePort,
  QueuedCompanionMessage,
  QueuedMessageOutcome,
} from '../../core/agent/companion-availability.js';
import type { RecordedReply } from '../../core/session/recorded-reply.js';

const DUPLICATE_MESSAGE_WINDOW_MS = 2 * 60_000;
/**
 * q2kao: an inbound companion reply that cannot start within its bounded busy
 * wait. Distinct from an ordinary processing failure, which keeps the
 * sender-retry contract and leaves the episode open.
 */
class InboundReplyBusyTimeoutError extends Error {
  constructor(readonly waitedMs: number) {
    super(`Agent stayed busy for ${String(waitedMs)} ms; the inbound companion reply could not start`);
    this.name = 'InboundReplyBusyTimeoutError';
  }
}

/** The gateway connection closed before the reply was begun: nothing reached the person. */
class GatewayConnectionLostError extends Error {
  constructor() {
    super('Gateway connection closed while the message was being handled');
    this.name = 'GatewayConnectionLostError';
  }
}
const CANONICAL_COMPANION_ROUTING_KEYS = new Set([
  'source',
  'authorIsMachineIntelligence',
  'icpCorrelation',
  'humanRelay',
  'channelPrivacy',
  'room',
]);

interface QueuedDiscordMessage {
  message: SubstrateMessage;
  dedupeKey: string | null;
  enqueuedMonotonicAtMs: number;
  retryDelivery?: DiscordDeliveryCheckpoint;
  /** This attempt's hold on the durable row of the message. */
  custody?: QueuedCompanionMessage;
  /** Set for a message drained from the durable queue, whose runtime finishes the row. */
  completion?: {
    resolve(outcome: QueuedMessageOutcome): void;
    reject(error: unknown): void;
  };
}

interface RecentHandleMessageResult {
  completedAt: number;
  response: AgentResponse;
}

function buildMessageDedupKey(route: 'handle' | 'discord' | 'companion', message: SubstrateMessage): string | null {
  const messageId = message.id.trim();
  if (!messageId) return null;
  return `${route}:${message.channelId}:${messageId}`;
}

function normalizeTransportTimestamp(message: SubstrateMessage): void {
  const timestamp = message.timestamp instanceof Date
    ? new Date(message.timestamp.getTime())
    : new Date(String(message.timestamp));
  if (!Number.isFinite(timestamp.getTime())) {
    throw new Error('Companion transport timestamp is invalid');
  }
  message.timestamp = timestamp;
}

function bindRecordedCompanionSourceEnvelope(
  message: SubstrateMessage,
  recorded: RecordedCompanionSourceMessage,
): void {
  const incomingCorrelation = parseIcpConversationCorrelation(message.routing?.icpCorrelation);
  const expectedIsDirectMessage = incomingCorrelation.surface === 'companion_dm';
  const channelPrivacy = message.routing?.channelPrivacy;
  const room = message.routing?.room;
  const routingKeys = Object.keys(message.routing ?? {});
  if (!recorded.correlation
    || JSON.stringify(incomingCorrelation) !== JSON.stringify(recorded.correlation)
    || recorded.channelId !== message.channelId
    || recorded.sourceMessageId !== message.id
    || recorded.content !== message.content
    || recorded.authorId !== message.authorId
    || recorded.authorName !== message.authorName
    || message.channelType !== 'companion'
    || message.isDirectMessage !== expectedIsDirectMessage
    || message.routing?.source !== 'companion'
    || message.routing.authorIsMachineIntelligence !== true
    || routingKeys.some(key => !CANONICAL_COMPANION_ROUTING_KEYS.has(key))) {
    throw new Error('Companion replay envelope does not match its durable source entry');
  }
  const timestamp = new Date(recorded.timestampMs);
  if (!Number.isFinite(timestamp.getTime())) {
    throw new Error('Recorded companion source timestamp is invalid');
  }
  message.content = recorded.content;
  message.authorId = recorded.authorId;
  message.authorName = recorded.authorName;
  message.timestamp = timestamp;
  delete message.attachments;
  message.channelType = 'companion';
  message.isDirectMessage = expectedIsDirectMessage;
  const humanRelay = message.routing.humanRelay;
  message.routing = {
    source: 'companion',
    authorIsMachineIntelligence: true,
    icpCorrelation: recorded.correlation,
    ...(humanRelay ? { humanRelay } : {}),
    ...(channelPrivacy ? { channelPrivacy } : {}),
    ...(room ? { room } : {}),
  };
}

function bindCompanionRecoveryCorrelation(
  message: SubstrateMessage,
  correlation: IcpConversationCorrelation,
): void {
  const humanRelay = message.routing?.humanRelay;
  message.routing = {
    source: 'companion',
    authorIsMachineIntelligence: true,
    icpCorrelation: correlation,
    ...(humanRelay ? { humanRelay } : {}),
  };
}

export interface GatewayMessageGateway {
  onHandleMessage(handler: (message: SubstrateMessage) => Promise<AgentResponse>): void;
  onDiscordMessage(handler: (message: SubstrateMessage) => void | Promise<void>): void;
  discordSend(channelId: string, content: string): Promise<void>;
  discordSendMedia(channelId: string, media: Attachment): Promise<void>;
  isConnected(): boolean;
  /** Inter-companion lane (sprint 10, W6): inbound peer messages + outbound replies. */
  onCompanionMessage(handler: (message: SubstrateMessage) => void | Promise<void>): void;
  companionSend(
    channelId: string,
    content: string,
    authorName?: string,
    correlationOrReplyToMessageId?: IcpConversationCorrelation | string,
    humanRelay?: HumanRelayTransportCustody,
  ): Promise<{
    channelId: string;
    messageId: string;
    deliveredTo: string[];
    skippedOffline: string[];
  }>;
  companionSendInitiation(input: {
    channelId: string;
    content: string;
    authorName?: string;
    permitId: string;
    conversationId: string;
    recipientCompanionId: string;
    correlation: IcpConversationCorrelation;
  }): Promise<{
    channelId: string;
    messageId: string;
    deliveredTo: string[];
    skippedOffline: string[];
    permitOutcome: 'consumed' | 'replayed';
  }>;
  companionSendContinuation(input: {
    authorization: import('../../shared/contracts/icp-gateway-contract.js').IcpDyadContinuationAuthorization;
    peerContactId: string;
    content: string;
    authorName?: string;
    correlation: IcpConversationCorrelation;
    humanRelayRequest?: import('../../core/icp/human-relay-capsule.js').HumanRelayIntentCapsule;
  }): Promise<{ messageId: string; deliveredTo: string[]; duplicate: boolean }>;
  companionRecordDyadContinuationOutcome(input: {
    dyadId: string;
    deliveryId: string;
    peerContactId: string;
    outcome: 'suppressed' | 'failed' | 'retrying';
    attempt: number;
    reasonCode?: 'delivery_failed' | 'conversation_ended';
  }): Promise<unknown>;
  companionConsumeInitiationPermit(input: {
    permitId: string;
    conversationId: string;
    recipientCompanionId: string;
    channelId: string;
    rootInitiationId: string;
    peerContactId: string;
  }): Promise<{ outcome: string }>;
  companionEndIcpEpisodeActivity(input: {
    conversationId: string;
    reasonCode: IcpActivityEndReasonCode;
  }): Promise<unknown>;
  companionReportFailure(params: CompanionMessageFailureReportParams): Promise<unknown>;
  onCompanionDeliveryFailure(
    handler: (notification: CompanionMessageDeliveryFailureNotification) => void | Promise<void>,
  ): void;
}

export interface GatewayMessageAgentLoop {
  handleMessage(
    message: SubstrateMessage,
    deliveryLifecycle?: {
      recoveredResponse?: AgentResponse;
      sourceAlreadyPersisted?: true;
      finalizeDelivery(response: AgentResponse): Promise<void>;
    },
    turnControl?: MessageHandlerOptions,
  ): Promise<AgentResponse>;
  observeMessage(message: SubstrateMessage): Promise<void>;
  /** Resolves when the agent has finished all in-flight work (prompt + steering + follow-ups). */
  waitForIdle(): Promise<void>;
  findRecordedIcpInitiation(
    channelId: string,
    sourceMessageId: string,
    sinceMs: number,
  ): Promise<RecordedIcpInitiationTurn | null> | RecordedIcpInitiationTurn | null;
  findIcpDeliveryObservation(
    channelId: string,
    sourceMessageId: string,
    sinceMs: number,
  ): Promise<IcpDeliveryObservation | null>
    | IcpDeliveryObservation
    | null;
  findRecordedCompanionSourceMessage(
    channelId: string,
    sourceMessageId: string,
  ): Promise<RecordedCompanionSourceMessage | null> | RecordedCompanionSourceMessage | null;
  findRecordedReply(channelId: string, sourceMessageId: string): RecordedReply | null;
  recordIcpDeliveryObservation(observation: IcpDeliveryObservation): Promise<void> | void;
  getCurrentTurnDisclosureLineage(): DisclosureLineage | undefined;
}

export type GatewayMessageShardManager = Pick<ShardExecutionPort, 'delegateSatelliteSession'>;

export interface GatewayMessageAuditTrail {
  append(event: string, details?: Record<string, unknown>): unknown;
}

/** Observation plus timed failure retry (d5e0p.15); see ObservedGroupMemoryLane. */
export type ObservedGroupMemorySchedulerPort = ObservedGroupMemoryLaneScheduler;

export interface PassiveNameCandidatePort {
  build(message: SubstrateMessage): Promise<PassiveNameCandidateDecision>;
}

export interface ParticipationAppraiserPort {
  appraise(candidate: ParticipationCandidate): Promise<ParticipationAppraisalResult>;
}

/**
 * Deterministic speaking-arbiter reservation phase (bible §8.5/§12.2, §6.10;
 * jp36.5.1.2). Runs BEFORE the appraiser's model call: a gated candidate never
 * reaches appraisal, and a reserved candidate's reservation is released on an
 * `ignore` outcome.
 */
export interface ReservationPhasePort {
  reserve(ctx: ReservationSignalContext): Promise<ReservationDecision>;
  settleAfterAppraisal(
    reservation: SpeakingReservationSnapshot,
    action: ParticipationAppraisalResult['appraisal']['action'],
    nowMs: number,
  ): Promise<'released' | 'retained'>;
  releaseIgnored(reservation: SpeakingReservationSnapshot, nowMs: number): Promise<void>;
}

/**
 * Speaking-arbiter egress-lease phase (bible §8.5/§12.2, §18, §20.1;
 * jp36.5.1.3). Phase 2: the exclusive send-once binding at delivery. When
 * present, a RETAINED `reply` reservation is handed to {@link grantReply} (the
 * Law-36 single-probe breaker gate, lease-threshold-bias confidence bar,
 * speak-least fairness, the real pot draw, then acquire → send → complete); a
 * RETAINED `react` reservation is handed to {@link releaseReact} for its
 * explicit non-lease release. Optional and off by default — promoting an
 * observed candidate to a real autonomous send is opt-in and fail-closed.
 */
export interface EgressLeasePhasePort {
  grantReply(
    reservation: SpeakingReservationSnapshot,
    appraisal: Extract<ParticipationAppraisalResult['appraisal'], { action: 'reply' }>,
    trigger: EgressReplyTrigger,
    nowMs: number,
  ): Promise<EgressLeaseDecision>;
  releaseReact(
    reservation: SpeakingReservationSnapshot,
    nowMs: number,
  ): Promise<EgressLeaseDecision>;
}

/**
 * Bounded durable room-participation lease seam (jp36.5.5). The observe path
 * feeds it the explicit dispositions that open or refresh membership (an
 * appraised reaction, a delivered room reply, a granted endogenous room entry, a
 * summons), the appraiser's ternary, and the arbiter's deterministic gate
 * outcome. It never speaks: membership only decides whether an ordinary
 * name-free follow-up is worth considering at all, and every admitted
 * continuation still traverses the reservation phase, the appraiser, CogSec,
 * fatigue, and the egress lease.
 */
export interface RoomParticipationLeasePort {
  recordDisposition(
    input: RoomParticipationDispositionInput,
  ): Promise<RoomParticipationDispositionOutcome>;
  recordAppraisal(input: {
    channelId: string;
    action: ParticipationAction;
    nowMs?: number;
  }): Promise<{ outcome: 'closed'; reason: string } | { outcome: 'recorded' | 'absent' }>;
  closeForReservationGate(input: {
    channelId: string;
    blockedBy: string;
    nowMs?: number;
  }): Promise<{ outcome: 'closed'; reason: string } | { outcome: 'retained' }>;
}

export interface GatewayMessageLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface GatewayMessageHandlersDeps {
  eventBus: EventBus;
  gateway: GatewayMessageGateway;
  agentLoop: GatewayMessageAgentLoop;
  shardManager: GatewayMessageShardManager;
  safeguardAuditTrail: GatewayMessageAuditTrail;
  satelliteRouting: SatelliteRoutingPort;
  config: SubstrateConfig;
  log: GatewayMessageLogger;
  trackSessionActivity: (message: SubstrateMessage) => void;
  observedGroupMemoryScheduler?: ObservedGroupMemorySchedulerPort;
  /**
   * Deterministic passive-name participation candidate gate (bible §8.1). Runs
   * on observed group-room traffic alongside group-memory scheduling; records
   * created/suppressed candidates on the safeguard audit trail. Optional so
   * runtimes without room participation keep working unchanged.
   */
  passiveNameCandidateBuilder?: PassiveNameCandidatePort;
  /**
   * Cheap tool-less participation appraiser (bible §8.2). When present, each
   * candidate the passive-name gate creates is appraised on this real observe
   * path into a ternary (ignore/react/reply); the outcome is recorded on the
   * safeguard audit trail and the typed event bus. Fails closed to `ignore` on
   * any error/timeout/malformed output — it never speaks itself, and a `reply`
   * decision is only routed through the full response path downstream (jp36.5).
   * Optional so runtimes without room participation keep working unchanged.
   */
  participationAppraiser?: ParticipationAppraiserPort;
  /**
   * Speaking-arbiter reservation phase (bible §8.5/§12.2, jp36.5.1.2). When
   * present, each created candidate is deterministically gated and reserved
   * before appraisal ("peek before the model runs"): a gated candidate never
   * reaches the appraiser, and a reserved candidate's reservation is released on
   * an `ignore` outcome. Optional so single-companion runtimes (no gateway
   * arbiter store) keep the appraiser's existing direct path unchanged.
   */
  reservationPhase?: ReservationPhasePort;
  /**
   * Speaking-arbiter egress-lease phase (bible §8.5, jp36.5.1.3). When present
   * (and enabled), a RETAINED `reply`/`react` reservation from the reservation
   * phase is handed onward here: `reply` binds the exclusive fenced egress lease
   * and delivers (the real pot draw + Law-36 single-probe breaker gate bind
   * here), `react` gets its explicit non-lease release. Optional so runtimes
   * without the arbiter — or with autonomous send disabled — keep the
   * observe/appraise path unchanged (nothing is sent).
   */
  egressLeasePhase?: EgressLeasePhasePort;
  /**
   * Bounded durable room-participation lease (jp36.5.5). When present, an
   * explicit disposition (delivered room reply, appraised reaction, summons)
   * opens or refreshes one companion's membership in one verified group room,
   * and the passive-name gate may then admit name-free follow-ups as contextual
   * continuation candidates. Optional so runtimes without the durable lease
   * store keep the summons-only behavior unchanged.
   */
  roomParticipationLease?: RoomParticipationLeasePort;
  /**
   * Records primary replies delivered to Discord so replay-prone senders (the
   * internal continuation) can detect and suppress a duplicate of
   * an already-delivered reply. See `outbound-reply-dedupe.ts`.
   */
  outboundReplyGuard?: OutboundReplyGuardPort;
  /**
   * Display name stamped on companion-lane replies (the character card name).
   * Identity is always the gateway-verified companionId; this is cosmetic.
   */
  companionAuthorName?: string;
  /** Deterministic clock seam for queue-wait contract tests. */
  nowMonotonicMs?: () => number;
  /** Durable non-preempting ingress used while protected autonomous work owns availability. */
  protectedMessageQueue?: CompanionProtectedMessageQueuePort;
  /**
   * Reader for the receiving companion's own companion-dm history, so the
   * inbound ICP reply/no-reply appraisal sees the conversation it is judging
   * instead of a lone trigger line (psfn-framework-p6s1f).
   */
  icpAppraisalContext: IcpAppraisalContextSource;
  /**
   * q2kao: how long an inbound companion reply may wait for a busy agent
   * before its ICP conversation is ended as recipient_busy_timeout. Wired
   * from scheduler.json icpAutonomy.permit.ttlMs: a reply that cannot start
   * within the handoff window is stale.
   */
  companionReplyBusyWaitMs: number;
}

export interface RegisteredGatewayMessageHandlers {
  icpTargetChannelInitiator: IcpTargetChannelInitiator & IcpTargetChannelContinuation;
  /**
   * Observed group memory scheduling that the observe path no longer awaits
   * (psfn-framework-qvwem); undefined when no scheduler is wired. Shutdown
   * stops and drains it before the memory extractor drains.
   */
  observedGroupMemory: Pick<ObservedGroupMemoryLane, 'stop' | 'pendingCount' | 'retryDueFailedRanges'> | undefined;
}

export function registerGatewayMessageHandlers(
  deps: GatewayMessageHandlersDeps,
): RegisteredGatewayMessageHandlers {
  const {
    gateway,
    agentLoop,
    shardManager,
    safeguardAuditTrail,
    satelliteRouting,
    config,
    log,
    trackSessionActivity,
    observedGroupMemoryScheduler,
    passiveNameCandidateBuilder,
    participationAppraiser,
    reservationPhase,
    egressLeasePhase,
    roomParticipationLease,
    outboundReplyGuard,
    companionAuthorName,
    eventBus,
    icpAppraisalContext,
    companionReplyBusyWaitMs,
  } = deps;
  /**
   * The participation chain's verdicts (candidate, reservation, appraisal
   * verdict, egress outcome) go to the durable audit trail AND the info log,
   * so an operator can see why a room line did or did not get a reply
   * (psfn-framework-znqh6). Every field is content-free: ids, typed reason
   * codes, actions and confidences only.
   */
  const recordParticipationOutcome = (event: string, details: Record<string, unknown>): void => {
    safeguardAuditTrail.append(event, details);
    log.info(`Participation ${event.slice('participation.'.length)}`, details);
  };
  const observedGroupMemoryLane = observedGroupMemoryScheduler
    ? new ObservedGroupMemoryLane({
      scheduler: observedGroupMemoryScheduler,
      audit: safeguardAuditTrail,
      log,
    })
    : undefined;
  const localCompanionId = resolveCompanionIdFromConfig(config);
  const targetHumanRelayReplayGuard = createInMemoryHumanRelayReplayGuard();
  const sourceHumanRelayReplayGuard = createInMemoryHumanRelayReplayGuard();
  const nowMonotonicMs = deps.nowMonotonicMs ?? monotonicEpochNowMs;
  // performance.timeOrigin + performance.now() preserves sub-millisecond
  // precision for telemetry, but durable arbiter/social-pot timestamps are
  // PostgreSQL BIGINT values and deliberately reject fractional milliseconds.
  // Normalize only at that persistence boundary so observability keeps its
  // higher-resolution clock.
  const nowArbiterMs = (): number => Math.floor(nowMonotonicMs());
  const companionId = localCompanionId;

  const inFlightHandleMessages = new Map<string, Promise<AgentResponse>>();
  const recentHandleResponses = new Map<string, RecentHandleMessageResult>();
  const inFlightDiscordMessages = new Set<string>();
  const recentDiscordMessages = new Map<string, number>();
  const failedDiscordDeliveries = new DiscordFailedDeliveryCache();
  const inFlightCompanionMessages = new Set<string>();
  const recentCompanionMessages = new Map<string, number>();

  /**
   * Record one explicit room disposition against the bounded participation lease
   * (jp36.5.5) and log the content-free outcome. Fail-closed and non-throwing:
   * a lease failure can only cost the companion its continuation membership, it
   * can never break message observation or delivery.
   */
  const recordRoomParticipationDisposition = async (
    input: RoomParticipationDispositionInput,
  ): Promise<void> => {
    if (!roomParticipationLease) return;
    try {
      const outcome = await roomParticipationLease.recordDisposition(input);
      if (outcome.outcome === 'skipped') {
        return;
      }
      safeguardAuditTrail.append('participation.lease.disposition', {
        channelId: input.channelId,
        sourceMessageId: input.sourceMessageId,
        disposition: input.disposition,
        outcome: outcome.outcome,
        expiresAtMs: outcome.expiresAtMs,
      });
    } catch (leaseError) {
      const errorText = toErrorMessage(leaseError);
      log.warn('Room participation lease disposition failed', {
        channelId: input.channelId,
        messageId: input.sourceMessageId,
        error: errorText,
      });
      safeguardAuditTrail.append('participation.lease.error', {
        channelId: input.channelId,
        sourceMessageId: input.sourceMessageId,
        stage: 'disposition',
        error: errorText,
      });
    }
  };

  /**
   * Roll the lease's ignore streak after the appraiser's ternary. Repeated
   * silence is a normal terminal outcome; enough of it in a row withdraws the
   * companion from the conversation instead of retrying into speech.
   */
  const recordRoomParticipationAppraisal = async (
    channelId: string,
    action: ParticipationAction,
  ): Promise<void> => {
    if (!roomParticipationLease) return;
    try {
      const outcome = await roomParticipationLease.recordAppraisal({ channelId, action });
      if (outcome.outcome === 'closed') {
        safeguardAuditTrail.append('participation.lease.closed', {
          channelId,
          stage: 'appraisal',
          reason: outcome.reason,
        });
      }
    } catch (leaseError) {
      const errorText = toErrorMessage(leaseError);
      log.warn('Room participation lease appraisal record failed', {
        channelId,
        error: errorText,
      });
      safeguardAuditTrail.append('participation.lease.error', {
        channelId,
        stage: 'appraisal',
        error: errorText,
      });
    }
  };

  /**
   * Retire membership when the arbiter's deterministic reservation gate reports
   * an unfundable social pot or a flooded room. Transient gates (ICP precedence,
   * availability, gate errors) leave membership alone.
   */
  const closeRoomParticipationForGate = async (
    channelId: string,
    blockedBy: string,
  ): Promise<void> => {
    if (!roomParticipationLease) return;
    try {
      const outcome = await roomParticipationLease.closeForReservationGate({
        channelId,
        blockedBy,
      });
      if (outcome.outcome === 'closed') {
        safeguardAuditTrail.append('participation.lease.closed', {
          channelId,
          stage: 'reservation',
          reason: outcome.reason,
          blockedBy,
        });
      }
    } catch (leaseError) {
      const errorText = toErrorMessage(leaseError);
      log.warn('Room participation lease gate close failed', {
        channelId,
        error: errorText,
      });
      safeguardAuditTrail.append('participation.lease.error', {
        channelId,
        stage: 'reservation',
        error: errorText,
      });
    }
  };

  /**
   * Appraise one created participation candidate into a ternary (bible §8.2) and
   * record it. Fully fail-closed: it never throws into the observe path and the
   * appraiser itself fails closed to `ignore` on any error/timeout/malformed
   * output, so a failure can only ever suppress participation, never invent it.
   * The decision is recorded on the audit trail and the typed event bus; a
   * `reply` here is only a request that the downstream arbiter (jp36.5) may
   * route through the full response path — nothing is sent from here.
   * `earlierVerdicts` are recorded first; the appraisal does not wait for them.
   */
  const appraiseParticipationCandidate = async (
    candidate: ParticipationCandidate,
    earlierVerdicts?: Promise<unknown>,
  ): Promise<ParticipationAppraisalResult | undefined> => {
    if (!participationAppraiser) {
      return undefined;
    }
    try {
      const [result] = await Promise.all([participationAppraiser.appraise(candidate), earlierVerdicts]);
      const { appraisal } = result;
      recordParticipationOutcome('participation.appraisal.completed', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        action: appraisal.action,
        reasonCode: appraisal.reasonCode,
        confidence: appraisal.confidence,
        failClosed: result.failClosed,
        ...(result.failClosedReason ? { failClosedReason: result.failClosedReason } : {}),
      });
      // The lease's own view of the ternary: silence accumulates toward
      // withdrawal, a reaction/reply clears it. Membership never forces speech.
      await recordRoomParticipationAppraisal(candidate.channelId, appraisal.action);
      if (appraisal.action === 'react') {
        await recordRoomParticipationDisposition({
          channelId: candidate.channelId,
          channelType: candidate.channelType,
          disposition: 'reaction',
          sourceMessageId: candidate.sourceMessageId,
          sourceTimestampMs: candidate.triggerTimestampMs,
          authorIsMachine: candidate.triggerAuthorIsMachine,
        });
      }
      await eventBus.emit('participation.appraisal', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        action: appraisal.action,
        reasonCode: appraisal.reasonCode,
        confidence: appraisal.confidence,
        failClosed: result.failClosed,
        timestamp: nowMonotonicMs(),
      });
      return result;
    } catch (appraiserError) {
      // The appraiser is designed to fail closed internally; this is a
      // belt-and-braces guard so nothing here can break message observation.
      const errorText = toErrorMessage(appraiserError);
      log.warn('Participation appraiser failed', {
        channelId: candidate.channelId,
        messageId: candidate.sourceMessageId,
        error: errorText,
      });
      safeguardAuditTrail.append('participation.appraisal.error', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        error: errorText,
      });
      return undefined;
    }
  };

  /** The newest appraisal of each room that nobody waits for. */
  const unawaitedAppraisals = new Map<string, Promise<unknown>>();

  /**
   * Appraise a candidate whose verdict is only written down. Observing the line
   * does not wait for the model; a room's verdicts keep the order of its lines.
   */
  const appraiseBesideObservation = (candidate: ParticipationCandidate): void => {
    const { channelId, sourceMessageId } = candidate;
    const appraisal = appraiseParticipationCandidate(candidate, unawaitedAppraisals.get(channelId))
      .catch((error: unknown) => {
        log.warn('Participation verdict was not recorded', {
          channelId,
          messageId: sourceMessageId,
          error: toErrorMessage(error),
        });
      })
      .finally(() => {
        if (unawaitedAppraisals.get(channelId) === appraisal) unawaitedAppraisals.delete(channelId);
      });
    unawaitedAppraisals.set(channelId, appraisal);
  };

  /**
   * Reuse the existing cheap participation arbiter for authenticated inbound
   * ICP group-room turns. Approved 1:1 sibling DMs bypass pre-generation
   * "prefer ignore" suppression so messages always arrive in the peer's DM
   * turn, where the companion itself plus ICP fatigue/cost gates decide.
   */
  const resolveInboundIcpNoReplyDisposition = async (
    message: SubstrateMessage,
  ): Promise<PrecomputedNoReplyDisposition | undefined> => {
    const correlation = message.routing?.icpCorrelation;
    if (config.multiCompanion !== true
      || message.channelType !== 'companion'
      || !correlation
      || correlation.surface === 'companion_dm') {
      return undefined;
    }
    const timestampMs = message.timestamp instanceof Date
      ? message.timestamp.getTime()
      : new Date(message.timestamp).getTime();
    if (!Number.isFinite(timestampMs)) {
      throw new Error('Inbound ICP participation appraisal timestamp is invalid');
    }
    const candidate: ParticipationCandidate = {
      schemaVersion: 1,
      channelId: message.channelId,
      channelType: message.channelType,
      participationSurface: 'group_room',
      sourceMessageId: message.id,
      trigger: 'companion_message',
      triggerAuthorId: message.authorId,
      // An authenticated inbound ICP turn is always a peer companion.
      triggerAuthorIsMachine: true,
      triggerAuthorName: message.authorName,
      triggerContent: message.content,
      triggerTimestampMs: timestampMs,
      matchedName: false,
      matchedDirectAddress: false,
      precedingContext: await loadIcpAppraisalPrecedingContext(icpAppraisalContext, {
        channelId: message.channelId,
        messageId: message.id,
        timestampMs,
      }),
      createdAtMs: nowArbiterMs(),
    };
    const result = await appraiseParticipationCandidate(candidate);
    const appraisal = result?.appraisal ?? {
      action: 'ignore' as const,
      reasonCode: 'appraiser_unavailable',
      confidence: 0,
    };
    safeguardAuditTrail.append('icp.reply_disposition', {
      channelId: message.channelId,
      sourceMessageId: message.id,
      action: appraisal.action,
      reasonCode: appraisal.reasonCode,
      confidence: appraisal.confidence,
      failClosed: result?.failClosed ?? true,
    });
    if (appraisal.action === 'reply') return undefined;
    // A declined ICP turn is a real outcome, not a stall: say so in the log
    // next to the receive line (the durable record is the suppressed
    // icp_delivery observation written by the delivery lifecycle).
    log.info('Inbound ICP message declined before generation', {
      channelId: message.channelId,
      messageId: message.id,
      action: appraisal.action,
      reasonCode: appraisal.reasonCode,
      confidence: appraisal.confidence,
      failClosed: result?.failClosed ?? true,
      precedingContextCount: candidate.precedingContext.length,
    });
    return {
      source: 'participation_appraiser',
      reasonCode: appraisal.reasonCode,
      confidence: appraisal.confidence,
      failClosed: result?.failClosed ?? true,
    };
  };

  /**
   * Gate and reserve one created candidate before appraisal (bible §8.5/§12.2,
   * jp36.5.1.2), then appraise a reserved candidate and settle its reservation.
   * A gated candidate never reaches the appraiser (no model spend). A reserved
   * candidate's reservation is released on an `ignore` outcome (silence is a
   * valid release, never retried into speech); a `react`/`reply` reservation is
   * handed to the egress-lease phase (jp36.5.1.3). Fully fail-closed: it never
   * throws into the observe path.
   */
  const reserveAndAppraiseCandidate = async (
    candidate: ParticipationCandidate,
    phase: ReservationPhasePort,
  ): Promise<void> => {
    const decision = await phase.reserve({
      channelId: candidate.channelId,
      triggerEventId: candidate.sourceMessageId,
      companionId,
      nowMs: nowArbiterMs(),
    });
    if (decision.outcome === 'gated') {
      recordParticipationOutcome('participation.reservation.gated', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        blockedBy: decision.blockedBy,
        ...(decision.availabilityState ? { availabilityState: decision.availabilityState } : {}),
        ...(decision.errorStage ? { errorStage: decision.errorStage } : {}),
      });
      await eventBus.emit('participation.reservation', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        outcome: 'gated',
        blockedBy: decision.blockedBy,
        ...(decision.availabilityState ? { availabilityState: decision.availabilityState } : {}),
        ...(decision.errorStage ? { errorStage: decision.errorStage } : {}),
        timestamp: nowMonotonicMs(),
      });
      // Gated: the candidate never reaches the appraiser's model call. Fatigue
      // and room flooding also retire the continuation lease, so a suppressed
      // room is not re-considered message after message.
      await closeRoomParticipationForGate(candidate.channelId, decision.blockedBy);
      return;
    }
    recordParticipationOutcome('participation.reservation.reserved', {
      channelId: candidate.channelId,
      sourceMessageId: candidate.sourceMessageId,
      trigger: candidate.trigger,
      reservationId: decision.reservation.reservationId,
      episodeId: decision.reservation.episodeId,
      replayed: decision.replayed,
    });
    await eventBus.emit('participation.reservation', {
      channelId: candidate.channelId,
      sourceMessageId: candidate.sourceMessageId,
      trigger: candidate.trigger,
      outcome: 'reserved',
      reservationId: decision.reservation.reservationId,
      episodeId: decision.reservation.episodeId,
      replayed: decision.replayed,
      timestamp: nowMonotonicMs(),
    });

    const result = participationAppraiser
      ? await appraiseParticipationCandidate(candidate)
      : undefined;
    // No appraiser, or the appraiser's belt-and-braces guard tripped: the
    // candidate can never become a reply, so release the reservation.
    const action = result?.appraisal.action ?? 'ignore';
    let settlement: 'released' | 'retained' = 'released';
    try {
      settlement = await phase.settleAfterAppraisal(
        decision.reservation,
        action,
        nowArbiterMs(),
      );
      recordParticipationOutcome('participation.reservation.settled', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        reservationId: decision.reservation.reservationId,
        action,
        settlement,
      });
      await eventBus.emit('participation.reservation', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        outcome: 'settled',
        reservationId: decision.reservation.reservationId,
        action,
        settlement,
        timestamp: nowMonotonicMs(),
      });
    } catch (releaseError) {
      // A failed release never wedges the room — the reservation is TTL-swept.
      const errorText = toErrorMessage(releaseError);
      log.warn('Participation reservation settle failed', {
        channelId: candidate.channelId,
        messageId: candidate.sourceMessageId,
        error: errorText,
      });
      safeguardAuditTrail.append('participation.reservation.error', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        reservationId: decision.reservation.reservationId,
        error: errorText,
      });
      // Content-free bus event: the forensic error text stays on the audit trail
      // (§19 do-not-log list); the bus carries only the failed-outcome shape.
      await eventBus.emit('participation.reservation', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        outcome: 'error',
        reservationId: decision.reservation.reservationId,
        timestamp: nowMonotonicMs(),
      });
      return;
    }

    // A RETAINED reservation (react/reply) is handed to the exclusive egress-lease
    // phase (bible §8.5, jp36.5.1.3): a `reply` binds the fenced send-once lease
    // (the real pot draw + Law-36 single-probe breaker gate bind here) and
    // delivers; a `react` gets its explicit non-lease release. Fully fail-closed:
    // it never throws into the observe path. Absent (or disabled) egress phase
    // keeps the pre-jp36.5.1.3 behavior — nothing is sent.
    if (settlement !== 'retained' || !egressLeasePhase || !result) {
      return;
    }
    try {
      let egressDecision: EgressLeaseDecision;
      if (result.appraisal.action === 'reply') {
        const trigger: EgressReplyTrigger = {
          kind: 'inbound_room_message',
          channelId: candidate.channelId,
          channelType: candidate.channelType,
          sourceEventId: candidate.sourceMessageId,
          authorId: candidate.triggerAuthorId,
          authorName: candidate.triggerAuthorName,
          content: candidate.triggerContent,
          occurredAtMs: candidate.triggerTimestampMs,
          // A lease continuation was never a summons; the generation prompt
          // must not claim the room addressed the companion (jp36.5.5).
          ...(candidate.trigger === 'contextual_continuation' ? { continuation: true } : {}),
        };
        egressDecision = await egressLeasePhase.grantReply(
          decision.reservation,
          result.appraisal,
          trigger,
          nowArbiterMs(),
        );
      } else if (result.appraisal.action === 'react') {
        egressDecision = await egressLeasePhase.releaseReact(
          decision.reservation,
          nowArbiterMs(),
        );
      } else {
        return;
      }
      if (egressDecision.outcome === 'delivered') {
        // A real autonomous room reply is the strongest admitted disposition:
        // the companion is now taking part in this conversation.
        await recordRoomParticipationDisposition({
          channelId: candidate.channelId,
          channelType: candidate.channelType,
          disposition: 'reply',
          sourceMessageId: candidate.sourceMessageId,
          sourceTimestampMs: candidate.triggerTimestampMs,
          authorIsMachine: candidate.triggerAuthorIsMachine,
        });
      }
      recordParticipationOutcome('participation.egress.settled', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        reservationId: decision.reservation.reservationId,
        action: result.appraisal.action,
        // The appraisal confidence the lease compared against its bar.
        confidence: result.appraisal.confidence,
        outcome: egressDecision.outcome,
        ...(egressDecision.declineReason ? { declineReason: egressDecision.declineReason } : {}),
        ...(egressDecision.drawOutcome ? { drawOutcome: egressDecision.drawOutcome } : {}),
        ...(egressDecision.breakerState ? { breakerState: egressDecision.breakerState } : {}),
        ...(egressDecision.breakerFiring ? { breakerFiring: egressDecision.breakerFiring } : {}),
        ...(egressDecision.speakLeastWinner
          ? { yieldedTo: egressDecision.speakLeastWinner }
          : {}),
        ...(egressDecision.errorStage ? { errorStage: egressDecision.errorStage } : {}),
      });
      await eventBus.emit('participation.egress', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        reservationId: decision.reservation.reservationId,
        outcome: 'settled',
        action: result.appraisal.action,
        leaseOutcome: egressDecision.outcome,
        ...(egressDecision.declineReason ? { declineReason: egressDecision.declineReason } : {}),
        ...(egressDecision.drawOutcome ? { drawOutcome: egressDecision.drawOutcome } : {}),
        ...(egressDecision.breakerState ? { breakerState: egressDecision.breakerState } : {}),
        ...(egressDecision.breakerFiring ? { breakerFiring: egressDecision.breakerFiring } : {}),
        ...(egressDecision.speakLeastWinner
          ? { yieldedTo: egressDecision.speakLeastWinner }
          : {}),
        ...(egressDecision.errorStage ? { errorStage: egressDecision.errorStage } : {}),
        timestamp: nowMonotonicMs(),
      });
    } catch (egressError) {
      // Belt-and-braces: the egress phase is designed to fail closed internally;
      // this guard ensures nothing here can break message observation.
      const errorText = toErrorMessage(egressError);
      log.warn('Participation egress-lease phase failed', {
        channelId: candidate.channelId,
        messageId: candidate.sourceMessageId,
        error: errorText,
      });
      safeguardAuditTrail.append('participation.egress.error', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        reservationId: decision.reservation.reservationId,
        error: errorText,
      });
      // Content-free bus event: the forensic error text stays on the audit trail
      // (§19 do-not-log list); the bus carries only the failed-outcome shape.
      await eventBus.emit('participation.egress', {
        channelId: candidate.channelId,
        sourceMessageId: candidate.sourceMessageId,
        trigger: candidate.trigger,
        reservationId: decision.reservation.reservationId,
        outcome: 'error',
        timestamp: nowMonotonicMs(),
      });
    }
  };

  /**
   * Observe one ambient group-room message through the shared social pipeline.
   * Discord notifications and request/response channel plugins must converge
   * here so memory scheduling, participation appraisal, fatigue, reservations,
   * and egress arbitration do not depend on the transport adapter.
   */
  const observeGroupMessage = async (
    message: SubstrateMessage,
    observedAuditEvent: 'discord.message.observed' | 'gateway.message.observed',
  ): Promise<void> => {
    await agentLoop.observeMessage(message);
    safeguardAuditTrail.append(observedAuditEvent, {
      ...(observedAuditEvent === 'gateway.message.observed' ? { route: 'handle' } : {}),
      channelId: message.channelId,
      messageId: message.id,
      authorId: message.authorId,
    });
    // psfn-framework-qvwem: observed memory scheduling (a slow background-model
    // extraction) runs on its own per-channel lane and is NEVER awaited here,
    // so observing a line returns once it is journaled and the participation
    // gate has run. The lane preserves per-channel order, audits every outcome,
    // and its enqueue promise never rejects; shutdown drains it.
    if (observedGroupMemoryLane) void observedGroupMemoryLane.enqueue(message);
    if (!passiveNameCandidateBuilder) {
      return;
    }
    try {
      const decision = await passiveNameCandidateBuilder.build(message);
      if (decision.status === 'created') {
        const { candidate } = decision;
        recordParticipationOutcome('participation.candidate.created', {
          channelId: candidate.channelId,
          sourceMessageId: candidate.sourceMessageId,
          trigger: candidate.trigger,
          matchedName: candidate.matchedName,
          matchedDirectAddress: candidate.matchedDirectAddress,
          precedingContextCount: candidate.precedingContext.length,
        });
        await eventBus.emit('participation.candidate', {
          channelId: candidate.channelId,
          sourceMessageId: candidate.sourceMessageId,
          outcome: 'created',
          trigger: candidate.trigger,
          matchedDirectAddress: candidate.matchedDirectAddress,
          precedingContextCount: candidate.precedingContext.length,
          timestamp: nowMonotonicMs(),
        });
        if (candidate.trigger === 'direct_mention' || candidate.trigger === 'passive_name') {
          // A summons refreshes membership the companion already holds; whether
          // it may OPEN membership is owner policy (openOn.*Summons), so an
          // ignored mention does not by itself start spending appraisals.
          await recordRoomParticipationDisposition({
            channelId: candidate.channelId,
            channelType: candidate.channelType,
            disposition: candidate.trigger === 'direct_mention'
              ? 'direct_summons'
              : 'passive_summons',
            sourceMessageId: candidate.sourceMessageId,
            sourceTimestampMs: candidate.triggerTimestampMs,
            authorIsMachine: candidate.triggerAuthorIsMachine,
            ...(message.isDirectMessage === undefined
              ? {}
              : { isDirectMessage: message.isDirectMessage }),
          });
        }
        if (reservationPhase) {
          await reserveAndAppraiseCandidate(candidate, reservationPhase);
        } else if (roomParticipationLease) {
          // The verdict moves the lease that the room's next line is judged by.
          await appraiseParticipationCandidate(candidate);
        } else if (participationAppraiser) {
          appraiseBesideObservation(candidate);
        }
        return;
      }
      safeguardAuditTrail.append('participation.candidate.suppressed', {
        channelId: decision.channelId,
        sourceMessageId: decision.sourceMessageId,
        reason: decision.reason,
        ...(decision.trigger ? { trigger: decision.trigger } : {}),
      });
      await eventBus.emit('participation.candidate', {
        channelId: decision.channelId,
        sourceMessageId: decision.sourceMessageId,
        outcome: 'suppressed',
        suppressionReason: decision.reason,
        ...(decision.trigger ? { trigger: decision.trigger } : {}),
        timestamp: nowMonotonicMs(),
      });
    } catch (candidateError) {
      const errorText = toErrorMessage(candidateError);
      log.warn('Passive-name candidate gate failed', {
        channelId: message.channelId,
        messageId: message.id,
        error: errorText,
      });
      safeguardAuditTrail.append('participation.candidate.error', {
        channelId: message.channelId,
        messageId: message.id,
        error: errorText,
      });
      await eventBus.emit('participation.candidate', {
        channelId: message.channelId,
        sourceMessageId: message.id,
        outcome: 'error',
        timestamp: nowMonotonicMs(),
      });
    }
  };

  const pruneDuplicateCaches = (now: number): void => {
    const minTimestamp = now - DUPLICATE_MESSAGE_WINDOW_MS;
    for (const [key, cached] of recentHandleResponses.entries()) {
      if (cached.completedAt < minTimestamp) {
        recentHandleResponses.delete(key);
      }
    }
    for (const [key, seenAt] of recentDiscordMessages.entries()) {
      if (seenAt < minTimestamp) {
        recentDiscordMessages.delete(key);
      }
    }
    failedDiscordDeliveries.prune(minTimestamp);
    for (const [key, seenAt] of recentCompanionMessages.entries()) {
      if (seenAt < minTimestamp) {
        recentCompanionMessages.delete(key);
      }
    }
  };

  // No conversational message is ever dropped: if the agent is busy we wait
  // for idle and try again, indefinitely and loudly. A wedged agent surfaces
  // as repeated warnings in the journal, never as silent message loss.
  const promptWhenIdle = async (
    message: SubstrateMessage,
    deliveryLifecycle?: {
      recoveredResponse?: AgentResponse;
      finalizeDelivery(response: AgentResponse): Promise<void>;
    },
    turnControl?: MessageHandlerOptions,
    busyWaitMs?: number,
  ): Promise<AgentResponse> => {
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt += 1) {
      try {
        if (deliveryLifecycle) {
          return await agentLoop.handleMessage(message, deliveryLifecycle, turnControl);
        }
        return turnControl
          ? await agentLoop.handleMessage(message, undefined, turnControl)
          : await agentLoop.handleMessage(message);
      } catch (err) {
        // q2kao: every busy/preempted variant ("Agent is already processing."
        // included), not only "...already processing a prompt".
        if (!isAgentProcessingPromptError(err)) throw err;
        log.warn('Agent busy; holding the message until in-flight work finishes', {
          channelId: message.channelId,
          messageId: message.id,
          attempt,
        });
        if (busyWaitMs === undefined) {
          await agentLoop.waitForIdle();
          continue;
        }
        const remainingMs = startedAt + busyWaitMs - Date.now();
        if (remainingMs <= 0) throw new InboundReplyBusyTimeoutError(Date.now() - startedAt);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const idle = await Promise.race([
          agentLoop.waitForIdle().then(() => true),
          new Promise<false>(resolveTimeout => {
            timer = setTimeout(() => resolveTimeout(false), remainingMs);
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        if (!idle) throw new InboundReplyBusyTimeoutError(Date.now() - startedAt);
      }
    }
  };

  // Messages that arrive while a turn is in flight queue here and are
  // bundled — same channel, same author, contiguous — into a single turn, so
  // a burst of operator messages gets one reply that has seen all of them.
  const discordPromptQueue: QueuedDiscordMessage[] = [];
  let discordPumpActive = false;

  const takeNextDiscordBundle = (): QueuedDiscordMessage[] => {
    const first = discordPromptQueue.shift();
    if (!first) return [];
    const bundle = [first];
    if (first.retryDelivery || first.completion) return bundle;
    let index = 0;
    while (index < discordPromptQueue.length) {
      const entry = discordPromptQueue[index];
      if (!entry) break;
      if (entry.retryDelivery || entry.completion) break;
      if (entry.message.channelId === first.message.channelId) {
        if (entry.message.authorId !== first.message.authorId) break;
        bundle.push(entry);
        discordPromptQueue.splice(index, 1);
        continue;
      }
      index += 1;
    }
    return bundle;
  };

  const bundleDiscordMessages = (entries: readonly QueuedDiscordMessage[]): SubstrateMessage => {
    if (entries.length === 0) {
      throw new Error('bundleDiscordMessages called with empty entries');
    }
    const firstEntry = entries[0];
    if (entries.length === 1) {
      if (!firstEntry) throw new Error('bundleDiscordMessages could not resolve first entry');
      return firstEntry.message;
    }
    const messages = entries.map((entry) => entry.message);
    const newest = messages[messages.length - 1];
    if (!newest) {
      throw new Error('bundleDiscordMessages could not resolve newest message');
    }
    return {
      ...newest,
      content: messages
        .map((entry) => entry.content)
        .filter((content) => content.trim().length > 0)
        .join('\n'),
      attachments: messages.flatMap((entry) => entry.attachments ?? []),
    };
  };

  const assertGatewayConnected = (): void => {
    if (!gateway.isConnected()) throw new GatewayConnectionLostError();
  };

  /**
   * A reply that an earlier attempt finished but did not get to the person is
   * sent as it was recorded. Its attachments are not: sending them later needs a
   * new egress authorization, which is part of the turn pipeline. The person is told.
   */
  const answerDiscordMessage = async (message: SubstrateMessage): Promise<AgentResponse> => {
    const recordedReply = message.routing?.redelivered
      ? agentLoop.findRecordedReply(message.channelId, message.id)
      : null;
    if (recordedReply === null) {
      // Waits before anything of it is on record: a turn that is refused as busy and tried again records it twice.
      return await promptWhenIdle(message, undefined, { waitWhileBusy: true });
    }
    const { content, attachmentNames } = recordedReply;
    if (attachmentNames.length > 0) {
      const details = { channelId: message.channelId, messageId: message.id, attachmentNames };
      log.error('Recorded reply is sent without its attachments', details);
      safeguardAuditTrail.append('discord.message.recorded_attachments_lost', details);
    }
    return {
      content: attachmentNames.length > 0
        ? `${content}\n\n${DISCORD_DELIVERY_FAILURE_NOTICE}`
        : content,
      channelId: message.channelId,
      metadata: { model: 'recorded-reply', inputTokens: 0, outputTokens: 0, durationMs: 0 },
    };
  };

  const pumpDiscordQueue = async (): Promise<void> => {
    if (discordPumpActive) return;
    discordPumpActive = true;
    try {
      while (discordPromptQueue.length > 0) {
        const entries = takeNextDiscordBundle();
        if (entries.length === 0) break;
        const message = bundleDiscordMessages(entries);
        const dequeuedMonotonicAtMs = nowMonotonicMs();
        for (const entry of entries) {
          void emitTurnPerformance(eventBus, {
            traceId: entry.message.id,
            turnId: entry.message.id,
            requestId: entry.message.id,
            companionId,
            channelId: entry.message.channelId,
            channelType: entry.message.channelType,
            stage: 'channel_queue_wait',
            monotonicAtMs: dequeuedMonotonicAtMs,
            durationMs: Math.max(0, dequeuedMonotonicAtMs - entry.enqueuedMonotonicAtMs),
            queueDepth: discordPromptQueue.length,
          }).catch(error => log.warn('Discord queue performance telemetry emit failed', {
            messageId: entry.message.id,
            error: toErrorMessage(error),
          }));
        }
        if (entries.length > 1) {
          const messageIds = entries.map((entry) => entry.message.id);
          log.info('Bundling discord messages that arrived during an in-flight turn', {
            channelId: message.channelId,
            messageIds,
          });
          safeguardAuditTrail.append('discord.message.bundled', {
            channelId: message.channelId,
            messageIds,
            count: entries.length,
          });
        }
        let completed = false;
        let failure: unknown;
        let replyStarted = false;
        let outcome: QueuedMessageOutcome = 'unanswered';
        const custody = entries.at(-1)?.custody;
        // The rows this attempt has to finish: one per message until the bundle is stored.
        let heldRows = entries.flatMap(entry => entry.custody ? [entry.custody] : []);
        let checkpoint = entries[0]?.retryDelivery;
        let deliveryStartedAt: number | null = null;
        const dedupeKeys = checkpoint?.dedupeKeys
          ?? entries.flatMap((entry) => entry.dedupeKey ? [entry.dedupeKey] : []);
        try {
          assertGatewayConnected();
          if (custody && entries.length > 1) {
            await deps.protectedMessageQueue?.absorbHandling(
              custody,
              message,
              heldRows.filter(row => row !== custody),
            );
            heldRows = [custody];
          }
          if (!checkpoint) {
            const response = await answerDiscordMessage(message);
            checkpoint = createDiscordDeliveryCheckpoint(response, dedupeKeys);
          }
          assertGatewayConnected();
          if (custody) {
            await deps.protectedMessageQueue?.markReplyBegun(custody);
            assertGatewayConnected();
          }
          replyStarted = true;
          outcome = 'reply_may_be_delivered';
          deliveryStartedAt = nowMonotonicMs();
          await deliverDiscordReply(message.channelId, checkpoint, {
            sendText: (channelId, content) => gateway.discordSend(channelId, content),
            sendMedia: (channelId, attachment) => gateway.discordSendMedia(channelId, attachment),
            onTextDelivered: (content) => {
              // An internal continuation can now suppress a replay
              // of the primary text even when later media delivery fails.
              outboundReplyGuard?.noteDelivered({
                channelId: message.channelId,
                content,
                sourceTurnId: message.id,
                senderKind: 'discord_inbound_reply',
              });
            },
          });
          completed = true;
          outcome = 'settled';
          // A delivered reply in a verified group room opens (or refreshes) the
          // bounded participation lease (jp36.5.5): the companion has just taken
          // part, so the next few ordinary follow-ups may be considered without
          // the room repeating its name. Direct messages and non-group channels
          // are filtered by the lease's own group classifier.
          await recordRoomParticipationDisposition({
            channelId: message.channelId,
            channelType: message.channelType,
            disposition: 'reply',
            sourceMessageId: message.id,
            sourceTimestampMs: message.timestamp.getTime(),
            authorIsMachine: message.routing?.authorIsMachineIntelligence === true,
            ...(message.isDirectMessage === undefined
              ? {}
              : { isDirectMessage: message.isDirectMessage }),
          });
        } catch (err) {
          failure = err;
          if (checkpoint && isReplyUndelivered(checkpoint, err)) outcome = 'unanswered';
          if (!gateway.isConnected()) {
            const details = {
              channelId: message.channelId,
              messageId: message.id,
              replyStarted,
              error: toErrorMessage(err),
            };
            log.warn('Gateway connection lost while handling a message', details);
            safeguardAuditTrail.append('discord.message.interrupted', details);
          } else {
            const notice = await handleDiscordTurnFailure({
              error: err,
              channelId: message.channelId,
              messageId: message.id,
              checkpoint,
              failedDeliveries: failedDiscordDeliveries,
              ports: {
                discordSend: (channelId, content) => gateway.discordSend(channelId, content),
                audit: safeguardAuditTrail,
                log,
              },
            });
            if (notice === 'told') outcome = 'settled';
            else if (notice === 'refused_for_good' && outcome === 'unanswered') outcome = 'refused';
          }
          if (!gateway.isConnected()) {
            if (outcome === 'unanswered') outcome = 'interrupted';
            else if (outcome === 'reply_may_be_delivered') outcome = 'interrupted_reply';
          }
        } finally {
          if (deliveryStartedAt !== null) {
            const deliveryCompletedAt = nowMonotonicMs();
            void emitTurnPerformance(eventBus, {
              traceId: message.id,
              turnId: message.id,
              requestId: message.id,
              companionId,
              channelId: message.channelId,
              channelType: message.channelType,
              stage: 'outbound_delivery',
              monotonicAtMs: deliveryCompletedAt,
              durationMs: Math.max(0, deliveryCompletedAt - deliveryStartedAt),
            }).catch(error => log.warn('Discord delivery performance telemetry emit failed', {
              messageId: message.id,
              error: toErrorMessage(error),
            }));
          }
          finalizeDiscordDelivery({
            dedupeKeys,
            completed,
            inFlight: inFlightDiscordMessages,
            failedDeliveries: failedDiscordDeliveries,
            recent: recentDiscordMessages,
            finishedAt: Date.now(),
          });
          // Only now, with the dedupe keys cleared, may the queue offer it again.
          const completion = entries[0]?.completion;
          if (completion) {
            if (outcome === 'unanswered') completion.reject(failure);
            else completion.resolve(outcome);
          } else {
            for (const row of heldRows) {
              await deps.protectedMessageQueue?.finishHandling(row, outcome).catch(error => {
                log.error('End of a Discord message could not be stored on the durable queue', {
                  channelId: row.message.channelId,
                  messageId: row.message.id,
                  outcome,
                  error: toErrorMessage(error),
                });
              });
            }
          }
        }
      }
    } finally {
      discordPumpActive = false;
    }
  };

  gateway.onHandleMessage(async (message: SubstrateMessage, turnControl?: MessageHandlerOptions) => {
    const dedupeKey = buildMessageDedupKey('handle', message);
    const now = Date.now();
    pruneDuplicateCaches(now);
    if (dedupeKey) {
      const cached = recentHandleResponses.get(dedupeKey);
      if (cached && now - cached.completedAt < DUPLICATE_MESSAGE_WINDOW_MS) {
        log.warn('Dropping duplicate gateway handle message; reusing cached response', {
          channelId: message.channelId,
          messageId: message.id,
          dedupeWindowMs: DUPLICATE_MESSAGE_WINDOW_MS,
        });
        safeguardAuditTrail.append('gateway.message.duplicate', {
          route: 'handle',
          channelId: message.channelId,
          messageId: message.id,
          disposition: 'cached',
        });
        return cached.response;
      }
      const inFlight = inFlightHandleMessages.get(dedupeKey);
      if (inFlight) {
        log.warn('Dropping duplicate gateway handle message; awaiting in-flight response', {
          channelId: message.channelId,
          messageId: message.id,
        });
        safeguardAuditTrail.append('gateway.message.duplicate', {
          route: 'handle',
          channelId: message.channelId,
          messageId: message.id,
          disposition: 'in_flight',
        });
        return inFlight;
      }
    }

    const processMessage = async (): Promise<AgentResponse> => {
      trackSessionActivity(message);
      if (message.routing?.responseMode === 'observe') {
        await observeGroupMessage(message, 'gateway.message.observed');
        return {
          content: '',
          channelId: message.channelId,
          metadata: {
            model: 'observation-only',
            inputTokens: 0,
            outputTokens: 0,
            durationMs: 0,
          },
        };
      }
      log.info('Message received', { channelId: message.channelId, channelType: message.channelType });
      const routingDecision = satelliteRouting.evaluateDelegation(
        message,
        config,
        resolveCompanionIdFromConfig(config),
      );
      if (routingDecision?.isSatellite) {
        safeguardAuditTrail.append('satellite.routing.decision', {
          channelId: message.channelId,
          messageId: message.id,
          delegated: routingDecision.delegate,
          reason: routingDecision.reason,
          connectionId: routingDecision.routing?.connectionId,
          sessionId: routingDecision.routing?.sessionId,
          turnId: routingDecision.routing?.turnId,
          siteId: routingDecision.routing?.siteId,
          satelliteId: routingDecision.routing?.satelliteId,
        });
      }

      if (routingDecision?.delegate) {
        try {
          const delegated = await shardManager.delegateSatelliteSession({
            message,
            routing: routingDecision.routing,
          });
          safeguardAuditTrail.append('satellite.routing.delegated', {
            channelId: message.channelId,
            messageId: message.id,
            shardId: delegated.shardId,
            connectionId: routingDecision.routing?.connectionId,
            sessionId: routingDecision.routing?.sessionId,
            turnId: routingDecision.routing?.turnId,
            siteId: routingDecision.routing?.siteId,
            satelliteId: routingDecision.routing?.satelliteId,
          });
          return {
            content: delegated.content,
            channelId: message.channelId,
            metadata: {
              model: delegated.model,
              inputTokens: delegated.inputTokens,
              outputTokens: delegated.outputTokens,
              durationMs: delegated.durationMs,
            },
          };
        } catch (error) {
          const delegationError = toErrorMessage(error);
          safeguardAuditTrail.append('satellite.routing.fallback', {
            channelId: message.channelId,
            messageId: message.id,
            reason: 'delegation_error',
            error: delegationError,
            connectionId: routingDecision.routing?.connectionId,
            sessionId: routingDecision.routing?.sessionId,
            turnId: routingDecision.routing?.turnId,
          });
          log.warn('Satellite delegation failed; falling back to primary path', {
            channelId: message.channelId,
            error: delegationError,
          });
        }
      }

      if (routingDecision?.isSatellite) {
        safeguardAuditTrail.append('satellite.routing.primary', {
          channelId: message.channelId,
          messageId: message.id,
          reason: routingDecision.reason,
          connectionId: routingDecision.routing?.connectionId,
          sessionId: routingDecision.routing?.sessionId,
          turnId: routingDecision.routing?.turnId,
          siteId: routingDecision.routing?.siteId,
          satelliteId: routingDecision.routing?.satelliteId,
        });
      }

      // mmo9.6.1: forward the voice turn's cancellation identity + AbortSignal
      // so a barge-in `voice.stream.cancel` aborts this specific in-flight turn.
      return agentLoop.handleMessage(message, undefined, turnControl);
    };

    const execution = processMessage();
    if (dedupeKey) {
      inFlightHandleMessages.set(dedupeKey, execution);
    }

    try {
      const response = await execution;
      if (dedupeKey) {
        recentHandleResponses.set(dedupeKey, {
          completedAt: Date.now(),
          response,
        });
      }
      return response;
    } finally {
      if (dedupeKey) {
        inFlightHandleMessages.delete(dedupeKey);
      }
    }
  });

  const handleDiscordMessage = async (
    message: SubstrateMessage,
    drained?: QueuedCompanionMessage,
  ): Promise<QueuedMessageOutcome | undefined> => {
    if (!drained
      && await deps.protectedMessageQueue?.enqueueIfUnavailable(message)) {
      log.info('Durably queued Discord message during protected companion time', {
        channelId: message.channelId,
        messageId: message.id,
      });
      return;
    }
    const dedupeKey = buildMessageDedupKey('discord', message);
    const now = Date.now();
    pruneDuplicateCaches(now);
    const retryDelivery = dedupeKey ? failedDiscordDeliveries.find(dedupeKey) : undefined;
    if (dedupeKey) {
      const seenAt = recentDiscordMessages.get(dedupeKey);
      if (seenAt && now - seenAt < DUPLICATE_MESSAGE_WINDOW_MS) {
        log.warn('Dropping duplicate discord notification message', {
          channelId: message.channelId,
          messageId: message.id,
          dedupeWindowMs: DUPLICATE_MESSAGE_WINDOW_MS,
        });
        safeguardAuditTrail.append('gateway.message.duplicate', {
          route: 'discord',
          channelId: message.channelId,
          messageId: message.id,
          disposition: 'cached',
        });
        return;
      }
      const deliveryKeys = retryDelivery?.dedupeKeys ?? [dedupeKey];
      if (deliveryKeys.some((key) => inFlightDiscordMessages.has(key))) {
        log.warn('Dropping duplicate discord notification message while first copy is in-flight', {
          channelId: message.channelId,
          messageId: message.id,
        });
        safeguardAuditTrail.append('gateway.message.duplicate', {
          route: 'discord',
          channelId: message.channelId,
          messageId: message.id,
          disposition: 'in_flight',
        });
        return;
      }
      for (const key of deliveryKeys) {
        inFlightDiscordMessages.add(key);
      }
    }

    // Deserialize Date if it came as string
    if (typeof message.timestamp === 'string') {
      message.timestamp = new Date(message.timestamp);
    }

    const isObservationOnly = message.routing?.responseMode === 'observe';

    if (isObservationOnly) {
      let completed = false;
      try {
        trackSessionActivity(message);
        await observeGroupMessage(message, 'discord.message.observed');
        completed = true;
      } catch (err) {
        const errorText = toErrorMessage(err);
        log.error('Error handling message', {
          channelId: message.channelId,
          messageId: message.id,
          error: errorText,
        });
        safeguardAuditTrail.append('discord.message.error', {
          channelId: message.channelId,
          messageId: message.id,
          error: errorText,
        });
        if (drained) throw err;
      } finally {
        if (dedupeKey) {
          inFlightDiscordMessages.delete(dedupeKey);
          if (completed) {
            recentDiscordMessages.set(dedupeKey, Date.now());
          }
        }
      }
      return;
    }

    // A person's message stays on the durable queue until it is settled, so the
    // next process answers it when this one stops first (psfn-framework-pj8v1).
    let custody = drained;
    if (!custody
      && deps.protectedMessageQueue
      && message.routing?.authorIsMachineIntelligence !== true) {
      try {
        custody = await deps.protectedMessageQueue.acceptHandling(message) ?? undefined;
      } finally {
        if (!custody) {
          for (const key of retryDelivery?.dedupeKeys ?? (dedupeKey ? [dedupeKey] : [])) {
            inFlightDiscordMessages.delete(key);
          }
        }
      }
      if (!custody) {
        log.warn('Dropping duplicate discord notification message that is on the durable queue', {
          channelId: message.channelId,
          messageId: message.id,
        });
        safeguardAuditTrail.append('gateway.message.duplicate', {
          route: 'discord',
          channelId: message.channelId,
          messageId: message.id,
          disposition: 'queued',
        });
        return;
      }
    }

    trackSessionActivity(message);
    const enqueuedMonotonicAtMs = nowMonotonicMs();
    void emitTurnPerformance(eventBus, {
      traceId: message.id,
      turnId: message.id,
      requestId: message.id,
      companionId,
      channelId: message.channelId,
      channelType: message.channelType,
      stage: 'transport_received',
      monotonicAtMs: enqueuedMonotonicAtMs,
    }).catch(error => log.warn('Discord transport performance telemetry emit failed', {
      messageId: message.id,
      error: toErrorMessage(error),
    }));
    let resolveCompletion: ((outcome: QueuedMessageOutcome) => void) | undefined;
    let rejectCompletion: ((error: unknown) => void) | undefined;
    const completion = drained
      ? new Promise<QueuedMessageOutcome>((resolve, reject) => {
          resolveCompletion = resolve;
          rejectCompletion = reject;
        })
      : undefined;
    discordPromptQueue.push({
      message,
      dedupeKey,
      enqueuedMonotonicAtMs,
      ...(retryDelivery ? { retryDelivery } : {}),
      ...(custody ? { custody } : {}),
      ...(resolveCompletion && rejectCompletion
        ? { completion: { resolve: resolveCompletion, reject: rejectCompletion } }
        : {}),
    });
    // The pump owns reply delivery, error reporting, and dedupe bookkeeping
    // for everything queued. Notification receipt must not await backend turn
    // work such as memory retrieval or model generation.
    void pumpDiscordQueue().catch((err: unknown) => {
      rejectCompletion?.(err);
      log.error('Discord message pump failed', {
        channelId: message.channelId,
        messageId: message.id,
        error: toErrorMessage(err),
      });
    });
    return await completion;
  };
  gateway.onDiscordMessage(async message => {
    const attachments = message.attachments ?? [];
    log.info('Message received', {
      channelId: message.channelId,
      attachmentCount: attachments.length,
      attachmentTypes: attachments.map((attachment) => attachment.contentType),
      attachmentNames: attachments.map((attachment) => attachment.name),
      responseMode: message.routing?.responseMode ?? 'respond',
    });
    await handleDiscordMessage(message);
  });
  deps.protectedMessageQueue?.setDeliverer(queued => handleDiscordMessage(
    queued.attempts > 1
      ? { ...queued.message, routing: { ...queued.message.routing, redelivered: true } }
      : queued.message,
    queued,
  ));

  // ── Inter-companion channel lane (sprint 10, W6) ──
  // Inbound peer messages run the NORMAL turn pipeline (fatigue, trust,
  // extraction) via agentLoop.handleMessage; the reply — when there is one —
  // goes back through the gateway's companion lane addressed to the same
  // channel, so the peer receives it as its own ordinary inbound turn. A
  // Before generation, correlated ICP turns reuse the participation appraiser
  // to choose reply/no-reply. Fatigue remains a downstream safety bound; it is
  // not the semantic conversation terminator. No side-channel dispatch.
  const companionPromptQueue: SubstrateMessage[] = [];
  let companionPumpActive = false;

  const buildCompanionReplyDeliveryLifecycle = (
    message: SubstrateMessage,
    recoveredResponse?: AgentResponse,
    previousObservation?: IcpDeliveryObservation | null,
    sourceAlreadyPersisted = false,
  ) => createCompanionReplyDeliveryLifecycle({
    message,
    ...(recoveredResponse ? { recoveredResponse } : {}),
    ...(previousObservation !== undefined ? { previousObservation } : {}),
    ...(sourceAlreadyPersisted ? { sourceAlreadyPersisted: true } : {}),
    agent: agentLoop,
    gateway,
    ...(companionAuthorName ? { authorName: companionAuthorName } : {}),
    log,
    localCompanionId,
    getDisclosureLineage: () => agentLoop.getCurrentTurnDisclosureLineage(),
  });

  const promptCompanionWhenIdle = async (
    message: SubstrateMessage,
    deliveryLifecycle?: ReturnType<typeof buildCompanionReplyDeliveryLifecycle>,
  ): Promise<AgentResponse> => {
    const precomputedNoReplyDisposition = deliveryLifecycle?.recoveredResponse
      ? undefined
      : await resolveInboundIcpNoReplyDisposition(message);
    return await promptWhenIdle(
      message,
      deliveryLifecycle,
      precomputedNoReplyDisposition ? { precomputedNoReplyDisposition } : undefined,
      companionReplyBusyWaitMs,
    );
  };

  const pumpCompanionQueue = async (): Promise<void> => {
    if (companionPumpActive) return;
    companionPumpActive = true;
    try {
      while (companionPromptQueue.length > 0) {
        const message = companionPromptQueue.shift()!;
        const dedupeKey = buildMessageDedupKey('companion', message);
        let completed = false;
        let failureReason: CompanionDeliveryFailureReason = 'processing_failed';
        try {
          const correlatedDeliveryLifecycle = message.routing?.icpCorrelation
            ? buildCompanionReplyDeliveryLifecycle(message)
            : undefined;
          const response = await promptCompanionWhenIdle(message, correlatedDeliveryLifecycle);
          await correlatedDeliveryLifecycle?.markTurnCompleted();
          if (response.attachments?.length) {
            // The companion lane carries text only for now; surface the drop
            // loudly instead of silently losing media.
            log.warn('Companion lane reply attachments are not deliverable; dropping media', {
              channelId: message.channelId,
              attachmentCount: response.attachments.length,
            });
          }
          if (!correlatedDeliveryLifecycle && response.content.trim()) {
            failureReason = 'reply_delivery_failed';
            await gateway.companionSend(
              message.channelId,
              response.content,
              companionAuthorName,
              message.id,
            );
          }
          completed = true;
        } catch (err) {
          const busyTimeoutCorrelation = err instanceof InboundReplyBusyTimeoutError
            ? message.routing?.icpCorrelation
            : undefined;
          if (busyTimeoutCorrelation) {
            // q2kao: the reply never started, so nothing will answer the
            // sibling; end the conversation with a typed reason instead of
            // leaving it active. Ordinary failures keep the sender-retry path.
            try {
              await gateway.companionEndIcpEpisodeActivity({
                conversationId: busyTimeoutCorrelation.conversationId,
                reasonCode: 'recipient_busy_timeout',
              });
            } catch (endError) {
              log.error('Failed to end an ICP conversation after the reply busy wait expired', {
                channelId: message.channelId,
                messageId: message.id,
                error: toErrorMessage(endError),
              });
            }
          }
          await handleCompanionTurnFailure({
            error: err,
            channelId: message.channelId,
            messageId: message.id,
            failureReason,
            ports: {
              companionReportFailure: (reportParams) => gateway.companionReportFailure(reportParams),
              audit: safeguardAuditTrail,
              log,
            },
          });
        } finally {
          finalizeCompanionDelivery({
            dedupeKey,
            completed,
            inFlight: inFlightCompanionMessages,
            recent: recentCompanionMessages,
            finishedAt: Date.now(),
          });
        }
      }
    } finally {
      companionPumpActive = false;
    }
  };

  gateway.onCompanionMessage(async (message: SubstrateMessage) => {
    const dedupeKey = buildMessageDedupKey('companion', message);
    const now = Date.now();
    pruneDuplicateCaches(now);
    if (dedupeKey) {
      const seenAt = recentCompanionMessages.get(dedupeKey);
      if ((seenAt && now - seenAt < DUPLICATE_MESSAGE_WINDOW_MS)
        || inFlightCompanionMessages.has(dedupeKey)) {
        log.warn('Dropping duplicate companion notification message', {
          channelId: message.channelId,
          messageId: message.id,
        });
        safeguardAuditTrail.append('gateway.message.duplicate', {
          route: 'companion',
          channelId: message.channelId,
          messageId: message.id,
          disposition: inFlightCompanionMessages.has(dedupeKey) ? 'in_flight' : 'cached',
        });
        return;
      }
      // Own the deterministic envelope before any async durable lookup. A
      // concurrent arrival must never capture the same stale observation and
      // independently replay delivery/post-turn work.
      inFlightCompanionMessages.add(dedupeKey);
    }
    let handedToPump = false;
    try {
      if (message.routing?.humanRelay?.responseCapsule) {
        await openSourceHumanRelayReturn({
          message,
          localCompanionId,
          nowMs: Date.now(),
          replayGuard: sourceHumanRelayReplayGuard,
          deliver: (channelId, exactContent) => gateway.discordSend(channelId, exactContent),
        });
        safeguardAuditTrail.append('human_relay.response.delivered', {
          channelId: message.routing.humanRelay.requestCapsule.source.channelId,
          responseId: message.routing.humanRelay.responseCapsule.responseId,
          requestCapsuleId: message.routing.humanRelay.requestCapsule.capsuleId,
        });
        return;
      }
      if (message.routing?.humanRelay) {
        const targetAuthorization = await openTargetHumanRelayRequest({
          message,
          localCompanionId,
          nowMs: Date.now(),
          replayGuard: targetHumanRelayReplayGuard,
        });
        message.routing.humanRelay = { ...message.routing.humanRelay, targetAuthorization };
      }
      let recordedSource: RecordedCompanionSourceMessage | null;
      try {
        normalizeTransportTimestamp(message);
        // Looked for in the whole conversation: a repeated delivery carries a new
        // time, so the time of this one does not say how old the first one is.
        recordedSource = await agentLoop.findRecordedCompanionSourceMessage(
          message.channelId,
          message.id,
        );
        if (recordedSource && (recordedSource.correlation || message.routing?.icpCorrelation)) {
          bindRecordedCompanionSourceEnvelope(message, recordedSource);
        }
      } catch (error) {
        const errorText = toErrorMessage(error);
        log.error('Failed to read durable companion message dedupe state', {
          channelId: message.channelId,
          messageId: message.id,
          error: errorText,
        });
        safeguardAuditTrail.append('companion.message.durable_dedupe_error', {
          channelId: message.channelId,
          messageId: message.id,
          error: errorText,
        });
        try {
          await gateway.companionReportFailure({
            channelId: message.channelId,
            messageId: message.id,
            reason: 'processing_failed',
          });
        } catch (reportError) {
          const reportErrorText = toErrorMessage(reportError);
          log.error('Failed to report durable companion dedupe lookup failure', {
            channelId: message.channelId,
            messageId: message.id,
            error: reportErrorText,
          });
          safeguardAuditTrail.append('companion.message.failure_report_error', {
            channelId: message.channelId,
            messageId: message.id,
            reason: 'processing_failed',
            error: reportErrorText,
          });
        }
        return;
      }
      if (recordedSource) {
        if (message.routing?.icpCorrelation) {
          const recordedReply = await agentLoop.findRecordedIcpInitiation(
            message.channelId,
            message.id,
            recordedSource.timestampMs,
          );
          const deliveryObservation = await agentLoop.findIcpDeliveryObservation(
            message.channelId,
            message.id,
            recordedSource.timestampMs,
          );
          if (deliveryObservation?.turnCompleted) {
            // The same source id already completed its ordinary delivery-gated
            // turn; fall through to the durable duplicate audit below.
          } else if (recordedReply || deliveryObservation?.recoveryResponse) {
            const recoveryResponse = deliveryObservation?.recoveryResponse
              ?? recordedReply?.recoveryResponse;
            if (!recoveryResponse?.metadata.icpCorrelation) {
              throw new Error('Durable ICP recovery response is missing correlation');
            }
            const parsedRecoveryResponse = parseIcpRecoveryResponse(recoveryResponse, {
              label: 'Durable companion recovery response',
              expectedChannelId: message.channelId,
              expectedSourceMessageId: message.id,
            });
            const recoveryCorrelation = parseIcpConversationCorrelation(
              parsedRecoveryResponse.metadata.icpCorrelation,
            );
            const recordedReplyCorrelation = recordedReply
              ? parseIcpConversationCorrelation(recordedReply.correlation)
              : null;
            if (recordedReplyCorrelation
              && JSON.stringify(recordedReplyCorrelation) !== JSON.stringify(recoveryCorrelation)) {
              throw new Error('Durable ICP recovery sources disagree on reply lineage');
            }
            if (!recordedSource.correlation) {
              throw new Error('Durable companion source is missing ICP correlation');
            }
            assertCompanionRecoveryLineage(
              recordedSource.correlation,
              recoveryCorrelation,
              message.id,
            );
            assertIcpRecoveryStatusBinding(
              deliveryObservation?.status,
              parsedRecoveryResponse,
              'Durable ICP recovery',
            );
            bindCompanionRecoveryCorrelation(
              message,
              recoveryCorrelation,
            );
            const lifecycle = buildCompanionReplyDeliveryLifecycle(
              message,
              parsedRecoveryResponse,
              deliveryObservation,
            );
            await promptCompanionWhenIdle(message, lifecycle);
            await lifecycle.markTurnCompleted();
            return;
          } else {
            const lifecycle = buildCompanionReplyDeliveryLifecycle(
              message,
              undefined,
              deliveryObservation,
              true,
            );
            await promptCompanionWhenIdle(message, lifecycle);
            await lifecycle.markTurnCompleted();
            return;
          }
        }
        log.warn('Dropping restart-replayed companion notification already present in L0', {
          channelId: message.channelId,
          messageId: message.id,
        });
        safeguardAuditTrail.append('gateway.message.duplicate', {
          route: 'companion',
          channelId: message.channelId,
          messageId: message.id,
          disposition: 'durable',
        });
        return;
      }

      log.info('Companion message received', {
        channelId: message.channelId,
        authorId: message.authorId,
      });
      safeguardAuditTrail.append('companion.message.received', {
        channelId: message.channelId,
        messageId: message.id,
        authorId: message.authorId,
      });

      trackSessionActivity(message);
      companionPromptQueue.push(message);
      handedToPump = true;
      void pumpCompanionQueue().catch((err: unknown) => {
        log.error('Companion message pump failed', {
          channelId: message.channelId,
          messageId: message.id,
          error: toErrorMessage(err),
        });
      });
    } finally {
      if (dedupeKey && !handedToPump) inFlightCompanionMessages.delete(dedupeKey);
    }
  });

  gateway.onCompanionDeliveryFailure(async (notification) => {
    log.warn('Peer companion could not process or answer a delivered message', toRecordView(notification));
    safeguardAuditTrail.append('companion.message.delivery_failed', toRecordView(notification));
    const observation: SubstrateMessage = {
      id: `companion-delivery-failure:${notification.messageId}:${notification.reportingCompanionId}`,
      channelId: notification.channelId,
      channelType: 'companion',
      authorId: 'system:companion-delivery',
      authorName: 'Companion Delivery',
      content: `Message ${notification.messageId} could not be completed by companion `
        + `${notification.reportingCompanionId} (${notification.reason}).`,
      timestamp: new Date(notification.reportedAt),
      routing: {
        source: 'companion',
        responseMode: 'observe',
      },
    };
    try {
      trackSessionActivity(observation);
      await agentLoop.observeMessage(observation);
    } catch (err) {
      const errorText = toErrorMessage(err);
      log.error('Failed to record companion delivery failure observation', {
        channelId: notification.channelId,
        messageId: notification.messageId,
        error: errorText,
      });
      safeguardAuditTrail.append('companion.message.delivery_failure_observation_error', {
        channelId: notification.channelId,
        messageId: notification.messageId,
        error: errorText,
      });
    }
  });

  return {
    observedGroupMemory: observedGroupMemoryLane,
    icpTargetChannelInitiator: {
      ...createIcpTargetChannelInitiator({
        localCompanionId,
        agent: agentLoop,
        gateway: {
          sendInitiation: (input) => gateway.companionSendInitiation(input),
          consumeInitiationPermit: (input) => gateway.companionConsumeInitiationPermit(input),
        },
        ...(companionAuthorName ? { authorName: companionAuthorName } : {}),
      }),
      ...createIcpTargetChannelContinuation({
        localCompanionId,
        agent: agentLoop,
        gateway: {
          sendContinuation: (input) => gateway.companionSendContinuation(input),
          recordContinuationOutcome: async (input) => {
            await gateway.companionRecordDyadContinuationOutcome(input);
          },
        },
        ...(companionAuthorName ? { authorName: companionAuthorName } : {}),
      }),
    },
  };
}
