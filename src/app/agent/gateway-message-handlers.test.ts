import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentResponse,
  Attachment,
  SubstrateMessage,
  TurnID,
} from '../../shared/contracts/runtime.js';
import type { MessageHandlerOptions } from '../../shared/contracts/channel-prompt-port.js';
import type { SatelliteDelegationRoutingHint } from '../../core/agent/satellite-adapter-port.js';
import { createNoopSatelliteRoutingPort } from '../../core/agent/satellite-adapter-port.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  registerGatewayMessageHandlers,
  type EgressLeasePhasePort,
  type ObservedGroupMemorySchedulerPort,
  type ParticipationAppraiserPort,
  type PassiveNameCandidatePort,
  type ReservationPhasePort,
  type RoomParticipationLeasePort,
} from './gateway-message-handlers.js';
import type { EgressLeaseDecision } from '../../core/agent/arbiter/egress-lease-phase.js';
import {
  ROOM_EPISODE_CIRCUIT_BREAKER_ATTRIBUTION,
  ROOM_EPISODE_CIRCUIT_BREAKER_PROTECTED_CONDITION,
  ROOM_EPISODE_CIRCUIT_BREAKER_SUPPRESSED_ACTION,
  type RoomEpisodeCircuitBreakerFiring,
} from '../../core/agent/fatigue/room-episode-circuit-breaker.js';
import type {
  ParticipationAppraisalResult,
  ParticipationCandidate,
} from '../../core/participation/types.js';
import type { ReservationDecision } from '../../core/agent/arbiter/reservation-phase.js';
import type {
  RoomEpisodeSnapshot,
  SpeakingReservationSnapshot,
} from '../../core/agent/arbiter/speaking-arbiter-store-port.js';
import type {
  CompanionMessageDeliveryFailureNotification,
  CompanionMessageFailureReportParams,
} from '../../boundary/gateway/protocol.js';
import {
  deriveIcpTransportMessageId,
  type IcpConversationCorrelation,
} from '../../shared/contracts/icp-autonomy.js';
import type { RecordedCompanionSourceMessage } from '../../core/session/icp-delivery-recovery.js';
import { materializeGatewayAttachment } from '../../boundary/gateway/attachment-materialization.js';
import { EventBus } from '../../shared/event-bus.js';
import { ParentTurnContinuationBudgetExceededError } from '../../core/agent/turn-limits.js';
import { PassiveNameCandidateBuilder } from '../../core/participation/passive-name-candidate.js';
import { RoomParticipationLeaseCoordinator } from '../../core/participation/room-participation-lease-coordinator.js';
import { FakeRoomParticipationLeaseStore } from '../../test-support/room-participation-lease-store-fake.js';
import {
  createDefaultPassiveNameCandidateSettings,
  createDefaultRoomParticipationLeaseSettings,
  type RoomParticipationLeaseSettings,
} from '../../system/config/participation-config.js';
import type { SessionEntry } from '../../core/session/types.js';

function makeMessage(overrides?: Record<string, unknown>): SubstrateMessage {
  return {
    id: 'msg-1',
    channelId: 'api:test-channel',
    channelType: 'api',
    authorId: 'user-1',
    authorName: 'User',
    content: 'hello from api',
    timestamp: new Date('2026-03-02T00:00:00.000Z'),
    routing: {
      source: 'api',
    },
    ...overrides,
  } as SubstrateMessage;
}

