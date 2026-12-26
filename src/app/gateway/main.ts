// ── Gateway Entry Point ──
// Host-side process that holds secrets and proxies all external interactions.
// Run: npm run gateway (entry.ts loads this file and starts it)

import '../../shared/utils/load-dotenv.js';
import { assertRuntimeCredentials } from '../../system/config/runtime-credentials.js';
import { ensureActiveTimezone } from '../../shared/time/active-timezone.js';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MODEL_PRICE_SNAPSHOT_FILE_NAME, ModelPriceBook } from '../../primitives/llm/model-pricing/price-book.js';
import { loadConfig } from '../../system/config/load-gateway-config.js';
import {
  createFleetSystemHealthEventStore,
  createGatewayHealthEventStore,
} from '../../persistence/postgres/health-event-store.js';
import {
  createFleetSystemHumanEscalationStore,
  createGatewayHumanEscalationStore,
} from '../../persistence/postgres/human-escalation-store.js';
import {
  createHumanEscalationControlPlane,
} from '../../shared/escalation/control-plane.js';
import {
  createOperatorAlertEscalationSink,
} from '../../boundary/gateway/human-escalation-operator-sink.js';
import { subscribeHealthEventStream } from '../../shared/observability/health-event-stream.js';
import {
  createIncidentInvestigator,
} from '../../shared/observability/incident-alerts/investigator.js';
import {
  createIncidentAlertDelivery,
  subscribeIncidentAlerts,
  type OperatorIncidentAlertSink,
} from '../../boundary/gateway/incident-alert-delivery.js';
import {
  emitHealthEvent,
  hashHealthEventSubject,
  processObserverId,
  stableHealthConditionCorrelationId,
} from '../../shared/contracts/health-event.js';
import { createComponentLogger, configureOperationalLogPersistence, closeOperationalLogPersistence } from '../../shared/logger.js';
import { requireOperationalMetadataRetentionDays } from '../../shared/diagnostics/retention-policy.js';
import {
  PostgresPoolOwner,
  getPostgresPoolTelemetry,
  runWithPostgresPoolOwner,
} from '../../persistence/postgres.js';
import type { EventBus } from '../../shared/event-bus.js';
import { ensureRegistryFile } from '../../system/modules/registry.js';
import { attachTerminalDebugObserver } from '../startup/support/terminal-observer.js';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import type { EligibilityDecision } from '../../system/capabilities/eligibility.js';
import { resolveGatewayBootstrapInput } from '../../boundary/gateway/bootstrap-input.js';
import type { StartupConfigHydrationDiagnostics } from '../startup/support/bootstrap-helpers.js';
import { hydrateSecretBearingConfig } from '../startup/support/secret-hydration.js';
import { RUNTIME_MODE } from '../../system/lifecycle/runtime-mode.js';
import { applyGatewayTlsConfig } from '../../boundary/gateway/tls.js';
import { formatGatewayRpcEndpoint } from '../../boundary/gateway/transport.js';
import { buildGatewayPrivilegedCore } from '../../boundary/gateway/privileged-core.js';
import { ShardWorkloadRegistry } from '../../faculties/shards/workload-registry.js';
import {
  CompanionAuthorityWelfareGrantVerifier,
  createWelfareGrantVerifier,
  type WelfareGrantVerifier,
} from '../../boundary/gateway/welfare-grant-verifier.js';
import {
  initGatewayChannelSurfaces,
  loadGatewayChannelSurfaces,
  resolveGatewayDiscordOperatorAlertSurface,
  startGatewayChannelSurfaces,
  stopGatewayChannelSurfaces,
  wireGatewayChannelMessages,
} from '../../boundary/gateway/channel-surfaces.js';
import { createGatewayVoiceSurfaces } from '../../boundary/gateway/voice-surfaces.js';
import { resolveStartupPreflightBundle } from '../startup/support/startup-preflight.js';
import { runShutdownSequence } from '../startup/support/shutdown-helpers.js';
import {
  createSignalShutdownHandler,
  installSignalHandlers,
  registerProcessErrorHandlers,
} from '../startup/support/signal-shutdown.js';
import { FATAL_ERROR_MESSAGE, refuseDirectStart } from '../startup/support/early-stop.js';
import { resolveGatewayApiSurfaceBindings, startOptionalGatewayApiServer } from './api-surface.js';
import { listExternalChannelAdapters } from '../../channels/external/plugin.js';
import {
  createGatewayRoomReplyOutbound,
  resolveRoomReplyOutboundTargets,
} from '../../boundary/gateway/room-reply-outbound.js';
import { createGatewayFleetLifecycle } from './fleet-lifecycle-composition.js';
import {
  createGatewayFleetIcpPosture,
  createGatewayFleetPortalChannelHealthSource,
  type GatewayFleetIcpPostureWiring,
} from './fleet-portal-composition.js';
import { loadSatelliteRegistryConfig } from '../../channels/backplane/satellite-registry.js';
import {
  loadStandaloneHubDeviceAssertionConfig,
  resolveGatewayHubDeviceAssertionVerifier,
  resolveHubDeviceAssertionAuditPepper,
} from './hub-device-assertion-authority.js';
import { assertSatellitePlaceBindings, loadPlacesRegistryConfig } from '../../channels/backplane/places-registry.js';
import { GatewayCompanionChannelLane } from '../../boundary/gateway/companion-channels.js';
import { PostgresCompanionPresenceStore } from '../../persistence/postgres/companion-presence-store.js';
import { PostgresIcpSharedAutonomyStore } from '../../persistence/postgres/icp-shared-autonomy-store.js';
import { PostgresIcpFatigueRegulationReservationStore } from '../../persistence/postgres/icp-fatigue-regulation-reservation-store.js';
import { RootBoundIcpInitiationCausalityAuthority } from '../../boundary/gateway/icp-initiation-causality-authority.js';
import { GatewayIcpLocalPolicyCoordinator } from '../../boundary/gateway/icp-local-policy-coordinator.js';
import { CompanionEventRelay } from '../../channels/backplane/companion-relay/relay.js';
import { CHARGE_POLICY_FILE_NAME } from '../../system/config/charge-policy-config.js';
import {
  ensurePersonalFilesLayout,
  resolveCogSecEventsPath,
  resolveContactBlockListPath,
  resolvePersonalImagesDir,
} from '../../persistence/layout.js';
import { provisionFleetWorkspaces } from '../../persistence/workspaces/provisioning.js';
import { migrateLegacyWorkspaceForFleet } from '../../persistence/workspaces/legacy-workspace-migration.js';
import { logLegacyWorkspaceMigrationResult } from './legacy-workspace-migration-logging.js';
import { ContactBlockListStore } from '../../core/cogsec/contact-block-list.js';
import { CogSecEventStore } from '../../core/cogsec/events.js';
import { createGatewayContactBlockGate } from '../../boundary/gateway/contact-block-gate.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import { attachGatewayTurnPerformanceForwarder } from '../../boundary/gateway/turn-performance-forwarder.js';
import { initializeGatewayFleetAuthPersistence } from './fleet-auth-persistence.js';
import { DiscordEvidenceObserverRegistry } from '../../boundary/fleet-auth/discord-evidence-observer-registry.js';
import { requireFleetSsoFleetManifest } from '../../boundary/fleet-auth/fleet-sso-transport.js';
import { assertFleetAuthStandaloneSurfacesUnavailable } from '../../system/config/fleet-auth-standalone-surface-guard.js';
import { resolveGatewayFleetAuthSecrets } from '../../system/config/fleet-auth-config.js';
import { resolveCompanionDatabaseTopology } from '../../system/config/companion-database-config.js';
import { grantFleetModelUsageReadAccess } from '../../persistence/postgres/model-usage-access.js';
import { grantGatewayAuditReaderAccess } from '../../persistence/postgres/gateway-audit-reader-access.js';
import { BackupMirrorError } from '../../persistence/backups/backup-mirror.js';
import { resolveBackupRuntimeConfig } from '../../persistence/backups/config.js';
import { resolveKubernetesHelmBackupConfig } from '../../persistence/backups/kubernetes-helm.js';
import { migrateFleetAuthSchema } from '../../persistence/postgres/fleet-auth/schema.js';
import { buildFleetAuthBackupCycleOptions } from '../../persistence/backups/fleet-scheduler.js';
import { prepareFleetSharedSchemaRuntime } from '../../persistence/backups/fleet-shared-schema-startup.js';
import { startGatewayModelsOwnerFileReload } from './models-owner-file-reload.js';
import {
  assertRestoreVerifyDatabasePreconditions,
} from '../../persistence/backups/restore-verify-preconditions.js';
import {
  DEFAULT_SHARED_WORLD_SCHEMA,
  registerScheduledFleetAuthBackupTask,
  SCHEDULED_BACKUP_TASK_ID,
  SCHEDULED_BACKUP_TASK_NAME,
} from '../../persistence/backups/service.js';
import { Scheduler } from '../../core/scheduler/scheduler.js';
import {
  createRuntimeHealthDetectorScheduler,
} from '../../core/scheduler/health-detector-task.js';
import {
  createRuntimeHealthDetectorCycle,
} from '../../shared/observability/health-detectors/runtime.js';
import { createGatewayFleetChargePolicyResolver } from './fleet-charge-policy-resolver.js';
import { parseVerifiedDiscordContactAuthoritySnapshot } from '../../shared/contracts/contact-authority-snapshot.js';
import { evaluateProactiveOutboundTimeGate } from '../../core/intention/proactive-time-gate.js';
import { createFleetOutwardQuietHoursResolver } from '../../core/scheduler/quiet-hours-release-stagger.js';
import {
  loadTestingHarnessGardenAdminConfig,
  resolveTestingHarnessGardenVerifierConfig,
} from '../../channels/backplane/config.js';
import { resolveOperatorAlertSinkConfiguration } from '../../shared/contracts/operator-alerting.js';
import {
  createBackupFailureAlertHandler,
  createModelBudgetThresholdAlertHandler,
  createQuarantineExpiryAlertHandler,
  createRepeatedScreeningFailureAlertHandler,
  createScheduledTaskFailureAlertHandler,
} from '../startup/support/operator-alerts.js';
import {
  resolveCompanionNameFromConfig,
  resolveCoreCompanionIdFromConfig,
} from '../../core/identity/companion-runtime.js';
import type { NotificationPort } from '../../core/tools/ntfy.js';
import { closeAbandonedConfirmationEscalations } from '../../system/capabilities/confirmation-escalation-producer.js';
import { createPostEscalationIncidentRecorder } from '../../core/cogsec/intake/post-escalation-incidents.js';
import {
  createQuarantineDecisionEscalationObserver,
  createQuarantineHoldEscalationObserver,
} from '../../core/cogsec/intake/quarantine-escalation-producer.js';
import type { IntakeQuarantineEntry } from '../../core/cogsec/intake/quarantine-store.js';
import type { IntakeCogSecFindingEvent } from '../../core/cogsec/intake/screening.js';
import { OBSERVATION_SHUTDOWN_GRACE_MS } from '../../core/cogsec/observation-queue.js';
import {
  awaitOptionalPostgresStoreReadiness,
  awaitPostgresStoreReadiness,
  sealPostgresStoreReadinessBeforeReady,
} from '../../persistence/postgres/runtime-readiness.js';

