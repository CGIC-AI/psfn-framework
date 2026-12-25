import {
  createAudioPlayer,
  entersState,
  joinVoiceChannel,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  type AudioPlayer,
  type VoiceConnection,
} from '@discordjs/voice';
import { Events, type Client, type VoiceBasedChannel, type VoiceState } from 'discord.js';
import type { Readable } from 'node:stream';
import type { EventBus } from '../../shared/event-bus.js';
import { createComponentLogger } from '../../shared/logger.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { EligibilityGate } from '../../system/capabilities/eligibility.js';
import {
  type StreamingTtsConnector,
} from '../../primitives/voice/connectors/tts/index.js';
import {
  resolveVoiceReliabilityBudgets,
  type VoiceReliabilityBudgets,
} from '../../primitives/voice/policy/reliability.js';
import {
  resolveVoiceSecurityLimits,
  type VoiceSecurityLimits,
} from '../../primitives/voice/policy/security.js';
import type { MessageHandler } from '../backplane/types.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import {
  createRuntimeVoiceSttConnector,
  type RuntimeVoiceTtsProvider,
  resolveRuntimeVoiceTtsProvider,
} from '../backplane/voice-provider-runtime.js';
import type { StreamingSttConnector } from '../../primitives/voice/connectors/stt/index.js';
import type { IntakeScreeningService } from '../../core/cogsec/intake/screening.js';
import {
  MAX_REPLY_PAUSE_MS,
  MAX_TURN_PCM_BYTES,
  type ActiveVoiceTurn,
  type DiscordVoiceRuntimeContext,
  type DiscordVoiceRuntimeConfig,
  type StructuredVoiceError,
  type VoiceConnectionRecoveryTrigger,
  type VoiceConnectionStateChange,
  type VoiceStreamDegradedPhase,
  type VoiceStreamTranscription,
  type VoiceTurnErrorStage,
  type VoiceTurnObservationKind,
} from './voice-types.js';
import {
  buildConfiguredTtsConnectors,
  hasTtsProviderConfig,
  voicePreflight,
} from './voice-preflight.js';
import {
  classifyVoiceTurnStatus,
  createStructuredVoiceError,
  resolveVoiceErrorCode,
  resolveVoiceErrorStage,
} from './voice-errors.js';
import {
  emitRuntimeVoiceError,
  emitVoiceStreamDegradedTelemetry,
  isRecoverableDecryptFailure as isRecoverableVoiceDecryptFailure,
  pruneVoiceDecryptRecoveryAttempts,
  recordVoiceStreamError,
  resetVoiceDecryptFailureTracking,
  resetVoiceStreamErrorCounts,
  startVoiceDecryptRecovery,
  trackVoiceDecryptFailure,
} from './voice-recovery-runtime.js';
import {
  assertActiveVoiceTurn,
  cancelActiveVoiceTurn,
  cancelVoiceTurnResources,
  decodeOpusToPcmStream,
  emitVoiceTurnObservation,
  handleVoiceUtterance,
  playReadableAudio as playVoiceReadableAudio,
  playWithTtsConnector as playVoiceWithTtsConnector,
  resetActiveVoiceTurnState,
  speakVoiceText,
  transcribeOpusStream as transcribeVoiceOpusStream,
} from './voice-turn-runtime.js';

export type { OpusAvailabilityResult, VoicePreflightResult } from './voice-types.js';
export { checkOpusAvailability, voicePreflight } from './voice-preflight.js';

const log = createComponentLogger('DiscordVoice');

export class DiscordVoiceRuntime {
  private readonly client: Client;
  private readonly config: SubstrateConfig;
  private readonly eventBus: EventBus;
  private readonly getHandler: () => MessageHandler | null;
  private readonly eligibilityGate?: EligibilityGate;
  /**
   * an52.5: per-account companion identity, injected into `config` by the
   * DiscordAdapter from its account binding (composition-derived, never from a
   * request). Threaded into voice STT/TTS eligibility so a per-account surface
   * resolves the account companion's own capability tier — not the gateway root
   * — for external.web-gated egress. Undefined in single-account mode.
   */
  private readonly voiceCompanionId?: string;

