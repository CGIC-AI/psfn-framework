import type { EligibilityGate } from '../../system/capabilities/eligibility.js';
import type {
  DiscordAdapter,
  DiscordPrimaryUserBinding,
  DiscordTrustedUserBinding,
} from '../../channels/discord/adapter.js';
import type { TelegramAdapter } from '../../channels/telegram/adapter.js';
import { ChannelAdapterRegistry } from '../../channels/backplane/registry-port.js';
import { createBuiltinChannelPluginRegistry } from '../../channels/plugins/builtin.js';
import { ChannelPluginHost } from '../../channels/plugins/host.js';
import type { ChannelPluginRegistry } from '../../channels/plugins/types.js';
import { createStaticCredentialVault } from '../custody/credential-vault.js';
import { isRetryableChannelSurfaceStartError } from './channel-start-retry.js';
import {
  ChannelSurfaceSupervisor,
  type ChannelSurfaceIdentity,
} from '../../channels/backplane/channel-isolation.js';
import { createChannelSurfaceHealthReporter } from './channel-surface-health.js';
import type { EventBus } from '../../shared/event-bus.js';
import type { GatewayBootstrapInput } from './bootstrap-input.js';
import type { GatewayServer } from './server.js';
import type { IntakeScreeningService } from '../../core/cogsec/intake/screening.js';
import type { CogSecMode } from '../../shared/contracts/cogsec-mode.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { resolveDocumentIngestLimits } from '../../faculties/file-ingest/index.js';
import type {
  AgentResponse,
  NotificationAckMetadata,
  SubstrateMessage,
} from '../../shared/contracts/runtime.js';
import type { ContactBlockGate } from './contact-block-gate.js';
import { assertDiscordAccountTokensConfigured } from '../../channels/backplane/config.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import type { FleetAuthAccountRosterEntry } from '../../system/config/fleet-auth-config.js';
import {
  createDiscordChannelAdapterFactoryEntry,
  createTelegramChannelAdapterFactoryEntry,
  getOptionalChannelAdapter,
  requireChannelAdapter,
} from '../../channels/backplane/channel-runtime.js';
import {
  buildChannelAdapterFactoryManifest,
  loadChannelAdaptersFromManifest,
  type RuntimeChannelLifecycleLogger,
} from '../../channels/backplane/channel-lifecycle.js';
import type { DiscordOperatorAlertConfig } from '../../channels/backplane/config.js';
import type { ChannelOutboundDock } from '../../channels/backplane/types.js';

/** One per-companion discord bot account surface (multi-companion W1-P2). */
export interface GatewayDiscordAccountSurface {
  accountId: string;
  companionId: CompanionId;
  adapter: DiscordAdapter;
}

export interface GatewayChannelSurfaces {
  /**
   * Single-account adapter, or the primary (first configured) account in
   * multi-account mode — used for gateway-level surfaces (operator
   * notifications, voice modules) that predate per-companion accounts.
   */
  discord: DiscordAdapter;
  /** Present only in multi-account mode; includes the primary account. */
  discordAccounts?: GatewayDiscordAccountSurface[];
  telegram?: TelegramAdapter;
  plugins: ChannelPluginHost;
  /**
   * Per-surface isolation (bead psfn-framework-6cs5j): every surface above is
   * initialized, started, and stopped through it, so one failing channel is
   * degraded or disabled alone while the gateway and other channels run.
   */
  isolation: ChannelSurfaceSupervisor;
  /** Isolation identity of each Discord adapter, in `listDiscordAdapters` order. */
  discordSurfaces: readonly ChannelSurfaceIdentity[];
  telegramSurface?: ChannelSurfaceIdentity;
}

interface DiscordPrimaryUserAuthority {
  fleetAuth?: {
    provider: { kind: 'discord' | 'none' };
    accountRoster?: readonly FleetAuthAccountRosterEntry[];
  };
}

function resolvePluginCompanionDisplayName(
  fleet: SubstrateConfig['companionFleet'],
  companionId: string | undefined,
): { companionDisplayName?: string } {
  if (!companionId) return {};
  const displayName = fleet?.companions
    .find(companion => companion.companionId === companionId)?.displayName?.trim();
  return displayName ? { companionDisplayName: displayName } : {};
}