function makeResponse(content: string): AgentResponse {
  return {
    content,
    channelId: 'discord:general',
    metadata: {
      model: 'test-model',
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 25,
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(overrides?: {
  eventBus?: EventBus;
  nowMonotonicMs?: () => number;
  icpHistory?: SessionEntry[];
  config?: SubstrateConfig;
  delegateSatelliteSession?: (request: {
    message: SubstrateMessage;
    routing?: SatelliteDelegationRoutingHint;
  }) => Promise<{
    shardId: string;
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
  }>;
  handleMessage?: (
    message: SubstrateMessage,
    deliveryLifecycle?: {
      recoveredResponse?: AgentResponse;
      sourceAlreadyPersisted?: true;
      finalizeDelivery(response: AgentResponse): Promise<void>;
    },
    turnControl?: {
      precomputedNoReplyDisposition?: {
        source: 'participation_appraiser';
        reasonCode: string;
        confidence: number;
        failClosed: boolean;
      };
    },
  ) => Promise<AgentResponse>;
  observeMessage?: (message: SubstrateMessage) => Promise<void>;
  waitForIdle?: () => Promise<void>;
  companionReplyBusyWaitMs?: number;
  observedGroupMemoryScheduler?: ObservedGroupMemorySchedulerPort;
  passiveNameCandidateBuilder?: PassiveNameCandidatePort;
  participationAppraiser?: ParticipationAppraiserPort;
  reservationPhase?: ReservationPhasePort;
  egressLeasePhase?: EgressLeasePhasePort;
  roomParticipationLease?: RoomParticipationLeasePort;
  discordSend?: (channelId: string, content: string) => Promise<void>;
  discordSendMedia?: (channelId: string, media: Attachment) => Promise<void>;
  companionSend?: (
    channelId: string,
    content: string,
    authorName?: string,
    correlationOrReplyToMessageId?: IcpConversationCorrelation | string,
  ) => Promise<{
    channelId: string;
    messageId: string;
    deliveredTo: string[];
    skippedOffline: string[];
  }>;
  companionSendInitiation?: (input: Record<string, unknown>) => Promise<any>;
  companionReportFailure?: (params: CompanionMessageFailureReportParams) => Promise<unknown>;
  findRecordedCompanionSourceMessage?: (
    channelId: string,
    sourceMessageId: string,
  ) => Promise<RecordedCompanionSourceMessage | null> | RecordedCompanionSourceMessage | null;
  findRecordedIcpInitiation?: (
    channelId: string,
    sourceMessageId: string,
  ) => Promise<{
    content: string;
    correlation: IcpConversationCorrelation;
    recoveryResponse: AgentResponse;
  } | null> | {
    content: string;
    correlation: IcpConversationCorrelation;
    recoveryResponse: AgentResponse;
  } | null;
  findIcpDeliveryObservation?: (
    channelId: string,
    sourceMessageId: string,
  ) => Promise<any> | any;
  recordIcpDeliveryObservation?: (observation: any) => Promise<void> | void;
  outboundReplyGuard?: {
    noteDelivered: ReturnType<typeof vi.fn>;
    evaluate: ReturnType<typeof vi.fn>;
  };
}) {
  let onHandleMessage:
    | ((message: SubstrateMessage) => Promise<AgentResponse>)
    | undefined;
  let onDiscordMessage:
    | ((message: SubstrateMessage) => void | Promise<void>)
    | undefined;
  let onCompanionMessage:
    | ((message: SubstrateMessage) => void | Promise<void>)
    | undefined;
  let onCompanionDeliveryFailure:
    | ((notification: CompanionMessageDeliveryFailureNotification) => void | Promise<void>)
    | undefined;

  const gateway = {
    onHandleMessage: vi.fn((handler: (message: SubstrateMessage) => Promise<AgentResponse>) => {
      onHandleMessage = handler;
    }),
    onDiscordMessage: vi.fn((handler: (message: SubstrateMessage) => void | Promise<void>) => {
      onDiscordMessage = handler;
    }),
    onCompanionMessage: vi.fn((handler: (message: SubstrateMessage) => void | Promise<void>) => {
      onCompanionMessage = handler;
    }),
    onCompanionDeliveryFailure: vi.fn((
      handler: (notification: CompanionMessageDeliveryFailureNotification) => void | Promise<void>,
    ) => {
      onCompanionDeliveryFailure = handler;
    }),
    discordSend: vi.fn(overrides?.discordSend ?? (async () => {})),
    discordSendMedia: vi.fn(overrides?.discordSendMedia ?? (async () => {})),
    isConnected: vi.fn(() => true),
    companionSend: vi.fn(overrides?.companionSend ?? (async channelId => ({
      channelId,
      messageId: 'companion-reply-test',
      deliveredTo: [],
      skippedOffline: [],
    }))),
    companionSendInitiation: vi.fn(overrides?.companionSendInitiation ?? (async () => ({
      channelId: 'companion-dm:test',
      messageId: 'companion-initiation-test',
      deliveredTo: [],
      skippedOffline: [],
      permitOutcome: 'consumed',
    }))),
    companionConsumeInitiationPermit: vi.fn(async () => ({ outcome: 'consumed' })),
    companionEndIcpEpisodeActivity: vi.fn(async () => ({})),
    companionReportFailure: vi.fn(overrides?.companionReportFailure ?? (async () => ({}))),
  };
  const agentLoop = {
    handleMessage: vi.fn(overrides?.handleMessage ?? (async () => makeResponse('primary response'))),
    observeMessage: vi.fn(overrides?.observeMessage ?? (async () => {})),
    waitForIdle: vi.fn(overrides?.waitForIdle ?? (async () => {})),
    findRecordedIcpInitiation: vi.fn(overrides?.findRecordedIcpInitiation ?? (async () => null)),
    findIcpDeliveryObservation: vi.fn(overrides?.findIcpDeliveryObservation ?? (async () => null)),
    findRecordedCompanionSourceMessage: vi.fn(
      overrides?.findRecordedCompanionSourceMessage ?? (async () => null),
    ),
    findRecordedReply: vi.fn(() => null),
    recordIcpDeliveryObservation: vi.fn(
      overrides?.recordIcpDeliveryObservation ?? (async () => {}),
    ),
  };
  const shardManager = {
    delegateSatelliteSession: vi.fn(
      overrides?.delegateSatelliteSession
      ?? (async () => ({
        shardId: 'test-shard-1',
        content: 'delegated response',
        model: 'shard-model',
        inputTokens: 3,
        outputTokens: 7,
        durationMs: 42,
      })),
    ),
  };
  const satelliteRouting = createNoopSatelliteRoutingPort();
  const safeguardAuditTrail = {
    append: vi.fn(),
  };
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const trackSessionActivity = vi.fn();
  const config = overrides?.config ?? ({
    companionId: '11111111-1111-4111-8111-111111111111',
  } as SubstrateConfig);
  const eventBus = overrides?.eventBus ?? new EventBus();

  registerGatewayMessageHandlers({
    eventBus,
    gateway,
    agentLoop,
    shardManager,
    safeguardAuditTrail,
    satelliteRouting,
    config,
    log,
    trackSessionActivity,
    ...(overrides?.observedGroupMemoryScheduler
      ? { observedGroupMemoryScheduler: overrides.observedGroupMemoryScheduler }
      : {}),
    ...(overrides?.passiveNameCandidateBuilder
      ? { passiveNameCandidateBuilder: overrides.passiveNameCandidateBuilder }
      : {}),
    ...(overrides?.participationAppraiser
      ? { participationAppraiser: overrides.participationAppraiser }
      : {}),
    ...(overrides?.reservationPhase
      ? { reservationPhase: overrides.reservationPhase }
      : {}),
    ...(overrides?.egressLeasePhase
      ? { egressLeasePhase: overrides.egressLeasePhase }
      : {}),
    ...(overrides?.roomParticipationLease
      ? { roomParticipationLease: overrides.roomParticipationLease }
      : {}),
    ...(overrides?.outboundReplyGuard
      ? { outboundReplyGuard: overrides.outboundReplyGuard }
      : {}),
    companionAuthorName: 'Selene',
    ...(overrides?.nowMonotonicMs ? { nowMonotonicMs: overrides.nowMonotonicMs } : {}),
    icpAppraisalContext: {
      reader: { getRecent: (channelId: string) => (overrides?.icpHistory ?? []).filter(entry => entry.channelId === channelId) },
      messageLimit: 6,
    },
    companionReplyBusyWaitMs: overrides?.companionReplyBusyWaitMs ?? 300_000,
  });

  if (!onHandleMessage || !onDiscordMessage || !onCompanionMessage || !onCompanionDeliveryFailure) {
    throw new Error('Expected gateway message handlers to be registered');
  }

  return {
    gateway,
    agentLoop,
    shardManager,
    safeguardAuditTrail,
    log,
    trackSessionActivity,
    observedGroupMemoryScheduler: overrides?.observedGroupMemoryScheduler,
    outboundReplyGuard: overrides?.outboundReplyGuard,
    eventBus,
    onHandleMessage,
    onDiscordMessage,
    onCompanionMessage,
    onCompanionDeliveryFailure,
  };
}

describe('registerGatewayMessageHandlers', () => {
  it('normalizes discord timestamp strings and sends the primary response', async () => {
    const harness = createHarness({
      handleMessage: async () => makeResponse('discord response'),
    });
    const message = makeMessage({
      channelId: 'discord:general',
      channelType: 'discord',
      timestamp: '2026-03-02T02:00:00.000Z',
      attachments: [
        {
          url: 'https://cdn.discordapp.com/attachments/1/2/image.png',
          contentType: 'image/png',
          name: 'image.png',
        },
      ],
      routing: undefined,
    });

    await harness.onDiscordMessage(message);

    expect(message.timestamp).toBeInstanceOf(Date);
    expect(harness.trackSessionActivity).toHaveBeenCalledWith(message);
    expect(harness.log.info).toHaveBeenCalledWith(
      'Message received',
      {
        channelId: 'discord:general',
        attachmentCount: 1,
        attachmentTypes: ['image/png'],
        attachmentNames: ['image.png'],
        responseMode: 'respond',
      },
    );
    expect(harness.agentLoop.handleMessage).toHaveBeenCalledWith(message, undefined, { waitWhileBusy: true });
    await vi.waitFor(() => {
      expect(harness.gateway.discordSend).toHaveBeenCalledWith('discord:general', 'discord response');
    });
  });

  it.each(['onHandleMessage', 'onDiscordMessage', 'onCompanionMessage'] as const)(
    'logs a message from %s without its author or its text',
    async (route) => {
      const harness = createHarness();

      await harness[route](makeMessage({ authorName: 'Invented Author', content: 'invented private words' }));

      const lines = harness.log.info.mock.calls;
      expect(lines).toContainEqual([
        expect.stringMatching(/essage received$/),
        expect.objectContaining({ channelId: 'api:test-channel' }),
      ]);
      expect(JSON.stringify(lines)).not.toMatch(/Invented|invented/);
    },
  );

  it('records a delivered discord reply with the outbound reply guard (psfn-framework-mdxu)', async () => {
    const outboundReplyGuard = {
      noteDelivered: vi.fn(),
      evaluate: vi.fn(() => null),
    };
    const harness = createHarness({
      handleMessage: async () => makeResponse('primary reply text'),
      outboundReplyGuard,
    });
    const message = makeMessage({
      id: 'discord-msg-42',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);

    await vi.waitFor(() => {
      expect(harness.gateway.discordSend).toHaveBeenCalledWith('discord:general', 'primary reply text');
    });
    expect(outboundReplyGuard.noteDelivered).toHaveBeenCalledWith({
      channelId: 'discord:general',
      content: 'primary reply text',
      sourceTurnId: 'discord-msg-42',
      senderKind: 'discord_inbound_reply',
    });
  });

  it('does not record an empty (suppressed) discord reply with the outbound reply guard', async () => {
    const outboundReplyGuard = {
      noteDelivered: vi.fn(),
      evaluate: vi.fn(() => null),
    };
    const harness = createHarness({
      handleMessage: async () => makeResponse('   '),
      outboundReplyGuard,
    });
    const message = makeMessage({
      id: 'discord-msg-43',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);

    await vi.waitFor(() => {
      expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
    });
    expect(harness.gateway.discordSend).not.toHaveBeenCalled();
    expect(outboundReplyGuard.noteDelivered).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 0));
    await harness.onDiscordMessage(message);
    expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('gateway.message.duplicate', {
      route: 'discord',
      channelId: 'discord:general',
      messageId: 'discord-msg-43',
      disposition: 'cached',
    });
  });

  it('returns from discord notification receipt before backend turn work finishes', async () => {
    const deferredTurn = createDeferred<AgentResponse>();
    const harness = createHarness({
      handleMessage: async () => deferredTurn.promise,
    });
    const message = makeMessage({
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await expect(harness.onDiscordMessage(message)).resolves.toBeUndefined();

    expect(harness.trackSessionActivity).toHaveBeenCalledWith(message);
    expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
    expect(harness.gateway.discordSend).not.toHaveBeenCalled();

    deferredTurn.resolve(makeResponse('eventual response'));
    await vi.waitFor(() => {
      expect(harness.gateway.discordSend).toHaveBeenCalledWith('discord:general', 'eventual response');
    });
  });

  it('records passive discord observations without generating or sending a response', async () => {
    const harness = createHarness();
    const message = makeMessage({
      id: 'discord-observe-1',
      channelId: 'discord:general',
      channelType: 'discord',
      timestamp: '2026-03-02T02:00:00.000Z',
      routing: {
        source: 'discord',
        responseMode: 'observe',
      },
    });

    await harness.onDiscordMessage(message);

    expect(message.timestamp).toBeInstanceOf(Date);
    expect(harness.trackSessionActivity).toHaveBeenCalledWith(message);
    expect(harness.agentLoop.observeMessage).toHaveBeenCalledWith(message);
    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(harness.gateway.discordSend).not.toHaveBeenCalled();
    expect(harness.gateway.discordSendMedia).not.toHaveBeenCalled();
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('discord.message.observed', {
      channelId: 'discord:general',
      messageId: 'discord-observe-1',
      authorId: 'user-1',
    });
  });

  it('can schedule observed group memory from passive discord observations without replying', async () => {
    const observedGroupMemoryScheduler: ObservedGroupMemorySchedulerPort = {
      listDueFailureRetries: vi.fn((): string[] => []),
      retryFailedRange: vi.fn(async (channelId: string) => ({ status: 'skipped' as const, channelId, reason: 'no_backlog' as const })),
      observeMessage: vi.fn(async () => ({
        status: 'scheduled',
        channelId: 'discord:general',
        triggerReason: 'observed_count',
        spanStartMessageId: 10,
        spanEndMessageId: 60,
        newEntryCount: 50,
        watermarkLagMessageIds: 50,
        hasDeferredBacklog: false,
      })),
    };
    const harness = createHarness({ observedGroupMemoryScheduler });
    const message = makeMessage({
      id: 'discord-observe-memory-1',
      channelId: 'discord:general',
      channelType: 'discord',
      timestamp: '2026-03-02T02:00:00.000Z',
      routing: {
        source: 'discord',
        responseMode: 'observe',
      },
    });

    await harness.onDiscordMessage(message);

    expect(observedGroupMemoryScheduler.observeMessage).toHaveBeenCalledWith(message);
    expect(harness.agentLoop.observeMessage).toHaveBeenCalledWith(message);
    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(harness.gateway.discordSend).not.toHaveBeenCalled();
    expect(harness.gateway.discordSendMedia).not.toHaveBeenCalled();
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'memory.group_observed.scheduled',
      {
        channelId: 'discord:general',
        messageId: 'discord-observe-memory-1',
        triggerReason: 'observed_count',
        spanStartMessageId: 10,
        spanEndMessageId: 60,
        newEntryCount: 50,
        watermarkLagMessageIds: 50,
        hasDeferredBacklog: false,
      },
    );
  });

  it('does not schedule duplicate observed group memory jobs for duplicate passive notifications', async () => {
    const deferredSchedule = createDeferred<Awaited<ReturnType<ObservedGroupMemorySchedulerPort['observeMessage']>>>();
    const observedGroupMemoryScheduler: ObservedGroupMemorySchedulerPort = {
      listDueFailureRetries: vi.fn((): string[] => []),
      retryFailedRange: vi.fn(async (channelId: string) => ({ status: 'skipped' as const, channelId, reason: 'no_backlog' as const })),
      observeMessage: vi.fn(async () => deferredSchedule.promise),
    };
    const harness = createHarness({ observedGroupMemoryScheduler });
    const message = makeMessage({
      id: 'discord-observe-memory-dup',
      channelId: 'discord:general',
      channelType: 'discord',
      timestamp: '2026-03-02T02:00:00.000Z',
      routing: {
        source: 'discord',
        responseMode: 'observe',
      },
    });

    const firstReceipt = harness.onDiscordMessage(message);
    await vi.waitFor(() => {
      expect(observedGroupMemoryScheduler.observeMessage).toHaveBeenCalledTimes(1);
    });
    await harness.onDiscordMessage(message);

    expect(observedGroupMemoryScheduler.observeMessage).toHaveBeenCalledTimes(1);
    expect(harness.agentLoop.observeMessage).toHaveBeenCalledTimes(1);
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('gateway.message.duplicate', {
      route: 'discord',
      channelId: 'discord:general',
      messageId: 'discord-observe-memory-dup',
      // qvwem: the first observation returned without waiting for its memory
      // scheduling (still pending here), so the replay hits the completed
      // cache instead of the in-flight map; either way it never re-schedules.
      disposition: 'cached',
    });

    deferredSchedule.resolve({
      status: 'skipped',
      channelId: 'discord:general',
      reason: 'threshold_not_met',
      watermarkLagMessageIds: 12,
    });
    await firstReceipt;
  });

  it('sends generated media attachments back through the gateway discord egress', async () => {
    const harness = createHarness({
      handleMessage: async () => ({
        ...makeResponse(''),
        attachments: [{
          url: 'https://images.example.test/purr.png',
          contentType: 'image/png',
          name: 'purr.png',
          localPath: '/tmp/purr.png',
        }],
      }),
    });
    const message = makeMessage({
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);

    await vi.waitFor(() => {
      expect(harness.gateway.discordSendMedia).toHaveBeenCalledWith('discord:general', {
        url: 'https://images.example.test/purr.png',
        contentType: 'image/png',
        name: 'purr.png',
        localPath: '/tmp/purr.png',
      });
    });
    expect(harness.gateway.discordSend).not.toHaveBeenCalled();
  });

  it('delivers generated local media through authenticated gateway materialization as immutable bytes', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'psfn-agent-discord-media-'));
    try {
      const localPath = join(workspace, 'purr.png');
      writeFileSync(localPath, 'generated-png-bytes');
      const adapterSendMedia = vi.fn(async () => {});
      const harness = createHarness({
        handleMessage: async () => ({
          ...makeResponse(''),
          attachments: [{
            url: 'https://images.example.test/purr.png',
            contentType: 'image/png',
            name: 'purr.png',
            localPath,
          }],
        }),
        discordSendMedia: async (channelId, media) => {
          await adapterSendMedia(channelId, materializeGatewayAttachment(media, workspace));
        },
      });

      await harness.onDiscordMessage(makeMessage({
        channelId: 'discord:general',
        channelType: 'discord',
        routing: undefined,
      }));

      await vi.waitFor(() => {
        expect(adapterSendMedia).toHaveBeenCalledWith('discord:general', {
          url: 'https://images.example.test/purr.png',
          contentType: 'image/png',
          name: 'purr.png',
          dataBase64: Buffer.from('generated-png-bytes').toString('base64'),
        });
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('records diagnostics when discord agent handling fails', async () => {
    const harness = createHarness({
      handleMessage: async () => {
        throw new Error('agent handling failure');
      },
    });
    const message = makeMessage({
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);

    await vi.waitFor(() => {
      expect(harness.log.error).toHaveBeenCalledWith('Error handling message', {
        channelId: 'discord:general',
        messageId: 'msg-1',
        error: 'agent handling failure',
        stage: 'handle_message',
      });
    });
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('discord.message.error', {
      channelId: 'discord:general',
      messageId: 'msg-1',
      error: 'agent handling failure',
      stage: 'handle_message',
    });
    expect(harness.gateway.discordSend).toHaveBeenCalledWith(
      'discord:general',
      '[System delivery error] The companion could not complete that reply. Please try again.',
    );
    expect(harness.gateway.discordSendMedia).not.toHaveBeenCalled();
  });

  it('keeps a persistent session-integrity timeout visible and audited without replaying the turn', async () => {
    const handleMessage = vi.fn(async () => {
      throw new Error('Session integrity signing failed: Session integrity RPC timed out');
    });
    const harness = createHarness({ handleMessage });
    const message = makeMessage({
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);

    await vi.waitFor(() => {
      expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
        'discord.message.failure_notice',
        {
          channelId: 'discord:general',
          messageId: 'msg-1',
          stage: 'handle_message',
          delivered: true,
        },
      );
    });
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('discord.message.error', {
      channelId: 'discord:general',
      messageId: 'msg-1',
      error: 'Session integrity signing failed: Session integrity RPC timed out',
      stage: 'handle_message',
    });
    expect(harness.gateway.discordSend).toHaveBeenCalledWith(
      'discord:general',
      '[System delivery error] The companion could not complete that reply. Please try again.',
    );
  });

  it('surfaces a continuation-budget failure and processes the next queued message', async () => {
    const handleMessage = vi.fn()
      .mockRejectedValueOnce(new ParentTurnContinuationBudgetExceededError({
        schemaVersion: 1,
        reason: 'wall_clock_limit',
        promptEntries: 9,
        maxPromptEntries: 36,
        elapsedMs: 300_000,
        maxWallTimeMs: 300_000,
      }))
      .mockResolvedValueOnce(makeResponse('next turn completed'));
    const harness = createHarness({ handleMessage });

    await harness.onDiscordMessage(makeMessage({
      id: 'msg-budget-stopped',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    }));
    await harness.onDiscordMessage(makeMessage({
      id: 'msg-after-budget-stop',
      channelId: 'discord:other',
      channelType: 'discord',
      routing: undefined,
    }));

    await vi.waitFor(() => {
      expect(handleMessage).toHaveBeenCalledTimes(2);
      expect(harness.gateway.discordSend).toHaveBeenCalledWith(
        'discord:general',
        '[System delivery error] The companion could not complete that reply. Please try again.',
      );
      expect(harness.gateway.discordSend).toHaveBeenCalledWith(
        'discord:other',
        'next turn completed',
      );
    });
  });

  it('keeps a discord message retryable when agent handling fails', async () => {
    const handleMessage = vi.fn()
      .mockRejectedValueOnce(new Error('transient model failure'))
      .mockResolvedValueOnce(makeResponse('recovered response'));
    const harness = createHarness({ handleMessage });
    const message = makeMessage({
      id: 'msg-handle-retry',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);
    await vi.waitFor(() => {
      expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
        'discord.message.error',
        expect.objectContaining({ messageId: 'msg-handle-retry', stage: 'handle_message' }),
      );
    });

    await harness.onDiscordMessage(message);
    await vi.waitFor(() => {
      expect(handleMessage).toHaveBeenCalledTimes(2);
      expect(harness.gateway.discordSend).toHaveBeenCalledWith('discord:general', 'recovered response');
    });
  });

  it('retries failed discord text delivery without rerunning the completed turn', async () => {
    const discordSend = vi.fn()
      .mockRejectedValueOnce(new Error('discord text unavailable'))
      .mockResolvedValue(undefined);
    const handleMessage = vi.fn(async () => makeResponse('deliver me once'));
    const harness = createHarness({ handleMessage, discordSend });
    const message = makeMessage({
      id: 'msg-text-retry',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);
    await vi.waitFor(() => {
      expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
        'discord.message.error',
        expect.objectContaining({ messageId: 'msg-text-retry', stage: 'text_delivery' }),
      );
    });

    await harness.onDiscordMessage(message);
    await vi.waitFor(() => {
      expect(discordSend).toHaveBeenCalledWith('discord:general', 'deliver me once');
      expect(discordSend).toHaveBeenCalledTimes(3);
    });
    expect(handleMessage).toHaveBeenCalledTimes(1);
  });

  it('resumes failed discord media delivery without duplicating delivered text', async () => {
    const attachment: Attachment = {
      url: 'https://images.example.test/retry.png',
      contentType: 'image/png',
      name: 'retry.png',
    };
    const discordSendMedia = vi.fn()
      .mockRejectedValueOnce(new Error('discord media unavailable'))
      .mockResolvedValue(undefined);
    const handleMessage = vi.fn(async () => ({
      ...makeResponse('text already delivered'),
      attachments: [attachment],
    }));
    const harness = createHarness({ handleMessage, discordSendMedia });
    const message = makeMessage({
      id: 'msg-media-retry',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);
    await vi.waitFor(() => {
      expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
        'discord.message.error',
        expect.objectContaining({ messageId: 'msg-media-retry', stage: 'media_delivery' }),
      );
    });

    await harness.onDiscordMessage(message);
    await vi.waitFor(() => {
      expect(discordSendMedia).toHaveBeenCalledTimes(2);
    });
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(harness.gateway.discordSend.mock.calls.filter(([, content]) => content === 'text already delivered'))
      .toHaveLength(1);
  });

  it('puts a discord message on record once, also when it arrives while she answers elsewhere', async () => {
    const answeredElsewhere = createDeferred<void>();
    const recorded: string[] = [];
    let busy = true;
    // As the agent does it: a turn that does not wait is recorded, and refused when it wants to ask the model.
    const handleMessage = vi.fn(async (
      message: SubstrateMessage, _lifecycle?: unknown, turnControl?: MessageHandlerOptions,
    ): Promise<AgentResponse> => {
      if (turnControl?.waitWhileBusy) await answeredElsewhere.promise;
      recorded.push(message.id);
      if (busy) throw new Error('Agent is already processing.');
      return makeResponse('and now to you');
    });
    const harness = createHarness({ handleMessage, waitForIdle: () => answeredElsewhere.promise });

    await harness.onDiscordMessage(makeMessage({
      id: 'msg-meanwhile', channelId: 'discord:general', channelType: 'discord', routing: undefined,
    }));
    busy = false;
    answeredElsewhere.resolve();

    await vi.waitFor(() => {
      expect(harness.gateway.discordSend).toHaveBeenCalledWith('discord:general', 'and now to you');
    });
    expect(recorded).toEqual(['msg-meanwhile']);
  });

  it('holds a discord message until the in-flight turn finishes instead of dropping it', async () => {
    const handleMessage = vi.fn()
      .mockRejectedValueOnce(new Error('Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.'))
      .mockResolvedValueOnce(makeResponse('after the turn finished'));
    const harness = createHarness({ handleMessage });
    const message = makeMessage({
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);

    await vi.waitFor(() => {
      expect(harness.agentLoop.waitForIdle).toHaveBeenCalledTimes(1);
      expect(handleMessage).toHaveBeenCalledTimes(2);
      expect(harness.gateway.discordSend).toHaveBeenCalledWith('discord:general', 'after the turn finished');
    });
    expect(harness.log.error).not.toHaveBeenCalled();
  });

  it('keeps waiting through repeated busy collisions instead of ever dropping', async () => {
    const busyError = new Error('Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.');
    const handleMessage = vi.fn()
      .mockRejectedValueOnce(busyError)
      .mockRejectedValueOnce(busyError)
      .mockRejectedValueOnce(busyError)
      .mockRejectedValueOnce(busyError)
      .mockResolvedValueOnce(makeResponse('finally through'));
    const harness = createHarness({ handleMessage });
    const message = makeMessage({
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);

    await vi.waitFor(() => {
      expect(handleMessage).toHaveBeenCalledTimes(5);
      expect(harness.agentLoop.waitForIdle).toHaveBeenCalledTimes(4);
      expect(harness.gateway.discordSend).toHaveBeenCalledWith('discord:general', 'finally through');
    });
    expect(harness.log.error).not.toHaveBeenCalled();
  });

  it('bundles same-author messages that arrive while a turn is processing into one follow-up turn', async () => {
    let releaseFirstTurn: (response: AgentResponse) => void = () => {};
    const firstTurn = new Promise<AgentResponse>((resolve) => {
      releaseFirstTurn = resolve;
    });
    const handleMessage = vi.fn()
      .mockImplementationOnce(async () => firstTurn)
      .mockImplementation(async () => makeResponse('saw everything'));
    const harness = createHarness({ handleMessage });

    const makeBurstMessage = (id: string, content: string) => makeMessage({
      id,
      content,
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
      attachments: undefined,
    });

    await harness.onDiscordMessage(makeBurstMessage('msg-a', 'first thing'));
    await harness.onDiscordMessage(makeBurstMessage('msg-b', 'second thing'));
    await harness.onDiscordMessage(makeBurstMessage('msg-c', 'and a third'));
    releaseFirstTurn(makeResponse('reply to the first'));

    await vi.waitFor(() => {
      expect(handleMessage).toHaveBeenCalledTimes(2);
      expect(harness.gateway.discordSend).toHaveBeenNthCalledWith(2, 'discord:general', 'saw everything');
    });
    const bundled = handleMessage.mock.calls[1][0] as SubstrateMessage;
    expect(bundled.content).toBe('second thing\nand a third');
    expect(bundled.id).toBe('msg-c');
    expect(harness.gateway.discordSend).toHaveBeenNthCalledWith(1, 'discord:general', 'reply to the first');
    expect(harness.gateway.discordSend).toHaveBeenNthCalledWith(2, 'discord:general', 'saw everything');
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('discord.message.bundled', {
      channelId: 'discord:general',
      messageIds: ['msg-b', 'msg-c'],
      count: 2,
    });
    expect(harness.log.error).not.toHaveBeenCalled();
  });

  it('measures each bundled discord message from enqueue to dequeue with its own trace key', async () => {
    let releaseFirstTurn: (response: AgentResponse) => void = () => {};
    const firstTurn = new Promise<AgentResponse>((resolve) => {
      releaseFirstTurn = resolve;
    });
    const handleMessage = vi.fn()
      .mockImplementationOnce(async () => firstTurn)
      .mockImplementation(async () => makeResponse('bundled reply'));
    let monotonicNow = 0;
    const eventBus = new EventBus();
    const performanceEvents: Array<Record<string, unknown>> = [];
    eventBus.on('agent.turn.performance', event => {
      performanceEvents.push(event as unknown as Record<string, unknown>);
    });
    const harness = createHarness({
      eventBus,
      handleMessage,
      nowMonotonicMs: () => monotonicNow,
    });
    const makeBurstMessage = (id: string, content: string) => makeMessage({
      id,
      content,
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
      attachments: undefined,
    });

    await harness.onDiscordMessage(makeBurstMessage('msg-a', 'first thing'));
    monotonicNow = 100;
    await harness.onDiscordMessage(makeBurstMessage('msg-b', 'second thing'));
    monotonicNow = 125;
    await harness.onDiscordMessage(makeBurstMessage('msg-c', 'and a third'));
    monotonicNow = 175;
    releaseFirstTurn(makeResponse('reply to the first'));

    await vi.waitFor(() => {
      expect(handleMessage).toHaveBeenCalledTimes(2);
      expect(performanceEvents.filter(event => event.stage === 'channel_queue_wait')).toHaveLength(3);
    });
    expect(performanceEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        traceId: 'msg-b',
        turnId: 'msg-b',
        requestId: 'msg-b',
        stage: 'channel_queue_wait',
        monotonicAtMs: 175,
        durationMs: 75,
      }),
      expect.objectContaining({
        traceId: 'msg-c',
        turnId: 'msg-c',
        requestId: 'msg-c',
        stage: 'channel_queue_wait',
        monotonicAtMs: 175,
        durationMs: 50,
      }),
    ]));
    expect((handleMessage.mock.calls[1]?.[0] as SubstrateMessage).id).toBe('msg-c');
  });

  it('records outbound Discord delivery duration on the exact message trace', async () => {
    let monotonicNow = 10;
    const eventBus = new EventBus();
    const performanceEvents: Array<Record<string, unknown>> = [];
    eventBus.on('agent.turn.performance', event => {
      performanceEvents.push(event as unknown as Record<string, unknown>);
    });
    const harness = createHarness({
      eventBus,
      nowMonotonicMs: () => monotonicNow,
      handleMessage: async () => {
        monotonicNow = 40;
        return makeResponse('delivered reply');
      },
      discordSend: async () => {
        monotonicNow = 55;
      },
    });

    await harness.onDiscordMessage(makeMessage({
      id: 'delivery-trace',
      channelId: 'discord:shared-room',
      channelType: 'discord',
    }));

    await vi.waitFor(() => {
      expect(performanceEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          traceId: 'delivery-trace',
          requestId: 'delivery-trace',
          companionId: '11111111-1111-4111-8111-111111111111',
          channelId: 'discord:shared-room',
          stage: 'outbound_delivery',
          monotonicAtMs: 55,
          durationMs: 15,
        }),
      ]));
    });
  });

  it('does not bundle messages from different authors into one user turn', async () => {
    let releaseFirstTurn: (response: AgentResponse) => void = () => {};
    const firstTurn = new Promise<AgentResponse>((resolve) => {
      releaseFirstTurn = resolve;
    });
    const handleMessage = vi.fn()
      .mockImplementationOnce(async () => firstTurn)
      .mockImplementation(async () => makeResponse('separate reply'));
    const harness = createHarness({ handleMessage });

    await harness.onDiscordMessage(makeMessage({
      id: 'msg-a',
      content: 'opener',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
      attachments: undefined,
    }));
    await harness.onDiscordMessage(makeMessage({
      id: 'msg-b',
      content: 'from morgan',
      authorId: 'user-1',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
      attachments: undefined,
    }));
    await harness.onDiscordMessage(makeMessage({
      id: 'msg-c',
      content: 'from someone else',
      authorId: 'user-2',
      authorName: 'Someone Else',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
      attachments: undefined,
    }));
    releaseFirstTurn(makeResponse('first reply'));

    // Three turns total: opener, morgan's queued message, the other author's.
    await vi.waitFor(() => {
      expect(handleMessage).toHaveBeenCalledTimes(3);
    });
    expect((handleMessage.mock.calls[1][0] as SubstrateMessage).content).toBe('from morgan');
    expect((handleMessage.mock.calls[2][0] as SubstrateMessage).content).toBe('from someone else');
    expect(harness.safeguardAuditTrail.append).not.toHaveBeenCalledWith('discord.message.bundled', expect.anything());
  });

  it('drops duplicate discord notifications by message id while in-flight and after completion', async () => {
    const harness = createHarness({
      handleMessage: async () => makeResponse('discord response'),
    });
    const message = makeMessage({
      id: 'msg-dup-1',
      channelId: 'discord:general',
      channelType: 'discord',
      routing: undefined,
    });

    await harness.onDiscordMessage(message);
    await harness.onDiscordMessage(message);

    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('gateway.message.duplicate', {
      route: 'discord',
      channelId: 'discord:general',
      messageId: 'msg-dup-1',
      disposition: 'in_flight',
    });
    await vi.waitFor(() => {
      expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
      expect(harness.gateway.discordSend).toHaveBeenCalledTimes(1);
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    await harness.onDiscordMessage(message);

    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('gateway.message.duplicate', {
      route: 'discord',
      channelId: 'discord:general',
      messageId: 'msg-dup-1',
      disposition: 'cached',
    });
  });

  it('reuses cached response for duplicate reverse-RPC handle messages', async () => {
    const harness = createHarness();
    const message = makeMessage({ id: 'msg-dup-2' });

    const first = await harness.onHandleMessage(message);
    const second = await harness.onHandleMessage(message);

    expect(first).toEqual(second);
    expect(harness.trackSessionActivity).toHaveBeenCalledTimes(1);
    expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
    expect(harness.shardManager.delegateSatelliteSession).not.toHaveBeenCalled();
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('gateway.message.duplicate', {
      route: 'handle',
      channelId: message.channelId,
      messageId: 'msg-dup-2',
      disposition: 'cached',
    });
  });

  it('records observation-only reverse-RPC messages without generating a response', async () => {
    const harness = createHarness();
    const message = makeMessage({
      id: 'stimulus-observe-1',
      routing: {
        source: 'satellite',
        responseMode: 'observe',
      },
    });

    const response = await harness.onHandleMessage(message);

    expect(response.content).toBe('');
    expect(response.channelId).toBe(message.channelId);
    expect(harness.trackSessionActivity).toHaveBeenCalledWith(message);
    expect(harness.agentLoop.observeMessage).toHaveBeenCalledWith(message);
    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('gateway.message.observed', {
      route: 'handle',
      channelId: message.channelId,
      messageId: message.id,
      authorId: message.authorId,
    });
  });

  it('routes non-Discord room observations through group memory and the shared speaking arbiter', async () => {
    const message = makeMessage({
      id: 'telegram-observe-1',
      channelId: 'telegram:-1001234567890',
      channelType: 'telegram',
      routing: { source: 'telegram', responseMode: 'observe' },
    });
    const candidate: ParticipationCandidate = {
      schemaVersion: 1,
      channelId: message.channelId,
      channelType: 'telegram',
      sourceMessageId: message.id,
      trigger: 'direct_address',
      triggerAuthorId: message.authorId,
      triggerAuthorIsMachine: false,
      triggerAuthorName: message.authorName,
      triggerContent: message.content,
      triggerTimestampMs: message.timestamp.getTime(),
      matchedName: false,
      matchedDirectAddress: true,
      precedingContext: [],
      createdAtMs: message.timestamp.getTime() + 1,
    };
    const reservation: SpeakingReservationSnapshot = {
      reservationId: '99999999-9999-4999-8999-999999999999',
      channelId: message.channelId,
      triggerEventId: message.id,
      companionId: '11111111-1111-4111-8111-111111111111',
      episodeId: 'telegram-episode-1',
      reservedAtMs: 1_000,
      expiresAtMs: 2_000,
      status: 'reserved',
      reason: null,
      finalizedAtMs: null,
      revision: 1,
    };
    const observedGroupMemoryScheduler: ObservedGroupMemorySchedulerPort = {
      listDueFailureRetries: vi.fn((): string[] => []),
      retryFailedRange: vi.fn(async (channelId: string) => ({ status: 'skipped' as const, channelId, reason: 'no_backlog' as const })),
      observeMessage: vi.fn(async () => ({
        status: 'skipped',
        channelId: message.channelId,
        reason: 'threshold_not_met',
        watermarkLagMessageIds: 1,
      })),
    };
    const passiveNameCandidateBuilder: PassiveNameCandidatePort = {
      build: vi.fn(async () => ({ status: 'created', candidate })),
    };
    const participationAppraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async () => ({
        appraisal: { action: 'reply', reasonCode: 'asked_directly', confidence: 0.9 },
        failClosed: false,
      })),
    };
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async () => ({ outcome: 'reserved', reservation, replayed: false })),
      settleAfterAppraisal: vi.fn(async () => 'retained'),
      releaseIgnored: vi.fn(),
    };
    const egressLeasePhase: EgressLeasePhasePort = {
      grantReply: vi.fn(async (): Promise<EgressLeaseDecision> => ({ outcome: 'delivered' })),
      releaseReact: vi.fn(),
    };
    const harness = createHarness({
      observedGroupMemoryScheduler,
      passiveNameCandidateBuilder,
      participationAppraiser,
      reservationPhase,
      egressLeasePhase,
    });

    const response = await harness.onHandleMessage(message);

    expect(response.content).toBe('');
    expect(observedGroupMemoryScheduler.observeMessage).toHaveBeenCalledWith(message);
    expect(passiveNameCandidateBuilder.build).toHaveBeenCalledWith(message);
    expect(participationAppraiser.appraise).toHaveBeenCalledWith(candidate);
    expect(egressLeasePhase.grantReply).toHaveBeenCalledWith(
      reservation,
      expect.objectContaining({ action: 'reply' }),
      expect.objectContaining({
        kind: 'inbound_room_message',
        channelId: message.channelId,
        channelType: 'telegram',
        sourceEventId: message.id,
      }),
      expect.any(Number),
    );
    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
  });

  // ── Inter-companion channel lane (sprint 10, W6) ──

  function makeCompanionMessage(overrides?: Record<string, unknown>): SubstrateMessage {
    return makeMessage({
      id: 'cmsg-1',
      channelId: 'companion-room:living_room',
      channelType: 'companion',
      authorId: 'peer-companion-uuid',
      authorName: 'Nova',
      content: 'hello from a peer companion',
      isDirectMessage: false,
      routing: {
        source: 'companion',
        authorIsMachineIntelligence: true,
      },
      ...overrides,
    });
  }

  const ICP_A = '11111111-1111-4111-8111-111111111111';
  const ICP_B = '22222222-2222-4222-8222-222222222222';
  const ICP_CHANNEL = `companion-dm:${ICP_A}:${ICP_B}`;
  const ICP_CANDIDATE = '33333333-3333-4333-8333-333333333333';
  const inboundIcpCorrelation: IcpConversationCorrelation = {
    conversationId: '44444444-4444-4444-8444-444444444444',
    rootInitiationId: '99999999-9999-4999-8999-999999999999',
    initiatedByCompanionId: ICP_A,
    localCompanionId: ICP_A,
    peerCompanionId: ICP_B,
    peerContactId: 'contact-b',
    channelId: ICP_CHANNEL,
    turnId: '018f22a2-52b8-7a3a-8c16-25b7b14f7081',
    messageId: `icp-initiation:${ICP_CANDIDATE}`,
    requestId: `icp-initiation:${ICP_CANDIDATE}`,
    chargeLane: 'companion_social',
    surface: 'companion_dm',
    costPurpose: 'conversation_turn',
    costOriginStage: 'initiation',
    fatigueDecision: 'allow',
  };
  const INBOUND_ICP_MESSAGE_ID = deriveIcpTransportMessageId(inboundIcpCorrelation);
  const replyIcpCorrelation: IcpConversationCorrelation = {
    ...inboundIcpCorrelation,
    localCompanionId: ICP_B,
    peerCompanionId: ICP_A,
    peerContactId: 'contact-a',
    turnId: '018f22a2-52b8-7a3a-8c16-25b7b14f7082',
    messageId: INBOUND_ICP_MESSAGE_ID,
    requestId: INBOUND_ICP_MESSAGE_ID,
    costOriginStage: 'reply',
    fatigueDecision: 'not_evaluated',
  };

  function makeCorrelatedCompanionMessage(overrides?: Record<string, unknown>): SubstrateMessage {
    return makeCompanionMessage({
      id: INBOUND_ICP_MESSAGE_ID,
      channelId: ICP_CHANNEL,
      authorId: ICP_A,
      isDirectMessage: true,
      routing: {
        source: 'companion',
        authorIsMachineIntelligence: true,
        icpCorrelation: inboundIcpCorrelation,
      },
      ...overrides,
    });
  }

  function makeRecordedSource(
    message: SubstrateMessage,
    timestampMs = Date.parse('2026-03-02T00:00:00.000Z'),
  ): RecordedCompanionSourceMessage {
    return {
      channelId: message.channelId,
      sourceMessageId: message.id,
      content: message.content,
      authorId: message.authorId,
      authorName: message.authorName,
      timestampMs,
      ...(message.routing?.icpCorrelation
        ? { correlation: message.routing.icpCorrelation }
        : {}),
    };
  }

  it('delivery-gates a correlated companion reply and carries episode lineage', async () => {
    let postTurnStarted = 0;
    const reply = {
      ...makeResponse('correlated reply'),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
      },
    };
    const harness = createHarness({
      config: { companionId: ICP_B, multiCompanion: true } as SubstrateConfig,
      participationAppraiser: {
        appraise: vi.fn(async () => ({
          appraisal: { action: 'reply', reasonCode: 'continue_conversation', confidence: 0.9 },
          failClosed: false,
        })),
      },
      handleMessage: async (_message, lifecycle) => {
        if (!lifecycle) throw new Error('test expected delivery lifecycle');
        await lifecycle.finalizeDelivery(reply);
        postTurnStarted += 1;
        return reply;
      },
      companionSend: async channelId => ({
        channelId,
        messageId: 'companion-reply-delivered',
        deliveredTo: [ICP_A],
        skippedOffline: [],
      }),
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage());

    await vi.waitFor(() => expect(postTurnStarted).toBe(1));
    expect(harness.gateway.companionSend).toHaveBeenCalledWith(
      ICP_CHANNEL,
      'correlated reply',
      'Selene',
      replyIcpCorrelation,
    );
    expect(harness.agentLoop.recordIcpDeliveryObservation).toHaveBeenCalledWith(expect.objectContaining({
      channelId: ICP_CHANNEL,
      sourceMessageId: INBOUND_ICP_MESSAGE_ID,
      status: 'delivered',
      gatewayMessageId: 'companion-reply-delivered',
      deliveredTo: [ICP_A],
      turnCompleted: true,
    }));
  });

  it('bypasses pre-generation appraiser suppression for approved 1:1 companion_dm turns (eoj3s.5)', async () => {
    const participationAppraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async () => ({
        appraisal: { action: 'ignore', reasonCode: 'prefer_ignore', confidence: 0.99 },
        failClosed: false,
      })),
    };
    const reply = {
      ...makeResponse('direct sibling reply'),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
      },
    };
    const harness = createHarness({
      config: { companionId: ICP_B, multiCompanion: true } as SubstrateConfig,
      participationAppraiser,
      handleMessage: async (_message, lifecycle, turnControl) => {
        expect(turnControl?.precomputedNoReplyDisposition).toBeUndefined();
        if (!lifecycle) throw new Error('test expected delivery lifecycle');
        await lifecycle.finalizeDelivery(reply);
        return reply;
      },
      companionSend: async channelId => ({
        channelId,
        messageId: 'companion-dm-delivered',
        deliveredTo: [ICP_A],
        skippedOffline: [],
      }),
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage());

    await vi.waitFor(() => {
      expect(harness.agentLoop.handleMessage).toHaveBeenCalledOnce();
    });
    expect(participationAppraiser.appraise).not.toHaveBeenCalled();
    expect(harness.gateway.companionSend).toHaveBeenCalledWith(
      ICP_CHANNEL,
      'direct sibling reply',
      'Selene',
      replyIcpCorrelation,
    );
  });

  it('routes an inbound companion_room ICP turn through the existing appraiser and durably chooses no reply before generation', async () => {
    const ICP_ROOM_CHANNEL = 'companion-room:garden-bench';
    const roomInboundCorrelation: IcpConversationCorrelation = {
      ...inboundIcpCorrelation,
      channelId: ICP_ROOM_CHANNEL,
      surface: 'companion_room',
    };
    const roomMessageId = deriveIcpTransportMessageId(roomInboundCorrelation);
    const roomReplyCorrelation: IcpConversationCorrelation = {
      ...replyIcpCorrelation,
      channelId: ICP_ROOM_CHANNEL,
      surface: 'companion_room',
      messageId: roomMessageId,
      requestId: roomMessageId,
    };
    const participationAppraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async () => ({
        appraisal: { action: 'ignore', reasonCode: 'conversation_complete', confidence: 0.94 },
        failClosed: false,
      })),
    };
    const suppressed = {
      ...makeResponse(''),
      channelId: ICP_ROOM_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: roomReplyCorrelation.turnId,
        requestId: roomReplyCorrelation.requestId,
        icpCorrelation: roomReplyCorrelation,
        noReply: {
          schemaVersion: 1 as const,
          disposition: 'intentional_no_reply' as const,
          source: 'participation_appraiser' as const,
          auditId: 'no-reply:appraiser',
          decidedAt: Date.parse('2026-03-02T00:00:00.000Z'),
          turnId: roomReplyCorrelation.turnId as TurnID,
          requestId: roomReplyCorrelation.requestId,
          channelId: ICP_ROOM_CHANNEL,
          reason: 'conversation_complete',
        },
      },
    } as AgentResponse;
    const harness = createHarness({
      config: { companionId: ICP_B, multiCompanion: true } as SubstrateConfig,
      participationAppraiser,
      handleMessage: async (_message, lifecycle, turnControl) => {
        expect(turnControl?.precomputedNoReplyDisposition).toEqual({
          source: 'participation_appraiser',
          reasonCode: 'conversation_complete',
          confidence: 0.94,
          failClosed: false,
        });
        if (!lifecycle) throw new Error('test expected delivery lifecycle');
        await lifecycle.finalizeDelivery(suppressed);
        return suppressed;
      },
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage({
      id: roomMessageId,
      channelId: ICP_ROOM_CHANNEL,
      isDirectMessage: false,
      routing: {
        source: 'companion',
        authorIsMachineIntelligence: true,
        icpCorrelation: roomInboundCorrelation,
      },
    }));

    await vi.waitFor(() => {
      expect(participationAppraiser.appraise).toHaveBeenCalledWith(expect.objectContaining({
        participationSurface: 'group_room',
        channelId: ICP_ROOM_CHANNEL,
        sourceMessageId: roomMessageId,
        triggerAuthorId: ICP_A,
        // An authenticated inbound ICP turn is a peer companion.
        triggerAuthorIsMachine: true,
      }));
      expect(harness.agentLoop.handleMessage).toHaveBeenCalledOnce();
    });
    expect(harness.gateway.companionSend).not.toHaveBeenCalled();
    expect(harness.gateway.companionEndIcpEpisodeActivity).toHaveBeenCalledWith({
      conversationId: roomInboundCorrelation.conversationId,
      reasonCode: 'conversation_ended',
    });
  });

  it('closes a timed-out appraisal decline as peer_appraisal_unavailable, not a social end (0eq2x)', async () => {
    const participationAppraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async () => ({
        appraisal: { action: 'ignore', reasonCode: 'appraiser_timeout', confidence: 0 },
        failClosed: true,
        failClosedReason: 'appraiser_timeout',
      })),
    };
    const suppressed = {
      ...makeResponse(''),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
        noReply: {
          schemaVersion: 1 as const,
          disposition: 'intentional_no_reply' as const,
          source: 'participation_appraiser' as const,
          auditId: 'no-reply:appraiser',
          decidedAt: Date.parse('2026-03-02T00:00:00.000Z'),
          turnId: replyIcpCorrelation.turnId as TurnID,
          requestId: replyIcpCorrelation.requestId,
          channelId: ICP_CHANNEL,
          reason: 'appraiser_timeout',
        },
      },
    } as AgentResponse;
    const harness = createHarness({
      config: { companionId: ICP_B, multiCompanion: true } as SubstrateConfig,
      participationAppraiser,
      handleMessage: async (_message, lifecycle) => {
        if (!lifecycle) throw new Error('test expected delivery lifecycle');
        await lifecycle.finalizeDelivery(suppressed);
        return suppressed;
      },
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage());

    await vi.waitFor(() => {
      expect(harness.gateway.companionEndIcpEpisodeActivity).toHaveBeenCalledWith({
        conversationId: replyIcpCorrelation.conversationId,
        reasonCode: 'peer_appraisal_unavailable',
      });
    });
  });

  it('appraises an inbound companion_room ICP turn with its own room history and logs a typed decline (p6s1f)', async () => {
    const ICP_ROOM_CHANNEL = 'companion-room:garden-bench';
    const roomInboundCorrelation: IcpConversationCorrelation = {
      ...inboundIcpCorrelation,
      channelId: ICP_ROOM_CHANNEL,
      surface: 'companion_room',
    };
    const roomMessageId = deriveIcpTransportMessageId(roomInboundCorrelation);
    const participationAppraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async () => ({
        appraisal: { action: 'ignore', reasonCode: 'decision_backend', confidence: 0.61 },
        failClosed: false,
      })),
    };
    const history: SessionEntry[] = [
      { id: 1, channelId: ICP_ROOM_CHANNEL, role: 'assistant', content: 'Earlier I asked about the runbook.', timestamp: 1_000 },
      { id: 2, channelId: ICP_ROOM_CHANNEL, role: 'tool', content: '{"tool":"output"}', timestamp: 1_100 },
      { id: 3, channelId: ICP_ROOM_CHANNEL, role: 'system', content: '{"kind":"icp_delivery"}', timestamp: 1_200 },
      { id: 4, channelId: ICP_ROOM_CHANNEL, role: 'user', authorName: 'Nova', content: 'Runbook v2 is stamped.', timestamp: 1_300 },
      { id: 5, channelId: 'api:someone-else', role: 'user', content: 'other conversation text', timestamp: 1_400 },
    ];
    const harness = createHarness({
      config: { companionId: ICP_B, multiCompanion: true } as SubstrateConfig,
      participationAppraiser,
      icpHistory: history,
      handleMessage: async () => makeResponse(''),
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage({
      id: roomMessageId,
      channelId: ICP_ROOM_CHANNEL,
      isDirectMessage: false,
      routing: {
        source: 'companion',
        authorIsMachineIntelligence: true,
        icpCorrelation: roomInboundCorrelation,
      },
    }));

    await vi.waitFor(() => {
      expect(participationAppraiser.appraise).toHaveBeenCalledOnce();
    });
    const candidate = vi.mocked(participationAppraiser.appraise).mock.calls[0]![0];
    expect(candidate.precedingContext.map(entry => entry.content)).toEqual([
      'Earlier I asked about the runbook.',
      'Runbook v2 is stamped.',
    ]);
    expect(JSON.stringify(candidate)).not.toContain('other conversation text');
    await vi.waitFor(() => {
      expect(harness.log.info).toHaveBeenCalledWith('Inbound ICP message declined before generation', expect.objectContaining({
        channelId: ICP_ROOM_CHANNEL,
        messageId: roomMessageId,
        reasonCode: 'decision_backend',
        confidence: 0.61,
        precedingContextCount: 2,
      }));
    });
  });

  it('persists a fresh fatigue-suppressed reply without an impossible prepared state', async () => {
    const suppressedCorrelation: IcpConversationCorrelation = {
      ...replyIcpCorrelation,
      fatigueDecision: 'suppress',
      fatigueReasonCode: 'fatigue_exhausted',
    };
    const suppressed = {
      ...makeResponse(''),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: suppressedCorrelation.turnId,
        requestId: suppressedCorrelation.requestId,
        icpCorrelation: suppressedCorrelation,
      },
    };
    const harness = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      handleMessage: async (_message, lifecycle) => {
        if (!lifecycle) throw new Error('test expected delivery lifecycle');
        await lifecycle.finalizeDelivery(suppressed);
        return suppressed;
      },
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage());
    await vi.waitFor(() => {
      expect(harness.agentLoop.recordIcpDeliveryObservation).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'suppressed', turnCompleted: true }),
      );
    });
    expect(harness.agentLoop.recordIcpDeliveryObservation).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'prepared' }),
    );
    expect(harness.gateway.companionEndIcpEpisodeActivity).toHaveBeenCalledWith({
      conversationId: suppressedCorrelation.conversationId,
      reasonCode: 'fatigue_exhausted',
    });
    expect(harness.gateway.companionSend).not.toHaveBeenCalled();
    expect(harness.gateway.companionReportFailure).not.toHaveBeenCalled();
  });

  it('holds an approved ICP reply while the agent is busy instead of failing it (q2kao)', async () => {
    const reply = {
      ...makeResponse('answer after the chat'),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
      },
    };
    let calls = 0;
    const harness = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      handleMessage: async (_message, lifecycle) => {
        calls += 1;
        // The exact r7 busy error from the agent invocation path.
        if (calls === 1) throw new Error('Agent is already processing.');
        if (!lifecycle) throw new Error('test expected delivery lifecycle');
        await lifecycle.finalizeDelivery(reply);
        return reply;
      },
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage());

    await vi.waitFor(() => {
      expect(harness.gateway.companionSend).toHaveBeenCalledOnce();
    });
    expect(harness.agentLoop.waitForIdle).toHaveBeenCalled();
    expect(harness.gateway.companionReportFailure).not.toHaveBeenCalled();
    expect(harness.gateway.companionEndIcpEpisodeActivity).not.toHaveBeenCalled();
  });

  it('ends the conversation as recipient_busy_timeout when the agent stays busy past the bound (q2kao)', async () => {
    const harness = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      companionReplyBusyWaitMs: 50,
      waitForIdle: () => new Promise<void>(() => undefined),
      handleMessage: async () => {
        throw new Error('Agent is already processing.');
      },
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage());

    await vi.waitFor(() => {
      expect(harness.gateway.companionReportFailure).toHaveBeenCalledWith({
        channelId: ICP_CHANNEL,
        messageId: INBOUND_ICP_MESSAGE_ID,
        reason: 'processing_failed',
      });
    });
    expect(harness.gateway.companionEndIcpEpisodeActivity).toHaveBeenCalledWith({
      conversationId: inboundIcpCorrelation.conversationId,
      reasonCode: 'recipient_busy_timeout',
    });
    expect(harness.gateway.companionSend).not.toHaveBeenCalled();
  });

  it('recovers a failed correlated reply after restart without another generated turn', async () => {
    const reply = {
      ...makeResponse('durable reply'),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
      },
    };
    let firstPostTurnStarted = 0;
    const first = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      handleMessage: async (_message, lifecycle) => {
        if (!lifecycle) throw new Error('test expected delivery lifecycle');
        await lifecycle.finalizeDelivery(reply);
        firstPostTurnStarted += 1;
        return reply;
      },
      companionSend: async () => {
        throw new Error('peer route unavailable');
      },
    });

    await first.onCompanionMessage(makeCorrelatedCompanionMessage());
    await vi.waitFor(() => {
      expect(first.gateway.companionReportFailure).toHaveBeenCalledWith({
        channelId: ICP_CHANNEL,
        messageId: INBOUND_ICP_MESSAGE_ID,
        reason: 'reply_delivery_failed',
      });
    });
    expect(firstPostTurnStarted).toBe(0);
    const failedObservation = first.agentLoop.recordIcpDeliveryObservation.mock.calls.at(-1)?.[0];
    expect(failedObservation).toMatchObject({
      status: 'failed',
      recoveryResponse: reply,
    });

    let recoveredPostTurnStarted = 0;
    const restarted = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => (
        makeRecordedSource(makeCorrelatedCompanionMessage())
      ),
      findRecordedIcpInitiation: async () => ({
        content: reply.content,
        correlation: replyIcpCorrelation,
        recoveryResponse: reply,
      }),
      findIcpDeliveryObservation: async () => failedObservation,
      handleMessage: async (_message, lifecycle) => {
        if (!lifecycle?.recoveredResponse) throw new Error('test expected recovered response');
        await lifecycle.finalizeDelivery(lifecycle.recoveredResponse);
        recoveredPostTurnStarted += 1;
        return lifecycle.recoveredResponse;
      },
      companionSend: async channelId => ({
        channelId,
        messageId: 'companion-reply-recovered',
        deliveredTo: [ICP_A],
        skippedOffline: [],
      }),
    });

    await restarted.onCompanionMessage(makeCorrelatedCompanionMessage({
      timestamp: '2026-03-02T05:00:00.000Z',
    }));

    expect(restarted.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
    expect(recoveredPostTurnStarted).toBe(1);
    expect(restarted.gateway.companionSend).toHaveBeenCalledTimes(1);
    expect(restarted.agentLoop.recordIcpDeliveryObservation).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'delivered' }),
    );
  });

  it('recovers a pending reply from its assistant row when no delivery observation survived', async () => {
    const reply = {
      ...makeResponse('assistant-row reply'),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
      },
    };
    let recoveredPostTurnStarted = 0;
    const restarted = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => (
        makeRecordedSource(makeCorrelatedCompanionMessage())
      ),
      findRecordedIcpInitiation: async () => ({
        content: reply.content,
        correlation: replyIcpCorrelation,
        recoveryResponse: reply,
      }),
      findIcpDeliveryObservation: async () => null,
      handleMessage: async (_message, lifecycle) => {
        if (!lifecycle?.recoveredResponse) throw new Error('test expected assistant-row recovery');
        await lifecycle.finalizeDelivery(lifecycle.recoveredResponse);
        recoveredPostTurnStarted += 1;
        return lifecycle.recoveredResponse;
      },
      companionSend: async channelId => ({
        channelId,
        messageId: 'companion-reply-stable-recovery',
        deliveredTo: [ICP_A],
        skippedOffline: [],
      }),
    });

    await restarted.onCompanionMessage(makeCorrelatedCompanionMessage({
      timestamp: '2026-03-02T05:00:00.000Z',
    }));

    expect(restarted.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
    expect(recoveredPostTurnStarted).toBe(1);
    expect(restarted.gateway.companionSend).toHaveBeenCalledTimes(1);
    expect(restarted.agentLoop.recordIcpDeliveryObservation).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'delivered', turnCompleted: true }),
    );
    const handled = restarted.agentLoop.handleMessage.mock.calls[0][0] as SubstrateMessage;
    expect(handled.timestamp).toEqual(new Date('2026-03-02T00:00:00.000Z'));
    // Looked for since the stored message, not since this repeated delivery.
    const lookup = [ICP_CHANNEL, INBOUND_ICP_MESSAGE_ID, Date.parse('2026-03-02T00:00:00.000Z')];
    expect(restarted.agentLoop.findRecordedIcpInitiation).toHaveBeenCalledWith(...lookup);
    expect(restarted.agentLoop.findIcpDeliveryObservation).toHaveBeenCalledWith(...lookup);
    // No time says how old the first delivery is.
    expect(restarted.agentLoop.findRecordedCompanionSourceMessage)
      .toHaveBeenCalledWith(ICP_CHANNEL, INBOUND_ICP_MESSAGE_ID);
  });

  it.each([
    ['conversation', {
      conversationId: '55555555-5555-4555-8555-555555555555',
    }],
    ['root initiation', {
      rootInitiationId: '88888888-8888-4888-8888-888888888888',
    }],
    ['initiator', { initiatedByCompanionId: ICP_B }],
    ['participant inversion', {
      localCompanionId: ICP_A,
      peerCompanionId: ICP_B,
    }],
    ['episode origin', { costOriginStage: 'maintenance' }],
  ])('rejects a restart recovery transplanted onto another %s lineage', async (_label, changes) => {
    const transplantedCorrelation = { ...replyIcpCorrelation, ...changes };
    const transplantedResponse = {
      ...makeResponse('transplanted reply'),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: transplantedCorrelation.turnId,
        requestId: transplantedCorrelation.requestId,
        icpCorrelation: transplantedCorrelation,
      },
    };
    const restarted = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => (
        makeRecordedSource(makeCorrelatedCompanionMessage())
      ),
      findRecordedIcpInitiation: async () => ({
        content: transplantedResponse.content,
        correlation: transplantedCorrelation,
        recoveryResponse: transplantedResponse,
      }),
    });

    await expect(restarted.onCompanionMessage(makeCorrelatedCompanionMessage({
      timestamp: '2026-03-02T05:00:00.000Z',
    }))).rejects.toThrow(/durable inbound episode lineage/i);
    expect(restarted.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(restarted.gateway.companionSend).not.toHaveBeenCalled();
  });

  it.each([
    ['suppressed content', {
      status: 'suppressed',
      correlation: replyIcpCorrelation,
      content: 'forged suppressed reply',
      expectedError: /suppressed recovery contains a deliverable response/i,
    }],
    ['delivered transport content', {
      status: 'delivered',
      correlation: replyIcpCorrelation,
      content: ' \n\t ',
      expectedError: /delivered recovery is missing transport content/i,
    }],
    ['failed transport content', {
      status: 'failed',
      correlation: replyIcpCorrelation,
      content: ' \n\t ',
      expectedError: /failed recovery is missing transport content/i,
    }],
  ])('rejects contradictory recovery %s before execution', async (_label, fixture) => {
    const response = {
      ...makeResponse(fixture.content),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: fixture.correlation.turnId,
        requestId: fixture.correlation.requestId,
        icpCorrelation: fixture.correlation,
      },
    };
    const restarted = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => (
        makeRecordedSource(makeCorrelatedCompanionMessage())
      ),
      findIcpDeliveryObservation: async () => ({
        channelId: ICP_CHANNEL,
        sourceMessageId: INBOUND_ICP_MESSAGE_ID,
        status: fixture.status,
        recoveryResponse: response,
      }),
    });

    await expect(restarted.onCompanionMessage(makeCorrelatedCompanionMessage({
      timestamp: '2026-03-02T05:00:00.000Z',
    }))).rejects.toThrow(fixture.expectedError);
    expect(restarted.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(restarted.gateway.companionSend).not.toHaveBeenCalled();
  });

  it('completes a delivered restart replay from its durable response without resending', async () => {
    const reply = {
      ...makeResponse('already delivered reply'),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
      },
    };
    const deliveredObservation = {
      channelId: ICP_CHANNEL,
      sourceMessageId: INBOUND_ICP_MESSAGE_ID,
      status: 'delivered' as const,
      gatewayMessageId: 'already-delivered-message',
      deliveredTo: [ICP_A],
      recoveryResponse: reply,
    };
    const restarted = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => (
        makeRecordedSource(makeCorrelatedCompanionMessage())
      ),
      findIcpDeliveryObservation: async () => deliveredObservation,
      handleMessage: async (_message, lifecycle) => {
        expect(lifecycle?.recoveredResponse).toEqual(reply);
        await lifecycle?.finalizeDelivery(reply);
        return reply;
      },
    });

    await restarted.onCompanionMessage(makeCorrelatedCompanionMessage({
      timestamp: '2026-03-02T05:00:00.000Z',
    }));

    expect(restarted.gateway.companionSend).not.toHaveBeenCalled();
    expect(restarted.agentLoop.recordIcpDeliveryObservation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: 'delivered',
        gatewayMessageId: 'already-delivered-message',
        turnCompleted: true,
      }),
    );
  });

  it('recovers a durably suppressed turn without regenerating or sending a reply', async () => {
    const suppressed = {
      ...makeResponse(''),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
        noReply: {
          schemaVersion: 1 as const,
          disposition: 'intentional_no_reply' as const,
          source: 'response_control_tool' as const,
          auditId: 'no-reply-restart',
          decidedAt: Date.parse('2026-03-02T00:00:00.000Z'),
          turnId: replyIcpCorrelation.turnId as TurnID,
          requestId: replyIcpCorrelation.requestId,
          channelId: ICP_CHANNEL,
        },
      },
    };
    const restarted = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => (
        makeRecordedSource(makeCorrelatedCompanionMessage())
      ),
      findIcpDeliveryObservation: async () => ({
        channelId: ICP_CHANNEL,
        sourceMessageId: INBOUND_ICP_MESSAGE_ID,
        status: 'suppressed',
        recoveryResponse: suppressed,
      }),
      handleMessage: async (_message, lifecycle) => {
        expect(lifecycle?.recoveredResponse).toEqual(suppressed);
        await lifecycle?.finalizeDelivery(suppressed);
        return suppressed;
      },
    });

    await restarted.onCompanionMessage(makeCorrelatedCompanionMessage({
      timestamp: '2026-03-02T05:00:00.000Z',
    }));

    expect(restarted.agentLoop.handleMessage).toHaveBeenCalledOnce();
    expect(restarted.gateway.companionSend).not.toHaveBeenCalled();
    expect(restarted.agentLoop.recordIcpDeliveryObservation).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'suppressed', turnCompleted: true }),
    );
  });

  it('resumes a correlated turn when only the inbound source row survived the crash', async () => {
    const reply = {
      ...makeResponse('reply after source-only recovery'),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
      },
    };
    const restarted = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => (
        makeRecordedSource(makeCorrelatedCompanionMessage())
      ),
      findRecordedIcpInitiation: async () => null,
      handleMessage: async (_message, lifecycle) => {
        expect(lifecycle?.sourceAlreadyPersisted).toBe(true);
        if (!lifecycle) throw new Error('test expected delivery lifecycle');
        await lifecycle.finalizeDelivery(reply);
        return reply;
      },
      companionSend: async channelId => ({
        channelId,
        messageId: 'companion-reply-source-only-recovery',
        deliveredTo: [ICP_A],
        skippedOffline: [],
      }),
    });

    await restarted.onCompanionMessage(makeCorrelatedCompanionMessage({
      timestamp: '2026-03-02T05:00:00.000Z',
      attachments: [{
        url: 'https://example.invalid/replay-only.png',
        contentType: 'image/png',
        name: 'replay-only.png',
      }],
    }));

    expect(restarted.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
    expect(restarted.gateway.companionSend).toHaveBeenCalledTimes(1);
    expect(restarted.agentLoop.recordIcpDeliveryObservation).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'delivered', turnCompleted: true }),
    );
    const handled = restarted.agentLoop.handleMessage.mock.calls[0][0] as SubstrateMessage;
    expect(handled.timestamp).toEqual(new Date('2026-03-02T00:00:00.000Z'));
    expect(handled).toMatchObject({
      channelType: 'companion',
      isDirectMessage: true,
      routing: {
        source: 'companion',
        authorIsMachineIntelligence: true,
        icpCorrelation: inboundIcpCorrelation,
      },
    });
    expect(Object.keys(handled.routing ?? {}).sort()).toEqual([
      'authorIsMachineIntelligence',
      'icpCorrelation',
      'source',
    ]);
    expect(handled.attachments).toBeUndefined();
  });

  it('rejects a restart replay whose stable source id carries a changed durable envelope', async () => {
    const original = makeCorrelatedCompanionMessage();
    const harness = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => makeRecordedSource(original),
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage({
      content: 'changed after gateway restart',
      timestamp: '2026-03-02T05:00:00.000Z',
    }));

    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(harness.gateway.companionReportFailure).toHaveBeenCalledWith({
      channelId: ICP_CHANNEL,
      messageId: INBOUND_ICP_MESSAGE_ID,
      reason: 'processing_failed',
    });
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'companion.message.durable_dedupe_error',
      expect.objectContaining({
        channelId: ICP_CHANNEL,
        messageId: INBOUND_ICP_MESSAGE_ID,
        error: 'Companion replay envelope does not match its durable source entry',
      }),
    );
  });

  it.each([
    ['channel type', { channelType: 'api' }],
    ['DM flag', { isDirectMessage: false }],
    ['routing source', {
      routing: {
        source: 'api',
        authorIsMachineIntelligence: true,
        icpCorrelation: inboundIcpCorrelation,
      },
    }],
    ['machine-intelligence identity', {
      routing: {
        source: 'companion',
        authorIsMachineIntelligence: false,
        icpCorrelation: inboundIcpCorrelation,
      },
    }],
    ['ICP correlation', {
      routing: {
        source: 'companion',
        authorIsMachineIntelligence: true,
      },
    }],
    ['extra trust routing', {
      routing: {
        source: 'companion',
        authorIsMachineIntelligence: true,
        channelPrivacy: 'public',
        canonicalContactId: 'wrong-contact',
        icpCorrelation: inboundIcpCorrelation,
      },
    }],
  ])('rejects restart replay with changed canonical %s', async (_label, overrides) => {
    const original = makeCorrelatedCompanionMessage();
    const harness = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => makeRecordedSource(original),
    });

    await harness.onCompanionMessage(makeCorrelatedCompanionMessage({
      ...overrides,
      timestamp: '2026-03-02T05:00:00.000Z',
    }));

    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(harness.gateway.companionReportFailure).toHaveBeenCalledWith({
      channelId: ICP_CHANNEL,
      messageId: INBOUND_ICP_MESSAGE_ID,
      reason: 'processing_failed',
    });
  });

  it('owns a correlated envelope before awaiting durable recovery state', async () => {
    const durableLookup = createDeferred<RecordedCompanionSourceMessage | null>();
    const reply = {
      ...makeResponse('single raced reply'),
      channelId: ICP_CHANNEL,
      metadata: {
        ...makeResponse('').metadata,
        turnId: replyIcpCorrelation.turnId,
        requestId: replyIcpCorrelation.requestId,
        icpCorrelation: replyIcpCorrelation,
      },
    };
    const harness = createHarness({
      config: { companionId: ICP_B } as SubstrateConfig,
      findRecordedCompanionSourceMessage: async () => await durableLookup.promise,
      handleMessage: async (_message, lifecycle) => {
        if (!lifecycle) throw new Error('test expected delivery lifecycle');
        await lifecycle.finalizeDelivery(reply);
        return reply;
      },
      companionSend: async channelId => ({
        channelId,
        messageId: 'companion-reply-race-owner',
        deliveredTo: [ICP_A],
        skippedOffline: [],
      }),
    });

    const first = harness.onCompanionMessage(makeCorrelatedCompanionMessage());
    await Promise.resolve();
    await Promise.resolve();
    await harness.onCompanionMessage(makeCorrelatedCompanionMessage());
    expect(harness.agentLoop.findRecordedCompanionSourceMessage).toHaveBeenCalledTimes(1);

    durableLookup.resolve(null);
    await first;
    await vi.waitFor(() => expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1));
    expect(harness.gateway.companionSend).toHaveBeenCalledTimes(1);
  });

  it('runs companion messages through the normal turn pipeline and replies via the companion lane', async () => {
    const harness = createHarness({
      handleMessage: async () => makeResponse('companion reply'),
    });
    const message = makeCompanionMessage({
      timestamp: '2026-03-02T02:00:00.000Z',
      replyToMessageId: 'cmsg-opening',
      routing: {
        source: 'companion',
        authorIsMachineIntelligence: true,
        channelPrivacy: 'private',
        room: { placeId: 'living_room', privacy: 'private' },
      },
    });

    await harness.onCompanionMessage(message);

    await vi.waitFor(() => {
      expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
      expect(harness.gateway.companionSend).toHaveBeenCalledWith(
        'companion-room:living_room',
        'companion reply',
        'Selene',
        'cmsg-1',
      );
    });
    // Timestamp deserialized before the turn pipeline sees it.
    const handled = harness.agentLoop.handleMessage.mock.calls[0][0] as SubstrateMessage;
    expect(handled.timestamp).toBeInstanceOf(Date);
    expect(handled.replyToMessageId).toBe('cmsg-opening');
    expect(handled.routing).toMatchObject({
      channelPrivacy: 'private',
      room: { placeId: 'living_room', privacy: 'private' },
    });
    expect(harness.trackSessionActivity).toHaveBeenCalledTimes(1);
    // The reply never leaks onto another channel surface.
    expect(harness.gateway.discordSend).not.toHaveBeenCalled();
  });

  it('sends nothing when the turn produces empty content (fatigue suppression terminates the exchange)', async () => {
    const harness = createHarness({
      handleMessage: async () => makeResponse(''),
    });

    await harness.onCompanionMessage(makeCompanionMessage());

    await vi.waitFor(() => {
      expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
    });
    expect(harness.gateway.companionSend).not.toHaveBeenCalled();

    await harness.onCompanionMessage(makeCompanionMessage());
    expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
  });

  it('drops duplicate companion notifications and audits the disposition', async () => {
    const gate = createDeferred<AgentResponse>();
    const harness = createHarness({
      handleMessage: async () => gate.promise,
    });
    const message = makeCompanionMessage({ id: 'cmsg-dup' });

    await harness.onCompanionMessage(message);
    await harness.onCompanionMessage(message);

    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('gateway.message.duplicate', {
      route: 'companion',
      channelId: message.channelId,
      messageId: 'cmsg-dup',
      disposition: 'in_flight',
    });
    gate.resolve(makeResponse('late reply'));
    await vi.waitFor(() => {
      expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
      expect(harness.gateway.companionSend).toHaveBeenCalledTimes(1);
    });

    await harness.onCompanionMessage(message);
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('gateway.message.duplicate', {
      route: 'companion',
      channelId: message.channelId,
      messageId: 'cmsg-dup',
      disposition: 'cached',
    });
    expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);
  });

  it('drops a gateway replay already present in durable recipient L0 after restart', async () => {
    const message = makeCompanionMessage({ id: 'companion-initiation-restart-safe' });
    const harness = createHarness({
      findRecordedCompanionSourceMessage: async (_channelId, sourceMessageId) => (
        sourceMessageId === message.id ? makeRecordedSource(message) : null
      ),
    });

    await harness.onCompanionMessage(message);

    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(harness.gateway.companionSend).not.toHaveBeenCalled();
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('gateway.message.duplicate', {
      route: 'companion',
      channelId: message.channelId,
      messageId: 'companion-initiation-restart-safe',
      disposition: 'durable',
    });
  });

  it('reports a deterministic failure when durable companion dedupe cannot be read', async () => {
    const harness = createHarness({
      findRecordedCompanionSourceMessage: async () => {
        throw new Error('journal unavailable');
      },
    });
    const message = makeCompanionMessage({ id: 'companion-dedupe-read-failure' });

    await harness.onCompanionMessage(message);

    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(harness.gateway.companionSend).not.toHaveBeenCalled();
    expect(harness.gateway.companionReportFailure).toHaveBeenCalledWith({
      channelId: 'companion-room:living_room',
      messageId: 'companion-dedupe-read-failure',
      reason: 'processing_failed',
    });
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'companion.message.durable_dedupe_error',
      {
        channelId: 'companion-room:living_room',
        messageId: 'companion-dedupe-read-failure',
        error: 'journal unavailable',
      },
    );
  });

  it('reports companion turn failures and keeps the source message retryable', async () => {
    const handleMessage = vi.fn()
      .mockRejectedValueOnce(new Error('turn exploded'))
      .mockResolvedValueOnce(makeResponse(''));
    const harness = createHarness({
      handleMessage,
    });
    const message = makeCompanionMessage({ id: 'cmsg-err' });

    await harness.onCompanionMessage(message);

    await vi.waitFor(() => {
      expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith('companion.message.error', {
        channelId: 'companion-room:living_room',
        messageId: 'cmsg-err',
        error: 'turn exploded',
        reason: 'processing_failed',
      });
    });
    expect(harness.gateway.companionReportFailure).toHaveBeenCalledWith({
      channelId: 'companion-room:living_room',
      messageId: 'cmsg-err',
      reason: 'processing_failed',
    });

    await harness.onCompanionMessage(message);
    await vi.waitFor(() => {
      expect(handleMessage).toHaveBeenCalledTimes(2);
    });
  });

  it('reports companion reply delivery failures without sending conversational error text', async () => {
    const harness = createHarness({
      handleMessage: async () => makeResponse('reply that cannot be delivered'),
      companionSend: async () => {
        throw new Error('peer route unavailable');
      },
    });

    await harness.onCompanionMessage(makeCompanionMessage({ id: 'cmsg-send-err' }));

    await vi.waitFor(() => {
      expect(harness.gateway.companionReportFailure).toHaveBeenCalledWith({
        channelId: 'companion-room:living_room',
        messageId: 'cmsg-send-err',
        reason: 'reply_delivery_failed',
      });
    });
    expect(harness.gateway.companionSend).toHaveBeenCalledTimes(1);
  });

  it('records companion delivery failures as system observations without a reply turn', async () => {
    const harness = createHarness();
    const notification: CompanionMessageDeliveryFailureNotification = {
      channelId: 'companion-room:living_room',
      messageId: 'cmsg-origin',
      reportingCompanionId: 'comp-b',
      reason: 'processing_failed',
      reportedAt: '2026-07-09T18:00:00.000Z',
    };

    await harness.onCompanionDeliveryFailure(notification);

    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
    expect(harness.agentLoop.observeMessage).toHaveBeenCalledWith(expect.objectContaining({
      id: 'companion-delivery-failure:cmsg-origin:comp-b',
      channelId: 'companion-room:living_room',
      channelType: 'companion',
      authorId: 'system:companion-delivery',
      routing: {
        source: 'companion',
        responseMode: 'observe',
      },
    }));
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'companion.message.delivery_failed',
      notification,
    );
  });
});