const log = createComponentLogger('Gateway');

/** Long enough for a second try at a row; a database that stays away must not hold up the stop. */
const BOOKING_SHUTDOWN_GRACE_MS = 3_000;
const postgresPoolOwner = new PostgresPoolOwner('gateway');

assertRuntimeCredentials(process.env);
log.info('Startup stage completed', { phase: 'runtime_credentials_validated' });
ensureActiveTimezone();

function logStartupHydrationDiagnostics(diagnostics: StartupConfigHydrationDiagnostics): void {
  if (diagnostics.legacySettingsKeys.length > 0) {
    log.error('Startup rejected cross-domain keys in settings.json', {
      keys: diagnostics.legacySettingsKeys,
    });
  }
}

function emitEligibilityDecision(eventBus: EventBus, decision: EligibilityDecision): void {
  eventBus.emit('capability.eligibility', {
    operationKind: decision.operation.kind,
    operationRef: JSON.stringify(decision.operation),
    allowed: decision.allowed,
    reasonCode: decision.reasonCode,
    tier: decision.tier,
    requiredTokens: decision.requiredTokens,
    missingTokens: decision.missingTokens,
    ...(decision.minimumTier ? { minimumTier: decision.minimumTier } : {}),
    timestamp: Date.now(),
  }).catch((error: unknown) => {
    log.warn('Failed to emit capability eligibility telemetry', { error: String(error) });
  });
}

