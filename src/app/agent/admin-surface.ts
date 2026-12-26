import type { SocialOutreachHealthSummary } from '../../shared/contracts/companion-system-monitor.js';
import type { SatelliteDeviceHealthReader } from '../../shared/telemetry/satellite-device-health.js';
import type { BlindReviewLaneRuntime } from './startup/blind-review-lane.js';
import type { ShardExecutionPort } from '../../faculties/shards/port.js';
import { createInProcessGardenAdminContract } from '../../operator/garden/local-admin-contract.js';
import { createGatewayAdminToolHealthProvider } from '../../operator/garden/tool-health-provider.js';
import { GardenAdminTransportServer } from '../../operator/garden/transport-server.js';
import type { GatewayClient } from '../../boundary/gateway/client.js';
import { GatewayModelDiscovery } from '../../primitives/llm/discovery.js';
import type { CharacterCardVersionStore } from '../../core/identity/card-versioning.js';
import type { CharacterCardV2 } from '../../core/identity/types.js';
import type { PostTurnActionRuntime } from '../../core/agent/post-turn-action-runtime.js';
import type { OutreachOutboxStore } from '../../core/intention/outreach-outbox.js';
import type { ScheduledPromptStorePort } from '../../core/scheduler/scheduled-prompt-store-port.js';
import type { PendingContactApprovalStore } from '../../core/contacts/pending-contact-approvals.js';
import type { SocialGraphProposalStore } from '../../faculties/memory/social-graph/proposals.js';
import type { HubIdentityEnrollmentStorePort } from '../../core/enrollment/enrollment-store-port.js';
import type { AgentCoreRuntime } from './core-runtime.js';
import type { EventBus } from '../../shared/event-bus.js';
import type { Scheduler } from '../../core/scheduler/scheduler.js';
import {
  sanitizeCoreSubstrateConfig,
  type SubstrateConfig,
} from '../../system/config/runtime-config-contracts.js';
import type { SatelliteRegistryConfig } from '../../shared/contracts/satellite-registry.js';
import type { ChannelGroupMemoryConfig } from '../../system/config/group-memory-config.js';
import type { ApprovalQueuePort } from '../../system/capabilities/approval-queue-port.js';
import type {
  CustodyChainDeliveryReadPort,
  CustodyChainDerivedArtifactReadPort,
  CustodyChainSnapshotReadPort,
} from '../../core/cogsec/disclosure/custody-chain-query.js';
import type {
  EpisodicStorePort,
} from '../../faculties/memory/episodic/store-port.js';
import { createGatewayConfirmationQueueAdminApi } from '../startup/support/confirmation-queue-admin-api.js';
import {
  resolveAdminTransportMode,
  resolveAdminTransportServerEndpoint,
} from '../../operator/garden/transport-paths.js';
import type { RunChargeLedger } from '../../shared/telemetry/charge-ledger.js';
import type { ReflectionMetacognitionJournalStore } from '../../persistence/journals/reflection-metacognition-journal.js';
import type { SchedulerRuntimeConfig } from '../../system/config/scheduler-config.js';
import type { EditableSettings } from '../../system/settings.js';
import type { IcpInitiationCandidateStorePort } from '../../core/icp/autonomy-store-ports.js';
import type { IcpAutonomyRuntimeEnablement } from '../../core/icp/runtime-enablement.js';
import type { IcpFeltImpulseFunnelStorePort } from '../../core/icp/felt-impulse-funnel.js';
import { PostgresIcpAdminProjectionStore } from '../../persistence/postgres/icp-admin-projection-store.js';
import { PostgresSpeakingArbiterAdminStore } from '../../persistence/postgres/speaking-arbiter-admin-store.js';
import type { BackgroundWorkStorePort } from '../../core/agent/background-work/store-port.js';
import type { PartnerAffectShadowStorePort } from '../../core/emotion/partner-affect/shadow-store-port.js';
import type { OperatorAlertSinkConfiguration } from '../../shared/contracts/operator-alerting.js';
import { awaitOptionalPostgresStoreReadiness } from '../../persistence/postgres/runtime-readiness.js';
import { classifyChannelEnvelope } from '../../system/trust/policy.js';
import { createIntakeReleaseConversationTurn } from './intake-release-conversation-turn.js';
import { createPostgresPool } from '../../persistence/postgres.js';
import { resolveConfigTenantPoolScope } from '../../persistence/postgres/tenant-pool-scope.js';
import { createPostgresBiographicalProfileStore } from '../../faculties/memory/biographical/postgres-store.js';
import { AdminBiographicalReviewService } from '../../operator/garden/services/biographical-review-service.js';
import type { AutomataRunRegistry } from '../../faculties/automata/run-registry.js';
import type {
  AdminAutomataBusReadPort,
  AdminAutomataLessonReadPort,
  AdminAutomataReindexPort,
} from '../../operator/garden/services/automata-service.js';
import type { AdminIcpTestInitiationPort } from '../../operator/garden/services/types.js';
import type {
  IncidentStreamRead,
} from '../../shared/observability/incident-alerts/investigator.js';
import type {
  HumanEscalationLedgerPort,
} from '../../shared/escalation/contracts.js';

