import {
  ComponentType,
  Events,
  DiscordAPIError,
  type ButtonBuilder,
  type ActionRowBuilder,
  type Channel,
  type Client,
  type Guild,
  type Message,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type TextChannel,
  type User,
} from 'discord.js';
import type {
  ClarifyDeliverResult,
  PendingClarification,
} from '../../boundary/gateway/protocol.js';
import {
  buildClarificationComponents,
  clarificationCustomIdPrefix,
  deliverDiscordClarification,
  formatClarificationMessage,
  type DiscordClarifyChannel,
  type DiscordClarifyInteraction,
  type DiscordClarifyMessageHandle,
} from './clarification.js';
import type { AgentResponse, SubstrateMessage } from '../../shared/contracts/runtime.js';
import {
  buildReactionSurface,
  type CustomEmojiMeaningsByGuild,
  type GuildCustomEmoji,
  type ResolvedReactionSurface,
} from '../shared/reaction-surface.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type {
  ChannelAdapterPort,
  ChannelAvailabilityAdapter,
  ChannelCapabilities,
  ChannelConfigAdapter,
  ChannelGatewayAdapter,
  ChannelOutboundAdapter,
  MediaAttachment,
  ChannelPromptAdapter,
  ChannelSecurityAdapter,
  ChannelStreamingAdapter,
  ChannelThreadingAdapter,
  MessageHandler,
  OutboundContext,
} from '../backplane/types.js';
import type { SubstrateAgent } from '../../core/agent/substrate-agent.js';
import type { EventBus } from '../../shared/event-bus.js';
import { resolveAgentResponseDisposition } from '../../shared/agent-response-disposition.js';
import type { SessionStore } from '../../persistence/sessions/store.js';
import type { EligibilityGate } from '../../system/capabilities/eligibility.js';
import { ChannelSendRefusedError } from '../../shared/channel-send-refused.js';
import { createComponentLogger } from '../../shared/logger.js';
import { createRateLimitedLogEmitter } from '../../shared/log-rate-limit.js';
import { DiscordVoiceRuntime } from './voice.js';
import {
  emitTurnContentionTelemetry,
  type TurnContentionPhase,
  type TurnContentionPolicy,
} from '../../system/lifecycle/turn-contention.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import {
  appendDocumentIngestToContent,
  ingestDocumentAttachments,
  resolveDocumentIngestLimits,
  screenDocumentIngestSummary,
} from '../../faculties/file-ingest/index.js';
import { fetchRemoteResource } from '../backplane/safe-remote-fetch.js';
import type {
  IntakeEnvelopeSnapshot,
  IntakeSourceClass,
} from '../../shared/contracts/intake-envelope.js';
import type { IntakeScreeningService } from '../../core/cogsec/intake/screening.js';
import { screenChatMessageEnvelope } from '../../core/cogsec/intake/chat-message-screening.js';
import { classifyChannelEnvelope } from '../../system/trust/policy.js';
import type { TrustLevel } from '../../system/trust/types.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import {
  DISCORD_MAX_IMAGE_ATTACHMENTS_PER_MESSAGE,
  extractDiscordDocumentAttachmentCandidates,
  extractDiscordImageAttachments,
  extractDiscordInlineImageLinks,
} from './attachments.js';
import { createDiscordClient, type DiscordEvidenceAdapterSurface } from './evidence-adapter-surface.js';
import { LongRunningToolStatusTracker } from '../shared/long-running-tool-status.js';
import { isCompanionReadyLifecycleNotification } from '../../system/lifecycle/notifications.js';
import {
  buildDiscordMessageAddressing,
  coalesceDiscordTurnsByAddressing,
} from './message-addressing.js';

const log = createComponentLogger('Discord');
const rateLimitedDebugLog = createRateLimitedLogEmitter({ windowMs: 60_000 });

const TYPING_INTERVAL_MS = 9_000;
// Consecutive sendTyping failures tolerated on a channel before the typing
// interval is disabled (mirrors the Hermes stream-consumer flood-control
// strike limit). A single successful send resets the count; the next inbound
// message re-arms typing from a clean slate.
const TYPING_FAILURE_STRIKE_LIMIT = 3;
const MAX_DISCORD_LENGTH = 2000;
const STARTUP_BACKFILL_LIMIT = 100;
const BACKFILL_DEDUP_WINDOW = 500;
const DISCORD_CHANNEL_ID_PATTERN = /^\d{15,22}$/;
const DISCORD_TRIGGER_REACTION_DEFAULT = '👆';
const DISCORD_LISTEN_WINDOW_DEFAULT_MS = 120_000;
const DISCORD_LISTEN_WINDOW_MIN_MS = 10_000;
const DISCORD_LISTEN_WINDOW_MAX_MS = 600_000;
const DISCORD_TRIGGER_OPT_OUT_PREFIX = '!i';
/** Cap for outbound media re-uploads (Discord bot upload ceiling). */
const DISCORD_OUTBOUND_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
type StatusKind = 'compaction' | 'retry' | 'long-running';

function createSuppressedDiscordResponse(channelId: string): AgentResponse {
  return {
    content: '',
    channelId,
    metadata: {
      model: 'discord-observation',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 0,
    },
  };
}

/**
 * Multi-companion (sprint-10 W1-P2): binds this adapter instance to one
 * per-companion bot account. The token comes from the account's own env var
 * (resolved gateway-side); sibling bot user ids are provided lazily so bots
 * that log in later are still recognized as companions, not foreign bots.
 */
export interface DiscordAdapterAccountBinding {
  accountId: string;
  companionId: CompanionId;
  token: string;
  /** Live authenticated identities of the other companion accounts on this gateway. */
  siblingBotIdentities?: () => readonly DiscordSiblingBotIdentity[];
}

export interface DiscordSiblingBotIdentity {
  botUserId: string;
  companionId: CompanionId;
}

/** System-owner binding from a Discord subject to this companion's primary contact. */
export interface DiscordPrimaryUserBinding {
  userId: string;
  canonicalContactId?: string;
}

/** Trusted/regular non-owner Discord user binding so group friends aren't treated as untrusted public strangers. */
export interface DiscordTrustedUserBinding {
  userId: string;
  canonicalContactId?: string;
  trustLevel?: 'trusted' | 'regular';
}

export interface DiscordAuthorTrustResolution {
  trustLevel: TrustLevel;
  canonicalContactId?: string;
}

interface DiscordAdapterOptions {
  sessionStore?: SessionStore;
  eligibilityGate?: EligibilityGate;
  allowedBotUserIds?: string[];
  primaryUsers?: readonly DiscordPrimaryUserBinding[];
  trustedUsers?: readonly DiscordTrustedUserBinding[];
  /** Optional contact-trust resolver for known Discord users in group rooms (never elevates to primary_user). */
  resolveAuthorTrust?: (
    userId: string,
  ) => Promise<DiscordAuthorTrustResolution | undefined> | DiscordAuthorTrustResolution | undefined;
  personalFilesDir?: string;
  /**
   * jp36.3.1.2: per-guild custom-emoji one-line meanings from channels.json.
   * A guild-custom emoji is only surfaced to the companion when it carries a
   * meaning here; unknown custom emojis are excluded.
   */
  customEmojiMeanings?: CustomEmojiMeaningsByGuild;
  account?: DiscordAdapterAccountBinding;
  enableDiscordEvidenceLifecycle?: boolean;
  /**
   * Cognition intake firewall: screens ordinary chat bodies and parsed
   * document text before prompt assembly. Absent when firewall mode is off.
   */
  intakeScreening?: IntakeScreeningService;
}

interface PendingDiscordTurn {
  msg: Message;
  substrateMsg: SubstrateMessage;
  replyToOriginal: boolean;
  respondToMessage: boolean;
}

function coalesceSameAuthorDiscordTurns(turns: PendingDiscordTurn[]): PendingDiscordTurn {
  if (turns.length === 1) return turns[0]!;

  const latest = turns[turns.length - 1]!;
  const messages = turns.map(turn => turn.substrateMsg);
  const intakeEnvelopes = messages.flatMap(message => message.routing?.intakeEnvelopes ?? []);
  return {
    ...latest,
    substrateMsg: {
      ...latest.substrateMsg,
      content: messages
        .map(message => message.content)
        .filter(content => content.trim().length > 0)
        .join('\n'),
      attachments: messages.flatMap(message => message.attachments ?? []),
      routing: {
        ...latest.substrateMsg.routing,
        ...(intakeEnvelopes.length > 0 ? { intakeEnvelopes } : {}),
      },
    },
    replyToOriginal: turns.some(turn => turn.replyToOriginal),
    respondToMessage: turns.some(turn => turn.respondToMessage),
  };
}