/**
 * Resolve only system-owner roster entries that prove a Discord subject owns
 * the exact companion behind this bot account. Mutable social labels are not
 * accepted as gateway authentication evidence.
 */
export function resolveDiscordPrimaryUsers(
  config: DiscordPrimaryUserAuthority,
  companionId: CompanionId | undefined,
): DiscordPrimaryUserBinding[] {
  if (!companionId || config.fleetAuth?.provider.kind !== 'discord') return [];
  return (config.fleetAuth.accountRoster ?? [])
    .filter(entry => entry.companionId === companionId && entry.role === 'owner')
    .map(entry => ({
      userId: entry.providerSubjectId,
      ...(entry.contactId ? { canonicalContactId: entry.contactId } : {}),
    }));
}

/**
 * Resolve non-owner rostered companion users (`admin`/`member`) so trusted
 * friends and members are classified as `trusted_contact` instead of untrusted
 * `public_contact` in group rooms. Never promotes non-owners to `primary_user`.
 */
export function resolveDiscordTrustedUsers(
  config: DiscordPrimaryUserAuthority,
  companionId: CompanionId | undefined,
): DiscordTrustedUserBinding[] {
  if (!companionId || config.fleetAuth?.provider.kind !== 'discord') return [];
  return (config.fleetAuth.accountRoster ?? [])
    .filter(entry => (
      entry.companionId === companionId
      && (entry.role === 'admin' || entry.role === 'member')
    ))
    .map(entry => ({
      userId: entry.providerSubjectId,
      ...(entry.contactId ? { canonicalContactId: entry.contactId } : {}),
    }));
}

export interface ChannelSurfaceCompanionRoutingInput {
  fleetRoutingEnabled: boolean;
  companionFleet: SubstrateConfig['companionFleet'];
  explicitCompanionId: CompanionId | undefined;
  surface: string;
}

/**
 * A one-entry fleet has exactly one valid route, so channel defaults may bind
 * to that manifest identity. Larger fleets must keep naming every surface
 * explicitly; choosing a companion implicitly would cross a tenancy boundary.
 */
export function resolveChannelSurfaceCompanionId(
  input: ChannelSurfaceCompanionRoutingInput,
): CompanionId | undefined {
  if (input.explicitCompanionId || !input.fleetRoutingEnabled) {
    return input.explicitCompanionId;
  }
  if (input.companionFleet?.companions.length === 1) {
    return input.companionFleet.companions[0]!.companionId;
  }
  throw new Error(
    `Multi-companion ${input.surface} surface is missing companionId routing`,
  );
}

/** All discord adapter instances owned by the gateway, in configured order. */
function listDiscordAdapters(surfaces: GatewayChannelSurfaces): DiscordAdapter[] {
  return surfaces.discordAccounts?.map(account => account.adapter) ?? [surfaces.discord];
}

interface GatewayDiscordOperatorAlertSurface {
  dock: ChannelOutboundDock;
  channelId: string;
}

/** Resolve only the explicitly designated Discord alert identity and channel. */
export function resolveGatewayDiscordOperatorAlertSurface(
  surfaces: Pick<GatewayChannelSurfaces, 'discord' | 'discordAccounts'>,
  config: DiscordOperatorAlertConfig | undefined,
): GatewayDiscordOperatorAlertSurface | undefined {
  if (!config) return undefined;
  const dock = config.accountId
    ? surfaces.discordAccounts?.find(account => account.accountId === config.accountId)?.adapter
    : surfaces.discord;
  if (!dock) {
    throw new Error(
      `Discord operator alert account "${config.accountId}" has no runtime adapter`,
    );
  }
  return { dock, channelId: config.channelId };
}

function resolvePersonalFilesDir(
  bootstrap: GatewayBootstrapInput,
  companionId: CompanionId | undefined,
  surface: string,
): string {
  if (!bootstrap.server.multiCompanion.enabled) {
    return bootstrap.workspaceRoot;
  }
  if (!companionId) {
    throw new Error(`Multi-companion ${surface} surface is missing companionId routing`);
  }
  const personalFilesDir =
    bootstrap.server.multiCompanion.personalWorkspaceByCompanionId[companionId];
  if (typeof personalFilesDir !== 'string' || !personalFilesDir.trim()) {
    throw new Error(
      `Multi-companion ${surface} surface has no resolved Personal Workspace for ${companionId}`,
    );
  }
  return personalFilesDir;
}