export interface StartOptionalAdminTransportServerOptions {
  adminPort?: number;
  apiHost?: string;
  apiPort?: number;
  env?: NodeJS.ProcessEnv;
  config: SubstrateConfig;
  satelliteRegistryConfig: SatelliteRegistryConfig;
  /** Shared hub device-health tracker (s7wq3), also read by the world tool. */
  satelliteDeviceHealth?: SatelliteDeviceHealthReader | null;
  channelGroupMemory?: ChannelGroupMemoryConfig;
  gateway: GatewayClient;
  eventBus: EventBus;
  chargeLedger: RunChargeLedger;
  reflectionStore: ReflectionMetacognitionJournalStore;
  automataRunRegistry: AutomataRunRegistry;
  automataBusReadPort: AdminAutomataBusReadPort;
  automataLessonReadPort: AdminAutomataLessonReadPort;
  automataReindexPort?: AdminAutomataReindexPort;
  scheduler: Scheduler;
  schedulerConfig: SchedulerRuntimeConfig;
  startupRuntimeSettings: EditableSettings;
  scheduledPromptStore: Pick<ScheduledPromptStorePort, 'listPending'>;
  icpInitiationCandidateStore?: IcpInitiationCandidateStorePort | null;
  icpFeltImpulseFunnelStore?: IcpFeltImpulseFunnelStorePort | null;
  /** Shadow-only Partner Affect observation store (docs/partner-affect.md slice 1). */
  partnerAffectShadowStore?: PartnerAffectShadowStorePort | null;
  icpRuntimeEnablement: IcpAutonomyRuntimeEnablement;
  icpTestInitiation?: AdminIcpTestInitiationPort;
  postTurnActions: PostTurnActionRuntime;
  readProactiveHealth?: () => Promise<SocialOutreachHealthSummary>;
  additionalSchedulerTasks?: () => ReturnType<Scheduler['listTasks']>;
  outreachOutbox?: OutreachOutboxStore | null;
  episodicStore?: EpisodicStorePort | null;
  /**
   * Read side of the custody chain (ccgdz.7), opened by the persistence
   * runtime so it pins the same tenant schema and role the custody writers
   * pin. Never opened here: a second resolution of the tenant boundary is a
   * second chance to resolve it differently.
   */
  custodyChainReader?: (
    CustodyChainSnapshotReadPort
    & CustodyChainDeliveryReadPort
    & CustodyChainDerivedArtifactReadPort
  ) | null;
  /**
   * The Blind Reviewer window's reader methods, for the Garden reviewer state
   * section (33xah). Supplied by the composed lane so the projection reads the
   * same tenant-pinned window the lane writes.
   */
  blindReviewReader?: BlindReviewLaneRuntime['reader'] | null;
  /**
   * Bounded READ over this process's persisted health stream, for the Garden
   * incident timeline. Deliberately the read function rather than the store:
   * an operator surface must not be able to write to the plane it renders.
   */
  healthEventStreamRead?: IncidentStreamRead | null;
  /** Fleet-wide system-owned health stream, read-only; fleet mode only (e5r0s). */
  fleetSystemHealthEventStreamRead?: IncidentStreamRead | null;
  /** Durable ledger behind the human escalation attention surface (bznbn). */
  humanEscalationLedger?: HumanEscalationLedgerPort | null;
  /** Fleet-wide system-owned escalation ledger; fleet mode only (e5r0s). */
  fleetSystemHumanEscalationLedger?: HumanEscalationLedgerPort | null;
  subsystemOutputRefStore: Pick<BackgroundWorkStorePort, 'getSubsystemOutputProjection'>;
  /** Pending contact approvals queue (E3.4 contact-tracking policy gate). */
  pendingContactApprovals?: PendingContactApprovalStore | null;
  /** Social-graph edge proposals from the graph-builder worker (E4.2). */
  socialGraphProposals?: SocialGraphProposalStore | null;
  /** Hub-identity ↔ contact enrollment store (S10 D2a). Enables the Garden enrollment surface. */
  hubIdentityEnrollmentStore?: HubIdentityEnrollmentStorePort | null;
  card: CharacterCardV2;
  shardManager: ShardExecutionPort;
  cardVersionStore: CharacterCardVersionStore;
  cardProposalQueue: ApprovalQueuePort;
  coreRuntime: Pick<
    AgentCoreRuntime,
    'memoryStore'
    | 'sessionStore'
    | 'sessionManager'
    | 'contactStore'
    | 'promptState'
    | 'skillsRuntime'
    | 'observerEvalSidecar'
    | 'agentLoop'
    | 'memoryExtractor'
    | 'intentionRuntime'
    | 'toolConformanceRunner'
    | 'fatigueLedger'
    | 'humanAttentionLedger'
    | 'letterService'
    | 'doingMirrorService'
  >;
  operatorAlerting: OperatorAlertSinkConfiguration;
}