  private readonly enabled: boolean;
  private readonly targetGuildId: string;
  private readonly targetUserId: string;
  private readonly daveEncryption: boolean;
  private readonly decryptionFailureTolerance: number;
  private readonly preferredTtsProviderId: RuntimeVoiceTtsProvider;
  private readonly sttConnector?: StreamingSttConnector;
  readonly intakeScreening: IntakeScreeningService | null;
  private readonly ttsConnectors: StreamingTtsConnector[];
  private readonly reliabilityBudgets: VoiceReliabilityBudgets;
  private readonly securityLimits: VoiceSecurityLimits;
  private readonly runtimeContext: DiscordVoiceRuntimeContext;

  private connection: VoiceConnection | null = null;
  private player: AudioPlayer | null = null;
  private activeChannel: VoiceBasedChannel | null = null;
  private speakingListener: ((userId: string) => void) | null = null;
  private capturing = false;
  private handlingState = false;
  private activeTurnId: string | null = null;
  private connectionGeneration = 0;
  private connectionStateListener: ((oldState: VoiceConnection['state'], newState: VoiceConnection['state']) => void) | null = null;
  private activeTurn: ActiveVoiceTurn | null = null;
  /**
   * mmo9.7.5: last spoken assistant utterance, replayed locally
   * on a deterministic "repeat" control intent without a model turn.
   */
  private lastAssistantUtterance: string | null = null;
  private decryptFailureGeneration = 0;
  private decryptFailureCount = 0;
  private decryptRecoveryAttempts: number[] = [];
  private decryptRecoveryInFlight = false;
  private opusAvailable = true;
  private receiveEnabled = true;

  /** Per-user stream error counters for isolation and graceful teardown. */
  private streamErrorCounts = new Map<string, number>();

  constructor({ client, config, eventBus, getHandler, eligibilityGate, intakeScreening }: DiscordVoiceRuntimeConfig) {
    this.client = client;
    this.config = config;
    this.eventBus = eventBus;
    this.getHandler = getHandler;
    this.eligibilityGate = eligibilityGate;
    this.voiceCompanionId = config.companionId;
    this.intakeScreening = intakeScreening ?? null;
    this.reliabilityBudgets = resolveVoiceReliabilityBudgets();
    this.securityLimits = resolveVoiceSecurityLimits({ maxPcmBytes: MAX_TURN_PCM_BYTES });
    this.runtimeContext = this.createRuntimeContext();

    this.targetGuildId = config.voiceTargetGuildId ?? '';
    this.targetUserId = config.voiceTargetUserId ?? '';
    this.daveEncryption = config.voiceDaveEncryption ?? true;
    const configuredTtsProvider = resolveRuntimeVoiceTtsProvider(config);
    this.preferredTtsProviderId = configuredTtsProvider;
    const configuredDecryptionTolerance = config.voiceDecryptionFailureTolerance;
    this.decryptionFailureTolerance = (
      typeof configuredDecryptionTolerance === 'number'
      && Number.isFinite(configuredDecryptionTolerance)
    )
      ? Math.max(0, Math.floor(configuredDecryptionTolerance))
      : 24;

    const voiceEnabled = config.voiceEnabled === true;

    if (!voiceEnabled) {
      this.enabled = false;
      this.ttsConnectors = [];
      return;
    }

    // Run preflight to check Opus availability and config completeness
    const preflight = voicePreflight(config);
    this.opusAvailable = preflight.opusAvailable;
    this.receiveEnabled = preflight.opusAvailable;

    let sttBinding: ReturnType<typeof createRuntimeVoiceSttConnector> = null;
    try {
      sttBinding = createRuntimeVoiceSttConnector(config, {
        eligibilityGate: this.eligibilityGate,
        ...(this.voiceCompanionId ? { companionId: this.voiceCompanionId } : {}),
      });
    } catch (error) {
      log.warn('Discord voice STT connector initialization failed', {
        error: toErrorMessage(error),
      });
    }

    if (!this.targetGuildId || !this.targetUserId || !sttBinding) {
      this.enabled = false;
      this.ttsConnectors = [];
      const hasSelectedTtsConfig = this.preferredTtsProviderId !== 'disabled'
        ? hasTtsProviderConfig(this.preferredTtsProviderId, config)
        : false;
      log.warn('Voice enabled but missing required config, disabling voice runtime', {
        hasGuild: !!this.targetGuildId,
        hasUser: !!this.targetUserId,
        hasSttConfig: Boolean(sttBinding),
        ttsProvider: this.preferredTtsProviderId,
        hasSelectedTtsConfig,
        hasElevenLabsConfig: hasTtsProviderConfig('elevenlabs', config),
        hasEchoConfig: hasTtsProviderConfig('echo', config),
      });
      return;
    }

    if (!preflight.opusAvailable) {
      log.error(
        'Voice enabled but no Opus decoder available. ' +
        'Voice receive pipeline disabled to prevent crashes; voice join/output remains enabled. ' +
        'Install one of: npm install @discordjs/opus (recommended), npm install opusscript (JS fallback)',
      );
    }

    const ttsConnectors = this.preferredTtsProviderId === 'disabled'
      ? []
      : buildConfiguredTtsConnectors(
        config,
        this.preferredTtsProviderId,
        this.eligibilityGate,
        this.voiceCompanionId,
      );
    if (ttsConnectors.length === 0) {
      this.enabled = false;
      this.ttsConnectors = [];
      log.warn('Voice enabled but no TTS connectors could be created, disabling voice runtime', {
        ttsProvider: this.preferredTtsProviderId,
        hasSelectedTtsConfig: hasTtsProviderConfig(this.preferredTtsProviderId, config),
        hasElevenLabsConfig: hasTtsProviderConfig('elevenlabs', config),
        hasEchoConfig: hasTtsProviderConfig('echo', config),
      });
      return;
    }

    this.sttConnector = sttBinding.connector;
    this.ttsConnectors = ttsConnectors;
    this.enabled = true;
  }