export interface LoadGatewayChannelSurfacesInput {
  config: SubstrateConfig;
  bootstrap: GatewayBootstrapInput;
  eventBus: EventBus;
  eligibilityGate: EligibilityGate;
  /**
   * Cognition intake firewall (htm9.2): screens parsed Discord document
   * attachment text at ingest. Null when intake-policy mode is 'off'.
   */
  intakeScreening: IntakeScreeningService | null;
  /** Canonical global CogSec mode (shadow/boundary/strict). */
  intakeScreeningMode: CogSecMode;
  /**
   * Fleet-only exact owner resolver. Every routed channel adapter receives
   * its owning companion's screening/quarantine composition; missing or
   * unknown identities must throw rather than falling back to another store.
   */
  intakeScreeningForCompanion?: (
    companionId: CompanionId,
  ) => IntakeScreeningService | null;
  /**
   * On a gateway for several companions: the config with what this one has
   * chosen for herself, such as her voice and the words that wake her. Throws
   * while her choices are not known; her surface then stays off.
   */
  configForCompanion?: (companionId: CompanionId) => SubstrateConfig;
  log: GatewayChannelStartupLogger;
  enableDiscordEvidenceLifecycle?: boolean;
  /** Test seam; production uses the builtin channel plugin registry. */
  pluginRegistry?: ChannelPluginRegistry;
}

export interface GatewayChannelStartupLogger extends RuntimeChannelLifecycleLogger {
  info(message: string, meta?: Record<string, unknown>): void;
}

interface DiscordAccountConfig {
  config: SubstrateConfig;
  /** Why the choices of its companion are not known. */
  error?: unknown;
}

function resolveDiscordConfig(
  input: LoadGatewayChannelSurfacesInput,
  companionId: CompanionId | undefined,
): DiscordAccountConfig {
  if (!input.configForCompanion || !companionId) return { config: input.config };
  try {
    return { config: input.configForCompanion(companionId) };
  } catch (error) {
    // The adapter is needed all the same, but it is never started with these.
    return { config: input.config, error };
  }
}

export interface GatewayChannelIntakeScreeningRouting {
  multiCompanion: boolean;
  mode: CogSecMode;
  singleton: IntakeScreeningService | null;
  forCompanion?: (companionId: CompanionId) => IntakeScreeningService | null;
}

export function resolveChannelIntakeScreening(
  input: GatewayChannelIntakeScreeningRouting,
  companionId: CompanionId | undefined,
  surface: string,
): IntakeScreeningService | null {
  if (!input.multiCompanion) {
    if (
      !input.singleton
      || input.singleton.globalMode !== input.mode
    ) {
      throw new Error(
        `Single-companion ${surface} intake mode=${input.mode} has no matching service`,
      );
    }
    return input.singleton;
  }
  if (!companionId) {
    throw new Error(`Multi-companion ${surface} surface is missing companionId routing`);
  }
  if (!input.forCompanion) {
    throw new Error(
      `Multi-companion ${surface} surface has no companion-owned intake screening resolver`,
    );
  }
  const screening = input.forCompanion(companionId);
  if (!screening || screening.globalMode !== input.mode) {
    throw new Error(
      `Multi-companion ${surface} intake mode=${input.mode} has no matching service for ${companionId}`,
    );
  }
  return screening;
}

export async function initGatewayChannelSurfaces(
  surfaces: GatewayChannelSurfaces,
): Promise<void> {
  const { telegram, telegramSurface } = surfaces;
  if (telegram && telegramSurface) {
    await surfaces.isolation.init(telegramSurface, () => telegram.init());
  }
  await surfaces.plugins.initialize();
  for (const [index, discord] of listDiscordAdapters(surfaces).entries()) {
    await surfaces.isolation.init(surfaces.discordSurfaces[index]!, () => discord.init());
  }
}