describe('registerGatewayMessageHandlers — participation appraiser wiring (jp36.3.3.1)', () => {
  const CHANNEL = 'discord:general';

  function makeParticipationCandidate(
    overrides: Partial<ParticipationCandidate> = {},
  ): ParticipationCandidate {
    return {
      schemaVersion: 1,
      channelId: CHANNEL,
      channelType: 'discord',
      sourceMessageId: 'discord-observe-participation-1',
      trigger: 'passive_name',
      triggerAuthorId: 'human-alice',
      triggerAuthorIsMachine: false,
      triggerAuthorName: 'Alice',
      triggerContent: 'I wonder what Selene thinks about that',
      triggerTimestampMs: 1_000_000,
      matchedName: true,
      matchedDirectAddress: false,
      precedingContext: [],
      createdAtMs: 1_000_001,
      ...overrides,
    };
  }

  function createdBuilder(candidate: ParticipationCandidate): PassiveNameCandidatePort {
    return { build: vi.fn(async () => ({ status: 'created' as const, candidate })) };
  }

  function observeMessage() {
    return makeMessage({
      id: 'discord-observe-participation-1',
      channelId: CHANNEL,
      channelType: 'discord',
      timestamp: '2026-03-02T02:00:00.000Z',
      routing: { source: 'discord', responseMode: 'observe' },
    });
  }

  it('appraises a created candidate and emits the typed bus event plus completed audit', async () => {
    const candidate = makeParticipationCandidate();
    const appraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async (): Promise<ParticipationAppraisalResult> => ({
        appraisal: { action: 'reply', reasonCode: 'asked_directly', confidence: 0.72 },
        failClosed: false,
      })),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(candidate),
      participationAppraiser: appraiser,
    });
    const events: unknown[] = [];
    harness.eventBus.on('participation.appraisal', (event) => {
      events.push(event);
    });

    await harness.onDiscordMessage(observeMessage());
    await vi.waitFor(() => expect(events).toHaveLength(1));

    // The candidate is routed through the appraiser on the real observe path...
    expect(appraiser.appraise).toHaveBeenCalledWith(candidate);
    // ...the observe path itself still runs (participation never replaces it)...
    expect(harness.agentLoop.observeMessage).toHaveBeenCalledTimes(1);
    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
    // ...a content-free completed audit record is appended...
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'participation.appraisal.completed',
      {
        channelId: CHANNEL,
        sourceMessageId: 'discord-observe-participation-1',
        trigger: 'passive_name',
        action: 'reply',
        reasonCode: 'asked_directly',
        confidence: 0.72,
        failClosed: false,
      },
    );
    // ...and the typed bus event carries exactly the ternary decision.
    expect(events[0]).toMatchObject({
      channelId: CHANNEL,
      sourceMessageId: 'discord-observe-participation-1',
      trigger: 'passive_name',
      action: 'reply',
      reasonCode: 'asked_directly',
      confidence: 0.72,
      failClosed: false,
    });
    expect(events[0]).toHaveProperty('timestamp');
  });

  it('does not block participation appraisal behind observed group memory work', async () => {
    const candidate = makeParticipationCandidate();
    const deferredMemory = createDeferred<
      Awaited<ReturnType<ObservedGroupMemorySchedulerPort['observeMessage']>>
    >();
    const observedGroupMemoryScheduler: ObservedGroupMemorySchedulerPort = {
      listDueFailureRetries: vi.fn((): string[] => []),
      retryFailedRange: vi.fn(async (channelId: string) => ({ status: 'skipped' as const, channelId, reason: 'no_backlog' as const })),
      observeMessage: vi.fn(async () => deferredMemory.promise),
    };
    const appraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async (): Promise<ParticipationAppraisalResult> => ({
        appraisal: { action: 'ignore', reasonCode: 'room_context', confidence: 0.7 },
        failClosed: false,
      })),
    };
    const harness = createHarness({
      observedGroupMemoryScheduler,
      passiveNameCandidateBuilder: createdBuilder(candidate),
      participationAppraiser: appraiser,
    });

    const receipt = harness.onDiscordMessage(observeMessage());

    await vi.waitFor(() => {
      expect(appraiser.appraise).toHaveBeenCalledWith(candidate);
    });

    deferredMemory.resolve({
      status: 'skipped',
      channelId: CHANNEL,
      reason: 'threshold_not_met',
      watermarkLagMessageIds: 1,
    });
    await receipt;
  });

  it('returns from observing a group line while its memory extraction never completes (qvwem)', async () => {
    const candidate = makeParticipationCandidate();
    // The extraction never settles: observe latency must not depend on it.
    const observedGroupMemoryScheduler: ObservedGroupMemorySchedulerPort = {
      listDueFailureRetries: vi.fn((): string[] => []),
      retryFailedRange: vi.fn(async (channelId: string) => ({ status: 'skipped' as const, channelId, reason: 'no_backlog' as const })),
      observeMessage: vi.fn(() => new Promise<never>(() => undefined)),
    };
    const appraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async (): Promise<ParticipationAppraisalResult> => ({
        appraisal: { action: 'ignore', reasonCode: 'room_context', confidence: 0.7 },
        failClosed: false,
      })),
    };
    const harness = createHarness({
      observedGroupMemoryScheduler,
      passiveNameCandidateBuilder: createdBuilder(candidate),
      participationAppraiser: appraiser,
    });

    const outcome = await Promise.race([
      harness.onDiscordMessage(observeMessage()).then(() => 'returned' as const),
      new Promise<'blocked'>(resolve => setTimeout(() => resolve('blocked'), 1_000)),
    ]);

    expect(outcome).toBe('returned');
    // The line was journaled, handed to memory scheduling, and still got its
    // participation decision.
    expect(harness.agentLoop.observeMessage).toHaveBeenCalledTimes(1);
    expect(observedGroupMemoryScheduler.observeMessage).toHaveBeenCalledTimes(1);
    expect(appraiser.appraise).toHaveBeenCalledWith(candidate);
  });

  it('observes and appraises a line while the appraisal of the one before still runs, and records the verdicts in the order of the lines', async () => {
    const answers = new Map(['line-1', 'line-2'].map(id => [id, createDeferred<ParticipationAppraisalResult>()]));
    const ignored: ParticipationAppraisalResult = {
      appraisal: { action: 'ignore', reasonCode: 'room_context', confidence: 0.7 },
      failClosed: false,
    };
    const appraise = vi.fn(async (candidate: ParticipationCandidate) => await answers.get(candidate.sourceMessageId)!.promise);
    const harness = createHarness({
      passiveNameCandidateBuilder: {
        build: vi.fn(async (message: SubstrateMessage) => ({
          status: 'created' as const,
          candidate: makeParticipationCandidate({ sourceMessageId: message.id }),
        })),
      },
      participationAppraiser: { appraise },
    });
    const verdicts = () => harness.safeguardAuditTrail.append.mock.calls
      .filter(([event]) => event === 'participation.appraisal.completed')
      .map(([, details]) => details.sourceMessageId);

    await harness.onDiscordMessage({ ...observeMessage(), id: 'line-1' });
    await harness.onDiscordMessage({ ...observeMessage(), id: 'line-2' });
    expect(appraise).toHaveBeenCalledTimes(2);
    expect(verdicts()).toEqual([]);

    answers.get('line-2')!.resolve(ignored);
    answers.get('line-1')!.resolve(ignored);
    await vi.waitFor(() => expect(verdicts()).toHaveLength(2));
    expect(verdicts()).toEqual(['line-1', 'line-2']);
  });

  it('records a fail-closed appraisal on the audit trail and bus (no reply invented)', async () => {
    const candidate = makeParticipationCandidate();
    const appraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async (): Promise<ParticipationAppraisalResult> => ({
        appraisal: { action: 'ignore', reasonCode: 'appraiser_timeout', confidence: 0 },
        failClosed: true,
        failClosedReason: 'appraiser_timeout',
      })),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(candidate),
      participationAppraiser: appraiser,
    });
    const events: { failClosed: boolean; action: string }[] = [];
    harness.eventBus.on('participation.appraisal', (event) => {
      events.push(event as { failClosed: boolean; action: string });
    });

    await harness.onDiscordMessage(observeMessage());
    await vi.waitFor(() => expect(events).toHaveLength(1));

    // The fail-closed degradation is recorded content-free, with its reason.
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'participation.appraisal.completed',
      {
        channelId: CHANNEL,
        sourceMessageId: 'discord-observe-participation-1',
        trigger: 'passive_name',
        action: 'ignore',
        reasonCode: 'appraiser_timeout',
        confidence: 0,
        failClosed: true,
        failClosedReason: 'appraiser_timeout',
      },
    );
    expect(events[0]).toMatchObject({ action: 'ignore', failClosed: true });
    // A fail-closed appraisal never routes a reply through the response path.
    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
  });

  it('never lets an appraiser throw break message observation (belt-and-braces catch)', async () => {
    const candidate = makeParticipationCandidate();
    const appraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async () => {
        throw new Error('appraiser exploded with untrusted echo');
      }),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(candidate),
      participationAppraiser: appraiser,
    });
    const events: unknown[] = [];
    harness.eventBus.on('participation.appraisal', (event) => {
      events.push(event);
    });

    // The observe handler must resolve, not reject, even though the appraiser threw.
    await expect(harness.onDiscordMessage(observeMessage())).resolves.toBeUndefined();

    // Observation still completed for the message.
    expect(harness.agentLoop.observeMessage).toHaveBeenCalledTimes(1);
    // The error is recorded as a distinct audit event; no completed record, no bus event.
    await vi.waitFor(() => expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'participation.appraisal.error',
      expect.objectContaining({
        channelId: CHANNEL,
        sourceMessageId: 'discord-observe-participation-1',
        trigger: 'passive_name',
      }),
    ));
    expect(harness.safeguardAuditTrail.append).not.toHaveBeenCalledWith(
      'participation.appraisal.completed',
      expect.anything(),
    );
    expect(events).toHaveLength(0);
  });

  it('does not appraise when a candidate is suppressed by the passive-name gate', async () => {
    const appraiser: ParticipationAppraiserPort = {
      appraise: vi.fn(async (): Promise<ParticipationAppraisalResult> => ({
        appraisal: { action: 'ignore', reasonCode: 'x', confidence: 0 },
        failClosed: false,
      })),
    };
    const suppressingBuilder: PassiveNameCandidatePort = {
      build: vi.fn(async () => ({
        status: 'suppressed' as const,
        reason: 'not_group' as const,
        channelId: CHANNEL,
        sourceMessageId: 'discord-observe-participation-1',
      })),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: suppressingBuilder,
      participationAppraiser: appraiser,
    });

    await harness.onDiscordMessage(observeMessage());

    expect(appraiser.appraise).not.toHaveBeenCalled();
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'participation.candidate.suppressed',
      expect.objectContaining({ reason: 'not_group' }),
    );
  });

  it('emits a content-free participation.candidate created bus event (jp36.8.3)', async () => {
    const candidate = makeParticipationCandidate();
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(candidate),
    });
    const events: unknown[] = [];
    harness.eventBus.on('participation.candidate', (event) => {
      events.push(event);
    });

    await harness.onDiscordMessage(observeMessage());

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      channelId: CHANNEL,
      sourceMessageId: 'discord-observe-participation-1',
      outcome: 'created',
      trigger: 'passive_name',
      matchedDirectAddress: false,
      precedingContextCount: 0,
    });
    expect(events[0]).toHaveProperty('timestamp');
    // §19 do-not-log: no matched-name string, trigger text, or author name leaks.
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('Selene');
    expect(serialized).not.toContain('Alice');
    expect(serialized).not.toContain('I wonder what');
    expect(serialized).not.toContain('matchedName');
  });

  it('emits a participation.candidate suppressed bus event with the reason enum only', async () => {
    const suppressingBuilder: PassiveNameCandidatePort = {
      build: vi.fn(async () => ({
        status: 'suppressed' as const,
        reason: 'not_group' as const,
        channelId: CHANNEL,
        sourceMessageId: 'discord-observe-participation-1',
        trigger: 'passive_name' as const,
      })),
    };
    const harness = createHarness({ passiveNameCandidateBuilder: suppressingBuilder });
    const events: { outcome: string; suppressionReason?: string }[] = [];
    harness.eventBus.on('participation.candidate', (event) => {
      events.push(event as { outcome: string; suppressionReason?: string });
    });

    await harness.onDiscordMessage(observeMessage());

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      outcome: 'suppressed',
      suppressionReason: 'not_group',
      trigger: 'passive_name',
    });
    // A suppressed candidate never carries a created-only field.
    expect(events[0]).not.toHaveProperty('precedingContextCount');
  });

  it('emits a content-free participation.candidate error event when the gate throws', async () => {
    const throwingBuilder: PassiveNameCandidatePort = {
      build: vi.fn(async () => {
        throw new Error('builder exploded with untrusted room echo: I wonder what Selene thinks');
      }),
    };
    const harness = createHarness({ passiveNameCandidateBuilder: throwingBuilder });
    const events: unknown[] = [];
    harness.eventBus.on('participation.candidate', (event) => {
      events.push(event);
    });

    // The observe handler must resolve, not reject, even though the gate threw.
    await expect(harness.onDiscordMessage(observeMessage())).resolves.toBeUndefined();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ outcome: 'error' });
    // The forensic error text stays on the audit trail, never the typed bus event.
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('Selene');
    expect(serialized).not.toContain('exploded');
    expect(serialized).not.toContain('untrusted');
  });
});