  private createRuntimeContext(): DiscordVoiceRuntimeContext {
    const runtime = this;
    return {
      get eventBus() {
        return runtime.eventBus;
      },
      get targetUserId() {
        return runtime.targetUserId;
      },
      get activeChannel() {
        return runtime.activeChannel;
      },
      get activeTurnId() {
        return runtime.activeTurnId;
      },
      set activeTurnId(activeTurnId) {
        runtime.activeTurnId = activeTurnId;
      },
      get config() {
        return runtime.config;
      },
      get activeTurn() {
        return runtime.activeTurn;
      },
      set activeTurn(activeTurn) {
        runtime.activeTurn = activeTurn;
      },
      get capturing() {
        return runtime.capturing;
      },
      set capturing(capturing) {
        runtime.capturing = capturing;
      },
      get connection() {
        return runtime.connection;
      },
      get player() {
        return runtime.player;
      },
      get sttConnector() {
        return runtime.sttConnector;
      },
      get ttsConnectors() {
        return runtime.ttsConnectors;
      },
      get reliabilityBudgets() {
        return runtime.reliabilityBudgets;
      },
      get securityLimits() {
        return runtime.securityLimits;
      },
      get lastAssistantUtterance() {
        return runtime.lastAssistantUtterance;
      },
      set lastAssistantUtterance(lastAssistantUtterance) {
        runtime.lastAssistantUtterance = lastAssistantUtterance;
      },
      get preferredTtsProviderId() {
        return runtime.preferredTtsProviderId;
      },
      get intakeScreening() {
        return runtime.intakeScreening;
      },
      get getHandler() {
        return runtime.getHandler;
      },
      recordStreamError(userId) {
        runtime.recordStreamError(userId);
      },
      async transcribeOpusStream(opusStream, turn, onSound) {
        return await runtime.transcribeOpusStream(opusStream, turn, onSound);
      },
      async speakText(text, turn) {
        await runtime.speakText(text, turn);
      },
      async playWithTtsConnector(connector, text, turn) {
        await runtime.playWithTtsConnector(connector, text, turn);
      },
      async playReadableAudio(audio, turn, pcmSampleRateHz) {
        await runtime.playReadableAudio(audio, turn, pcmSampleRateHz);
      },
      decodeOpusToPcmStream(opusStream, signal) {
        return runtime.decodeOpusToPcmStream(opusStream, signal);
      },
      async cancelTurnResources(turn, reason) {
        await runtime.cancelTurnResources(turn, reason);
      },
      async emitTurnObservation(params) {
        await runtime.emitTurnObservation(params);
      },
      get connectionGeneration() {
        return runtime.connectionGeneration;
      },
      get decryptFailureGeneration() {
        return runtime.decryptFailureGeneration;
      },
      set decryptFailureGeneration(decryptFailureGeneration) {
        runtime.decryptFailureGeneration = decryptFailureGeneration;
      },
      get decryptFailureCount() {
        return runtime.decryptFailureCount;
      },
      set decryptFailureCount(decryptFailureCount) {
        runtime.decryptFailureCount = decryptFailureCount;
      },
      get decryptRecoveryAttempts() {
        return runtime.decryptRecoveryAttempts;
      },
      set decryptRecoveryAttempts(decryptRecoveryAttempts) {
        runtime.decryptRecoveryAttempts = decryptRecoveryAttempts;
      },
      get decryptRecoveryInFlight() {
        return runtime.decryptRecoveryInFlight;
      },
      set decryptRecoveryInFlight(decryptRecoveryInFlight) {
        runtime.decryptRecoveryInFlight = decryptRecoveryInFlight;
      },
      get decryptionFailureTolerance() {
        return runtime.decryptionFailureTolerance;
      },
      get streamErrorCounts() {
        return runtime.streamErrorCounts;
      },
      async leaveChannel(reason) {
        await runtime.leaveChannel(reason);
      },
      async joinChannel(channel) {
        await runtime.joinChannel(channel);
      },
    } satisfies DiscordVoiceRuntimeContext;
  }