export async function loadGatewayChannelSurfaces(
  input: LoadGatewayChannelSurfacesInput,
): Promise<GatewayChannelSurfaces> {
  const intakeScreeningRouting: GatewayChannelIntakeScreeningRouting = {
    multiCompanion: input.bootstrap.server.multiCompanion.enabled,
    mode: input.intakeScreeningMode,
    singleton: input.intakeScreening,
    ...(input.intakeScreeningForCompanion
      ? { forCompanion: input.intakeScreeningForCompanion }
      : {}),
  };
  const discordChannelConfig = input.bootstrap.channelsConfig.discord;
  const accountConfigs = discordChannelConfig.accounts ?? [];
  const multiAccount = accountConfigs.length > 0;
  if (multiAccount) {
    // Fail closed before constructing any adapter: a configured account whose
    // token env var is unset must stop gateway startup, never degrade.
    assertDiscordAccountTokensConfigured(discordChannelConfig);
  }
  const singleDiscordCompanionId = multiAccount
    ? undefined
    : resolveChannelSurfaceCompanionId({
      fleetRoutingEnabled: input.bootstrap.server.multiCompanion.enabled,
      companionFleet: input.config.companionFleet,
      explicitCompanionId: discordChannelConfig.companionId,
      surface: 'discord',
    });
  const telegramCompanionId = resolveChannelSurfaceCompanionId({
    fleetRoutingEnabled: input.bootstrap.server.multiCompanion.enabled,
    companionFleet: input.config.companionFleet,
    explicitCompanionId: input.bootstrap.channelsConfig.telegram.companionId,
    surface: 'telegram',
  });

  const discordConfigs = (multiAccount
    ? accountConfigs.map(account => account.companionId)
    : [singleDiscordCompanionId]
  ).map(companionId => resolveDiscordConfig(input, companionId));

  const gatewayChannelRegistry = new ChannelAdapterRegistry();
  const accountRegistryIds = accountConfigs.map(account => `discord:${account.accountId}`);
  const discordEntries = multiAccount
    ? accountConfigs.map((account, index) => {
      const selfRegistryId = accountRegistryIds[index]!;
      return createDiscordChannelAdapterFactoryEntry({
        config: discordConfigs[index]!.config,
        eventBus: input.eventBus,
        eligibilityGate: input.eligibilityGate,
        personalFilesDir: resolvePersonalFilesDir(
          input.bootstrap,
          account.companionId,
          `discord account ${account.accountId}`,
        ),
        intakeScreening: resolveChannelIntakeScreening(
          intakeScreeningRouting,
          account.companionId,
          `discord account ${account.accountId}`,
        ),
        allowedBotUserIds: account.allowedBotUserIds,
        primaryUsers: resolveDiscordPrimaryUsers(input.config, account.companionId),
        trustedUsers: resolveDiscordTrustedUsers(input.config, account.companionId),
        ...(account.customEmojiMeanings
          ? { customEmojiMeanings: account.customEmojiMeanings }
          : {}),
        account: {
          accountId: account.accountId,
          companionId: account.companionId,
          token: account.token,
          // Live sibling lookup through the registry: every other companion
          // account's logged-in bot user id counts as a sibling companion bot.
          siblingBotIdentities: () => accountConfigs.flatMap((siblingAccount) => {
            const registryId = `discord:${siblingAccount.accountId}`;
            if (registryId === selfRegistryId) return [];
            const botUserId = gatewayChannelRegistry
              .optional<DiscordAdapter>(registryId)?.getBotUserId();
            if (!botUserId) return [];
            return [{
              botUserId,
              companionId: siblingAccount.companionId,
            }];
          }),
        },
        enableDiscordEvidenceLifecycle: input.enableDiscordEvidenceLifecycle,
      });
    })
    : [
      createDiscordChannelAdapterFactoryEntry({
        config: discordConfigs[0]!.config,
        discordConfig: discordChannelConfig,
        eventBus: input.eventBus,
        eligibilityGate: input.eligibilityGate,
        personalFilesDir: resolvePersonalFilesDir(
          input.bootstrap,
          singleDiscordCompanionId,
          'discord',
        ),
        intakeScreening: resolveChannelIntakeScreening(
          intakeScreeningRouting,
          singleDiscordCompanionId,
          'discord',
        ),
        primaryUsers: resolveDiscordPrimaryUsers(
          input.config,
          singleDiscordCompanionId,
        ),
        trustedUsers: resolveDiscordTrustedUsers(
          input.config,
          singleDiscordCompanionId,
        ),
        enableDiscordEvidenceLifecycle: input.enableDiscordEvidenceLifecycle,
      }),
    ];
  const gatewayChannelManifest = buildChannelAdapterFactoryManifest([
    ...discordEntries,
    createTelegramChannelAdapterFactoryEntry({
      config: input.bootstrap.channelsConfig.telegram,
      eventBus: input.eventBus,
      personalFilesDir: resolvePersonalFilesDir(
        input.bootstrap,
        telegramCompanionId,
        'telegram',
      ),
      intakeScreening: resolveChannelIntakeScreening(
        intakeScreeningRouting,
        telegramCompanionId,
        'telegram',
      ),
      // Owner-file backed ingest caps (zet.7); Discord resolves the same
      // limits internally from its SubstrateConfig.
      documentIngestLimits: resolveDocumentIngestLimits(input.config),
    }),
  ]);

  await loadChannelAdaptersFromManifest(
    gatewayChannelRegistry,
    gatewayChannelManifest,
    () => undefined,
    input.log,
    input.eligibilityGate,
  );

  const enabledPlugins = Object.values(input.bootstrap.channelsConfig.plugins)
    .some(section => section.enabled);
  const vault = input.config.credentialVault;
  if (enabledPlugins && !vault) {
    throw new Error('Channel plugins require a credential vault');
  }
  const isolation = new ChannelSurfaceSupervisor({
    log: input.log,
    // One env-owned start-retry policy for every channel surface, with its
    // network/5xx retryability classifier (psfn-framework-hvyrl).
    retry: input.bootstrap.channelSurfaceStartRetry,
    isRetryable: isRetryableChannelSurfaceStartError,
    report: createChannelSurfaceHealthReporter(input.eventBus),
  });
  const plugins = await ChannelPluginHost.load({
    supervisor: isolation,
    registry: input.pluginRegistry ?? createBuiltinChannelPluginRegistry(),
    sections: input.bootstrap.channelsConfig.plugins,
    vault: vault ?? createStaticCredentialVault({}),
    contextFor: (pluginId, section) => ({
      log: input.log,
      shutdownTimeoutMs: Math.ceil(input.bootstrap.shutdownForceExitTimeoutMs / 2),
      ...resolvePluginCompanionDisplayName(input.config.companionFleet, section.companionId),
      intakeScreening: section.enabled
        ? resolveChannelIntakeScreening(
          intakeScreeningRouting,
          section.companionId,
          pluginId,
        )
        : null,
    }),
  });

  const telegram = getOptionalChannelAdapter<TelegramAdapter>(gatewayChannelRegistry, 'telegram')
    ?? undefined;
  const telegramSurface: ChannelSurfaceIdentity | undefined = telegram
    ? { surfaceId: 'telegram', ...(telegramCompanionId ? { companionId: telegramCompanionId } : {}) }
    : undefined;

  if (multiAccount) {
    const discordAccounts: GatewayDiscordAccountSurface[] = accountConfigs.map((account, index) => ({
      accountId: account.accountId,
      companionId: account.companionId,
      adapter: requireChannelAdapter<DiscordAdapter>(gatewayChannelRegistry, accountRegistryIds[index]!),
    }));
    const discordSurfaces = discordAccounts.map((account, index) => ({
      surfaceId: accountRegistryIds[index]!,
      companionId: account.companionId,
    }));
    observeDiscordClientErrors(isolation, discordAccounts.map(account => account.adapter), discordSurfaces);
    disableDiscordWithoutSettings(isolation, discordConfigs, discordSurfaces);
    return {
      discord: discordAccounts[0]!.adapter,
      discordAccounts,
      telegram,
      plugins,
      isolation,
      discordSurfaces,
      ...(telegramSurface ? { telegramSurface } : {}),
    };
  }

  const discord = requireChannelAdapter<DiscordAdapter>(gatewayChannelRegistry, 'discord');
  const discordSurfaces: ChannelSurfaceIdentity[] = [{
    surfaceId: 'discord',
    ...(singleDiscordCompanionId ? { companionId: singleDiscordCompanionId } : {}),
  }];
  observeDiscordClientErrors(isolation, [discord], discordSurfaces);
  disableDiscordWithoutSettings(isolation, discordConfigs, discordSurfaces);
  return {
    discord,
    telegram,
    plugins,
    isolation,
    discordSurfaces,
    ...(telegramSurface ? { telegramSurface } : {}),
  };
}