/**
 * Marks a failure as a refusal when Discord answered that it did not create the
 * message. No network failure is one, not even a refused connection: discord.js
 * itself repeats a request that timed out, and the first may have arrived.
 */
async function sendOrRefuse(send: () => Promise<unknown>): Promise<void> {
  try {
    await send();
  } catch (error) {
    throw error instanceof DiscordAPIError && error.status < 500
      ? new ChannelSendRefusedError(error, { permanent: isPermanentRefusal(error) })
      : error;
  }
}

/**
 * Discord refuses this request for good, e.g. for a missing permission or an
 * unknown channel. A rate limit passes, and a refused login (401) is about the
 * account, not about the channel.
 */
function isPermanentRefusal(error: unknown): boolean {
  return error instanceof DiscordAPIError
    && error.status >= 400
    && error.status < 500
    && error.status !== 401
    && error.status !== 429;
}

export class DiscordAdapter implements ChannelAdapterPort {
  /** Registry key: 'discord' single-account, 'discord:<accountId>' per-account. */
  readonly id: string;
  readonly name: string;
  readonly meta = {
    label: 'Discord',
    emoji: ':speech_balloon:',
  };
  readonly capabilities: ChannelCapabilities = {
    chatTypes: ['direct', 'channel', 'thread'],
    media: true,
    reactions: true,
    threads: true,
    streaming: true,
    promptChannelType: 'discord_text',
  };
  readonly config: ChannelConfigAdapter;
  readonly outbound: ChannelOutboundAdapter;
  readonly gateway: ChannelGatewayAdapter;
  readonly security: ChannelSecurityAdapter;
  readonly streaming: ChannelStreamingAdapter;
  readonly availability: ChannelAvailabilityAdapter;
  readonly threading: ChannelThreadingAdapter;
  readonly prompt: ChannelPromptAdapter;
  readonly discordEvidence: DiscordEvidenceAdapterSurface;

  private client: Client;
  private runtimeConfig: SubstrateConfig;
  private eventBus: EventBus;
  private sessionStore: SessionStore | null;
  private handler: MessageHandler | null = null;
  private voiceHandler: MessageHandler | null = null;
  private clientErrorHandler: ((error: Error) => void) | null = null;
  private processing = new Set<string>();
  private pendingByChannel = new Map<string, PendingDiscordTurn[]>();
  private lockStartedAt = new Map<string, number>();
  private lockContention = new Map<string, number>();
  private lockPolicy = new Map<string, TurnContentionPolicy>();
  private typingStrikes = new Map<string, number>();
  private listeningWindows = new Map<string, number>();
  private voice: DiscordVoiceRuntime;
  private statusMessages = new Map<string, Message>();
  private statusUnsubscribers: Array<() => void> = [];
  private readonly longRunningToolStatus: LongRunningToolStatusTracker;
  private allowedBotUserIds: Set<string>;
  private primaryUsersById: Map<string, DiscordPrimaryUserBinding>;
  private trustedUsersById: Map<string, DiscordTrustedUserBinding>;
  private readonly resolveAuthorTrust: DiscordAdapterOptions['resolveAuthorTrust'] | null;
  private readonly customEmojiMeanings: CustomEmojiMeaningsByGuild;
  private personalFilesDir: string | null;
  private initialized = false;
  private readonly account: DiscordAdapterAccountBinding | null;
  private readonly intakeScreening: IntakeScreeningService | null;
  private desiredAvailability: 'available' | 'idle' | 'do_not_disturb' = 'available';

  constructor(config: SubstrateConfig, eventBus: EventBus, options: DiscordAdapterOptions = {}) {
    this.runtimeConfig = config;
    this.eventBus = eventBus;
    this.sessionStore = options.sessionStore ?? null;
    this.personalFilesDir = options.personalFilesDir?.trim() || null;
    this.intakeScreening = options.intakeScreening ?? null;
    this.account = options.account ?? null;
    this.id = this.account ? `discord:${this.account.accountId}` : 'discord';
    this.name = this.id;
    this.allowedBotUserIds = new Set(
      (options.allowedBotUserIds ?? [])
        .map(id => id.trim())
        .filter(id => id.length > 0),
    );
    this.primaryUsersById = new Map(
      (options.primaryUsers ?? [])
        .map(binding => ({ ...binding, userId: binding.userId.trim() }))
        .filter(binding => binding.userId.length > 0)
        .map(binding => [binding.userId, binding]),
    );
    this.trustedUsersById = new Map(
      (options.trustedUsers ?? [])
        .map(binding => ({ ...binding, userId: binding.userId.trim() }))
        .filter(binding => binding.userId.length > 0)
        .map(binding => [binding.userId, binding]),
    );
    this.resolveAuthorTrust = options.resolveAuthorTrust ?? null;
    this.customEmojiMeanings = options.customEmojiMeanings ?? {};
    this.config = {
      enabled: Boolean(this.resolveLoginToken()),
      accountId: this.account
        ? this.account.accountId
        : config.discordBotId || undefined,
      connectionLabel: 'discord',
    };
    this.outbound = {
      textChunkLimit: MAX_DISCORD_LENGTH,
      sendText: async (ctx: OutboundContext, text: string): Promise<void> => {
        await this.send(ctx.channelId, text);
      },
      sendMedia: async (ctx: OutboundContext, media: MediaAttachment): Promise<void> => {
        await this.sendMediaInternal(ctx, media);
      },
      sendReaction: async (ctx: OutboundContext, messageId: string, emoji: string): Promise<void> => {
        await this.sendReactionInternal(ctx, messageId, emoji);
      },
      deliverClarification: async (
        clarification: PendingClarification,
        target: string,
        timeoutMs: number,
        originatingUserId?: string,
      ): Promise<ClarifyDeliverResult> =>
        this.deliverClarificationInternal(clarification, target, timeoutMs, originatingUserId),
    };
    this.gateway = this;
    this.security = {
      supportsDirectMessages: true,
      requiresMentionForChannelMessages: true,
    };
    this.streaming = {
      typingIntervalMs: TYPING_INTERVAL_MS,
      sendTyping: async (channelId: string): Promise<void> => {
        await this.sendTypingToChannel(channelId);
      },
    };
    this.availability = {
      setAvailability: async state => {
        this.desiredAvailability = state;
        this.applyAvailabilityPresence();
        return 'applied';
      },
    };
    this.longRunningToolStatus = new LongRunningToolStatusTracker({
      isProcessing: channelId => this.processing.has(channelId),
      sendStatus: async (channelId, text) => {
        await this.sendTypingToChannel(channelId);
        await this.setStatus(channelId, 'long-running', text);
      },
      clearStatus: async channelId => {
        await this.clearStatus(channelId, 'long-running');
      },
    });
    this.threading = {
      toThreadChannelId: (channelId: string, threadId: string): string => `${channelId}:${threadId}`,
      fromThreadChannelId: (channelId: string): string | null => {
        const idx = channelId.indexOf(':');
        if (idx <= 0 || idx >= channelId.length - 1) return null;
        return channelId.slice(idx + 1);
      },
    };
    this.prompt = {
      resolveChannelType: (message: SubstrateMessage): string | undefined => {
        if (message.channelId.startsWith('discord-voice:')) return 'discord_voice';
        return 'discord_text';
      },
      listAvailableReactions: (message: SubstrateMessage): ResolvedReactionSurface =>
        this.resolveReactionSurface(message),
    };
    [this.client, this.discordEvidence] = createDiscordClient(
      Boolean(options.enableDiscordEvidenceLifecycle),
    );

    this.voice = new DiscordVoiceRuntime({
      client: this.client,
      config: this.account
        ? { ...config, companionId: this.account.companionId }
        : config,
      eventBus,
      getHandler: () => this.voiceHandler ?? this.handler,
      eligibilityGate: options.eligibilityGate,
      // htm9.9: voice transcripts are screened as 'audio_transcript' intake.
      intakeScreening: this.intakeScreening,
    });
  }

  onMessage(handler: MessageHandler): void {
    this.handler = handler;
  }

  /** Set a separate handler for voice messages (e.g. reverse RPC to agent in gateway mode) */
  setVoiceHandler(handler: MessageHandler): void {
    this.voiceHandler = handler;
  }