async function openIcpAdminProjectionStoreForGarden(
  config: SubstrateConfig,
): Promise<PostgresIcpAdminProjectionStore | null> {
  const fleetCompanionIds = config.companionFleet?.companions
    .map(companion => companion.companionId)
    ?? (config.companionId ? [config.companionId] : []);
  const localCompanionId = config.companionId;
  const postgresDatabaseUrl = config.postgresDatabaseUrl;
  if (config.multiCompanion !== true
    || !postgresDatabaseUrl
    || !localCompanionId
    || fleetCompanionIds.length === 0) {
    return null;
  }
  return (await awaitOptionalPostgresStoreReadiness(
    'icp_admin_projection',
    () => PostgresIcpAdminProjectionStore.connect(
      postgresDatabaseUrl,
      {
        localCompanionId,
        knownCompanionIds: fleetCompanionIds,
        config,
      },
    ),
  )) ?? null;
}

async function openBiographicalReviewServiceForGarden(
  config: SubstrateConfig,
): Promise<AdminBiographicalReviewService | null> {
  const databaseUrl = config.postgresDatabaseUrl?.trim();
  const queryLimit = config.biographicalDepthPolicy?.full.operationClaimLimit;
  if (!databaseUrl || queryLimit === undefined) return null;
  return (await awaitOptionalPostgresStoreReadiness(
    'biographical_profile_garden',
    async () => {
      const pool = createPostgresPool(databaseUrl, {
        applicationName: 'biographical-garden',
        allowExitOnIdle: true,
        ...resolveConfigTenantPoolScope(config),
      });
      try {
        const store = await createPostgresBiographicalProfileStore(pool);
        return new AdminBiographicalReviewService({
          store,
          queryLimit,
          close: () => pool.end(),
        });
      } catch (error) {
        await pool.end();
        throw error;
      }
    },
  )) ?? null;
}