function observeDiscordClientErrors(
  isolation: ChannelSurfaceSupervisor,
  adapters: readonly Pick<DiscordAdapter, 'onClientError'>[],
  surfaces: readonly ChannelSurfaceIdentity[],
): void {
  for (const [index, adapter] of adapters.entries()) {
    const surface = surfaces[index]!;
    adapter.onClientError(error => isolation.reportRuntimeFailure(surface, error));
  }
}

function disableDiscordWithoutSettings(
  isolation: ChannelSurfaceSupervisor,
  configs: readonly DiscordAccountConfig[],
  surfaces: readonly ChannelSurfaceIdentity[],
): void {
  for (const [index, { error }] of configs.entries()) {
    if (error) isolation.disable(surfaces[index]!, 'load', error);
  }
}

export interface WireGatewayChannelMessagesInput {
  discord: Pick<DiscordAdapter, 'onMessage'>;
  /**
   * Multi-account mode (W1-P2): wire each account's adapter with its own
   * accountId so inbound messages route to exactly that account's companion.
   * The primary `discord` adapter is part of this list and must not be wired
   * separately when accounts are present.
   */
  discordAccounts?: Array<{ accountId: string; adapter: Pick<DiscordAdapter, 'onMessage'> }>;
  telegram?: Pick<TelegramAdapter, 'onMessage'>;
  plugins?: ChannelPluginHost;
  gateway: Pick<
    GatewayServer,
    'notifyChannelMessage' | 'notifyRoomReplyFetched' | 'requestAgentVoiceStream' | 'notifyOperator'
  >;
  serializeMessage: (message: SubstrateMessage) => Record<string, unknown>;
  /**
   * Companion-initiated block gate (htm9.16). When present, inbound from a
   * blocked contact is dropped (DM) or downgraded to observe-only (group)
   * here at the gateway, before the message is forwarded to the agent process.
   */
  blockGate?: ContactBlockGate;
}