async function main(): Promise<void> {
  const env = process.env;
  const config = loadConfig();
  assertFleetAuthStandaloneSurfacesUnavailable({
    fleetAuthEnabled: config.fleetAuth !== undefined,
    processMode: 'gateway',
    env,
    principalAuthenticationWired: true,
    fleetAuthBootstrapRoutesWired: config.fleetAuth !== undefined,
  });
  applyGatewayTlsConfig({
    caPath: config.gatewayTlsCaPath,
    rejectUnauthorized: config.gatewayTlsRejectUnauthorized,
  });
  await hydrateSecretBearingConfig(config, { env });
  const {
    startupHydration,
  } = resolveStartupPreflightBundle(config, {
    entrypoint: RUNTIME_MODE.GATEWAY_AGENT,
    env,
    logger: log,
  });
  configureOperationalLogPersistence({
    logsDir: startupHydration.pathSnapshot.runtimePathLayout.logsDir,
    process: 'gateway',
    retentionDays: requireOperationalMetadataRetentionDays(config.operationalMetadataRetentionDays),
  });
  const fleetAuthProtectedRestoreRoots = [
    startupHydration.pathSnapshot.systemDataDir,
    startupHydration.pathSnapshot.companionDataDir,
    startupHydration.pathSnapshot.workspacePath,
    startupHydration.pathSnapshot.runtimePathLayout.backupsDir,
  ];
  // Per-companion outward quiet window (psfn-framework-m7jf2): in a
  // multi-companion fleet each companion's release is offset by its manifest
  // ordinal across scheduler.json fleetStagger.windowMs, mirroring the agent.
  // Resolved per call so it tracks the live scheduler config like before.
  const fleetCompanionIds = config.multiCompanion === true && config.companionFleet
    ? config.companionFleet.companions.map(companion => companion.companionId)
    : null;
  const resolveCompanionOutwardQuietHours = (companionId: string) => (fleetCompanionIds
    ? createFleetOutwardQuietHoursResolver({
        quietHours: startupHydration.schedulerConfig.episodicProcessing,
        fleetCompanionIds,
        windowMs: startupHydration.schedulerConfig.fleetStagger.windowMs,
      })(companionId)
    : startupHydration.schedulerConfig.episodicProcessing);
  const companionDatabaseTopology = config.companionFleet
    ? (() => {
        if (!config.credentialVault || !config.postgresDatabaseUrl) {
          throw new Error(
            'Fleet startup requires its topology credential vault and gateway database credential',
          );
        }
        return resolveCompanionDatabaseTopology({
          fleet: config.companionFleet,
          credentialVault: config.credentialVault,
          gatewayDatabaseUrl: config.postgresDatabaseUrl,
        });
      })()
    : undefined;
  const fleetAuthSecrets = config.fleetAuth && config.credentialVault
    ? resolveGatewayFleetAuthSecrets({
        config: config.fleetAuth,
        credentialVault: config.credentialVault,
        protectedRestoreRoots: fleetAuthProtectedRestoreRoots,
        ...(config.postgresDatabaseUrl
          ? { companionDatabaseUrl: config.postgresDatabaseUrl }
          : {}),
      })
    : undefined;
  if (config.fleetAuth) {
    requireFleetSsoFleetManifest(config.companionFleet);
  }
  const fleetAuthKnownCompanionIds = config.companionFleet?.companions
    .map(companion => companion.companionId) ?? [];
  const discordEvidenceObservers = new DiscordEvidenceObserverRegistry();
  const testingHarnessGardenAdmin = loadTestingHarnessGardenAdminConfig(
    startupHydration.pathSnapshot.systemDataDir,
  );
  const testingHarnessGardenVerifier = resolveTestingHarnessGardenVerifierConfig(
    testingHarnessGardenAdmin,
    env,
  );
  if (testingHarnessGardenVerifier && !config.fleetAuth) {
    // Fleet auth is never a precondition (psfn-framework-rxp2h): the verifier
    // only guards the fleet SSO Garden router, and without it the harness key
    // reaches Garden directly, so the setting is accepted and inert.
    log.info(
      'PSFN_TESTING_HARNESS_GARDEN_VERIFIER is set without fleet auth; the testing-harness '
      + 'Garden verifier only applies to the fleet SSO Garden router and is inert here',
    );
  }
  const initializeFleetAuthPersistence = () => initializeGatewayFleetAuthPersistence({
    config: config.fleetAuth,
    credentialVault: config.credentialVault,
    knownCompanionIds: fleetAuthKnownCompanionIds,
    ...(config.postgresDatabaseUrl
      ? { companionDatabaseUrl: config.postgresDatabaseUrl }
      : {}),
    protectedRestoreRoots: fleetAuthProtectedRestoreRoots,
    lifecycleWitnessRoot: startupHydration.pathSnapshot.systemDataDir,
    discordEvidenceObserver: discordEvidenceObservers,
    ...(testingHarnessGardenVerifier && testingHarnessGardenAdmin
      ? { testingHarness: testingHarnessGardenAdmin }
      : {}),
  });
  const fleetAuthPersistence = config.fleetAuth
    ? await awaitPostgresStoreReadiness('fleet_auth', initializeFleetAuthPersistence)
    : await initializeFleetAuthPersistence();
  const sharedSchemaAccessContracts = companionDatabaseTopology
    ? await awaitPostgresStoreReadiness('shared_runtime_authority', () => (
      prepareFleetSharedSchemaRuntime({
        sharedMigrationDatabaseUrl: companionDatabaseTopology.sharedMigration.databaseUrl,
        sharedMigrationRole: companionDatabaseTopology.sharedMigration.role,
        companionDatabases: companionDatabaseTopology.companions.map(entry => ({
          databaseUrl: entry.databaseUrl,
          role: entry.role,
          schema: entry.companion.postgresSchema,
        })),
        sharedSchema: DEFAULT_SHARED_WORLD_SCHEMA,
        ...(config.companionFleet?.postgres.gatewayAuditReaderRole
          ? { gatewayAuditReaderRole: config.companionFleet.postgres.gatewayAuditReaderRole }
          : {}),
        ...(config.fleetAuth && fleetAuthSecrets
          ? {
              fleetAuth: {
                backupRestoreDatabaseUrl: fleetAuthSecrets.database.backupRestoreUrl,
                roles: config.fleetAuth.databaseRoles,
              },
            }
          : {}),
      })
    ))
    : undefined;
  const satelliteRegistryConfig = loadSatelliteRegistryConfig(startupHydration.pathSnapshot.systemDataDir);
  const standaloneHubDeviceAssertions = loadStandaloneHubDeviceAssertionConfig({
    systemDataDir: startupHydration.pathSnapshot.systemDataDir,
    satelliteRegistry: satelliteRegistryConfig,
    env,
    warn: (message, details) => log.warn(message, details),
  });
  const placesRegistryConfig = loadPlacesRegistryConfig(startupHydration.pathSnapshot.systemDataDir);
  assertSatellitePlaceBindings(satelliteRegistryConfig, placesRegistryConfig);
  log.info('Loaded places registry', {
    siteCount: placesRegistryConfig.sites.length,
    placeCount: placesRegistryConfig.places.length,
  });
  logStartupHydrationDiagnostics(startupHydration.diagnostics);
  const bootstrap = resolveGatewayBootstrapInput({
    config,
    env,
    startupHydration,
    satelliteRegistryConfig,
  });
  log.info('Loaded trust policy configuration', {
    exactOverrideCount: Object.keys(
      startupHydration.trustPolicyConfig.channelClassification.visibilityOverrides.exact,
    ).length,
    prefixOverrideCount: Object.keys(
      startupHydration.trustPolicyConfig.channelClassification.visibilityOverrides.prefix,
    ).length,
  });
  log.info('Loaded charge policy quotas', {
    runChargeQuotaByLane: startupHydration.chargePolicyConfig.runChargeQuotaByLane,
    sourcePath: `${startupHydration.pathSnapshot.companionDataDir}/${CHARGE_POLICY_FILE_NAME}`,
  });
  if (!bootstrap.diagnostics.workspacePathProvided) {
    log.warn('WORKSPACE_PATH not set, defaulting to runtime layout workspace path', {
      workspacePath: bootstrap.workspacePath,
    });
  }

  const resolveFleetChargePolicy = config.multiCompanion === true && config.companionFleet
    ? createGatewayFleetChargePolicyResolver({
      companions: config.companionFleet.companions,
      ...(env.CONFIG_DIR ? { seedDir: env.CONFIG_DIR } : {}),
    })
    : null;

  // wtw7l: raises a CogSec quarantine hold onto the escalation plane. Late-bound
  // because the plane is opened below, after this core exists; a hold made
  // before then behaves exactly as it always has.
  let quarantineHoldEscalation:
    ((entry: IntakeQuarantineEntry, companionId?: string) => void) | null = null;
  let quarantineExpiryEscalation: ((entry: IntakeQuarantineEntry) => void) | null = null;
  // lomm1: current model prices, refreshed from the provider catalogue on the
  // models.json `pricing.catalogRefresh` cadence. Installed on the live config
  // before any LLM client exists, so every ledger estimate and budget
  // admission reads the same prices.
  const modelPriceBook = new ModelPriceBook({
    config,
    snapshotPath: join(startupHydration.pathSnapshot.systemDataDir, MODEL_PRICE_SNAPSHOT_FILE_NAME),
  });
  config.modelPriceBook = modelPriceBook;
  const privilegedCore = await buildGatewayPrivilegedCore({
    config,
    ...(companionDatabaseTopology ? { companionDatabaseTopology } : {}),
    env,
    bootstrap,
    startupHydration,
    logger: log,
    onEligibilityDecision: emitEligibilityDecision,
    resolveQuarantineHoldEscalation: () => quarantineHoldEscalation,
    resolveQuarantineExpiryEscalation: () => quarantineExpiryEscalation,
    ...(resolveFleetChargePolicy
      ? { icpConversationChargePolicyResolver: resolveFleetChargePolicy }
      : {}),
  });
  const {
    eventBus,
    eligibilityGate,
    privilegedServices,
    createGatewayServer,
  } = privilegedCore;
  // awhls/hye2n: models.json edits (Garden save or direct) reach gateway
  // routing and the intake screeners without a restart.
  const modelsOwnerFileReload = startGatewayModelsOwnerFileReload({
    config,
    intakeScreening: privilegedCore.intakeScreening,
    // A slot or a cadence the edit added is priced now, not at the next cycle.
    onModelsReloaded: () => modelPriceBook.restart(eventBus),
  });
  // Bounded persisted health plane for this process. Constructed and
  // subscribed here — before the first gateway emitter below — because
  // `EventBus.emit` returns silently with no subscriber, so a later
  // subscription would drop startup-time observations rather than fail.
  // e5r0s: in a FLEET, the gateway's observations belong to the whole fleet.
  // Each companion's Garden runs in its own agent process against its own tenant
  // schema, so a gateway that persisted into its own credential's scope was
  // writing incidents — pool pressure, a missing operator sink — that no
  // operator surface could ever read. In fleet mode it therefore writes its
  // system-owned rows into the shared schema every companion can read; outside
  // a fleet nothing changes, because there both processes already resolve to
  // one table and a second would be the same rows under a second name.
  // The open half of the escalation ledger has no eviction: an unanswered
  // escalation is a question a person still owes an answer to. Reaching the
  // owner-file cap is therefore news, and it enters the same content-free
  // health plane every other gateway signal does — counts and the cap, no kind
  // detail — under one standing condition id rather than one incident per write.
  const reportEscalationLedgerSaturation = (saturation: {
    openRows: number;
    maxOpenRowsPerKind: number;
  }): void => {
    void emitHealthEvent(eventBus, {
      owner: { kind: 'system' },
      severity: 'warning',
      code: 'human_escalation_ledger_saturated',
      correlationId: stableHealthConditionCorrelationId(
        'human_escalation_ledger_saturated',
        { kind: 'system' },
      ),
      provenance: {
        process: 'gateway',
        component: 'persistence',
        observerId: processObserverId(),
      },
      observedAtMs: Date.now(),
      evidence: {
        openRowCount: saturation.openRows,
        openRowCap: saturation.maxOpenRowsPerKind,
      },
    }).catch((error: unknown) => {
      log.error('Human escalation ledger saturation health event failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };
  const fleetSystemObservability = config.companionFleet !== undefined;
  const healthEventStore = await awaitPostgresStoreReadiness(
    fleetSystemObservability ? 'fleet_system_health_stream' : 'runtime_health_stream',
    () => (fleetSystemObservability
      ? createFleetSystemHealthEventStore(config)
      : createGatewayHealthEventStore(config)),
  );
  const detachHealthEventStream = subscribeHealthEventStream({
    eventBus,
    store: healthEventStore,
    // e5r0s + 2xt9c: in fleet mode this stream IS the shared schema's, and a
    // refused write there is the fleet losing the only record of what the
    // gateway saw. That was a log line and nothing else; it is now a condition
    // on the health plane, content-free (a digest of the relation, no envelope
    // field) and raised once per process, because the store that refused the
    // write is the same one this report would be persisted into. Outside a
    // fleet the stream is the single table every surface already reads, so
    // there is no cross-scope loss to report and the log line remains the
    // whole story.
    ...(fleetSystemObservability
      ? {
          writeTarget: {
            relation: 'runtime_health_events',
            onWriteFailed: ({ relation }: { relation: string }) => {
              void emitHealthEvent(eventBus, {
                owner: { kind: 'system' },
                severity: 'critical',
                code: 'shared_store_write_failed',
                correlationId: stableHealthConditionCorrelationId(
                  'shared_store_write_failed',
                  { kind: 'system' },
                ),
                provenance: {
                  process: 'gateway',
                  component: 'persistence',
                  observerId: processObserverId(),
                  subjectHash: hashHealthEventSubject(`shared_store:${relation}`),
                },
                observedAtMs: Date.now(),
              }).catch((error: unknown) => {
                log.error('Shared store write-failure health event failed', {
                  error: error instanceof Error ? error.message : String(error),
                });
              });
            },
          },
        }
      : {}),
  });
  // Subscribed to the health plane above, so a slot left without a price is
  // reported from the first refresh on.
  modelPriceBook.start(eventBus);
  // One deduplicated operator alert per incident correlation id, delivered
  // through this gateway's existing alert dispatcher. Subscribed here beside
  // the stream sink, and for the same reason: the first incident this process
  // can emit — `operator_alert_sinks_unconfigured` — is emitted during startup
  // below, well before the RPC server that owns the dispatcher exists. The
  // sink is therefore resolved per alert instead of captured now, and an
  // incident raised before the server is up is reported through the paths that
  // remain (an error log naming the incident id, and Garden).
  let gatewayIncidentAlertSink: OperatorIncidentAlertSink | null = null;
  // Durable escalation ledger for this process. Opened here, before the first
  // emitter, for the same reason the stream is: the gateway's own
  // `operator_alert_sinks_unconfigured` incident is raised during startup and
  // must land a durable row even though nothing can page yet.
  const humanEscalationStore = await awaitPostgresStoreReadiness(
    fleetSystemObservability ? 'fleet_system_human_escalations' : 'human_escalations',
    () => (fleetSystemObservability
      ? createFleetSystemHumanEscalationStore(config, {
        bounds: startupHydration.schedulerConfig.humanEscalation.retention,
        onSaturated: reportEscalationLedgerSaturation,
      })
      : createGatewayHumanEscalationStore(config, {
        bounds: startupHydration.schedulerConfig.humanEscalation.retention,
        onSaturated: reportEscalationLedgerSaturation,
      })),
  );
  const humanEscalationControlPlane = createHumanEscalationControlPlane({
    ledger: humanEscalationStore,
    routing: () => startupHydration.schedulerConfig.humanEscalation.routes,
    sinks: [createOperatorAlertEscalationSink({
      resolveDispatcher: () => gatewayIncidentAlertSink,
    })],
  });
  // No confirmation can be waiting yet: the queue is composed further down.
  await closeAbandonedConfirmationEscalations({ ledger: humanEscalationStore });
  // The quarantine producer becomes live the moment the plane does. Routed
  // `garden_only` by owner-file default, so adopting the plane pages nobody and
  // the durable row IS the notice — which is exactly the current behaviour of a
  // queue that waits to be looked at.
  quarantineHoldEscalation = createQuarantineHoldEscalationObserver({
    plane: humanEscalationControlPlane,
    ...(config.companionId ? { companionId: config.companionId } : {}),
    // Rendered here, never in the producer. Unused while this kind routes
    // `garden_only`; an operator who reroutes it gets the envelope id and the
    // page that owns its detail, never the withheld content.
    renderNotice: entry => ({
      sender: {
        kind: 'system' as const,
        provenance: 'system.cogsec.quarantine_escalation',
      },
      title: 'Quarantined item awaiting an operator',
      message: `Garden: /cognitive-security, item ${entry.id}`,
    }),
  });
  // A hold that timed out is a question nobody answered: the escalation closes
  // in the process that observed the expiry, against the ledger that holds it.
  quarantineExpiryEscalation = createQuarantineDecisionEscalationObserver({
    ledgers: [humanEscalationStore],
  });
  const detachIncidentAlerts = subscribeIncidentAlerts({
    eventBus,
    delivery: createIncidentAlertDelivery({
      investigator: createIncidentInvestigator({
        readStream: query => healthEventStore.listRecent(query),
        config: () => startupHydration.schedulerConfig.healthDetectors,
      }),
      escalation: humanEscalationControlPlane,
      policy: () => startupHydration.schedulerConfig.healthDetectors.incidentAlerts,
    }),
  });
  if (companionDatabaseTopology && companionDatabaseTopology.companions.length > 1) {
    const primary = companionDatabaseTopology.companions[0];
    if (!primary) {
      throw new Error('Fleet model usage startup requires a primary companion database entry');
    }
    const modelUsageStore = privilegedServices.modelUsageStore;
    if (!modelUsageStore) {
      throw new Error('Fleet model usage startup requires its canonical gateway authority');
    }
    await modelUsageStore.waitUntilReady();
    await grantFleetModelUsageReadAccess({
      ownerDatabaseUrl: primary.databaseUrl,
      primarySchema: primary.companion.postgresSchema,
      primaryRole: primary.role,
      followerRoles: companionDatabaseTopology.companions.slice(1).map(entry => entry.role),
    });
  }
  const gatewayAuditReaderRole = config.companionFleet?.postgres.gatewayAuditReaderRole;
  if (gatewayAuditReaderRole) {
    // Declared read-only audit reader (psfn-framework-jqg13): now that the
    // audit and model-usage stores have migrated, grant and prove exact access.
    const primary = companionDatabaseTopology?.companions[0];
    const modelUsageStore = privilegedServices.modelUsageStore;
    if (!primary || !modelUsageStore) {
      throw new Error('postgres.gatewayAuditReaderRole requires the companion fleet database topology');
    }
    await modelUsageStore.waitUntilReady();
    await grantGatewayAuditReaderAccess({
      ownerDatabaseUrl: primary.databaseUrl,
      ownerRole: primary.role,
      schema: primary.companion.postgresSchema,
      role: gatewayAuditReaderRole,
    });
  }
  let fleetAuthBackupScheduler: Scheduler | undefined;
  if (config.fleetAuth) {
    const fleetAuthDatabaseRoles = config.fleetAuth.databaseRoles;
    if (!config.companionFleet || !fleetAuthPersistence || !config.credentialVault) {
      throw new Error('Fleet auth backup startup invariants are incomplete');
    }
    if (!config.postgresDatabaseUrl) {
      throw new Error('Fleet auth backup requires the companion PostgreSQL credential');
    }
    const backupConfig = resolveBackupRuntimeConfig({
      dataDir: startupHydration.pathSnapshot.systemDataDir,
      env,
    });
    if (!fleetAuthSecrets || !companionDatabaseTopology || !sharedSchemaAccessContracts) {
      throw new Error('Fleet auth backup requires the complete multi-companion database topology');
    }
    const kubernetesHelm = resolveKubernetesHelmBackupConfig(env);
    const cycleOptions = buildFleetAuthBackupCycleOptions({
      fleet: config.companionFleet,
      systemDataDir: startupHydration.pathSnapshot.systemDataDir,
      backupRestoreDatabaseUrl: fleetAuthSecrets.database.backupRestoreUrl,
      schemaOwnerDatabaseUrl: fleetAuthSecrets.database.migrationUrl,
      roles: {
        ...config.fleetAuth.databaseRoles,
        sharedMigration: companionDatabaseTopology.sharedMigration.role,
      },
      authorityFloors: fleetAuthPersistence.authorityFloors,
      schemaOwnerDatabaseUrls: Object.fromEntries([
        ...companionDatabaseTopology.companions.map(entry => (
          [entry.companion.postgresSchema, entry.databaseUrl] as const
        )),
        [DEFAULT_SHARED_WORLD_SCHEMA, companionDatabaseTopology.sharedMigration.databaseUrl],
      ]),
      schemaAccessContracts: sharedSchemaAccessContracts,
      backupConfig,
      ...(kubernetesHelm ? { kubernetesHelm } : {}),
    });
    if (backupConfig.verifyRestore) {
      const scratchBackupUrl = cycleOptions.fleetBackupOptions.postgres.restoreVerifyDatabaseUrl;
      const scratchMigrationUrl = cycleOptions.restoreVerifySchemaOwnerDatabaseUrl;
      if (!scratchBackupUrl || !scratchMigrationUrl) {
        throw new Error(
          'Fleet auth verifyRestore requires complete derived scratch database credentials',
        );
      }
      await assertRestoreVerifyDatabasePreconditions({
        credentials: [
          {
            label: 'backup',
            databaseUrl: scratchBackupUrl,
            expectedRole: config.fleetAuth.databaseRoles.backupRestore,
          },
          {
            label: 'fleet_auth migration',
            databaseUrl: scratchMigrationUrl,
            expectedRole: config.fleetAuth.databaseRoles.migration,
          },
          ...cycleOptions.schemas.map(contract => ({
            label: `${contract.schema} schema owner`,
            databaseUrl: cycleOptions.scratchSchemaOwnerDatabaseUrls[contract.schema]!,
            expectedRole: contract.ownerRole,
          })),
        ],
      });
      // The scratch database remains operator-provisioned. Once its existence
      // and CREATE/CONNECT grants are proved read-only above, startup
      // idempotently provisions only its fleet_auth schema.
      await awaitPostgresStoreReadiness(
        'fleet_auth',
        () => migrateFleetAuthSchema({
          databaseUrl: scratchMigrationUrl,
          roles: fleetAuthDatabaseRoles,
        }),
      );
    }
    fleetAuthBackupScheduler = new Scheduler(
      eventBus,
      {
        tickIntervalMs: startupHydration.schedulerConfig.tickIntervalMs,
        heartbeatIntervalMs: startupHydration.schedulerConfig.heartbeatIntervalMs,
      },
      {
        eligibilityGate,
        // Gateway-process scheduler: fleet-auth backup is system work, owned by
        // the runtime rather than by any one companion.
        healthEventSource: { owner: { kind: 'system' }, process: 'gateway' },
      },
    );
    registerScheduledFleetAuthBackupTask({
      scheduler: fleetAuthBackupScheduler,
      cycleOptions,
      config: backupConfig,
      mirrorBudgetMs: startupHydration.schedulerConfig.healthDetectors.stuckJobs.schedulerTaskBudgetMs,
      onBackupFailure: async (error) => {
        await eventBus.emit('backup.failed', {
          taskId: SCHEDULED_BACKUP_TASK_ID,
          taskName: SCHEDULED_BACKUP_TASK_NAME,
          error: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
          mirrorOnly: error instanceof BackupMirrorError,
        });
      },
    });
    log.info('Gateway-owned fleet auth consistent backups enabled', {
      companionCount: config.companionFleet.companions.length,
      mode: 'consistent-family',
      intervalMs: backupConfig.intervalMs,
      backupRootDir: backupConfig.rootDir,
      verifyRestore: backupConfig.verifyRestore,
      encryption: backupConfig.encryption.mode,
      mirrorDir: backupConfig.mirrorDir || '(none)',
    });
  }
  // A separate scheduler keeps health checks alive while a backup/work task
  // awaits, and also covers gateways that have no fleet-auth backup scheduler.
  const healthDetectorScheduler = createRuntimeHealthDetectorScheduler({
    eventBus,
    source: { owner: { kind: 'system' }, process: 'gateway' },
    intervalMs: startupHydration.schedulerConfig.healthDetectors.intervalMs,
    cycle: createRuntimeHealthDetectorCycle({
      stream: healthEventStore,
      publisher: eventBus,
      source: { owner: { kind: 'system' }, process: 'gateway' },
      config: startupHydration.schedulerConfig.healthDetectors,
      postgresPoolTelemetry: getPostgresPoolTelemetry,
      stuckJobs: {
        listTasks: () => fleetAuthBackupScheduler?.listTasks() ?? [],
      },
    }),
  });
  const stopDebugObserver = attachTerminalDebugObserver(eventBus, { scope: 'gateway' });

  log.info('Initializing...');
  if (startupHydration.systemDataDir !== startupHydration.companionDataDir) {
    log.info('Configured split persistence roots', {
      systemDataDir: startupHydration.systemDataDir,
      companionDataDir: startupHydration.companionDataDir,
    });
  }

  if (bootstrap.gatewayRpcEndpoint.kind === 'unix') {
    mkdirSync(dirname(bootstrap.gatewayRpcEndpoint.socketPath), { recursive: true });
  }
  if (config.companionFleet) {
    const legacyWorkspaceMigration = migrateLegacyWorkspaceForFleet({
      fleet: config.companionFleet,
      legacyWorkspacePath: process.env.WORKSPACE_PATH,
      env: process.env,
    });
    logLegacyWorkspaceMigrationResult(log, legacyWorkspaceMigration);
    provisionFleetWorkspaces(config.companionFleet);
  } else {
    ensurePersonalFilesLayout(bootstrap.workspaceRoot);
  }
  if (bootstrap.workspaceRoot !== bootstrap.gitRepoRoot) {
    log.info('Gateway workspace and git roots diverge', {
      workspaceRoot: bootstrap.workspaceRoot,
      gitRepoRoot: bootstrap.gitRepoRoot,
    });
  }
  if (bootstrap.server.ntfy) {
    log.info('Gateway ntfy notifier configured', {
      baseUrl: bootstrap.server.ntfy.baseUrl,
      defaultTopic: bootstrap.server.ntfy.defaultTopic,
    });
  } else if (bootstrap.diagnostics.ntfyConfigIncomplete) {
    log.warn('ntfy alerts disabled: both NTFY_BASE_URL and NTFY_TOPIC are required');
  }
  if (bootstrap.fullCodebaseReadRoot) {
    log.warn('YOLO runtime mode active: full-codebase fs.read is enabled', {
      runtimeMode: bootstrap.runtimeMode,
      fullCodebaseReadRoot: bootstrap.fullCodebaseReadRoot,
      workspaceWriteScope: bootstrap.workspaceRoot,
    });
  } else {
    log.info('Gateway runtime mode', { runtimeMode: bootstrap.runtimeMode });
  }

  // Ensure the module registry file exists regardless of policy — prevents
  // ENOENT when the REPL sandbox or ModuleLoader reads it for the first time.
  ensureRegistryFile(bootstrap.moduleRegistryAbsolute);

  const channelSurfaces = await loadGatewayChannelSurfaces({
    config,
    bootstrap,
    eventBus,
    eligibilityGate,
    intakeScreeningMode: privilegedCore.intakeScreening.globalMode,
    intakeScreening: bootstrap.server.multiCompanion.enabled
      ? null
      : privilegedCore.intakeScreening.screeningFor(),
    ...(bootstrap.server.multiCompanion.enabled
      ? {
          intakeScreeningForCompanion: (companionId: CompanionId) =>
            privilegedCore.intakeScreening.screeningFor(companionId),
        }
      : {}),
    log,
    enableDiscordEvidenceLifecycle: fleetAuthPersistence?.discordEvidenceLifecycle !== undefined,
  });
  log.info('Embedding provider initialized', {
    provider: privilegedServices.embeddingProvider.kind,
    dims: privilegedServices.embeddingProvider.dims,
  });
  const { discord, telegram } = channelSurfaces;
  const discordOperatorAlert = resolveGatewayDiscordOperatorAlertSurface(
    channelSurfaces,
    bootstrap.channelsConfig.discord.operatorAlert,
  );
  const operatorAlerting = resolveOperatorAlertSinkConfiguration({
    ntfyConfigured: bootstrap.server.ntfy !== undefined,
    telegramEnabled: telegram !== undefined,
    telegramChatId: bootstrap.channelsConfig.telegram.operatorChatId,
    discordEnabled: discordOperatorAlert !== undefined,
    discordChannelId: discordOperatorAlert?.channelId,
  });
  if (operatorAlerting.status === 'unconfigured') {
    log.error('OPERATOR ALERTING IS UNCONFIGURED', {
      warning: operatorAlerting.warning,
      configuredSinks: operatorAlerting.configuredSinks,
    });
    // Gateway health emitter: a runtime that cannot deliver an operator alert
    // is the one fault nobody will be told about, so it enters the health
    // plane as a system-owned observation. The human-readable warning stays in
    // the log; the stream carries the code and the sink count only.
    await emitHealthEvent(eventBus, {
      owner: { kind: 'system' },
      severity: 'critical',
      code: 'operator_alert_sinks_unconfigured',
      // Derived from the CONDITION, not minted per boot (psfn-framework-yu03d).
      // The incident id an alert carries becomes the escalation's dedupe key,
      // so a fresh id here would turn a sinkless crash loop into one incident,
      // one alert, and one permanently unresolved escalation row per cycle.
      // A runtime with no configured operator sink is the same fault every
      // time, and this makes the ledger say so.
      correlationId: stableHealthConditionCorrelationId(
        'operator_alert_sinks_unconfigured',
        { kind: 'system' },
      ),
      provenance: {
        process: 'gateway',
        component: 'operator_alerting',
        observerId: processObserverId(),
      },
      observedAtMs: Date.now(),
      evidence: { configuredSinkCount: operatorAlerting.configuredSinks.length },
    }).catch((error: unknown) => {
      // The operator-visible error above is already logged. A health-plane
      // fault must not abort gateway startup on top of it.
      log.error('Operator-alerting health event emission failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  const primaryDiscordCompanionId = bootstrap.channelsConfig.discord.companionId
    ?? (config.companionFleet?.companions.length === 1
      ? config.companionFleet.companions[0]?.companionId
      : undefined);
  const fleetPortalChannelHealthEntries: Array<{
    companionId: string;
    isConnected: () => boolean | undefined;
  }> = channelSurfaces.discordAccounts?.map(account => ({
    companionId: account.companionId,
    isConnected: () => account.adapter.isConnected(),
  })) ?? (primaryDiscordCompanionId
    ? [{
        companionId: primaryDiscordCompanionId,
        isConnected: () => discord.isConnected(),
      }]
    : []);
  const telegramCompanionId = bootstrap.channelsConfig.telegram.companionId
    ?? (config.companionFleet?.companions.length === 1
      ? config.companionFleet.companions[0]?.companionId
      : undefined);
  if (telegram && telegramCompanionId) {
    fleetPortalChannelHealthEntries.push({
      companionId: telegramCompanionId,
      // Telegram currently exposes lifecycle state but no honest live
      // connectivity probe. Preserve that missing signal as unknown.
      isConnected: () => undefined,
    });
  }
  const fleetPortalChannelHealth = createGatewayFleetPortalChannelHealthSource(
    fleetPortalChannelHealthEntries,
  );
  const discordEvidenceLifecycle = fleetAuthPersistence?.discordEvidenceLifecycle;
  if (channelSurfaces.discordAccounts && discordEvidenceLifecycle) {
    for (const account of channelSurfaces.discordAccounts) {
      discordEvidenceObservers.register(account.companionId, account.adapter.discordEvidence);
      discordEvidenceLifecycle.registerCompanionEventSource(
        account.companionId,
        account.adapter.discordEvidence,
      );
    }
  } else if (discordEvidenceLifecycle && primaryDiscordCompanionId) {
    discordEvidenceObservers.register(primaryDiscordCompanionId, discord.discordEvidence);
    discordEvidenceLifecycle.registerCompanionEventSource(
      primaryDiscordCompanionId,
      discord.discordEvidence,
    );
  }

  log.info('Gateway audit persistence backend', {
    persistenceBackend: config.persistenceBackend,
  });

  // ── Create gateway server ──

  // Multi-account discord (W1-P2): one outbound dock per companionId so
  // agent-originated discord sends egress through their own bot identity only.
  const discordAccountDocks = channelSurfaces.discordAccounts
    ? new Map(channelSurfaces.discordAccounts.map(account => [account.companionId, account.adapter]))
    : undefined;

  // ── Inter-companion channel lane (sprint-10 W6) ──
  // Multi-companion only: the gateway owns cross-companion routing. Room
  // membership resolves from shared-schema presence; DM peers validate against
  // the fleet manifest. Flag-off, none of this exists and companion sends fail
  // closed at the RPC surface.
  let companionPresenceStore: PostgresCompanionPresenceStore | null = null;
  let icpAutonomyStore: PostgresIcpSharedAutonomyStore | null = null;
  let icpFatigueRegulationStore: PostgresIcpFatigueRegulationReservationStore | null = null;
  let icpInitiationPolicyAuthority: GatewayIcpLocalPolicyCoordinator | null = null;
  let fleetIcpPosture: GatewayFleetIcpPostureWiring | undefined;
  // One lazily-bound route to an authenticated companion agent's local
  // authorities (ICP policy, welfare grants). Bound once the gateway server
  // exists; every consumer is constructed before it and calls it later.
  let requestCompanionAuthorityAgent: (
    companionId: string,
    method: string,
    params: unknown,
  ) => Promise<unknown> = async () => {
    throw new Error('Companion authority routing is not ready');
  };
  let companionChannelLane: GatewayCompanionChannelLane | undefined;
  if (config.multiCompanion === true) {
    const databaseUrl = config.postgresDatabaseUrl?.trim();
    if (!databaseUrl) {
      throw new Error('Multi-companion inter-companion channels require config.postgresDatabaseUrl');
    }
    if (!config.companionFleet) {
      throw new Error('Multi-companion inter-companion channels require the companions.json fleet manifest');
    }
    if (!resolveFleetChargePolicy) {
      throw new Error('Multi-companion inter-companion channels require fleet charge-policy owners');
    }
    const companionFleet = config.companionFleet;
    const fleetCompanionIds = companionFleet.companions.map((entry) => entry.companionId);
    companionPresenceStore = await awaitPostgresStoreReadiness(
      'companion_presence',
      () => PostgresCompanionPresenceStore.connect(databaseUrl),
    );
    icpAutonomyStore = await awaitPostgresStoreReadiness(
      'icp_shared_autonomy',
      () => PostgresIcpSharedAutonomyStore.connect(databaseUrl, {
        knownCompanionIds: fleetCompanionIds,
      }),
    );
    icpFatigueRegulationStore = await awaitPostgresStoreReadiness(
      'icp_fatigue_reservations',
      () => PostgresIcpFatigueRegulationReservationStore.connect(databaseUrl),
    );
    const requiredFatigueRegulationStore = icpFatigueRegulationStore;
    const icpPosture = createGatewayFleetIcpPosture({
      fleetCompanionIds,
      sharedDatabaseUrl: databaseUrl,
      reportReadFailure: (error) => {
        log.warn('Fleet ICP posture read unavailable', {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    fleetIcpPosture = icpPosture;
    icpInitiationPolicyAuthority = new GatewayIcpLocalPolicyCoordinator({
      requestCompanionAgent: async (companionId, method, params) => (
        await icpPosture.policyOutcomes.observe(companionId, Date.now, async () => (
          await requestCompanionAuthorityAgent(companionId, method, params)
        ))
      ),
      readRelationshipPressure: async ({
        senderCompanionId,
        recipientCompanionId,
        nowMs,
      }) => {
        const regulation = resolveFleetChargePolicy(senderCompanionId)
          .fatigue.socialRegulation;
        const pressure = await requiredFatigueRegulationStore.readInitiationPressure({
          localCompanionId: senderCompanionId,
          peerCompanionId: recipientCompanionId,
          timestampMs: nowMs,
          relationshipPressureHalfLifeMs: regulation.relationshipPressureHalfLifeMs,
          relationshipPressureWindowMs: regulation.relationshipPressureWindowMs,
          unansweredAfterMs: regulation.unansweredInitiationAfterMs,
          declinedPressureUnits: regulation.declinedPressureUnits,
          deferredPressureUnits: regulation.deferredPressureUnits,
          unansweredPressureUnits: regulation.unansweredPressureUnits,
          mutualReplyAllowancePerSide: regulation.mutualReplyAllowancePerSide,
          mutualReplyPressureUnits: regulation.mutualReplyPressureUnits,
        });
        return pressure.relationshipPressure;
      },
      causalityAuthority: new RootBoundIcpInitiationCausalityAuthority(),
      reportUnavailable: ({ companionIds, operation, error }) => {
        log.warn('Companion-local ICP policy authority unavailable', {
          companionIds: companionIds.join(','),
          operation,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    companionChannelLane = new GatewayCompanionChannelLane({
      placesRegistry: placesRegistryConfig,
      presence: companionPresenceStore,
      fleetCompanionIds: new Set(fleetCompanionIds),
    });
    log.info('Inter-companion channel lane enabled', {
      fleetSize: companionFleet.companions.length,
      placeCount: placesRegistryConfig.places.length,
    });
  } else if (config.companionFleet) {
    fleetIcpPosture = createGatewayFleetIcpPosture({
      fleetCompanionIds: config.companionFleet.companions.map(entry => entry.companionId),
      reportReadFailure: () => undefined,
    });
  }

  // fxt1: gateway-side welfare grant verifier. Re-verifies a
  // caller-asserted `preemptionProtected` LLMWorkSpec against the background-work
  // store (`welfare_claimed = true AND state = 'running'`, owned by the
  // authenticated companion) before the gate honors it; the RPC handlers strip
  // the flag on any failure (fail closed → preemptable).
  //
  // psfn-framework-h248l.7: a FLEET verifies through each companion's own local
  // authority over the authenticated reverse-RPC channel. The gateway opens no
  // sibling background-work schema, needs no cross-tenant grant, and needs no
  // dedicated verifier credential at all — which is exactly what an isolated-role
  // topology can provide, and what the previous fleet-schema probe could not
  // (it went unavailable at readiness and silently stripped every sibling's
  // genuine welfare claim).
  //
  // psfn-framework-aqp2u: a SINGLE-companion gateway still reads its one shared
  // schema directly, and only through the dedicated least-privilege
  // welfare-verifier credential resolved from fleet-auth.json
  // (`welfareVerifier`), never the companion runtime URL. Absent that credential
  // ⇒ undefined ⇒ every asserted flag is stripped (honest degradation to FIFO).
  let welfareGrantVerifier: WelfareGrantVerifier | undefined;
  if (config.companionFleet) {
    welfareGrantVerifier = new CompanionAuthorityWelfareGrantVerifier({
      companionIds: new Set(
        config.companionFleet.companions.map(companion => companion.companionId),
      ),
      requestCompanionAgent: async (companionId, method, params) => (
        await requestCompanionAuthorityAgent(companionId, method, params)
      ),
    });
  } else {
    const welfareVerifierDatabaseUrl = fleetAuthSecrets?.database.welfareVerifierUrl?.trim();
    if (welfareVerifierDatabaseUrl) {
      const verifier = createWelfareGrantVerifier({
        databaseUrl: welfareVerifierDatabaseUrl,
        ...(config.postgresSchema?.trim()
          ? { postgresSchema: config.postgresSchema.trim() }
          : {}),
      });
      if (verifier) {
        welfareGrantVerifier = await awaitOptionalPostgresStoreReadiness(
          'welfare_grant_verifier',
          async () => {
            try {
              await verifier.assertReady();
              return verifier;
            } catch (error) {
              await verifier.close();
              throw error;
            }
          },
        );
      }
    }
  }

  const shardWorkloadRegistry = new ShardWorkloadRegistry();
  const roomReplyOutbound = createGatewayRoomReplyOutbound({
    multiCompanion: bootstrap.server.multiCompanion.enabled,
    targets: resolveRoomReplyOutboundTargets({
      multiCompanion: bootstrap.server.multiCompanion.enabled,
      ...(telegram ? { telegram } : {}),
      ...(telegramCompanionId ? { telegramCompanionId } : {}),
      externalAdapters: listExternalChannelAdapters(channelSurfaces.plugins),
    }),
  });
  const gateway = createGatewayServer({
    discordAdapter: discord,
    ...(telegram ? { telegramDock: telegram } : {}),
    roomReplyOutbound,
    ...(bootstrap.channelsConfig.telegram.operatorChatId
      ? { operatorTelegramChatId: bootstrap.channelsConfig.telegram.operatorChatId }
      : {}),
    ...(discordOperatorAlert ? { operatorDiscordDock: discordOperatorAlert.dock } : {}),
    ...(discordOperatorAlert
      ? { operatorDiscordChannelId: discordOperatorAlert.channelId }
      : {}),
    ...(discordAccountDocks ? { discordAccountDocks } : {}),
    ...(companionChannelLane ? { companionChannels: companionChannelLane } : {}),
    ...(icpAutonomyStore ? { icpAutonomyStore } : {}),
    ...(icpInitiationPolicyAuthority ? { icpInitiationPolicyAuthority } : {}),
    // Each companion is held to its own fleet release offset (m7jf2), the same
    // one its agent lanes apply, so the gateway never releases it earlier.
    sharedSatelliteQuietHoursAllows: (nowMs, companionId) => evaluateProactiveOutboundTimeGate({
      nowMs,
      quietHours: resolveCompanionOutwardQuietHours(companionId),
    }).allowed,
    ...(welfareGrantVerifier ? { welfareGrantVerifier } : {}),
    shardApprovalWorkloads: shardWorkloadRegistry,
    ...(fleetAuthPersistence?.contactLifecycleAuthority
      ? { contactLifecycleAuthority: fleetAuthPersistence.contactLifecycleAuthority }
      : {}),
    // The confirmation queue becomes visible on the Garden attention surface
    // (bead psfn-framework-wtw7l). Both halves of the flow live in this
    // process, so one ledger sees the enqueue and the resolution; routing keeps
    // the kind on `garden_only`, so adopting the plane pages nobody.
    confirmationEscalation: {
      plane: humanEscalationControlPlane,
      ledger: humanEscalationStore,
      // Rendered here rather than in the producer, because the producer must
      // not learn what a notice looks like. Unused while the owner file routes
      // this kind `garden_only`; an operator who reroutes it gets the entry id
      // and the page that owns its detail, never the request's own parameters.
      renderNotice: entry => ({
        sender: {
          kind: 'system' as const,
          provenance: 'system.approvals.confirmation_escalation',
        },
        title: 'Confirmation awaiting an operator',
        message: `Garden: /confirmations, confirmation ${entry.id}`,
      }),
    },
    // Late-bound: the relay is composed as soon as the gateway listens, before
    // any agent can ask.
    embodimentScreens: companionId => companionRelay.embodimentScreens(companionId),
  });
  requestCompanionAuthorityAgent = async (companionId, method, params) => (
    await gateway.requestCompanionAgent(companionId, method, params)
  );
  // The incident alert path becomes deliverable the moment the dispatcher does.
  gatewayIncidentAlertSink = { dispatch: params => gateway.notifyOperator(params) };
  const gatewayOperatorNotifier: NotificationPort = {
    notify: async (params) => {
      const result = await gateway.notifyOperator(params);
      const delivery = result.deliveries.find(candidate => candidate.status !== 'failed');
      if (!delivery || delivery.status === 'failed') {
        throw new Error('Operator alert delivery returned no successful sink');
      }
      return {
        status: delivery.status,
        topic: delivery.target ?? delivery.sink,
        ...(delivery.messageId ? { messageId: delivery.messageId } : {}),
      };
    },
  };
  const operatorAlertCompanionName = resolveCompanionNameFromConfig(config);
  const modelBudgetAlertStore = privilegedServices.modelUsageStore;
  if (!modelBudgetAlertStore) {
    throw new Error('Model budget operator alerts require durable model-usage persistence');
  }
  await modelBudgetAlertStore.waitUntilReady();
  eventBus.on(
    'model.budget.threshold_exceeded',
    createModelBudgetThresholdAlertHandler({
      notifier: gatewayOperatorNotifier,
      companionName: operatorAlertCompanionName,
      companionId: resolveCoreCompanionIdFromConfig(config),
      alertStore: modelBudgetAlertStore,
      recordDelivery: event => eventBus.emit('model.budget.alert_delivery', event),
    }),
  );
  eventBus.on(
    'backup.failed',
    createBackupFailureAlertHandler(gatewayOperatorNotifier, operatorAlertCompanionName),
  );
  eventBus.on(
    'schedule.task.failed',
    createScheduledTaskFailureAlertHandler(gatewayOperatorNotifier, operatorAlertCompanionName),
  );
  eventBus.on(
    'intake.quarantine.expired',
    createQuarantineExpiryAlertHandler(gatewayOperatorNotifier, operatorAlertCompanionName),
  );
  eventBus.on(
    'intake.screening.fail_closed',
    createRepeatedScreeningFailureAlertHandler({
      notifier: gatewayOperatorNotifier,
      companionName: operatorAlertCompanionName,
      failureThreshold: config.intakeScreeningFailureAlertThreshold,
    }),
  );
  const cogSecFindingRecorders = new Map<
    string,
    ReturnType<typeof createPostEscalationIncidentRecorder>
  >();
  const recordCogSecFinding = async (
    event: IntakeCogSecFindingEvent & { companionId?: string },
  ): Promise<void> => {
    const companion = event.companionId
      ? config.companionFleet?.companions.find(candidate => candidate.companionId === event.companionId)
      : undefined;
    const companionDataDir = companion?.companionDataDir
      ?? startupHydration.companionDataDir;
    const companionName = operatorAlertCompanionName;
    let record = cogSecFindingRecorders.get(companionDataDir);
    if (!record) {
      record = createPostEscalationIncidentRecorder({
        cogSecEvents: () => new CogSecEventStore(resolveCogSecEventsPath(companionDataDir)),
        notifier: gatewayOperatorNotifier,
        companionName,
      });
      cogSecFindingRecorders.set(companionDataDir, record);
    }
    await record(event);
  };
  eventBus.on('intake.screening.post_escalation', recordCogSecFinding);
  eventBus.on('intake.screening.inline_shadow_finding', recordCogSecFinding);
  const fleetAuthLifecycleCeremonies = fleetAuthPersistence?.createLifecycleCeremonies({
    read: async ({ companionId, contactId, providerSubjectId }) => {
      const result = await gateway.requestCompanionAgent<unknown>(
        companionId,
        'contact.authority.snapshot',
        { contactId, providerSubjectId },
      );
      return result === null
        ? undefined
        : parseVerifiedDiscordContactAuthoritySnapshot(result);
    },
  });
  const detachTurnPerformanceForwarder = attachGatewayTurnPerformanceForwarder({
    eventBus,
    gateway,
    log,
  });
  const {
    apiHost,
    apiPort,
    adminHost,
    adminPort,
  } = resolveGatewayApiSurfaceBindings(process.env);
  const voiceSurfaces = await createGatewayVoiceSurfaces({
    config,
    eventBus,
    gateway,
    discord,
    eligibilityGate,
    log,
  });
  // htm9.16: companion-initiated block gate. The block list is a system-owned,
  // reversible store the agent-side contact tool writes; the gateway reads it to
  // drop blocked DMs before they cross the RPC boundary. Soft blocks emit an
  // operator-visible cogsec event on each enforcement.
  const contactBlockGate = createGatewayContactBlockGate({
    blockList: new ContactBlockListStore(
      resolveContactBlockListPath(startupHydration.companionDataDir),
    ),
    cogSecEvents: new CogSecEventStore(
      resolveCogSecEventsPath(startupHydration.companionDataDir),
    ),
    log,
  });
  wireGatewayChannelMessages({
    discord,
    ...(channelSurfaces.discordAccounts
      ? { discordAccounts: channelSurfaces.discordAccounts }
      : {}),
    telegram,
    plugins: channelSurfaces.plugins,
    gateway,
    serializeMessage,
    blockGate: contactBlockGate,
  });

  // ── Start everything ──

  await initGatewayChannelSurfaces(channelSurfaces);
  const postgresReadiness = await sealPostgresStoreReadinessBeforeReady();
  if (postgresReadiness.degraded.length > 0) {
    log.warn('Optional PostgreSQL stores degraded at gateway startup', {
      stores: postgresReadiness.degraded.map(entry => entry.store).join(','),
      mismatches: postgresReadiness.degraded.map(entry => entry.mismatch).join('; '),
    });
  }
  gateway.start();
  healthDetectorScheduler.start();
  fleetAuthBackupScheduler?.start();
  // Companion event relay (w9hj.1): fan-out hub for redacted operational
  // events. Approval events arrive on the gateway bus from the confirmation
  // queue; tool/artifact events arrive from the agent over
  // `companion.event.publish` and are re-published on the same bus.
  const companionRelay = new CompanionEventRelay({
    eventBus,
    approvalBindingOf: (approvalId) => gateway.approvalOwnerOfConfirmation(approvalId),
    ...(config.companionId ? { defaultCompanionId: config.companionId } : {}),
    ...(config.companionFleet
      ? {
        previewRootByCompanionId: Object.fromEntries(config.companionFleet.companions.map(companion => [
          companion.companionId,
          resolvePersonalImagesDir(companion.personalWorkspacePath),
        ])),
      }
      : { previewRoots: [resolvePersonalImagesDir(bootstrap.workspaceRoot)] }),
  });

  const hubDeviceAssertionVerifier = resolveGatewayHubDeviceAssertionVerifier({
    ...(fleetAuthPersistence ? { fleetAuthVerifier: fleetAuthPersistence } : {}),
    ...(standaloneHubDeviceAssertions ? { standalone: standaloneHubDeviceAssertions } : {}),
    sessionPepper: () => resolveHubDeviceAssertionAuditPepper({
      env,
      ...(config.credentialVault ? { credentialVault: config.credentialVault } : {}),
      sessionHmacKeyring: bootstrap.server.sessionHmacKeyring,
    }),
    warn: (message, details) => log.warn(message, details),
    info: (message, details) => log.info(message, details),
  });
  const apiServer = await startOptionalGatewayApiServer({
    apiHost,
    apiPort,
    adminHost,
    adminPort,
    config,
    env: process.env,
    eligibilityGate,
    gateway,
    multiCompanion: bootstrap.server.multiCompanion.enabled,
    channelsConfig: bootstrap.channelsConfig,
    externalChannelAdapters: listExternalChannelAdapters(channelSurfaces.plugins),
    fleetPortalChannelHealth,
    ...(fleetIcpPosture ? { fleetPortalIcpPosture: fleetIcpPosture.source } : {}),
    ...(config.fleetAuth && config.companionFleet
      ? {
          fleetLifecycle: createGatewayFleetLifecycle({
            systemDataDir: startupHydration.pathSnapshot.systemDataDir,
            runtimeRootDir: startupHydration.pathSnapshot.runtimePathLayout.runtimeRootDir,
            env: process.env,
            fleetAuthConfig: config.fleetAuth,
          }),
        }
      : {}),
    satelliteRegistryProvider: () => loadSatelliteRegistryConfig(
      startupHydration.pathSnapshot.systemDataDir,
    ),
    // htm9.9: voice transcripts are screened as 'audio_transcript' intake.
    intakeScreeningMode: privilegedCore.intakeScreening.globalMode,
    intakeScreening: bootstrap.server.multiCompanion.enabled
      ? null
      : privilegedCore.intakeScreening.screeningFor(),
    ...(bootstrap.server.multiCompanion.enabled
      ? {
          intakeScreeningForCompanion: (companionId: string) =>
            privilegedCore.intakeScreening.screeningFor(companionId),
        }
      : {}),
    companionRelay: {
      relay: companionRelay,
      approvals: {
        resolve: (params) => gateway.resolveCompanionApproval(params),
        findHistory: (id) => gateway.findConfirmationHistoryEntry(id),
        ownerOf: (id) => gateway.ownerOfConfirmation(id),
      },
      audit: (entry) => gateway.recordCompanionAuditSummary(entry),
    },
    ...(privilegedServices.modelUsageStore
      ? { fleetModelUsage: privilegedServices.modelUsageStore }
      : {}),
    ...(fleetAuthPersistence
      ? {
          fleetAuthBroker: fleetAuthPersistence.broker,
          fleetAuthEscalation: fleetAuthPersistence.escalation,
          fleetAuthTrustedHostRecovery: fleetAuthPersistence.trustedHostRecovery,
          ...(fleetAuthLifecycleCeremonies ? { fleetAuthLifecycleCeremonies } : {}),
          fleetAuthOperatorAccountAuthority: fleetAuthPersistence.operatorAccountAuthority,
          fleetAuthChildAssertions: fleetAuthPersistence.childAssertions,
          fleetAuthRequestCapabilities: fleetAuthPersistence.requestCapabilities,
          fleetAuthRequestCapabilityVerifier: fleetAuthPersistence.requestCapabilityVerifier,
          fleetAuthRequestCapabilityReplay: fleetAuthPersistence.requestCapabilityReplay,
          fleetAuthGardenDoorAuthorizationAudit:
            fleetAuthPersistence.gardenDoorAuthorizationAudit,
          fleetPortalAuthorization: fleetAuthPersistence.portalAuthorization,
        }
      : {}),
    // The Hub device assertion verifier is independent of fleet auth: with
    // fleet-auth.json it is the Postgres-backed fleet verifier, otherwise the
    // standalone ring from satellites.json / PSFN_HUB_DEVICE_ASSERTIONS_PATH
    // (psfn-framework-n66dn.2). The API surface wires Hub device ingress
    // whenever a verifier exists.
    ...(hubDeviceAssertionVerifier ? { hubDeviceAssertionVerifier } : {}),
  });
  await voiceSurfaces.start();
  await startGatewayChannelSurfaces(channelSurfaces, bootstrap, log);

  log.info(`Ready — gateway RPC listening on ${formatGatewayRpcEndpoint(bootstrap.gatewayRpcEndpoint)}`);
  log.info(`Workspace: ${bootstrap.workspaceRoot}`);

  // ── Graceful shutdown ──

  let stopPromise: Promise<void> | null = null;
  const stop = async (): Promise<void> => {
    if (stopPromise) {
      await stopPromise;
      return;
    }

    stopPromise = (async () => {
      await runShutdownSequence([
        // First: an agent that got in now would be cut off a few seconds later, with a message in hand.
        { step: 'stop accepting agent connections', action: () => gateway.stopAcceptingAgents() },
        { step: 'stop debug observer', action: () => stopDebugObserver() },
        { step: 'stop model price refresh', action: () => modelPriceBook.stop() },
        { step: 'stop runtime health watchdog', action: () => healthDetectorScheduler.stop() },
        ...(fleetAuthBackupScheduler
          ? [{
            step: 'stop fleet auth backup scheduler',
            action: async () => { await fleetAuthBackupScheduler.stop(); },
          }]
          : []),
        { step: 'stop turn performance forwarder', action: () => detachTurnPerformanceForwarder() },
        { step: 'stop companion event relay', action: () => companionRelay.stop() },
        { step: 'stop public api server', action: () => apiServer?.stop() },
        { step: 'stop voice surfaces', action: () => voiceSurfaces.stop() },
        { step: 'stop gateway server', action: () => gateway.stop() },
        { step: 'close welfare grant verifier', action: async () => { await welfareGrantVerifier?.close(); } },
        { step: 'close companion presence reader', action: async () => { await companionPresenceStore?.close(); } },
        { step: 'close ICP autonomy store', action: async () => { await icpAutonomyStore?.close(); } },
        { step: 'close ICP fatigue regulation store', action: async () => { await icpFatigueRegulationStore?.close(); } },
        { step: 'close ICP initiation policy authority', action: async () => { await icpInitiationPolicyAuthority?.close(); } },
        { step: 'close fleet ICP posture reader', action: async () => { await fleetIcpPosture?.close(); } },
        { step: 'close fleet auth persistence', action: async () => { await fleetAuthPersistence?.close(); } },
        { step: 'stop channel adapters', action: () => stopGatewayChannelSurfaces(channelSurfaces) },
        { step: 'stop models.json reload watcher', action: () => modelsOwnerFileReload.close() },
        { step: 'dispose intake screening', action: () => privilegedCore.intakeScreening.dispose() },
        {
          step: 'finish open usage bookings',
          action: async () => {
            const open = await privilegedServices.modelUsageStore?.finishOpenBookings(BOOKING_SHUTDOWN_GRACE_MS);
            if (open) log.error('Stopping with usage bookings that are not written', { open });
          },
        },
        { step: 'stop runtime incident alerts', action: () => detachIncidentAlerts() },
        { step: 'stop runtime health stream', action: () => detachHealthEventStream() },
        { step: 'close runtime health stream', action: async () => { await healthEventStore.close(); } },
        {
          step: 'close human escalation ledger',
          action: async () => { await humanEscalationStore.close(); },
        },
        {
          step: 'write open audit rows',
          action: () => privilegedCore.auditStore.close(OBSERVATION_SHUTDOWN_GRACE_MS),
        },
        { step: 'close PostgreSQL pool owner', action: () => postgresPoolOwner.close() },
      ], log);
      log.info('Stopped');
      closeOperationalLogPersistence();
    })();

    await stopPromise;
  };

  const shutdown = createSignalShutdownHandler({
    logger: log,
    runGracefulShutdown: stop,
    exit: (code) => { process.exit(code); },
    forceExitTimeoutMs: bootstrap.shutdownForceExitTimeoutMs,
  });

  installSignalHandlers(shutdown, log);

  registerProcessErrorHandlers({
    logger: log,
    backgroundFailureEscalationThreshold: config.backgroundFailureEscalationThreshold,
    requestShutdown: () => {
      void shutdown('uncaughtException').catch(() => process.exit(1));
    },
  });
}

// Serialize SubstrateMessage for JSON transport (Date → ISO string)
function serializeMessage(msg: SubstrateMessage): Record<string, unknown> {
  return {
    ...msg,
    timestamp: msg.timestamp instanceof Date ? msg.timestamp.toISOString() : msg.timestamp,
  };
}

export function start(): void {
  runWithPostgresPoolOwner(postgresPoolOwner, main).catch(async (err) => {
    log.error(FATAL_ERROR_MESSAGE, { error: err });
    await postgresPoolOwner.close().catch(() => undefined);
    process.exit(1);
  });
}

refuseDirectStart();