  init(): void {
    if (!this.enabled) return;

    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Callback API intentionally receives this Promise-returning lifecycle handler.
    this.client.on(Events.VoiceStateUpdate, this.onVoiceStateUpdate);
    this.client.on(Events.ClientReady, this.onClientReady);
    log.info('Discord voice runtime enabled', {
      guildId: this.targetGuildId,
      userId: this.targetUserId,
      receiveEnabled: this.receiveEnabled,
    });

    if (this.client.isReady()) {
      void this.reconcileTargetVoiceChannel('init');
    }
  }

  async stop(): Promise<void> {
    if (!this.enabled) return;

    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Callback API intentionally receives this Promise-returning lifecycle handler.
    this.client.off(Events.VoiceStateUpdate, this.onVoiceStateUpdate);
    this.client.off(Events.ClientReady, this.onClientReady);
    await this.leaveChannel('shutdown');
  }

  private onVoiceStateUpdate = async (_oldState: VoiceState, newState: VoiceState): Promise<void> => {
    if (!this.enabled) return;
    if (this.handlingState) return;
    this.handlingState = true;

    try {
      const guildId = newState.guild.id;
      if (guildId !== this.targetGuildId) return;

      if (this.activeChannel && this.nonBotMemberCount(this.activeChannel) === 0) {
        await this.leaveChannel('channel-empty');
      }

      if (newState.id !== this.targetUserId) return;

      const nextChannel = newState.channel;
      if (!nextChannel) {
        await this.leaveChannel('target-left');
        return;
      }

      if (this.activeChannel?.id === nextChannel.id) return;

      await this.joinChannel(nextChannel);
    } catch (error) {
      try {
        this.emitVoiceError(error);
      } catch (emitError) {
        log.error('Failed to emit voice state error (double fault)', {
          originalError: toErrorMessage(error),
          emitError: toErrorMessage(emitError),
        });
      }
    } finally {
      this.handlingState = false;
    }
  };

  private onClientReady = (): void => {
    void this.reconcileTargetVoiceChannel('client-ready');
  };