export function wireGatewayChannelMessages(input: WireGatewayChannelMessagesInput): void {
  const notificationAck = (
    channelId: string,
    outcome: NotificationAckMetadata['outcome'],
  ): AgentResponse => ({
    content: '',
    channelId,
    metadata: {
      model: '',
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 0,
      notificationAck: {
        schemaVersion: 1,
        disposition: 'notification_ack',
        outcome,
      },
    },
  });

  const wireDiscordInbound = (
    adapter: Pick<DiscordAdapter, 'onMessage'>,
    accountId?: string,
  ): void => {
    adapter.onMessage(async (message) => {
      // htm9.16 backstop: enforce companion blocks before anything crosses the
      // RPC boundary to the agent process.
      let outbound = message;
      if (input.blockGate) {
        const decision = input.blockGate.evaluate(message);
        if (decision.action === 'drop') {
          // Blocked DM: soft blocks emit an operator-visible cogsec event, hard
          // blocks stay silent. Either way the agent never sees the message.
          input.blockGate.recordSoftBlockEnforcement(message, decision);
          return notificationAck(message.channelId, 'blocked_by_policy');
        }
        if (decision.action === 'observe') {
          // Blocked group message: the companion ignores it (observe-only)
          // rather than dropping and disrupting the room for everyone else.
          input.blockGate.recordSoftBlockEnforcement(message, decision);
          outbound = {
            ...message,
            routing: { ...(message.routing ?? {}), responseMode: 'observe' as const },
          };
        }
      }
      // Single-companion mode broadcasts (historic behavior); multi-companion
      // mode delivers to exactly the companion owning the discord surface —
      // per bot account when accounts are configured — and fails closed on
      // any routing ambiguity.
      const payload = { message: input.serializeMessage(outbound) };
      const recipientCount = accountId
        ? input.gateway.notifyChannelMessage('discord', 'discord.message', payload, accountId)
        : input.gateway.notifyChannelMessage('discord', 'discord.message', payload);
      if (!(recipientCount > 0)) {
        throw new Error('Discord inbound notification reached zero eligible agents');
      }
      return notificationAck(message.channelId, 'forwarded_to_agent');
    });
  };

  if (input.discordAccounts && input.discordAccounts.length > 0) {
    for (const account of input.discordAccounts) {
      wireDiscordInbound(account.adapter, account.accountId);
    }
  } else {
    wireDiscordInbound(input.discord);
  }

  const routeRequestResponseChannel = (
    adapter: Pick<TelegramAdapter, 'onMessage'>,
    label: 'Telegram',
  ): void => {
    if (typeof adapter.onMessage !== 'function') {
      throw new Error(`${label} adapter is missing onMessage bootstrap hook`);
    }
    adapter.onMessage(async (message, options) => {
      // htm9.16 backstop: a blocked telegram DM is dropped before it reaches the
      // agent. jp36.5.6: the group observe-downgrade now applies here too, so a
      // blocked group message is ignored (observe-only) rather than dropped and
      // the request/response connectors share one policy with Discord.
      let outbound = message;
      if (input.blockGate) {
        const decision = input.blockGate.evaluate(message);
        if (decision.action === 'drop') {
          input.blockGate.recordSoftBlockEnforcement(message, decision);
          return notificationAck(message.channelId, 'blocked_by_policy');
        }
        if (decision.action === 'observe') {
          input.blockGate.recordSoftBlockEnforcement(message, decision);
          outbound = {
            ...message,
            routing: { ...(message.routing ?? {}), responseMode: 'observe' as const },
          };
        }
      }
      const result = options?.signal
        ? await input.gateway.requestAgentVoiceStream(outbound, { signal: options.signal })
        : await input.gateway.requestAgentVoiceStream(outbound);
      return {
        content: result.content,
        channelId: result.channelId,
        ...(result.attachments ? { attachments: result.attachments } : {}),
        metadata: {
          model: result.model,
          inputTokens: 0,
          outputTokens: 0,
          durationMs: result.durationMs,
        },
      };
    });
  };

  if (input.telegram) routeRequestResponseChannel(input.telegram, 'Telegram');
  input.plugins?.wireMessages({
    requestAgentVoiceStream: (message, options) => (
      options
        ? input.gateway.requestAgentVoiceStream(message, options)
        : input.gateway.requestAgentVoiceStream(message)
    ),
    notifyRoomReplyFetched: (message, accountRoute) => {
      input.gateway.notifyRoomReplyFetched(message, accountRoute);
    },
    notifyOperator: params => input.gateway.notifyOperator(params),
  });
}