describe('registerGatewayMessageHandlers — reservation phase wiring (jp36.5.1.2)', () => {
  const CHANNEL = 'discord:general';
  const SOURCE_MESSAGE_ID = 'discord-observe-reservation-1';

  function makeCandidate(): ParticipationCandidate {
    return {
      schemaVersion: 1,
      channelId: CHANNEL,
      channelType: 'discord',
      sourceMessageId: SOURCE_MESSAGE_ID,
      trigger: 'passive_name',
      triggerAuthorId: 'human-alice',
      triggerAuthorIsMachine: false,
      triggerAuthorName: 'Alice',
      triggerContent: 'I wonder what Selene thinks',
      triggerTimestampMs: 1_000_000,
      matchedName: true,
      matchedDirectAddress: false,
      precedingContext: [],
      createdAtMs: 1_000_001,
    };
  }

  function createdBuilder(candidate: ParticipationCandidate): PassiveNameCandidatePort {
    return { build: vi.fn(async () => ({ status: 'created' as const, candidate })) };
  }

  function observeMessage() {
    return makeMessage({
      id: SOURCE_MESSAGE_ID,
      channelId: CHANNEL,
      channelType: 'discord',
      timestamp: '2026-03-02T02:00:00.000Z',
      routing: { source: 'discord', responseMode: 'observe' },
    });
  }

  function makeReservationSnapshot(): SpeakingReservationSnapshot {
    return {
      reservationId: '99999999-9999-4999-8999-999999999999',
      channelId: CHANNEL,
      triggerEventId: SOURCE_MESSAGE_ID,
      companionId: '11111111-1111-4111-8111-111111111111',
      episodeId: 'episode-1',
      reservedAtMs: 1_000_100,
      expiresAtMs: 1_120_100,
      status: 'reserved',
      reason: null,
      finalizedAtMs: null,
      revision: 1,
    };
  }

  function makeEpisodeSnapshot(): RoomEpisodeSnapshot {
    return {
      episodeId: 'episode-1',
      channelId: CHANNEL,
      status: 'open',
      pressure: 0,
      openedAtMs: 1_000_000,
      lastActivityAtMs: 1_000_100,
      consecutiveAutonomousTurns: 0,
      lastSpeakerCompanionId: null,
      revision: 1,
      participants: [],
    };
  }

  function replyingAppraiser(action: 'ignore' | 'react' | 'reply'): ParticipationAppraiserPort {
    return {
      appraise: vi.fn(async (): Promise<ParticipationAppraisalResult> => ({
        appraisal:
          action === 'react'
            ? { action, reasonCode: 'ack', confidence: 0.5, reactionClass: 'acknowledge' }
            : { action, reasonCode: 'r', confidence: 0.6 },
        failClosed: false,
      })),
    };
  }

  it('gates a candidate before appraisal so the appraiser model never runs', async () => {
    const appraiser = replyingAppraiser('reply');
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'gated',
        blockedBy: 'fatigue_pot_insufficient',
      })),
      settleAfterAppraisal: vi.fn(),
      releaseIgnored: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      participationAppraiser: appraiser,
      reservationPhase,
    });

    await harness.onDiscordMessage(observeMessage());

    // The gate ran with the candidate's room event...
    expect(reservationPhase.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: CHANNEL, triggerEventId: SOURCE_MESSAGE_ID }),
    );
    // ...and a gated candidate NEVER reaches the appraiser's model call.
    expect(appraiser.appraise).not.toHaveBeenCalled();
    expect(reservationPhase.settleAfterAppraisal).not.toHaveBeenCalled();
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'participation.reservation.gated',
      expect.objectContaining({
        channelId: CHANNEL,
        sourceMessageId: SOURCE_MESSAGE_ID,
        blockedBy: 'fatigue_pot_insufficient',
      }),
    );
    // Observation itself still ran.
    expect(harness.agentLoop.observeMessage).toHaveBeenCalledTimes(1);
  });

  it('reserves, appraises, and releases the reservation on an ignore outcome', async () => {
    const reservation = makeReservationSnapshot();
    const appraiser = replyingAppraiser('ignore');
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'reserved',
        reservation,
        episode: makeEpisodeSnapshot(),
        replayed: false,
      })),
      settleAfterAppraisal: vi.fn(async () => 'released' as const),
      releaseIgnored: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      participationAppraiser: appraiser,
      reservationPhase,
    });

    await harness.onDiscordMessage(observeMessage());

    expect(appraiser.appraise).toHaveBeenCalledTimes(1);
    // The reservation is settled with the ignore action → released.
    expect(reservationPhase.settleAfterAppraisal).toHaveBeenCalledWith(
      reservation,
      'ignore',
      expect.any(Number),
    );
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'participation.reservation.reserved',
      expect.objectContaining({ reservationId: reservation.reservationId, replayed: false }),
    );
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'participation.reservation.settled',
      expect.objectContaining({ action: 'ignore', settlement: 'released' }),
    );
  });

  it('retains the reservation on a reply outcome (handed to the egress phase)', async () => {
    const reservation = makeReservationSnapshot();
    const appraiser = replyingAppraiser('reply');
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'reserved',
        reservation,
        episode: makeEpisodeSnapshot(),
        replayed: false,
      })),
      settleAfterAppraisal: vi.fn(async () => 'retained' as const),
      releaseIgnored: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      participationAppraiser: appraiser,
      reservationPhase,
    });

    await harness.onDiscordMessage(observeMessage());

    expect(reservationPhase.settleAfterAppraisal).toHaveBeenCalledWith(
      reservation,
      'reply',
      expect.any(Number),
    );
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'participation.reservation.settled',
      expect.objectContaining({ action: 'reply', settlement: 'retained' }),
    );
    // The reservation phase never itself sends — a reply routes downstream.
    expect(harness.agentLoop.handleMessage).not.toHaveBeenCalled();
  });

  it('releases a reservation when reserved but no appraiser is wired to promote it', async () => {
    const reservation = makeReservationSnapshot();
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'reserved',
        reservation,
        episode: makeEpisodeSnapshot(),
        replayed: false,
      })),
      settleAfterAppraisal: vi.fn(async () => 'released' as const),
      releaseIgnored: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      reservationPhase,
    });

    await harness.onDiscordMessage(observeMessage());

    // No appraiser → the candidate can never become a reply → released as ignore.
    expect(reservationPhase.settleAfterAppraisal).toHaveBeenCalledWith(
      reservation,
      'ignore',
      expect.any(Number),
    );
  });

  it('emits a content-free participation.reservation gated bus event (jp36.8.3)', async () => {
    const appraiser = replyingAppraiser('reply');
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'gated',
        blockedBy: 'room_flooded',
      })),
      settleAfterAppraisal: vi.fn(),
      releaseIgnored: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      participationAppraiser: appraiser,
      reservationPhase,
    });
    const events: unknown[] = [];
    harness.eventBus.on('participation.reservation', (event) => {
      events.push(event);
    });

    await harness.onDiscordMessage(observeMessage());

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      channelId: CHANNEL,
      sourceMessageId: SOURCE_MESSAGE_ID,
      trigger: 'passive_name',
      outcome: 'gated',
      blockedBy: 'room_flooded',
    });
    expect(events[0]).toHaveProperty('timestamp');
    // §19 do-not-log: the trigger text never rides the gated telemetry event.
    expect(JSON.stringify(events[0])).not.toContain('I wonder what');
  });

  it('emits reserved then settled participation.reservation bus events', async () => {
    const reservation = makeReservationSnapshot();
    const appraiser = replyingAppraiser('ignore');
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'reserved',
        reservation,
        episode: makeEpisodeSnapshot(),
        replayed: false,
      })),
      settleAfterAppraisal: vi.fn(async () => 'released' as const),
      releaseIgnored: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      participationAppraiser: appraiser,
      reservationPhase,
    });
    const events: { outcome: string }[] = [];
    harness.eventBus.on('participation.reservation', (event) => {
      events.push(event as { outcome: string });
    });

    await harness.onDiscordMessage(observeMessage());

    expect(events.map(e => e.outcome)).toEqual(['reserved', 'settled']);
    expect(events[0]).toMatchObject({
      outcome: 'reserved',
      reservationId: reservation.reservationId,
      episodeId: reservation.episodeId,
      replayed: false,
    });
    expect(events[1]).toMatchObject({
      outcome: 'settled',
      reservationId: reservation.reservationId,
      action: 'ignore',
      settlement: 'released',
    });
  });

  it('emits a content-free participation.egress settled bus event on a granted reply', async () => {
    const reservation = makeReservationSnapshot();
    const appraiser = replyingAppraiser('reply');
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'reserved',
        reservation,
        episode: makeEpisodeSnapshot(),
        replayed: false,
      })),
      settleAfterAppraisal: vi.fn(async () => 'retained' as const),
      releaseIgnored: vi.fn(),
    };
    const egressLeasePhase: EgressLeasePhasePort = {
      grantReply: vi.fn(async (): Promise<EgressLeaseDecision> => ({
        channelId: CHANNEL,
        triggerEventId: SOURCE_MESSAGE_ID,
        companionId: reservation.companionId,
        outcome: 'delivered',
        breakerState: 'closed',
        drawOutcome: 'drawn',
      })),
      releaseReact: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      participationAppraiser: appraiser,
      reservationPhase,
      egressLeasePhase,
    });
    const events: unknown[] = [];
    harness.eventBus.on('participation.egress', (event) => {
      events.push(event);
    });

    await harness.onDiscordMessage(observeMessage());

    expect(egressLeasePhase.grantReply).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      channelId: CHANNEL,
      sourceMessageId: SOURCE_MESSAGE_ID,
      trigger: 'passive_name',
      reservationId: reservation.reservationId,
      outcome: 'settled',
      action: 'reply',
      leaseOutcome: 'delivered',
      breakerState: 'closed',
      drawOutcome: 'drawn',
    });
    expect(events[0]).toHaveProperty('timestamp');
    // §19 do-not-log: the generated reply / trigger text never rides egress telemetry.
    expect(JSON.stringify(events[0])).not.toContain('I wonder what');
  });

  it('normalizes fractional monotonic time before durable arbiter phase calls', async () => {
    const reservation = makeReservationSnapshot();
    const appraiser = replyingAppraiser('reply');
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'reserved',
        reservation,
        episode: makeEpisodeSnapshot(),
        replayed: false,
      })),
      settleAfterAppraisal: vi.fn(async () => 'retained' as const),
      releaseIgnored: vi.fn(),
    };
    const egressLeasePhase: EgressLeasePhasePort = {
      grantReply: vi.fn(async (): Promise<EgressLeaseDecision> => ({
        channelId: CHANNEL,
        triggerEventId: SOURCE_MESSAGE_ID,
        companionId: reservation.companionId,
        outcome: 'delivered',
        breakerState: 'closed',
        drawOutcome: 'drawn',
      })),
      releaseReact: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      participationAppraiser: appraiser,
      reservationPhase,
      egressLeasePhase,
      nowMonotonicMs: () => 1_000_100.75,
    });

    await harness.onDiscordMessage(observeMessage());

    expect(reservationPhase.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ nowMs: 1_000_100 }),
    );
    expect(reservationPhase.settleAfterAppraisal).toHaveBeenCalledWith(
      reservation,
      'reply',
      1_000_100,
    );
    expect(egressLeasePhase.grantReply).toHaveBeenCalledWith(
      reservation,
      expect.objectContaining({ action: 'reply' }),
      expect.objectContaining({
        kind: 'inbound_room_message',
        sourceEventId: SOURCE_MESSAGE_ID,
      }),
      1_000_100,
    );
  });

  it('surfaces the Law-36 breaker firing record on the audit trail and bus when a decision fires', async () => {
    const reservation = makeReservationSnapshot();
    const appraiser = replyingAppraiser('reply');
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'reserved',
        reservation,
        episode: makeEpisodeSnapshot(),
        replayed: false,
      })),
      settleAfterAppraisal: vi.fn(async () => 'retained' as const),
      releaseIgnored: vi.fn(),
    };
    const firing: RoomEpisodeCircuitBreakerFiring = {
      protectedCondition: ROOM_EPISODE_CIRCUIT_BREAKER_PROTECTED_CONDITION,
      attribution: ROOM_EPISODE_CIRCUIT_BREAKER_ATTRIBUTION,
      channelId: CHANNEL,
      transition: 'closed_to_open',
      actionSuppressed: ROOM_EPISODE_CIRCUIT_BREAKER_SUPPRESSED_ACTION,
      signals: {
        pressure: 9.5,
        tripThreshold: 8,
        resetThreshold: 4,
        wrapUpThreshold: 6,
        contributingEventCount: 12,
      },
      firedAtMs: 1_700_000_000_000,
    };
    const egressLeasePhase: EgressLeasePhasePort = {
      grantReply: vi.fn(async (): Promise<EgressLeaseDecision> => ({
        channelId: CHANNEL,
        triggerEventId: SOURCE_MESSAGE_ID,
        companionId: reservation.companionId,
        outcome: 'breaker_suppressed',
        breakerState: 'open',
        breakerFiring: firing,
      })),
      releaseReact: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      participationAppraiser: appraiser,
      reservationPhase,
      egressLeasePhase,
    });
    const events: unknown[] = [];
    harness.eventBus.on('participation.egress', (event) => {
      events.push(event);
    });

    await harness.onDiscordMessage(observeMessage());

    // Bus event carries the structural firing record.
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      outcome: 'settled',
      leaseOutcome: 'breaker_suppressed',
      breakerState: 'open',
      breakerFiring: firing,
    });
    // Audit trail mirrors it.
    expect(harness.safeguardAuditTrail.append).toHaveBeenCalledWith(
      'participation.egress.settled',
      expect.objectContaining({
        breakerState: 'open',
        breakerFiring: firing,
      }),
    );
    // §19 do-not-log: the payload is content-free (enums/numbers/channelId only).
    expect(JSON.stringify(events[0])).not.toContain('I wonder what');
  });

  it('omits breakerFiring from the audit trail and bus when a decision does not fire', async () => {
    const reservation = makeReservationSnapshot();
    const appraiser = replyingAppraiser('reply');
    const reservationPhase: ReservationPhasePort = {
      reserve: vi.fn(async (): Promise<ReservationDecision> => ({
        outcome: 'reserved',
        reservation,
        episode: makeEpisodeSnapshot(),
        replayed: false,
      })),
      settleAfterAppraisal: vi.fn(async () => 'retained' as const),
      releaseIgnored: vi.fn(),
    };
    const egressLeasePhase: EgressLeasePhasePort = {
      grantReply: vi.fn(async (): Promise<EgressLeaseDecision> => ({
        channelId: CHANNEL,
        triggerEventId: SOURCE_MESSAGE_ID,
        companionId: reservation.companionId,
        outcome: 'delivered',
        breakerState: 'closed',
      })),
      releaseReact: vi.fn(),
    };
    const harness = createHarness({
      passiveNameCandidateBuilder: createdBuilder(makeCandidate()),
      participationAppraiser: appraiser,
      reservationPhase,
      egressLeasePhase,
    });
    const events: unknown[] = [];
    harness.eventBus.on('participation.egress', (event) => {
      events.push(event);
    });

    await harness.onDiscordMessage(observeMessage());

    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty('breakerFiring');
    const settledCall = (harness.safeguardAuditTrail.append as ReturnType<typeof vi.fn>).mock.calls
      .find((call) => call[0] === 'participation.egress.settled');
    expect(settledCall).toBeDefined();
    expect(settledCall?.[1]).not.toHaveProperty('breakerFiring');
  });
});