  /**
   * Observe runtime client errors (bead psfn-framework-6cs5j). The adapter
   * always keeps its own `error` listener so an unobserved client error can
   * never escape as an uncaught exception and take the gateway down.
   */
  onClientError(handler: (error: Error) => void): void {
    this.clientErrorHandler = handler;
  }

  /** Bind the direct in-process agent handler. */
  setAgent(agent: SubstrateAgent): void {
    this.handler = async (msg) => {
      if (msg.routing?.responseMode === 'observe') {
        await agent.observeMessage(msg);
        return createSuppressedDiscordResponse(msg.channelId);
      }
      return agent.handleMessage(msg);
    };
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.discordEvidence.attach();

    this.client.on(Events.MessageCreate, (msg) => {
      this.onDiscordMessage(msg).catch(err => {
        log.error('Message handling error', { error: String(err) });
      });
    });
    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      this.onReactionAdd(reaction, user).catch(err => {
        log.error('Reaction handling error', { error: String(err) });
      });
    });

    this.client.on(Events.Error, (error) => {
      log.error('Discord client error', { error: String(error) });
      this.clientErrorHandler?.(error);
    });

    this.client.on(Events.ClientReady, (c) => {
      log.info(`Logged in as ${c.user.tag}`);
      this.applyAvailabilityPresence();
    });

    this.voice.init();
    this.registerStatusListeners();
  }

  async start(): Promise<void> {
    const token = this.resolveLoginToken();
    if (!token) {
      if (this.account) {
        // Per-account bots are explicit config — a missing token must never
        // silently disable a companion's Discord identity.
        throw new Error(
          `Discord account "${this.account.accountId}" has no token; refusing to start`,
        );
      }
      log.warn('Discord adapter disabled: DISCORD_TOKEN not configured');
      return;
    }
    await this.client.login(token);
    if (this.runtimeConfig.discordBackfillOnStartup !== false) {
      await this.backfillOnStartup();
    }
  }

  private resolveLoginToken(): string {
    if (this.account) return this.account.token;
    return this.runtimeConfig.discordToken ?? '';
  }

  private applyAvailabilityPresence(): void {
    const status = this.desiredAvailability === 'do_not_disturb'
      ? 'dnd'
      : this.desiredAvailability === 'idle'
        ? 'idle'
        : 'online';
    this.client.user?.setPresence({ status });
  }

  /** Live bot user id once logged in (used for sibling-account recognition). */
  getBotUserId(): string | undefined {
    return this.client.user?.id;
  }

  async stop(): Promise<void> {
    this.discordEvidence.close();
    for (const unsub of this.statusUnsubscribers) unsub();
    this.statusUnsubscribers = [];
    this.longRunningToolStatus.dispose();
    await this.clearAllStatusMessages();
    this.listeningWindows.clear();
    this.typingStrikes.clear();
    await this.voice.stop();
    await this.client.destroy();
  }

  isConnected(): boolean {
    return this.client.isReady();
  }

  async send(channelId: string, content: string): Promise<void> {
    const normalized = content.trim();
    if (!normalized) {
      log.debug('Skipping empty Discord send', { channelId });
      return;
    }

    const channel = await this.fetchSendTarget(channelId);

    const [first, ...rest] = splitMessage(normalized);
    if (first === undefined) return;
    await sendOrRefuse(() => channel.send(first));
    // The first part is out: a later failure is no longer a refusal.
    for (const chunk of rest) {
      await channel.send(chunk);
    }
  }

  /** A channel that cannot be resolved, e.g. before login, or takes no messages was sent nothing. */
  private async fetchSendTarget(channelId: string): Promise<TextChannel> {
    let channel: Channel | null;
    try {
      channel = await this.client.channels.fetch(channelId);
    } catch (error) {
      throw new ChannelSendRefusedError(error, { permanent: isPermanentRefusal(error) });
    }
    if (!channel) {
      // Before Discord has told the bot its servers, every server channel looks like this.
      throw new ChannelSendRefusedError(
        'The Discord channel does not exist or is not visible to the bot',
        { permanent: this.isConnected() },
      );
    }
    if (!channel.isTextBased() || !('send' in channel)) {
      throw new ChannelSendRefusedError('The Discord channel does not take messages', { permanent: true });
    }
    return channel as TextChannel;
  }

  /**
   * vvf.5.2: present a clarification's choices as Discord buttons and await the
   * click. Binds the live discord.js channel/message to the channel-agnostic
   * {@link deliverDiscordClarification} orchestration. A missing/non-text target
   * throws (a real delivery failure the caller surfaces); timeout is handled as
   * a structured no-answer by the orchestration, never as a fabricated choice.
   *
   * The answer is bound to `originatingUserId` (the turn's author): only that
   * user's button press resolves the clarification, so a different member of a
   * shared channel cannot answer it. A missing author id fails closed rather
   * than accept an unbound answer.
   *
   * A `<channelId>:<threadId>` threading composite is resolved to the thread's
   * own channel id before fetch (mirroring {@link resolveGuildForChannel}); the
   * raw composite is not a fetchable snowflake and would otherwise throw, making
   * clarify unavailable in threads.
   */
  private async deliverClarificationInternal(
    clarification: PendingClarification,
    target: string,
    timeoutMs: number,
    originatingUserId?: string,
  ): Promise<ClarifyDeliverResult> {
    const boundUserId = originatingUserId?.trim();
    if (!boundUserId) {
      throw new Error('Discord clarify requires an originating user to bind the answer');
    }
    const fetchId = this.threading.fromThreadChannelId(target) ?? target;
    const channel = await this.client.channels.fetch(fetchId);
    if (!channel?.isTextBased() || !('send' in channel)) {
      throw new Error(`Discord clarify target is not a sendable text channel: ${target}`);
    }
    const textChannel = channel as TextChannel;
    const clarifyChannel: DiscordClarifyChannel = {
      present: async (pending: PendingClarification): Promise<DiscordClarifyMessageHandle> => {
        const components = buildClarificationComponents(pending);
        const message = await textChannel.send({
          content: formatClarificationMessage(pending),
          components,
        });
        return this.buildClarifyMessageHandle(message, components, pending, boundUserId);
      },
    };
    return await deliverDiscordClarification(clarifyChannel, clarification, target, timeoutMs);
  }

  private buildClarifyMessageHandle(
    message: Message,
    components: ActionRowBuilder<ButtonBuilder>[],
    clarification: PendingClarification,
    originatingUserId: string,
  ): DiscordClarifyMessageHandle {
    const disable = async (): Promise<void> => {
      try {
        for (const row of components) {
          for (const button of row.components) {
            button.setDisabled(true);
          }
        }
        await message.edit({ components });
      } catch (error) {
        log.debug('Failed to disable clarify buttons', {
          clarificationId: clarification.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    return {
      awaitInteraction: async (timeoutMs: number): Promise<DiscordClarifyInteraction | null> => {
        try {
          const interaction = await message.awaitMessageComponent({
            componentType: ComponentType.Button,
            time: timeoutMs,
            // Author binding: only the originating user's press resolves this
            // clarification. Another member's press fails the filter, stays
            // unclaimed, and the wait continues until its own timeout.
            filter: (i) =>
              i.user.id === originatingUserId
              && i.customId.startsWith(clarificationCustomIdPrefix(clarification.id)),
          });
          return {
            customId: interaction.customId,
            acknowledge: async (): Promise<void> => {
              try {
                for (const row of components) {
                  for (const button of row.components) {
                    button.setDisabled(true);
                  }
                }
                await interaction.update({ components });
              } catch (error) {
                log.debug('Failed to acknowledge clarify interaction', {
                  clarificationId: clarification.id,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            },
          };
        } catch (error) {
          // awaitMessageComponent rejects when the window elapses with no click.
          // That is the structured no-answer path, not an error to propagate; a
          // genuine transport failure while presenting has already thrown above.
          log.debug('Clarify awaited no button within the window', {
            clarificationId: clarification.id,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        }
      },
      disable,
    };
  }

  private async sendMediaInternal(ctx: OutboundContext, media: MediaAttachment): Promise<void> {
    const channel = await this.fetchSendTarget(ctx.channelId);

    const fileName = media.name.trim() || 'attachment';
    const localPath = media.localPath?.trim();
    if (localPath) {
      throw new Error('Discord refuses unmaterialized localPath attachments');
    }
    const dataBase64 = media.dataBase64?.trim();
    let file: { attachment: Buffer; name: string };
    if (dataBase64) {
      const bytes = Buffer.from(dataBase64, 'base64');
      if (bytes.length > DISCORD_OUTBOUND_MEDIA_MAX_BYTES || bytes.toString('base64') !== dataBase64) {
        throw new Error('Discord media attachment dataBase64 is invalid or oversized');
      }
      file = { attachment: bytes, name: fileName };
    } else {
      file = await this.fetchRemoteMediaAttachment(media.url, fileName);
    }

    await sendOrRefuse(() => channel.send({
      files: [file],
      ...(ctx.replyToMessageId ? { reply: { messageReference: ctx.replyToMessageId } } : {}),
    }));
  }

  /**
   * jp36.3.1.2: build the curated reaction surface advertised to the companion
   * for a turn — the standard subset (always available) plus this guild's
   * custom emojis that carry a configured one-line meaning. Uses the in-memory
   * guild/emoji cache (populated by the `Guilds` intent), so it is synchronous
   * and safe on the prompt-build path. DMs and uncached channels resolve no
   * guild, so only the standard subset is surfaced.
   */
  private resolveReactionSurface(message: SubstrateMessage): ResolvedReactionSurface {
    const guild = this.resolveGuildForChannel(message.channelId);
    const guildCustomEmojis: GuildCustomEmoji[] = guild
      ? [...guild.emojis.cache.values()].map(emoji => ({
        name: emoji.name,
        id: emoji.id,
        animated: emoji.animated === true,
        available: emoji.available !== false,
      }))
      : [];
    const customEmojiMeanings = guild ? (this.customEmojiMeanings[guild.id] ?? {}) : {};
    return buildReactionSurface({ guildCustomEmojis, customEmojiMeanings });
  }

  /**
   * Resolve the guild owning a substrate channel id synchronously from the
   * client cache. Handles the `discord-voice:` prefix and the
   * `<channelId>:<threadId>` threading composite. Returns undefined for DMs or
   * channels not present in the cache.
   */
  private resolveGuildForChannel(channelId: string): Guild | undefined {
    let baseId = channelId.startsWith('discord-voice:')
      ? channelId.slice('discord-voice:'.length)
      : channelId;
    const separatorIndex = baseId.indexOf(':');
    if (separatorIndex > 0) {
      baseId = baseId.slice(0, separatorIndex);
    }
    if (!baseId) return undefined;
    const channel = this.client.channels.cache.get(baseId);
    if (channel && 'guild' in channel) {
      return (channel as { guild?: Guild }).guild;
    }
    return undefined;
  }

  /**
   * jp36.3.1.1: outbound emoji reaction on the existing channel adapter seam
   * (design bible §8.3 / §13.5). Fail-closed: an unresolved channel/message,
   * empty inputs, or a Discord API rejection (unsupported emoji, missing
   * permission) surfaces as a thrown delivery failure. The reaction is never
   * silently swallowed or converted into a text reply.
   */
  private async sendReactionInternal(
    ctx: OutboundContext,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    const normalizedMessageId = messageId.trim();
    if (!normalizedMessageId) {
      throw new Error('Discord reaction requires a target message id');
    }
    const normalizedEmoji = emoji.trim();
    if (!normalizedEmoji) {
      throw new Error('Discord reaction requires a non-empty emoji');
    }

    const channel = await this.client.channels.fetch(ctx.channelId);
    if (!channel?.isTextBased()) {
      throw new Error(`Discord reaction target channel is not text-based: ${ctx.channelId}`);
    }

    const message = await (channel as TextChannel).messages.fetch(normalizedMessageId);
    await message.react(normalizedEmoji);
  }

  private async fetchRemoteMediaAttachment(
    mediaUrl: string,
    fileName: string,
  ): Promise<{ attachment: Buffer; name: string }> {
    if (!mediaUrl.trim()) {
      throw new Error('Discord media attachment URL is required');
    }

    // SSRF-guarded, timeout-bounded, byte-capped fetch (Sprint-10 6ny2).
    // Gateway-materialized local media arrives as bounded inline bytes. Only
    // remote-only attachments reach this fetch path.
    const response = await fetchRemoteResource(mediaUrl, {
      maxBytes: DISCORD_OUTBOUND_MEDIA_MAX_BYTES,
    });
    if (!response.ok) {
      throw new Error(`Discord media fetch failed (${response.status})`);
    }

    return {
      attachment: response.bytes,
      name: fileName,
    };
  }

  private async onDiscordMessage(msg: Message): Promise<void> {
    const runtimeBotId = this.resolveRuntimeBotId();
    const isAllowedBotAuthor = msg.author.bot
      ? this.isPermittedBotAuthor(msg.author.id, runtimeBotId)
      : false;

    // Ignore self + unapproved bots. Approved companion bots (allowlisted or
    // sibling companion accounts) are observed in guild channels, but only a
    // direct mention is allowed to produce egress.
    if (runtimeBotId && msg.author.id === runtimeBotId) return;
    if (msg.author.bot && !isAllowedBotAuthor) return;
    if (this.isAuthenticatedSiblingReadyNotification(msg, runtimeBotId)) {
      log.debug('Discord sibling ready notification excluded from conversational intake', {
        channelId: msg.channelId,
        authorId: msg.author.id,
      });
      return;
    }
    if (!this.handler) return;

    // Respond to DMs always. Guild messages are all observed for context, but
    // response egress is gated strictly to direct mentions.
    const isDM = !msg.guild;
    const channelId = msg.channelId;
    let respondToMessage = isDM;
    if (!isDM) {
      const isOptOut = msg.content.trimStart().startsWith(DISCORD_TRIGGER_OPT_OUT_PREFIX);
      const isMentioned = runtimeBotId ? msg.mentions.has(runtimeBotId) : false;
      respondToMessage = isMentioned && !isOptOut;

      if (respondToMessage) {
        const listenKey = this.listeningWindowKey(channelId, msg.author.id);
        if (!isAllowedBotAuthor) {
          this.openListeningWindow(listenKey);
        }
        if (isAllowedBotAuthor) {
          log.debug('Discord allowed bot mention accepted', { channelId, authorId: msg.author.id });
        }
      } else if (isAllowedBotAuthor) {
        log.debug('Discord allowed bot message observed without response', { channelId, authorId: msg.author.id });
      } else if (this.matchesTriggerWord(msg.content)) {
        log.debug('Discord trigger word observed without response', { channelId, authorId: msg.author.id });
      } else if (this.isInListeningWindow(this.listeningWindowKey(channelId, msg.author.id))) {
        log.debug('Discord listening-window message observed without response', { channelId, authorId: msg.author.id });
      }
    }

    const substrateMsg = await this.buildSubstrateMessage(msg, isDM, runtimeBotId, respondToMessage);
    await this.processMessage({
      msg,
      substrateMsg,
      replyToOriginal: false,
      respondToMessage,
    });
  }

  private async onReactionAdd(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
  ): Promise<void> {
    const runtimeBotId = this.resolveRuntimeBotId();
    const isAllowedBotReactor = user.bot
      ? this.isPermittedBotAuthor(user.id, runtimeBotId)
      : false;
    if (runtimeBotId && user.id === runtimeBotId) return;
    if (user.bot && !isAllowedBotReactor) return;

    const emojiName = reaction.emoji.name ?? '';
    const isDeleteReaction = emojiName === '❌';

    if (!isDeleteReaction) {
      if (!this.handler) return;
      if (!this.matchesTriggerReaction(emojiName, reaction.emoji.id)) return;
    }

    const fullReaction = reaction.partial ? await reaction.fetch() : reaction;
    const targetMessage = fullReaction.message.partial
      ? await fullReaction.message.fetch()
      : fullReaction.message;

    if (isDeleteReaction) {
      if (runtimeBotId && targetMessage.author.id === runtimeBotId) {
        log.info('Discord delete reaction received for bot message', {
          messageId: targetMessage.id,
          channelId: targetMessage.channelId,
          reactorId: user.id,
        });
        await targetMessage.delete().catch((error) => {
          log.warn('Failed to delete Discord bot message from reaction', {
            messageId: targetMessage.id,
            channelId: targetMessage.channelId,
            error: String(error),
          });
        });
      }
      return;
    }

    if (runtimeBotId && targetMessage.author.id === runtimeBotId) return;
    const isAllowedBotTarget = targetMessage.author.bot
      ? this.isPermittedBotAuthor(targetMessage.author.id, runtimeBotId)
      : false;
    if (targetMessage.author.bot && !isAllowedBotTarget) return;
    if (this.isAuthenticatedSiblingReadyNotification(targetMessage as Message, runtimeBotId)) {
      return;
    }

    const channelId = targetMessage.channelId;
    log.debug('Discord reaction trigger matched', {
      channelId,
      messageId: targetMessage.id,
      emoji: emojiName,
      reactorId: user.id,
    });

    const authorListenKey = targetMessage.author.bot
      ? null
      : this.listeningWindowKey(channelId, targetMessage.author.id);
    if (authorListenKey) {
      this.openListeningWindow(authorListenKey);
    }
    const reactorListenKey = user.bot ? null : this.listeningWindowKey(channelId, user.id);
    if (reactorListenKey && reactorListenKey !== authorListenKey) {
      this.openListeningWindow(reactorListenKey);
    }

    fullReaction.remove().catch(() => undefined);

    const substrateMsg = await this.buildSubstrateMessage(
      targetMessage as Message,
      !targetMessage.guild,
      runtimeBotId,
    );
    await this.processMessage({
      msg: targetMessage as Message,
      substrateMsg,
      replyToOriginal: true,
      respondToMessage: true,
    });
  }

  private async processMessage(turn: PendingDiscordTurn): Promise<void> {
    const { msg, substrateMsg, replyToOriginal, respondToMessage } = turn;
    const channelId = substrateMsg.channelId;

    if (!this.handler) return;
    if (!respondToMessage) {
      await this.processObservedMessage(turn);
      return;
    }

    // Preserve contended input for the next ordinary turn. Human ingress never
    // steers or interrupts an active autonomous/protected run.
    if (this.processing.has(channelId)) {
      const lockStartMs = this.lockStartedAt.get(channelId) ?? Date.now();
      const queueDepth = (this.lockContention.get(channelId) ?? 0) + 1;
      this.lockContention.set(channelId, queueDepth);
      const lockPolicy = this.lockPolicy.get(channelId) ?? this.resolveTurnContentionPolicy();
      const waitMs = Math.max(0, Date.now() - lockStartMs);
      const pending = this.pendingByChannel.get(channelId) ?? [];
      pending.push(turn);
      this.pendingByChannel.set(channelId, pending);
      this.emitQueueTelemetry(channelId, 'contended', lockPolicy, {
        queueDepth: pending.length,
        waitMs,
      });
      log.debug('Queueing contended Discord message for deferred processing', {
        channelId,
        queueDepth: pending.length,
      });
      return;
    }

    this.processing.add(channelId);
    const lockStartMs = Date.now();
    this.lockStartedAt.set(channelId, lockStartMs);
    this.lockContention.set(channelId, 0);
    const lockPolicy = this.resolveTurnContentionPolicy();
    this.lockPolicy.set(channelId, lockPolicy);
    this.emitQueueTelemetry(channelId, 'acquired', lockPolicy, {
      queueDepth: 0,
      waitMs: 0,
    });

    const typingInterval = this.startTyping(msg);
    this.clearStatus(channelId, 'compaction').catch(() => undefined);
    this.clearStatus(channelId, 'retry').catch(() => undefined);
    this.clearStatus(channelId, 'long-running').catch(() => undefined);

    try {
      await this.eventBus.emit('message.received', { message: substrateMsg });

      const response = await this.handler(substrateMsg);
      const trimmedResponse = response.content.trim();
      const disposition = resolveAgentResponseDisposition(response);
      const hasText = disposition.kind === 'send' && disposition.hasText;
      const responseAttachments = response.attachments ?? [];
      if (disposition.kind === 'send' && hasText) {
        if (replyToOriginal) {
          await this.sendReply(msg, trimmedResponse);
        } else {
          await this.outbound.sendText({ channelId }, response.content);
        }
      }
      if (disposition.kind === 'send' && responseAttachments.length > 0) {
        const mediaContext = replyToOriginal && !hasText
          ? { channelId, replyToMessageId: msg.id }
          : { channelId };
        for (const attachment of responseAttachments) {
          await this.outbound.sendMedia?.(mediaContext, attachment);
        }
      }
      if (disposition.kind === 'send' && (hasText || responseAttachments.length > 0)) {
        await this.eventBus.emit('message.sent', { response });
      } else if (disposition.kind === 'intentional_no_reply') {
        log.debug('Suppressing intentional no-reply for Discord channel', {
          channelId,
          auditId: disposition.noReply.auditId,
        });
      } else if (disposition.kind === 'policy_suppressed') {
        log.debug('Suppressing policy-held Discord response', {
          channelId,
          reason: disposition.reason,
        });
      } else if (disposition.kind === 'notification_ack') {
        log.debug('Discord inbound notification acknowledged without direct delivery', {
          channelId,
          outcome: disposition.notificationAck.outcome,
        });
      } else {
        log.warn('Discord handler returned empty response without a suppression marker', { channelId });
        await this.eventBus.emit('channel.message.error', {
          channelId,
          channelType: 'discord',
          messageId: substrateMsg.id,
          phase: 'handler',
          error: 'empty_agent_response_without_suppression_marker',
        }).catch(() => undefined);
      }

    } catch (error) {
      const errorText = toErrorMessage(error);
      log.error('Error processing message', {
        channelId,
        messageId: substrateMsg.id,
        error: errorText,
      });
      await this.eventBus.emit('channel.message.error', {
        channelId,
        channelType: 'discord',
        messageId: substrateMsg.id,
        phase: 'handler',
        error: errorText,
      }).catch(() => undefined);
    } finally {
      clearInterval(typingInterval);
      // Drop strike accounting for this channel so the map cannot leak entries
      // for channels that are no longer being typed into.
      this.typingStrikes.delete(channelId);
      this.processing.delete(channelId);
      const lockHeldMs = Math.max(0, Date.now() - lockStartMs);
      const releasePolicy = this.lockPolicy.get(channelId) ?? lockPolicy;
      this.emitQueueTelemetry(channelId, 'released', releasePolicy, {
        queueDepth: this.lockContention.get(channelId) ?? 0,
        waitMs: lockHeldMs,
      });
      this.lockStartedAt.delete(channelId);
      this.lockContention.delete(channelId);
      this.lockPolicy.delete(channelId);
      this.longRunningToolStatus.clearChannel(channelId);
      await this.clearStatus(channelId, 'compaction');
      await this.clearStatus(channelId, 'long-running');
      const pendingQueue = this.pendingByChannel.get(channelId);
      const coalescedQueueDepth = pendingQueue?.length ?? 0;
      const coalescedMessageIds = pendingQueue?.map(entry => entry.substrateMsg.id) ?? [];
      const coalescedTurns = pendingQueue
        ? coalesceDiscordTurnsByAddressing(pendingQueue.splice(0), coalesceSameAuthorDiscordTurns)
        : [];
      if (pendingQueue) {
        this.pendingByChannel.delete(channelId);
      }
      const pending = coalescedTurns.at(0) ?? null;
      const remainder = coalescedTurns.slice(1);
      if (remainder.length > 0) {
        // Cross-author turns stay separate; re-queue them so each author's
        // coalesced turn is processed on its own once this one completes.
        this.pendingByChannel.set(channelId, remainder);
      }
      if (pending) {
        if (coalescedQueueDepth > 1) {
          this.emitQueueTelemetry(channelId, 'coalesced', 'queue', {
            queueDepth: coalescedQueueDepth,
            waitMs: Math.max(0, Date.now() - lockStartMs),
          });
          log.info('Coalescing queued Discord messages into deferred per-author turns', {
            channelId,
            queueDepth: coalescedQueueDepth,
            deferredTurns: coalescedTurns.length,
            messageIds: coalescedMessageIds,
          });
        }
        queueMicrotask(() => {
          this.processMessage(pending).catch((error) => {
            log.error('Deferred Discord message handling error', { channelId, error: String(error) });
          });
        });
      }
    }
  }

  private resolveTurnContentionPolicy(): TurnContentionPolicy {
    return 'queue';
  }

  private async processObservedMessage(turn: PendingDiscordTurn): Promise<void> {
    const { substrateMsg } = turn;
    const channelId = substrateMsg.channelId;
    if (!this.handler) return;

    try {
      await this.eventBus.emit('message.received', { message: substrateMsg });
      await this.handler(substrateMsg);
      log.debug('Discord message observed without response egress', {
        channelId,
        messageId: substrateMsg.id,
      });
    } catch (error) {
      const errorText = toErrorMessage(error);
      log.error('Error processing observed Discord message', {
        channelId,
        messageId: substrateMsg.id,
        error: errorText,
      });
      await this.eventBus.emit('channel.message.error', {
        channelId,
        channelType: 'discord',
        messageId: substrateMsg.id,
        phase: 'handler',
        error: errorText,
      }).catch(() => undefined);
    }
  }

  private async buildSubstrateMessage(
    msg: Message,
    isDirectMessage: boolean,
    runtimeBotId?: string,
    respondToMessage = true,
  ): Promise<SubstrateMessage> {
    const attachments: NonNullable<SubstrateMessage['attachments']> = extractDiscordImageAttachments(msg, log);
    if (attachments.length < DISCORD_MAX_IMAGE_ATTACHMENTS_PER_MESSAGE) {
      const seenUrls = new Set(attachments.map((attachment) => attachment.url));
      const remaining = DISCORD_MAX_IMAGE_ATTACHMENTS_PER_MESSAGE - attachments.length;
      const inlineAttachments = extractDiscordInlineImageLinks(msg.content, seenUrls, remaining);
      if (inlineAttachments.length > 0) {
        attachments.push(...inlineAttachments);
      }
    }
    let content = this.sanitizeMessageContent(msg.content, runtimeBotId);
    const { sourceClass, canonicalContactId } = await this.resolveMessageSourceClass(
      msg,
      isDirectMessage,
      runtimeBotId,
    );
    let addressing = buildDiscordMessageAddressing({
      message: msg, isDirectMessage, runtimeBotId,
      observer: this.client.user ?? undefined,
      fallbackObserverName: this.runtimeConfig.characterName,
      sourceClass,
    });
    const channelPrivacy = classifyChannelEnvelope(msg.channelId, { isDirectMessage }).privacy;
    let intakeEnvelopes: IntakeEnvelopeSnapshot[] = [];
    if (content !== '(empty message)') {
      const screenedMessage = await screenChatMessageEnvelope({
        envelope: { content, addressing },
        screening: this.intakeScreening,
        sourceClass,
        surface: 'discord',
        channelId: msg.channelId,
        messageId: msg.id,
        channelPrivacy,
        channelTopology: isDirectMessage ? 'direct' : 'group',
        ...(canonicalContactId ? { canonicalContactId } : {}),
      });
      content = screenedMessage.envelope.content;
      addressing = screenedMessage.envelope.addressing;
      if (screenedMessage.snapshot) intakeEnvelopes.push(screenedMessage.snapshot);
    }
    const documentCandidates = extractDiscordDocumentAttachmentCandidates(msg);
    if (documentCandidates.length > 0 && this.personalFilesDir) {
      let documentSummary = await ingestDocumentAttachments(documentCandidates, {
        channel: 'discord',
        personalFilesDir: this.personalFilesDir,
        channelId: msg.channelId,
        messageId: msg.id,
        authorId: msg.author.id,
        createdAt: msg.createdAt,
        fetchResource: fetchRemoteResource,
        // Owner-file backed ingest caps (zet.7).
        limits: resolveDocumentIngestLimits(this.runtimeConfig),
      });
      // htm9.2: screen accepted parsed text before it lands in
      // <parsed_attachment_text>; the binary-level quarantine above stays.
      if (this.intakeScreening && documentSummary.results.length > 0) {
        const screened = await screenDocumentIngestSummary(
          documentSummary,
          this.intakeScreening,
          {
            channel: 'discord',
            channelId: msg.channelId,
            messageId: msg.id,
            attachmentIndexBase: attachments.length,
          },
        );
        documentSummary = screened.summary;
        intakeEnvelopes.push(...screened.snapshots);
      }
      attachments.push(...documentSummary.results.map(result => result.attachment));
      content = appendDocumentIngestToContent(content, documentSummary);
      if (documentSummary.failures.length > 0) {
        log.warn('Some Discord document attachments failed to ingest', {
          channelId: msg.channelId,
          messageId: msg.id,
          failures: documentSummary.failures,
        });
      }
      if (documentSummary.quarantined.length > 0) {
        log.warn('Discord attachments quarantined pending operator review', {
          channelId: msg.channelId,
          messageId: msg.id,
          quarantined: documentSummary.quarantined.map(attachment => ({
            name: attachment.name,
            sha256: attachment.sha256,
            reasons: attachment.reasons,
          })),
        });
      }
    } else if (documentCandidates.length > 0 && !this.personalFilesDir) {
      log.warn('Discord document attachments skipped because personal files root is not configured', {
        channelId: msg.channelId,
        messageId: msg.id,
        attachmentNames: documentCandidates.map(candidate => candidate.name),
      });
    }
    const resolvedContent = content === '(empty message)' && attachments.length > 0
      ? '(image attachment)'
      : content;
    return {
      id: msg.id,
      channelId: msg.channelId,
      channelType: 'discord',
      isDirectMessage,
      authorId: msg.author.id,
      authorName: msg.author.displayName,
      content: resolvedContent,
      ...(attachments.length > 0 ? { attachments } : {}),
      timestamp: msg.createdAt,
      ...(msg.reference?.messageId ? { replyToMessageId: msg.reference.messageId } : {}),
      routing: {
        source: 'discord',
        responseMode: respondToMessage ? 'respond' : 'observe',
        channelPrivacy,
        addressing,
        // Provenance-honest MI marker from Discord's bot/app metadata. Only ever
        // set true for bot-authored messages so a human author never triggers
        // machine-intelligence auto-tagging. Consumed by author-context
        // resolution to mark the contact (operator corrections survive).
        ...(msg.author.bot ? { authorIsMachineIntelligence: true } : {}),
        // Intake-firewall snapshots for the body and parsed attachments; the
        // envelope journal stays authoritative.
        ...(intakeEnvelopes.length > 0 ? { intakeEnvelopes } : {}),
      },
    };
  }

  private sanitizeMessageContent(content: string, runtimeBotId?: string): string {
    let normalized = content;
    if (runtimeBotId) {
      normalized = normalized.replace(new RegExp(`<@!?${runtimeBotId}>`, 'g'), '');
    }
    normalized = normalized.trim();
    return normalized.length > 0 ? normalized : '(empty message)';
  }

  private async sendReply(msg: Message, content: string): Promise<void> {
    const chunks = splitMessage(content);
    if (chunks.length === 0) return;

    await msg.reply(chunks[0]!);
    for (let i = 1; i < chunks.length; i++) {
      await (msg.channel as TextChannel).send(chunks[i]!);
    }
  }

  private resolveRuntimeBotId(): string | undefined {
    const liveBotId = this.client.user?.id;
    if (liveBotId) return liveBotId;
    if (this.account) {
      // Per-account bots have no env-configured fallback id: DISCORD_BOT_ID is
      // the single-account identity and would misattribute self-detection.
      return undefined;
    }
    const configuredBotId = this.runtimeConfig.discordBotId?.trim() ?? '';
    return configuredBotId.length > 0 ? configuredBotId : undefined;
  }

  /**
   * Bot-author admission policy, applied after the self check at every ingest
   * site (messages, reactions, backfill):
   * - this account's OWN messages are always filtered (self echo);
   * - operator-allowlisted external bots are ingested (existing behavior);
   * - sibling companion bots (other per-companion accounts on this gateway)
   *   are ingested like allowed companion bots — this is how companions
   *   converse in shared rooms, with egress still gated to direct mentions
   *   and MI-to-MI fatigue charged downstream.
   * Every other bot author is dropped.
   */
  private isPermittedBotAuthor(authorId: string, runtimeBotId?: string): boolean {
    return this.isAllowedExternalBotAuthor(authorId, runtimeBotId)
      || this.isSiblingCompanionBot(authorId, runtimeBotId);
  }

  private isAllowedExternalBotAuthor(authorId: string, runtimeBotId?: string): boolean {
    const normalized = authorId.trim();
    if (!normalized) return false;
    if (runtimeBotId && normalized === runtimeBotId) return false;
    return this.allowedBotUserIds.has(normalized);
  }

  private isSiblingCompanionBot(authorId: string, runtimeBotId?: string): boolean {
    return this.resolveSiblingCompanionId(authorId, runtimeBotId) !== null;
  }

  private resolveSiblingCompanionId(
    authorId: string,
    runtimeBotId?: string,
  ): CompanionId | null {
    const provider = this.account?.siblingBotIdentities;
    if (!provider) return null;
    const normalized = authorId.trim();
    if (!normalized) return null;
    if (runtimeBotId && normalized === runtimeBotId) return null;
    return provider().find(identity => identity.botUserId === normalized)?.companionId ?? null;
  }

  private isAuthenticatedSiblingReadyNotification(
    msg: Message,
    runtimeBotId?: string,
  ): boolean {
    if (!msg.author.bot) return false;
    const siblingCompanionId = this.resolveSiblingCompanionId(msg.author.id, runtimeBotId);
    return siblingCompanionId !== null
      && isCompanionReadyLifecycleNotification(msg.content, siblingCompanionId);
  }

  private async resolveMessageSourceClass(
    msg: Message,
    isDirectMessage: boolean,
    runtimeBotId?: string,
  ): Promise<{ sourceClass: IntakeSourceClass; canonicalContactId?: string }> {
    if (msg.author.bot && this.isSiblingCompanionBot(msg.author.id, runtimeBotId)) {
      return { sourceClass: 'companion_self' };
    }
    if (!msg.author.bot) {
      const primaryUser = this.primaryUsersById.get(msg.author.id);
      if (primaryUser) {
        return {
          sourceClass: 'primary_user',
          ...(primaryUser.canonicalContactId
            ? { canonicalContactId: primaryUser.canonicalContactId }
            : {}),
        };
      }
      const trustedUser = this.trustedUsersById.get(msg.author.id);
      if (trustedUser) {
        return {
          sourceClass: trustedUser.trustLevel === 'regular' ? 'regular_contact' : 'trusted_contact',
          ...(trustedUser.canonicalContactId
            ? { canonicalContactId: trustedUser.canonicalContactId }
            : {}),
        };
      }
      if (this.resolveAuthorTrust) {
        try {
          const resolved = await this.resolveAuthorTrust(msg.author.id);
          if (resolved) {
            // Gateway owner authority stays exclusively with primaryUsersById;
            // contact trust resolves trusted/regular friends without ever
            // elevating a non-owner to primary_user.
            const resolvedClass: IntakeSourceClass = resolved.trustLevel === 'primary'
              || resolved.trustLevel === 'trusted'
              ? 'trusted_contact'
              : resolved.trustLevel === 'regular'
                ? 'regular_contact'
                : isDirectMessage
                  ? 'regular_contact'
                  : 'public_contact';
            return {
              sourceClass: resolvedClass,
              ...(resolved.canonicalContactId
                ? { canonicalContactId: resolved.canonicalContactId }
                : {}),
            };
          }
        } catch (error) {
          log.warn('Discord author trust lookup failed; falling back to default source class', {
            channelId: msg.channelId,
            error: toErrorMessage(error),
          });
        }
      }
    }
    return { sourceClass: isDirectMessage ? 'regular_contact' : 'public_contact' };
  }

  private listeningWindowKey(channelId: string, userId: string): string {
    return `${channelId}:${userId}`;
  }

  private isInListeningWindow(key: string): boolean {
    const expiry = this.listeningWindows.get(key);
    if (expiry === undefined) return false;
    if (Date.now() > expiry) {
      this.listeningWindows.delete(key);
      return false;
    }
    return true;
  }

  private openListeningWindow(key: string): void {
    const windowMs = this.resolveListeningWindowMs();
    this.listeningWindows.set(key, Date.now() + windowMs);
    log.debug('Discord listening window opened/extended', { key, windowMs });
  }

  private resolveListeningWindowMs(): number {
    const configured = this.runtimeConfig.discordTriggerListenWindowMs;
    if (typeof configured !== 'number' || Number.isNaN(configured)) {
      return DISCORD_LISTEN_WINDOW_DEFAULT_MS;
    }
    return Math.min(
      DISCORD_LISTEN_WINDOW_MAX_MS,
      Math.max(DISCORD_LISTEN_WINDOW_MIN_MS, Math.floor(configured)),
    );
  }

  private matchesTriggerWord(content: string): boolean {
    const lower = content.toLowerCase();
    if (!lower) return false;

    const characterName = this.runtimeConfig.characterName?.trim();
    if (characterName && lower.includes(characterName.toLowerCase())) {
      return true;
    }

    const configuredWords = this.runtimeConfig.discordTriggerWords ?? [];
    for (const configured of configuredWords) {
      const candidate = configured.trim().toLowerCase();
      if (candidate && lower.includes(candidate)) {
        return true;
      }
    }

    return false;
  }

  private matchesTriggerReaction(emojiName: string, emojiId: string | null): boolean {
    const normalizedEmoji = emojiName.trim();
    if (!normalizedEmoji) return false;

    const candidates = new Set<string>([normalizedEmoji]);
    if (emojiId) {
      candidates.add(`<:${normalizedEmoji}:${emojiId}>`);
      candidates.add(`<a:${normalizedEmoji}:${emojiId}>`);
    }

    for (const reaction of this.getTriggerReactions()) {
      if (candidates.has(reaction)) return true;
    }
    return false;
  }

  private getTriggerReactions(): string[] {
    const configured = (this.runtimeConfig.discordTriggerReactions ?? [])
      .map((reaction) => reaction.trim())
      .filter((reaction) => reaction.length > 0);

    return configured.length > 0
      ? configured
      : [DISCORD_TRIGGER_REACTION_DEFAULT];
  }

  private startTyping(msg: Message): ReturnType<typeof setInterval> {
    const channel = msg.channel;
    const channelId = msg.channelId;
    // A fresh inbound turn re-arms typing from a clean slate: any strike
    // accounting left over from a previously disabled interval on this channel
    // is dropped so the indicator gets a new chance.
    this.typingStrikes.delete(channelId);

    let typingInterval: ReturnType<typeof setInterval>;
    const sendTyping = (phase: 'initial' | 'interval'): void => {
      if (!('sendTyping' in channel)) return;
      (channel as TextChannel).sendTyping().then(
        () => this.resetTypingStrikes(channelId),
        (error: unknown) => this.recordTypingFailure(channelId, phase, error, typingInterval),
      );
    };

    sendTyping('initial');
    typingInterval = setInterval(() => sendTyping('interval'), TYPING_INTERVAL_MS);
    return typingInterval;
  }

  private resetTypingStrikes(channelId: string): void {
    this.typingStrikes.delete(channelId);
  }

  private recordTypingFailure(
    channelId: string,
    phase: 'initial' | 'interval',
    error: unknown,
    typingInterval: ReturnType<typeof setInterval>,
  ): void {
    const strikes = (this.typingStrikes.get(channelId) ?? 0) + 1;
    this.typingStrikes.set(channelId, strikes);

    if (strikes < TYPING_FAILURE_STRIKE_LIMIT) {
      // Below the strike limit: surface the failure via the existing
      // rate-limited debug path without disabling the indicator.
      this.logTypingFailure(channelId, phase, error);
      return;
    }

    if (strikes === TYPING_FAILURE_STRIKE_LIMIT) {
      // Strike limit reached: stop this channel's typing interval and warn
      // exactly once. The next inbound message re-arms typing via startTyping.
      clearInterval(typingInterval);
      log.warn('Disabling Discord typing indicator after consecutive send failures', {
        channelId,
        phase,
        strikes,
        strikeLimit: TYPING_FAILURE_STRIKE_LIMIT,
        error: toErrorMessage(error),
      });
    }
    // strikes > limit: interval already cleared; a late in-flight rejection must
    // not re-warn, so stay quiet.
  }

  private logTypingFailure(
    channelId: string,
    phase: 'initial' | 'interval' | 'status',
    error: unknown,
  ): void {
    const errorMessage = toErrorMessage(error);
    rateLimitedDebugLog(
      `discord.sendTyping.${phase}:${channelId}:${errorMessage}`,
      () => log.debug('Discord typing indicator failed', {
        channelId,
        phase,
        error: errorMessage,
      }),
    );
  }

  private emitQueueTelemetry(
    channelId: string,
    phase: TurnContentionPhase,
    policy: TurnContentionPolicy,
    details: { queueDepth: number; waitMs: number; superseded?: boolean },
  ): void {
    const telemetry = {
      channelId,
      phase,
      policy,
      source: 'discord',
      queueDepth: details.queueDepth,
      waitMs: details.waitMs,
      processingChannels: this.processing.size,
      ...(details.superseded !== undefined ? { superseded: details.superseded } : {}),
    };
    log.debug('Queue lock telemetry', telemetry);
    emitTurnContentionTelemetry(this.eventBus, telemetry);
  }

  private registerStatusListeners(): void {
    if (this.statusUnsubscribers.length > 0) return;

    this.statusUnsubscribers.push(this.eventBus.on('agent.compaction.start', async ({
      channelId,
      tokensBefore,
      tokenBudget,
    }) => {
      if (!this.processing.has(channelId)) return;
      log.debug('Compaction started', { channelId, tokensBefore, tokenBudget });
      await this.sendTypingToChannel(channelId);
      await this.setStatus(
        channelId,
        'compaction',
        'Organizing context to stay within token budget...',
      );
    }));

    this.statusUnsubscribers.push(this.eventBus.on('agent.compaction.end', async ({
      channelId,
      tokensBefore,
      tokensAfter,
    }) => {
      if (!this.processing.has(channelId)) return;
      log.debug('Compaction finished', { channelId, tokensBefore, tokensAfter });
      await this.clearStatus(channelId, 'compaction');
    }));

    this.statusUnsubscribers.push(this.eventBus.on('agent.retry.start', async ({
      channelId,
      attempt,
      maxAttempts,
      delayMs,
      error,
    }) => {
      if (!this.processing.has(channelId)) return;
      const delaySec = (delayMs / 1000).toFixed(1);
      log.warn('LLM retry scheduled', { channelId, attempt, maxAttempts, delayMs, error });
      await this.sendTypingToChannel(channelId);
      await this.setStatus(
        channelId,
        'retry',
        `Connection hiccup, retrying (${attempt}/${maxAttempts}) in ${delaySec}s...`,
      );
    }));

    this.statusUnsubscribers.push(this.eventBus.on('agent.retry.end', async ({
      channelId,
      success,
      attempt,
    }) => {
      if (!this.processing.has(channelId)) return;
      log.debug('LLM retry finished', { channelId, success, attempt });
      if (success) {
        await this.clearStatus(channelId, 'retry');
      } else {
        await this.setStatus(
          channelId,
          'retry',
          '[System retry exhausted] The companion cannot reach remote inference after repeated attempts. Please try again.',
        );
      }
    }));

    this.statusUnsubscribers.push(this.eventBus.on('agent.tool.start', async ({
      channelId,
      toolCallId,
      toolName,
    }) => {
      this.longRunningToolStatus.start(toolCallId, channelId, toolName);
    }));

    this.statusUnsubscribers.push(this.eventBus.on('agent.tool.end', async ({
      channelId,
      toolCallId,
      toolName,
    }) => {
      await this.longRunningToolStatus.stop(toolCallId, channelId, toolName);
    }));
  }

  private async sendTypingToChannel(channelId: string): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel?.isTextBased()) return;
      if ('sendTyping' in channel) {
        await (channel as TextChannel).sendTyping();
      }
    } catch (error) {
      // One-shot status nudge (compaction/retry). There is no interval to
      // disable here, but surface the failure via the rate-limited path rather
      // than swallowing it silently.
      this.logTypingFailure(channelId, 'status', error);
    }
  }

  private statusKey(channelId: string, kind: StatusKind): string {
    return `${channelId}:${kind}`;
  }

  private async setStatus(channelId: string, kind: StatusKind, content: string): Promise<void> {
    const key = this.statusKey(channelId, kind);
    const existing = this.statusMessages.get(key);
    if (existing) {
      try {
        await existing.edit(content);
        return;
      } catch {
        this.statusMessages.delete(key);
      }
    }

    const channel = await this.client.channels.fetch(channelId);
    if (!channel?.isTextBased()) return;
    try {
      const sent = await (channel as TextChannel).send(content);
      this.statusMessages.set(key, sent as Message);
    } catch {
      // Ignore status send failures to avoid breaking primary response path
    }
  }

  private async clearStatus(channelId: string, kind: StatusKind): Promise<void> {
    const key = this.statusKey(channelId, kind);
    const existing = this.statusMessages.get(key);
    if (!existing) return;
    this.statusMessages.delete(key);
    try {
      await existing.delete();
    } catch {
      // Ignore cleanup failures (already deleted / permission changes)
    }
  }

  private async clearAllStatusMessages(): Promise<void> {
    const pending: Promise<unknown>[] = [];
    for (const message of this.statusMessages.values()) {
      pending.push(message.delete().catch(() => undefined));
    }
    this.statusMessages.clear();
    await Promise.allSettled(pending);
  }

  private async backfillOnStartup(): Promise<void> {
    if (!this.sessionStore) return;
    const runtimeBotId = this.resolveRuntimeBotId();

    const sessionChannelIds = this.sessionStore.listChannels()
      .filter(channel => channel.messageCount > 0)
      .map(channel => channel.channelId)
      .filter(channelId => this.toDiscordChannelId(channelId) !== null);

    for (const sessionChannelId of sessionChannelIds) {
      const discordChannelId = this.toDiscordChannelId(sessionChannelId);
      if (!discordChannelId) continue;

      try {
        const channel = await this.client.channels.fetch(discordChannelId);
        if (!channel?.isTextBased()) continue;

        const cursor = this.findBackfillCursor(sessionChannelId);
        const options: { limit: number; after?: string } = { limit: STARTUP_BACKFILL_LIMIT };
        if (cursor) options.after = cursor;

        const messages = await (channel as TextChannel).messages.fetch(options);
        if (messages.size === 0) continue;

        const dedupIds = this.sessionStore.getRecentDiscordMessageIds(sessionChannelId, BACKFILL_DEDUP_WINDOW);
        const sorted = [...messages.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);

        for (const msg of sorted) {
          if (runtimeBotId && msg.author.id === runtimeBotId) continue;
          if (msg.author.bot && !this.isPermittedBotAuthor(msg.author.id, runtimeBotId)) continue;
          if (this.isAuthenticatedSiblingReadyNotification(msg, runtimeBotId)) continue;
          if (dedupIds.has(msg.id)) continue;

          this.sessionStore.append({
            channelId: sessionChannelId,
            role: 'user',
            content: msg.content.trim() || '(empty message)',
            authorId: msg.author.id,
            authorName: msg.author.displayName,
            timestamp: msg.createdTimestamp,
            discordMessageId: msg.id,
          });
          dedupIds.add(msg.id);
        }
      } catch (err) {
        log.warn('Discord startup backfill failed for channel', {
          channelId: sessionChannelId,
          error: String(err),
        });
      }
    }
  }

  private findBackfillCursor(sessionChannelId: string): string | undefined {
    const last = this.sessionStore?.getLastEntry(sessionChannelId);
    if (last?.discordMessageId) return last.discordMessageId;

    const recent = this.sessionStore?.getRecent(sessionChannelId, BACKFILL_DEDUP_WINDOW) ?? [];
    for (let i = recent.length - 1; i >= 0; i--) {
      const entry = recent[i];
      if (entry?.discordMessageId) return entry.discordMessageId;
    }
    return undefined;
  }

  private toDiscordChannelId(sessionChannelId: string): string | null {
    if (sessionChannelId.startsWith('discord:')) {
      const value = sessionChannelId.slice('discord:'.length);
      return DISCORD_CHANNEL_ID_PATTERN.test(value) ? value : null;
    }
    return DISCORD_CHANNEL_ID_PATTERN.test(sessionChannelId) ? sessionChannelId : null;
  }

}

function splitMessage(content: string): string[] {
  if (content.length <= MAX_DISCORD_LENGTH) return [content];

  const chunks: string[] = [];
  let remaining = content;

  while (remaining.length > MAX_DISCORD_LENGTH) {
    // Try to split at sentence boundary
    let splitIdx = remaining.lastIndexOf('. ', MAX_DISCORD_LENGTH - 1);
    if (splitIdx === -1 || splitIdx < MAX_DISCORD_LENGTH / 2) {
      // Try newline
      splitIdx = remaining.lastIndexOf('\n', MAX_DISCORD_LENGTH - 1);
    }
    if (splitIdx === -1 || splitIdx < MAX_DISCORD_LENGTH / 2) {
      // Try space
      splitIdx = remaining.lastIndexOf(' ', MAX_DISCORD_LENGTH - 1);
    }
    if (splitIdx === -1) {
      splitIdx = MAX_DISCORD_LENGTH - 1;
    }

    chunks.push(remaining.slice(0, splitIdx + 1));
    remaining = remaining.slice(splitIdx + 1);
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}