export async function startGatewayChannelSurfaces(
  surfaces: GatewayChannelSurfaces,
  bootstrap: GatewayBootstrapInput,
  log: GatewayChannelStartupLogger,
): Promise<void> {
  const discordAdapters = listDiscordAdapters(surfaces);
  for (const [index, discord] of discordAdapters.entries()) {
    const accountId = surfaces.discordAccounts?.[index]?.accountId;
    await surfaces.isolation.start({
      ...surfaces.discordSurfaces[index]!,
      start: () => discord.start(),
      // A failed start is released before any retry logs in again.
      cleanup: () => discord.stop(),
      onStarted: attempts => log.info('Discord surface started', {
        attempts,
        ...(accountId ? { accountId } : {}),
        ...(surfaces.discordAccounts
          ? { companionId: surfaces.discordAccounts[index]!.companionId }
          : {}),
        botUserId: discord.getBotUserId(),
      }),
    });
  }

  const { telegram, telegramSurface } = surfaces;
  if (telegram && telegramSurface) {
    await surfaces.isolation.start({
      ...telegramSurface,
      start: () => telegram.start(),
      cleanup: () => telegram.stop(),
      onStarted: () => log.info('Telegram gateway bridge enabled', {
        mode: bootstrap.channelsConfig.telegram.mode,
        allowlistSize: bootstrap.channelsConfig.telegram.allowedUsers.length,
      }),
    });
  }

  await surfaces.plugins.start(entry => {
    log.info('Channel plugin started', { pluginId: entry.id });
  });
}

/** Stops every surface; one surface's stop failure never skips the others. */
export async function stopGatewayChannelSurfaces(
  surfaces: GatewayChannelSurfaces,
): Promise<void> {
  await surfaces.plugins.stop();
  const { telegram, telegramSurface } = surfaces;
  if (telegram && telegramSurface) {
    await surfaces.isolation.stop(telegramSurface, () => telegram.stop());
  }
  const discordAdapters = listDiscordAdapters(surfaces);
  for (let index = discordAdapters.length - 1; index >= 0; index -= 1) {
    await surfaces.isolation.stop(
      surfaces.discordSurfaces[index]!,
      () => discordAdapters[index]!.stop(),
    );
  }
}