  private async reconcileTargetVoiceChannel(trigger: 'init' | 'client-ready'): Promise<void> {
    try {
      const guild = await this.client.guilds.fetch(this.targetGuildId);
      const member = await guild.members.fetch(this.targetUserId);
      const targetChannel = member.voice.channel;

      if (!targetChannel) {
        log.debug('Discord voice target user is not in a voice channel during reconciliation', {
          trigger,
          guildId: this.targetGuildId,
          userId: this.targetUserId,
        });
        return;
      }

      if (this.activeChannel?.id === targetChannel.id) {
        return;
      }

      await this.joinChannel(targetChannel);
    } catch (error) {
      log.warn('Discord voice startup reconciliation failed', {
        trigger,
        guildId: this.targetGuildId,
        userId: this.targetUserId,
        error: toErrorMessage(error),
      });
    }
  }

  private async joinChannel(channel: VoiceBasedChannel): Promise<void> {
    await this.leaveChannel('switch-channel');

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
      daveEncryption: this.daveEncryption,
      decryptionFailureTolerance: this.decryptionFailureTolerance,
    });

    const generation = this.connectionGeneration + 1;
    this.connectionGeneration = generation;
    this.connection = connection;
    this.bindConnectionStateListener(connection, channel, generation);

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (error) {
      if (this.isCurrentConnection(connection, generation)) {
        await this.leaveChannel('connection-ready-timeout');
      }
      throw error;
    }

    if (!this.isCurrentConnection(connection, generation)) {
      return;
    }

    const player = createAudioPlayer({
      behaviors: {
        // In frames of 20 ms. By default 100 ms without audio end the reply.
        maxMissedFrames: MAX_REPLY_PAUSE_MS / 20,
      },
    });
    connection.subscribe(player);

    this.player = player;
    this.activeChannel = channel;
    this.resetDecryptFailureTracking(generation);
    this.resetStreamErrorCounts();

    if (this.receiveEnabled) {
      this.speakingListener = (userId: string) => {
        if (userId !== this.targetUserId || this.capturing || this.activeTurn || this.isPlaybackActive()) return;
        this.handleUtterance().catch((error) => {
          try {
            this.emitVoiceError(error);
          } catch (emitError) {
            // Last-resort containment: never let errors escape to process level
            log.error('Failed to emit voice error (double fault)', {
              originalError: toErrorMessage(error),
              emitError: toErrorMessage(emitError),
            });
          }
        });
      };
      connection.receiver.speaking.on('start', this.speakingListener);
    } else {
      this.speakingListener = null;
    }

    await this.eventBus.emit('channel.voice.start', {
      guildId: channel.guild.id,
      channelId: channel.id,
      userId: this.targetUserId,
    });

    const readyCue = this.config.voiceReadyCueText?.trim();
    if (readyCue) {
      await this.speakText(readyCue);
    }
  }

  private async leaveChannel(reason: string): Promise<void> {
    let cancellationError: unknown;
    try {
      await this.cancelActiveTurn(`leave:${reason}`);
    } catch (error) {
      cancellationError = error;
    }

    const prevChannel = this.activeChannel;
    const prevConnection = this.connection;
    if (!prevChannel && !prevConnection) {
      if (cancellationError) throw cancellationError;
      return;
    }

    if (prevConnection && this.connectionStateListener) {
      prevConnection.off('stateChange', this.connectionStateListener);
    }
    this.connectionStateListener = null;

    if (prevConnection && this.speakingListener) {
      prevConnection.receiver.speaking.off('start', this.speakingListener);
    }
    this.speakingListener = null;

    if (this.player) {
      this.player.stop(true);
    }

    if (prevConnection) {
      this.connectionGeneration += 1;
      prevConnection.destroy();
    }

    this.connection = null;
    this.player = null;
    this.activeChannel = null;
    this.activeTurn = null;
    this.activeTurnId = null;
    // d8vq.1: the remembered reply is scoped to the channel
    // session; clear it on leave so a rejoin cannot replay a pre-leave utterance
    // on a later "repeat" control.
    this.lastAssistantUtterance = null;
    this.capturing = false;
    this.decryptFailureGeneration = 0;
    this.decryptFailureCount = 0;
    this.resetStreamErrorCounts();

    if (prevChannel) {
      await this.eventBus.emit('channel.voice.end', {
        guildId: prevChannel.guild.id,
        channelId: prevChannel.id,
        userId: this.targetUserId,
        reason,
      });
    }
    if (cancellationError) throw cancellationError;
  }

  private bindConnectionStateListener(connection: VoiceConnection, channel: VoiceBasedChannel, generation: number): void {
    const stateListener = (oldState: VoiceConnection['state'], newState: VoiceConnection['state']) => {
      this.handleConnectionStateChange({
        connection,
        channel,
        generation,
        previousStatus: oldState.status,
        status: newState.status,
      }).catch((error) => {
        try {
          this.emitVoiceError(error);
        } catch (emitError) {
          log.error('Failed to emit connection state error (double fault)', {
            originalError: toErrorMessage(error),
            emitError: toErrorMessage(emitError),
          });
        }
      });
    };

    this.connectionStateListener = stateListener;
    connection.on('stateChange', stateListener);
  }

  private isCurrentConnection(connection: VoiceConnection, generation: number): boolean {
    return this.connection === connection && this.connectionGeneration === generation;
  }

  private isPlaybackActive(): boolean {
    return this.player?.state.status === AudioPlayerStatus.Playing;
  }

  private async handleConnectionStateChange(params: VoiceConnectionStateChange): Promise<void> {
    const { connection, channel, generation, previousStatus, status } = params;
    if (!this.isCurrentConnection(connection, generation)) {
      log.debug('Ignoring stale voice connection state change', {
        guildId: channel.guild.id,
        channelId: channel.id,
        userId: this.targetUserId,
        generation,
        activeGeneration: this.connectionGeneration,
        previousStatus,
        status,
      });
      return;
    }

    const payload = {
      guildId: channel.guild.id,
      channelId: channel.id,
      userId: this.targetUserId,
      generation,
      previousStatus,
      status,
      timestampMs: Date.now(),
    };

    await this.eventBus.emit('voice.connection.state', payload);
    log.info('Voice connection state changed', payload);

    if (status === VoiceConnectionStatus.Signalling) {
      log.info('Voice connection entering signalling state', payload);
      return;
    }

    if (status === VoiceConnectionStatus.Disconnected) {
      const rejoinAttempt = connection.rejoinAttempts + 1;
      const didRejoin = connection.rejoin();
      if (didRejoin) {
        log.warn('Voice connection disconnected; attempting rejoin', {
          ...payload,
          rejoinAttempt,
        });
        return;
      }

      log.warn('Voice connection disconnected and rejoin failed; tearing down channel', {
        ...payload,
        rejoinAttempt,
      });
      await this.leaveChannel('connection-disconnected');
      return;
    }

    if (status === VoiceConnectionStatus.Destroyed) {
      log.warn('Voice connection destroyed unexpectedly; tearing down channel', payload);
      await this.leaveChannel('connection-destroyed');
    }
  }

  private async handleUtterance(): Promise<void> {
    await handleVoiceUtterance(this.runtimeContext);
  }

  private async transcribeOpusStream(
    opusStream: NodeJS.ReadableStream,
    turn: ActiveVoiceTurn,
    onSound?: () => void,
  ): Promise<VoiceStreamTranscription> {
    return await transcribeVoiceOpusStream(this.runtimeContext, opusStream, turn, onSound);
  }

  private async speakText(text: string, turn?: ActiveVoiceTurn): Promise<void> {
    await speakVoiceText(this.runtimeContext, text, turn);
  }

  private async playWithTtsConnector(
    connector: StreamingTtsConnector,
    text: string,
    turn?: ActiveVoiceTurn,
  ): Promise<void> {
    await playVoiceWithTtsConnector(this.runtimeContext, connector, text, turn);
  }

  private async playReadableAudio(audio: Readable, turn?: ActiveVoiceTurn, pcmSampleRateHz?: number): Promise<void> {
    await playVoiceReadableAudio(this.runtimeContext, audio, turn, pcmSampleRateHz);
  }

  private decodeOpusToPcmStream(opusStream: NodeJS.ReadableStream, signal?: AbortSignal): NodeJS.ReadableStream {
    return decodeOpusToPcmStream(this.runtimeContext, opusStream, signal);
  }

  /**
   * Record a stream error for a given user. If the error count exceeds the
   * threshold, the stream is considered degraded and a warning is emitted.
   */
  private recordStreamError(userId: string): void {
    recordVoiceStreamError(this.runtimeContext, userId);
  }

  private emitStreamDegradedTelemetry(params: {
    phase: VoiceStreamDegradedPhase;
    userId: string;
    errorCount: number;
    threshold: number;
    channel?: VoiceBasedChannel | null;
    generation?: number;
    recoveryAttempt?: number;
  }): void {
    emitVoiceStreamDegradedTelemetry(this.runtimeContext, params);
  }

  /**
   * Reset stream error tracking, typically called when joining a new channel.
   */
  private resetStreamErrorCounts(): void {
    resetVoiceStreamErrorCounts(this.runtimeContext);
  }

  private nonBotMemberCount(channel: VoiceBasedChannel): number {
    return channel.members.filter(member => !member.user.bot).size;
  }

  private assertTurnActive(turn: ActiveVoiceTurn): void {
    assertActiveVoiceTurn(this.runtimeContext, turn);
  }

  private resetTurnStateIfCurrent(turn: ActiveVoiceTurn): void {
    resetActiveVoiceTurnState(this.runtimeContext, turn);
  }

  private async cancelTurnResources(turn: ActiveVoiceTurn, reason: string): Promise<void> {
    await cancelVoiceTurnResources(turn, reason);
  }

  private async cancelActiveTurn(reason: string): Promise<void> {
    await cancelActiveVoiceTurn(this.runtimeContext, reason);
  }

  private emitVoiceError(error: unknown): void {
    emitRuntimeVoiceError(this.runtimeContext, error);
  }

  private resetDecryptFailureTracking(generation: number): void {
    resetVoiceDecryptFailureTracking(this.runtimeContext, generation);
  }

  private trackDecryptFailure(params: {
    stage: VoiceTurnErrorStage;
    code: string;
    errorText: string;
  }): void {
    trackVoiceDecryptFailure(this.runtimeContext, params);
  }

  private isRecoverableDecryptFailure(stage: VoiceTurnErrorStage, code: string, errorText: string): boolean {
    return isRecoverableVoiceDecryptFailure(stage, code, errorText);
  }

  private pruneDecryptRecoveryAttempts(nowMs: number): void {
    pruneVoiceDecryptRecoveryAttempts(this.runtimeContext, nowMs);
  }

  private async startDecryptRecovery(params: {
    channel: VoiceBasedChannel;
    generation: number;
    failureCount: number;
    tolerance?: number;
    trigger?: VoiceConnectionRecoveryTrigger;
    degradedUserId?: string;
    degradedErrorCount?: number;
  }): Promise<void> {
    await startVoiceDecryptRecovery(this.runtimeContext, params);
  }

  private classifyTurnStatus(error: unknown): 'completed' | 'cancelled' | 'timeout' | 'error' {
    return classifyVoiceTurnStatus(error);
  }

  private resolveVoiceErrorStage(error: unknown): VoiceTurnErrorStage {
    return resolveVoiceErrorStage(error);
  }

  private resolveVoiceErrorCode(error: unknown): string {
    return resolveVoiceErrorCode(error);
  }

  private createVoiceError(params: {
    error: unknown;
    stage: VoiceTurnErrorStage;
    code: string;
  }): StructuredVoiceError {
    return createStructuredVoiceError(params);
  }

  private async emitTurnObservation(params: {
    turnId?: string;
    stage: VoiceTurnErrorStage;
    kind: VoiceTurnObservationKind;
    detail?: Record<string, unknown>;
  }): Promise<void> {
    await emitVoiceTurnObservation(this.runtimeContext, params);
  }
}