describe('registerGatewayMessageHandlers — bounded room participation lease (jp36.5.5)', () => {
  /** The reply pump is detached; let its queued turn finish before asserting. */
  async function settleDiscordPump(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  const ROOM = 'discord:general';
  const OTHER_ROOM = 'discord:offtopic';
  const COMPANION_ID = '11111111-1111-4111-8111-111111111111';
  // The gate and the candidate staleness guard both run on the wall clock, so
  // this assembled test uses live timestamps rather than a frozen fixture date.
  const NOW = Date.now();

  function leaseSettings(): RoomParticipationLeaseSettings {
    return {
      ...createDefaultRoomParticipationLeaseSettings(),
      enabled: true,
      continuationCooldownMs: 0,
      minContentChars: 4,
    };
  }

  /**
   * The real lease coordinator and the real passive-name gate behind the real
   * registered handlers — only the durable store and the model call are
   * substituted. This is the assembled multi-message path the bead cares about:
   * summons → delivered reply → name-free follow-up → appraiser.
   */
  function createParticipationHarness(input?: {
    settings?: RoomParticipationLeaseSettings;
    sessionEntries?: SessionEntry[];
    /** Disables the name-spam debounce so one test may send several summonses. */
    debounceWindowMs?: number;
  }) {
    const store = new FakeRoomParticipationLeaseStore();
    const coordinator = new RoomParticipationLeaseCoordinator({
      companionId: COMPANION_ID,
      store,
      scopeClassifier: { classifyChannelMemoryScope: async () => 'group' },
      settings: input?.settings ?? leaseSettings(),
    });
    const passiveNameCandidateBuilder = new PassiveNameCandidateBuilder({
      scopeClassifier: { classifyChannelMemoryScope: async () => 'group' },
      contextReader: { getRecent: (channelId) => (
        (input?.sessionEntries ?? []).filter(entry => entry.channelId === channelId)
      ) },
      companionNames: ['Selene'],
      companionAuthorIds: ['bot-selene'],
      roomParticipationLease: coordinator,
      ...(input?.debounceWindowMs === undefined
        ? {}
        : {
          settings: {
            ...createDefaultPassiveNameCandidateSettings(),
            debounceWindowMs: input.debounceWindowMs,
          },
        }),
    });
    const appraise = vi.fn(async (): Promise<ParticipationAppraisalResult> => ({
      appraisal: { action: 'ignore', reasonCode: 'nothing_to_add', confidence: 0.9 },
      failClosed: false,
    }));
    const harness = createHarness({
      config: { companionId: COMPANION_ID } as SubstrateConfig,
      handleMessage: async () => makeResponse('of course — the second option'),
      passiveNameCandidateBuilder,
      participationAppraiser: { appraise },
      roomParticipationLease: coordinator,
    });
    return { harness, store, appraise };
  }

  function roomMessage(overrides: Record<string, unknown> = {}): SubstrateMessage {
    return makeMessage({
      id: 'discord-room-1',
      channelId: ROOM,
      channelType: 'discord',
      authorId: 'human-alice',
      authorName: 'Alice',
      content: 'Selene what did you make of the second option',
      timestamp: new Date(NOW),
      isDirectMessage: false,
      routing: { source: 'discord' },
      ...overrides,
    });
  }

  it('continues the conversation after a delivered reply and stops at an unrelated room', async () => {
    const { harness, store, appraise } = createParticipationHarness({
      sessionEntries: [{
        id: 1,
        channelId: ROOM,
        role: 'user',
        content: 'Selene what did you make of the second option',
        authorId: 'human-alice',
        authorName: 'Alice',
        timestamp: NOW,
        discordMessageId: 'discord-room-1',
      }],
    });

    // 1. A canonical-name summons is answered through the ordinary reply path,
    //    which opens the bounded membership.
    await harness.onDiscordMessage(roomMessage());
    await settleDiscordPump();
    const opened = await store.read({ companionId: COMPANION_ID, channelId: ROOM });
    expect(opened?.status).toBe('active');
    expect(opened?.openedDisposition).toBe('reply');
    expect(opened?.watermarkMessageId).toBe('discord-room-1');
    expect(appraise).not.toHaveBeenCalled();

    // 2. A relevant follow-up that never names the companion now reaches the
    //    cheap appraiser with the bounded preceding transcript.
    await harness.onDiscordMessage(roomMessage({
      id: 'discord-room-2',
      content: 'though would it actually hold up under real load',
      timestamp: new Date(NOW + 30_000),
      routing: { source: 'discord', responseMode: 'observe' },
    }));
    await settleDiscordPump();
    expect(appraise).toHaveBeenCalledTimes(1);
    const candidate = appraise.mock.calls[0]?.[0] as ParticipationCandidate | undefined;
    expect(candidate?.trigger).toBe('contextual_continuation');
    expect(candidate?.matchedName).toBe(false);
    expect(candidate?.precedingContext.map(entry => entry.messageId)).toEqual([
      'discord-room-1',
    ]);
    // The companion never spoke: `ignore` is a normal terminal outcome.
    expect(harness.agentLoop.handleMessage).toHaveBeenCalledTimes(1);

    // 3. Ambient chatter in a room with no membership costs no model call.
    await harness.onDiscordMessage(roomMessage({
      id: 'discord-other-1',
      channelId: OTHER_ROOM,
      content: 'completely unrelated conversation over here',
      timestamp: new Date(NOW + 40_000),
      routing: { source: 'discord', responseMode: 'observe' },
    }));
    await settleDiscordPump();
    expect(appraise).toHaveBeenCalledTimes(1);
    expect(await store.read({ companionId: COMPANION_ID, channelId: OTHER_ROOM })).toBeNull();
  });

  it('considers each room message once, so a redelivery cannot double-appraise', async () => {
    const { harness, store, appraise } = createParticipationHarness();
    await harness.onDiscordMessage(roomMessage());
    await settleDiscordPump();
    const followUp = roomMessage({
      id: 'discord-room-2',
      content: 'though would it actually hold up under real load',
      timestamp: new Date(NOW + 30_000),
      routing: { source: 'discord', responseMode: 'observe' },
    });
    await harness.onDiscordMessage(followUp);
    await settleDiscordPump();
    // A fresh handler registration models a restart: the in-memory dedupe ring
    // is gone, only the durable watermark remains.
    const restarted = createHarness({
      config: { companionId: COMPANION_ID } as SubstrateConfig,
      passiveNameCandidateBuilder: new PassiveNameCandidateBuilder({
        scopeClassifier: { classifyChannelMemoryScope: async () => 'group' },
        contextReader: { getRecent: () => [] },
        companionNames: ['Selene'],
        companionAuthorIds: ['bot-selene'],
        roomParticipationLease: new RoomParticipationLeaseCoordinator({
          companionId: COMPANION_ID,
          store,
          scopeClassifier: { classifyChannelMemoryScope: async () => 'group' },
          settings: leaseSettings(),
        }),
      }),
      participationAppraiser: { appraise },
    });
    await restarted.onDiscordMessage(followUp);
    await settleDiscordPump();
    expect(appraise).toHaveBeenCalledTimes(1);
    const lease = await store.read({ companionId: COMPANION_ID, channelId: ROOM });
    expect(lease?.consideredCount).toBe(1);
    expect(lease?.watermarkMessageId).toBe('discord-room-2');
  });

  it('retires membership when the arbiter gate reports a flooded room', async () => {
    const { harness, store } = createParticipationHarness();
    await harness.onDiscordMessage(roomMessage());
    await settleDiscordPump();
    expect((await store.read({ companionId: COMPANION_ID, channelId: ROOM }))?.status)
      .toBe('active');

    const gated = createHarness({
      config: { companionId: COMPANION_ID } as SubstrateConfig,
      passiveNameCandidateBuilder: {
        build: async () => ({
          status: 'created' as const,
          candidate: {
            schemaVersion: 1,
            channelId: ROOM,
            channelType: 'discord',
            sourceMessageId: 'discord-room-3',
            trigger: 'contextual_continuation',
            triggerAuthorId: 'human-alice',
            triggerAuthorIsMachine: false,
            triggerAuthorName: 'Alice',
            triggerContent: 'still going on about it',
            triggerTimestampMs: NOW + 60_000,
            matchedName: false,
            matchedDirectAddress: false,
            precedingContext: [],
            createdAtMs: NOW + 60_000,
          } satisfies ParticipationCandidate,
        }),
      },
      reservationPhase: {
        reserve: async (): Promise<ReservationDecision> => ({
          outcome: 'gated',
          blockedBy: 'room_flooded',
        }),
        settleAfterAppraisal: async () => 'released',
        releaseIgnored: async () => {},
      },
      roomParticipationLease: new RoomParticipationLeaseCoordinator({
        companionId: COMPANION_ID,
        store,
        scopeClassifier: { classifyChannelMemoryScope: async () => 'group' },
        settings: leaseSettings(),
      }),
    });
    await gated.onDiscordMessage(roomMessage({
      id: 'discord-room-3',
      content: 'still going on about it',
      timestamp: new Date(NOW + 60_000),
      routing: { source: 'discord', responseMode: 'observe' },
    }));
    await settleDiscordPump();
    const lease = await store.read({ companionId: COMPANION_ID, channelId: ROOM });
    expect(lease?.status).toBe('closed');
    expect(lease?.closeReason).toBe('room_pressure');
  });

  it('refuses a fenced peer bot the re-open and admits the human turn after it', async () => {
    const base = leaseSettings();
    const { harness, store } = createParticipationHarness({
      settings: {
        ...base,
        maxConsecutiveMachineContinuations: 1,
        // The fence, not owner policy, must be what refuses the bot's summons.
        openOn: { ...base.openOn, directSummons: true },
      },
      debounceWindowMs: 0,
    });

    function peerBotMessage(id: string, content: string, offsetMs: number): SubstrateMessage {
      return roomMessage({
        id,
        authorId: 'bot-peer',
        authorName: 'Peer',
        content,
        timestamp: new Date(NOW + offsetMs),
        routing: {
          source: 'discord',
          responseMode: 'observe',
          authorIsMachineIntelligence: true,
        },
      });
    }

    // A human summons answered through the ordinary reply path opens membership.
    await harness.onDiscordMessage(roomMessage());
    await settleDiscordPump();
    expect((await store.read({ companionId: COMPANION_ID, channelId: ROOM }))?.status)
      .toBe('active');

    // Two sibling-bot follow-ups spend the bot-loop fence and close the lease.
    await harness.onDiscordMessage(
      peerBotMessage('discord-room-2', 'and it would still hold under real load', 30_000),
    );
    await settleDiscordPump();
    await harness.onDiscordMessage(
      peerBotMessage('discord-room-3', 'though the retry budget worries me', 60_000),
    );
    await settleDiscordPump();
    const fenced = await store.read({ companionId: COMPANION_ID, channelId: ROOM });
    expect(fenced?.status).toBe('closed');
    expect(fenced?.closeReason).toBe('machine_streak');
    expect(fenced?.machineStreak).toBe(1);

    // The regression: one direct mention from the peer bot must not resurrect
    // the lease and resume the loop the fence just stopped.
    await harness.onDiscordMessage(
      peerBotMessage('discord-room-4', 'Selene are you still there', 90_000),
    );
    await settleDiscordPump();
    const stillFenced = await store.read({ companionId: COMPANION_ID, channelId: ROOM });
    expect(stillFenced?.status).toBe('closed');
    expect(stillFenced?.closeReason).toBe('machine_streak');
    expect(stillFenced?.machineStreak).toBe(1);

    // Only a human turn re-opens the room, and it clears the fence.
    await harness.onDiscordMessage(roomMessage({
      id: 'discord-room-5',
      content: 'Selene are you still with us',
      timestamp: new Date(NOW + 120_000),
      routing: { source: 'discord', responseMode: 'observe' },
    }));
    await settleDiscordPump();
    const reopened = await store.read({ companionId: COMPANION_ID, channelId: ROOM });
    expect(reopened?.status).toBe('active');
    expect(reopened?.openedDisposition).toBe('direct_summons');
    expect(reopened?.machineStreak).toBe(0);
  });
});