export function isAdminTransportRequested(
  adminPort: number | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  return adminPort !== undefined
    || Boolean(env.ADMIN_TRANSPORT_MODE?.trim())
    || Boolean(env.ADMIN_TRANSPORT_SOCKET?.trim());
}

export async function startOptionalAdminTransportServer(
  options: StartOptionalAdminTransportServerOptions,
): Promise<GardenAdminTransportServer | undefined> {
  const env = options.env ?? process.env;
  if (!isAdminTransportRequested(options.adminPort, env)) {
    return undefined;
  }
  resolveAdminTransportMode(env);

  const modelDiscovery = new GatewayModelDiscovery(options.gateway);
  const adminConfig: SubstrateConfig = {
    ...options.config,
    satelliteRegistry: options.satelliteRegistryConfig,
  };
  const publicAdminConfig = sanitizeCoreSubstrateConfig(adminConfig) as SubstrateConfig;
  const icpAdminProjectionStore = await openIcpAdminProjectionStoreForGarden(options.config);
  const biographicalReviewService = await openBiographicalReviewServiceForGarden(options.config);
  const postgresDatabaseUrl = options.config.postgresDatabaseUrl;
  // Fleet Command room-state and arbitration telemetry (jp36.8.1): the arbiter
  // is gateway-owned and only exists in multi-companion mode, so this read-only
  // projection is connected under the same gate. Absent → the service reports an
  // explicit `available: false` empty state, never an error page.
  const speakingArbiterAdminStore = options.config.multiCompanion === true
    && postgresDatabaseUrl
    ? await PostgresSpeakingArbiterAdminStore.connect(postgresDatabaseUrl)
    : null;
  const intakeReleaseConversationTurn = createIntakeReleaseConversationTurn({
    agent: options.coreRuntime.agentLoop,
    delivery: {
      sendText: (channelId, content) => options.gateway.discordSend(channelId, content),
      sendMedia: (channelId, attachment) => options.gateway.discordSendMedia(channelId, attachment),
    },
    sessions: options.coreRuntime.sessionManager,
    classifyChannelPrivacy: channelId => classifyChannelEnvelope(channelId).privacy,
  });
  const services = createInProcessGardenAdminContract({
    env,
    apiBaseUrl: env.API_BASE_URL,
    apiHost: options.apiHost,
    apiPort: options.apiPort,
    memoryStore: options.coreRuntime.memoryStore,
    satelliteDeviceHealth: options.satelliteDeviceHealth ?? null,
    automataRunRegistry: options.automataRunRegistry,
    automataBusReadPort: options.automataBusReadPort,
    automataLessonReadPort: options.automataLessonReadPort,
    automataReindexPort: options.automataReindexPort,
    biographicalReviewService,
    subsystemOutputRefStore: options.subsystemOutputRefStore,
    episodicStore: options.episodicStore ?? null,
    custodyChainReader: options.custodyChainReader ?? null,
    blindReviewReader: options.blindReviewReader ?? null,
    healthEventStreamRead: options.healthEventStreamRead ?? null,
    fleetSystemHealthEventStreamRead: options.fleetSystemHealthEventStreamRead ?? null,
    humanEscalationLedger: options.humanEscalationLedger ?? null,
    fleetSystemHumanEscalationLedger: options.fleetSystemHumanEscalationLedger ?? null,
    sessionStore: options.coreRuntime.sessionStore,
    letterService: options.coreRuntime.letterService,
    doingMirrorService: options.coreRuntime.doingMirrorService,
    sessionManager: options.coreRuntime.sessionManager,
    intakeReleaseConversationTurn,
    scheduler: options.scheduler,
    effectiveSchedulerConfig: options.schedulerConfig,
    startupRuntimeSettings: options.startupRuntimeSettings,
    pendingFollowUpStore: options.coreRuntime.intentionRuntime.pendingFollowUpStore,
    scheduledPromptStore: options.scheduledPromptStore,
    icpInitiationCandidateStore: options.icpInitiationCandidateStore ?? null,
    icpFeltImpulseFunnelStore: options.icpFeltImpulseFunnelStore ?? null,
    icpAdminProjectionStore,
    speakingArbiterAdminStore,
    partnerAffectShadowStore: options.partnerAffectShadowStore ?? null,
    icpRuntimeEnablement: options.icpRuntimeEnablement,
    ...(options.icpTestInitiation ? { icpTestInitiation: options.icpTestInitiation } : {}),
    postTurnActions: options.postTurnActions,
    ...(options.readProactiveHealth ? { readProactiveHealth: options.readProactiveHealth } : {}),
    ...(options.additionalSchedulerTasks ? { additionalSchedulerTasks: options.additionalSchedulerTasks } : {}),
    outreachOutbox: options.outreachOutbox ?? null,
    shardManager: options.shardManager,
    eventBus: options.eventBus,
    chargeLedger: options.chargeLedger,
    reflectionStore: options.reflectionStore,
    fatigueLedger: options.coreRuntime.fatigueLedger,
    humanAttentionLedger: options.coreRuntime.humanAttentionLedger,
    contactStore: options.coreRuntime.contactStore,
    pendingContactApprovals: options.pendingContactApprovals ?? null,
    socialGraphProposals: options.socialGraphProposals ?? null,
    hubIdentityEnrollmentStore: options.hubIdentityEnrollmentStore ?? null,
    concernStore: options.coreRuntime.intentionRuntime.concernStore,
    characterCard: options.card,
    config: adminConfig,
    embeddingService: options.gateway,
    modelDiscovery,
    promptState: options.coreRuntime.promptState,
    skillsRuntime: options.coreRuntime.skillsRuntime,
    observerEvalSidecar: options.coreRuntime.observerEvalSidecar,
    memoryExtractor: options.coreRuntime.memoryExtractor,
    ...(options.channelGroupMemory ? { channelGroupMemory: options.channelGroupMemory } : {}),
    companionAuthorIds: options.config.discordBotId ? [options.config.discordBotId] : [],
    // Operator-only gateway confirmations (e.g. kube self-management) are
    // resolved directly by the Garden operator process; the agent never holds
    // the operator gateway client or the ADMIN_TOKEN it would need (x5rt.10).
    // This surface resolves agent-local confirmations only.
    confirmationQueueApi: createGatewayConfirmationQueueAdminApi(
      options.gateway,
      options.cardProposalQueue,
    ),
    cardVersionStore: options.cardVersionStore,
    adaptiveToolsStateProvider: options.coreRuntime.agentLoop,
    toolHealthProvider: createGatewayAdminToolHealthProvider(options.gateway),
    operatorAlerting: options.operatorAlerting,
    getCredentialPresence: () => options.gateway.getCredentialPresence(),
    ...(env.PSFN_LOGS_DIR ? { logsDir: env.PSFN_LOGS_DIR } : {}),
    toolConformanceRunner: options.coreRuntime.toolConformanceRunner,
    systemDataWriter: options.gateway,
    wishlistBeadCreator: {
      createWishBead: input => options.gateway.beadsCreate({
        title: input.title,
        description: input.description,
        acceptance: input.acceptance,
        issueType: input.issueType,
        priority: input.priority,
        actor: input.actor,
      }),
    },
  });
  const adminTransport = new GardenAdminTransportServer({
    endpoint: resolveAdminTransportServerEndpoint(env),
    eventBus: options.eventBus,
    config: publicAdminConfig,
    services,
  });
  await adminTransport.init();
  await adminTransport.start();
  return adminTransport;
}
