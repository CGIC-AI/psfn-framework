import { CAPABILITY_TIER_VALUES } from '../capabilities/tiers.js';
import { CHANNELS_FILE_NAME } from '../../shared/contracts/channel-prompt-port.js';
import {
  RUNTIME_SETTINGS_KEYS,
  SETTINGS_FILE_NAME,
  SETTINGS_VALIDATION,
  type RuntimeSettingKey,
} from '../settings.js';
import { BACKUP_FILE_NAME } from './backup-config.js';
import { CAPABILITY_TIER_FILE_NAME } from './capability-tier-config.js';
import { CHARGE_POLICY_FILE_NAME } from './charge-policy-config.js';
import { INTAKE_POLICY_FILE_NAME } from './intake-policy-config.js';
import { MCP_SERVERS_FILE_NAME } from './mcp-servers-config.js';
import { AUTOMATA_FILE_NAME } from './automata-policy-config.js';
import { PARTNER_AFFECT_SHADOW_FILE_NAME } from './partner-affect-shadow-config.js';
import { MODELS_FILE_NAME } from './models-config.js';
import { PROVIDERS_FILE_NAME } from './providers-config.js';
import { SCHEDULER_FILE_NAME } from './scheduler-config.js';
import { SKILLS_FILE_NAME } from './skills-config.js';
import { TRUST_POLICY_FILE_NAME } from './trust-policy-config.js';
import { isCompanionSettingsOverlayKey } from './settings-overlay.js';
import {
  FAL_CREATE_MODELS,
  FAL_EDIT_MODELS,
  IMAGE_PROVIDER_VALUES,
} from '../../shared/contracts/image-config-contracts.js';

export const IMPORT_PROCESSING_ROUTE_MODE_VALUES = [
  'background',
  'openrouter_zdr',
  'local_endpoint',
] as const;

export const SESSION_RESTART_BEHAVIOR_VALUES = [
  'reuse_latest_session',
  'new_session',
] as const;

export const ACTIVE_MEMORY_RETRIEVAL_MODE_VALUES = [
  'background',
  'inline',
] as const;

export type SettingsSubsystemId =
  | 'runtime'
  | 'models'
  | 'providers'
  | 'scheduler'
  | 'capabilities'
  | 'chargePolicy'
  | 'skills'
  | 'trustPolicy'
  | 'intakePolicy'
  | 'partnerAffectShadow'
  | 'backup'
  | 'channels'
  | 'automataPolicy'
  | 'mcp';

export type SettingsFieldType =
  | 'string'
  | 'boolean'
  | 'integer'
  | 'number'
  | 'string_array'
  | 'enum'
  | 'object';

/**
 * Owner files whose WHOLE file is rooted per-companion (companionDataDir) rather
 * than cluster-global (systemDataDir). Distinct from settings.overlay.json keys
 * (dnll.1), which override individual settings.json fields: these relocate the
 * entire owner file. capability-tier.json is per-companion (dnll.2);
 * scheduler.json (circadian cadence, rest window, morning wake, freeTime,
 * sleepConsolidation) is per-companion (dnll.3); charge-policy.json is
 * per-companion so fatigue and charge budgets share the companion ledger root
 * (dnll.8); skills.json is per-companion so enabled sets remain individuated
 * while operator-owned (dnll.9); partner-affect-shadow.json is per-companion so
 * one companion cannot inherit another companion's co-emotion subject or policy.
 */
export const PER_COMPANION_OWNER_FILES: ReadonlySet<string> = new Set<string>([
  CAPABILITY_TIER_FILE_NAME,
  SCHEDULER_FILE_NAME,
  CHARGE_POLICY_FILE_NAME,
  SKILLS_FILE_NAME,
  PARTNER_AFFECT_SHADOW_FILE_NAME,
]);

/** Ownership scope for a whole owner file, derived from its rooting. */
export function ownerFileScope(ownerFile: string): SettingsFieldScope {
  return PER_COMPANION_OWNER_FILES.has(ownerFile) ? 'perCompanion' : 'global';
}

export interface SettingsContractSubsystem {
  id: SettingsSubsystemId;
  ownerFile: string;
  mode: 'structured' | 'raw_only';
  /**
   * Whether this subsystem's owner file is rooted per-companion or cluster-global
   * (bead dnll.2). Must equal {@link ownerFileScope}(ownerFile); the settings
   * contract guard enforces the consistency.
   */
  scope: SettingsFieldScope;
}

/**
 * Cluster-global vs per-companion ownership scope for a settings field
 * (bead dnll.1). `perCompanion` keys may be overridden by a companion's
 * `settings.overlay.json`; `global` keys are shared across the whole fleet.
 */
export type SettingsFieldScope = 'global' | 'perCompanion';

export interface SettingsContractField {
  key: string;
  ownerSubsystem: SettingsSubsystemId;
  ownerFile: string;
  type: SettingsFieldType;
  scope: SettingsFieldScope;
  minimum?: number;
  maximum?: number;
  enumValues?: string[];
  deprecated?: boolean;
  /** True when a saved change is used only after a restart (see SETTINGS_SAVE_EFFECT). */
  restartRequired?: boolean;
}

export interface SettingsContractData {
  schemaVersion: 1;
  subsystems: Record<SettingsSubsystemId, SettingsContractSubsystem>;
  fields: Record<string, SettingsContractField>;
}

function rawOnlySubsystem<Id extends SettingsSubsystemId>(
  id: Id,
  ownerFile: string,
): SettingsContractSubsystem & { id: Id } {
  return { id, ownerFile, mode: 'raw_only', scope: ownerFileScope(ownerFile) };
}

export const SETTINGS_SUBSYSTEMS: Record<SettingsSubsystemId, SettingsContractSubsystem> = {
  runtime: {
    id: 'runtime',
    ownerFile: SETTINGS_FILE_NAME,
    mode: 'structured',
    scope: ownerFileScope(SETTINGS_FILE_NAME),
  },
  models: {
    id: 'models',
    ownerFile: MODELS_FILE_NAME,
    mode: 'structured',
    scope: ownerFileScope(MODELS_FILE_NAME),
  },
  providers: {
    id: 'providers',
    ownerFile: PROVIDERS_FILE_NAME,
    mode: 'raw_only',
    scope: ownerFileScope(PROVIDERS_FILE_NAME),
  },
  scheduler: {
    id: 'scheduler',
    ownerFile: SCHEDULER_FILE_NAME,
    mode: 'structured',
    scope: ownerFileScope(SCHEDULER_FILE_NAME),
  },
  capabilities: {
    id: 'capabilities',
    ownerFile: CAPABILITY_TIER_FILE_NAME,
    mode: 'structured',
    scope: ownerFileScope(CAPABILITY_TIER_FILE_NAME),
  },
  chargePolicy: {
    id: 'chargePolicy',
    ownerFile: CHARGE_POLICY_FILE_NAME,
    mode: 'raw_only',
    scope: ownerFileScope(CHARGE_POLICY_FILE_NAME),
  },
  skills: {
    id: 'skills',
    ownerFile: SKILLS_FILE_NAME,
    mode: 'raw_only',
    scope: ownerFileScope(SKILLS_FILE_NAME),
  },
  trustPolicy: {
    id: 'trustPolicy',
    ownerFile: TRUST_POLICY_FILE_NAME,
    mode: 'raw_only',
    scope: ownerFileScope(TRUST_POLICY_FILE_NAME),
  },
  intakePolicy: {
    id: 'intakePolicy',
    ownerFile: INTAKE_POLICY_FILE_NAME,
    mode: 'raw_only',
    scope: ownerFileScope(INTAKE_POLICY_FILE_NAME),
  },
  partnerAffectShadow: {
    id: 'partnerAffectShadow',
    ownerFile: PARTNER_AFFECT_SHADOW_FILE_NAME,
    mode: 'raw_only',
    scope: ownerFileScope(PARTNER_AFFECT_SHADOW_FILE_NAME),
  },
  backup: {
    id: 'backup',
    ownerFile: BACKUP_FILE_NAME,
    mode: 'raw_only',
    scope: ownerFileScope(BACKUP_FILE_NAME),
  },
  channels: {
    id: 'channels',
    ownerFile: CHANNELS_FILE_NAME,
    mode: 'raw_only',
    scope: ownerFileScope(CHANNELS_FILE_NAME),
  },
  automataPolicy: rawOnlySubsystem('automataPolicy', AUTOMATA_FILE_NAME),
  mcp: {
    id: 'mcp',
    ownerFile: MCP_SERVERS_FILE_NAME,
    mode: 'raw_only',
    scope: ownerFileScope(MCP_SERVERS_FILE_NAME),
  },
};

export const SETTINGS_OWNER_FILE_BY_FIELD = new Map<string, string>([
  // Canonical model settings are owned by models.json (registry-backed).
  ['primaryModel', MODELS_FILE_NAME],
  ['primaryProvider', MODELS_FILE_NAME],
  ['primaryMaxTokens', MODELS_FILE_NAME],
  ['extractionModel', MODELS_FILE_NAME],
  ['extractionProvider', MODELS_FILE_NAME],
  ['extractionMaxTokens', MODELS_FILE_NAME],
  ['modelCatalog', MODELS_FILE_NAME],
  ['modelRoleAssignments', MODELS_FILE_NAME],
  ['modelRoster', MODELS_FILE_NAME],
  ['backgroundMaintenanceIntervalMs', SCHEDULER_FILE_NAME],
  ['icpAutonomyEnabled', SCHEDULER_FILE_NAME],
  ['episodicProcessingEnabled', SCHEDULER_FILE_NAME],
  ['episodicProcessingRestWindowStartLocalTime', SCHEDULER_FILE_NAME],
  ['episodicProcessingRestWindowEndLocalTime', SCHEDULER_FILE_NAME],
  ['episodicProcessingRestWindowTimeZone', SCHEDULER_FILE_NAME],
  ['episodicProcessingInactivityThresholdMinutes', SCHEDULER_FILE_NAME],
  ['episodeSynthesisDaytimeSlots', SCHEDULER_FILE_NAME],
  ['episodeSynthesisTimezone', SCHEDULER_FILE_NAME],
  ['episodeSynthesisTurnThreshold', SCHEDULER_FILE_NAME],
  ['capabilityTier', CAPABILITY_TIER_FILE_NAME],
  ['customTokens', CAPABILITY_TIER_FILE_NAME],
  ['disabledTools', CAPABILITY_TIER_FILE_NAME],
]);

const SETTINGS_OWNER_SUBSYSTEM_BY_FIELD = new Map<string, SettingsSubsystemId>([
  ['primaryModel', 'models'],
  ['primaryProvider', 'models'],
  ['primaryMaxTokens', 'models'],
  ['extractionModel', 'models'],
  ['extractionProvider', 'models'],
  ['extractionMaxTokens', 'models'],
  ['modelCatalog', 'models'],
  ['modelRoleAssignments', 'models'],
  ['modelRoster', 'models'],
  ['backgroundMaintenanceIntervalMs', 'scheduler'],
  ['icpAutonomyEnabled', 'scheduler'],
  ['episodicProcessingEnabled', 'scheduler'],
  ['episodicProcessingRestWindowStartLocalTime', 'scheduler'],
  ['episodicProcessingRestWindowEndLocalTime', 'scheduler'],
  ['episodicProcessingRestWindowTimeZone', 'scheduler'],
  ['episodicProcessingInactivityThresholdMinutes', 'scheduler'],
  ['episodeSynthesisDaytimeSlots', 'scheduler'],
  ['episodeSynthesisTimezone', 'scheduler'],
  ['episodeSynthesisTurnThreshold', 'scheduler'],
  ['capabilityTier', 'capabilities'],
  ['customTokens', 'capabilities'],
  ['disabledTools', 'capabilities'],
]);

export const SETTINGS_BOOLEAN_FIELDS = new Set<string>([
  'adaptiveContextBudgetsEnabled',
  'wikiRetrievalEnabled',
  'sessionMirrorEnabled',
  'importProcessingStrictPolicy',
  'webFetchAllowHttp',
  'webFetchAllowInternalNetwork',
  'homeAssistantEnabled',
  'telegramEnabled',
  'moaEnabled',
  'memoryExtractionTelemetryEnabled',
  'memoryRetrievalTelemetryEnabled',
  'profileSynthesisEnabled',
  'icpAutonomyEnabled',
  'episodicProcessingEnabled',
  'voiceEnabled',
]);

export const SETTINGS_STRING_ARRAY_FIELDS = new Set<string>([
  'openRouterProviderOrder',
  'webFetchDomainAllowlist',
  'webFetchTlsCaCertPaths',
  'promotedExtendedTools',
  'moaReferenceModels',
  'customTokens',
  'disabledTools',
  'episodeSynthesisDaytimeSlots',
]);

const SETTINGS_INTEGER_FIELDS = new Set<string>([
  'primaryMaxTokens',
  'extractionMaxTokens',
  'sessionHistoryBudgetPct',
  'memoryRetrievalBudgetPct',
  'wikiRetrievalChatTokenCap',
  'wikiRetrievalGroupTokenCap',
  'wikiRetrievalFocusTokenCap',
  'sessionMirrorMaxChars',
  'sessionMirrorActiveWindowMs',
  'continuityMessageLimit',
  'extractionInterval',
  'backgroundMaintenanceIntervalMs',
  'episodicProcessingInactivityThresholdMinutes',
  'episodeSynthesisTurnThreshold',
  'extractionThresholdPct',
  'compactionThresholdPct',
  'observationMaskingWindow',
  'compactionEmotionalSalienceThresholdPct',
  'backgroundFailureEscalationThreshold',
  'healthEventStreamMaxRows',
  'operationalMetadataRetentionDays',
  'postgresStoreReadinessRetryAttempts',
  'postgresStoreReadinessRetryBackoffMs',
  'custodySnapshotRetentionDays',
  'sharedWorkspaceListPageSize',
  'sharedWorkspaceListPageBytes',
  'memoryExtractionMaxWrites',
  'memoryRefreshFailureAlertThreshold',
  'activeMemoryInlineBudgetMs',
  'intakeScreeningFailureAlertThreshold',
  'profileSynthesisRefreshIntervalMs',
  'profileSynthesisCooldownMs',
  'profileSynthesisMinWrites',
  'profileSynthesisSourceMemoryLimit',
  'profileSynthesisMinSourceMemories',
  'analysisWorkbenchMaxTokens',
  'analysisWorkbenchMaxWallTimeMs',
  'analysisWorkbenchDirectResponseTimeoutMs',
  'analysisWorkbenchMaxSubQueries',
  'analysisWorkbenchMaxIterations',
  'analysisWorkbenchExecutionTimeoutMs',
  'analysisWorkbenchOutputTruncation',
  'fsReadMaxBytes',
  'retryMaxAttempts',
  'retryBaseDelayMs',
  'embeddingDims',
  'embeddingApiDims',
  'discordTriggerListenWindowMs',
  'voiceSessionTimeoutMs',
  'voiceMaxFrameBytes',
  'voiceMaxPendingFrames',
  'subagentMaxConcurrent',
  'shardMaxConcurrent',
  'shardHeartbeatStaleAfterMs',
  'shardHeartbeatDisconnectAfterMs',
  'satelliteHeartbeatStaleAfterMs',
  'documentIngestMaxBytes',
  'documentIngestTextMaxBytes',
  'documentIngestPromptChars',
  'documentIngestSidecarChars',
  'ledgerReadChunkBytes',
  'ledgerReadMaxRowBytes',
  'ledgerReadYieldRows',
  'sessionTombstoneAuthorityOwners',
  'imageFalTimeoutMs',
  'imageFalPollIntervalMs',
  'imageComfyTimeoutMs',
  'imageComfyPollIntervalMs',
  'obsidianTimeoutMs',
  'moaMaxRounds',
  'moaMaxTokensPerRound',
  'moaTimeoutMs',
]);

const SETTINGS_NUMBER_FIELDS = new Set<string>([
  'memoryExtractionMinImportance',
  'memoryExtractionMinConfidence',
  'memoryExtractionMinNovelty',
  'moodCongruenceWeight',
  'memoryExtractionEmotionalIntensityWeight',
  'wikiRetrievalSimilarityThreshold',
  'wikiRetrievalGroupSimilarityThreshold',
  'profileSynthesisMinImportance',
  'profileSynthesisMinConfidence',
  'profileSynthesisMinNovelty',
]);

const SETTINGS_OBJECT_FIELDS = new Set<string>([
  'modelPurposeSelection',
  'memoryRetrievalPolicy',
  'biographicalDepthPolicy',
  'biographicalCandidatePolicy',
  'memoryDeletionPolicy',
  'memoryPresentationProfile',
  'compositionalPolicy',
  'groupMemory',
  'emotionScoping',
  'narrativeEmotionAppraisal',
  'observerEvalSidecar',
  'emosimProactivity',
  'sessionTailCache',
  'imageWorkflows',
  'modelCatalog',
  'modelRoleAssignments',
  'modelRoster',
  'sessionMirrorChannelOverrides',
  'wikiStartupHydration',
  'lifecycleKubernetes',
  'cogSecPersonaConformance',
  'voiceReplySegmenter',
  'wyomingShardRouting',
  'shardToolsets',
  'shellExec',
  'decisionBackend',
  'reasoningEffort',
]);

const DEPRECATED_SETTINGS_FIELDS = new Set<string>([
  'salienceDecayIntervalMs',
  // Canonical model registry is models.json-backed; these are compatibility projections.
  'primaryModel',
  'primaryProvider',
  'primaryMaxTokens',
  'extractionModel',
  'extractionProvider',
  'extractionMaxTokens',
  'modelRoleAssignments',
  'modelRoster',
]);

/** The keys of settings.json: the runtime keys without those another owner file holds. */
export type SettingsFileKey = Exclude<
  RuntimeSettingKey,
  | 'primaryModel'
  | 'primaryProvider'
  | 'primaryMaxTokens'
  | 'extractionModel'
  | 'extractionProvider'
  | 'extractionMaxTokens'
  | 'capabilityTier'
>;

/**
 * What a saved settings.json change does to the processes that are already running (bead
 * psfn-framework-7e2ms). The gateway, the companion and the Garden each hold their own copy of
 * the settings, so every key needs a decision; one without it fails the type check and
 * `verify:settings-contract`.
 *
 * - `live`: every reader takes the value from the companion's config when it needs it. The Garden
 *   runs in the same process and puts a saved value there.
 * - `file`: the file itself is what counts, so no running process can be behind it.
 * - `restart`: the gateway reads the key, or something is built from it at startup. One such
 *   reader is enough, even when the others would take a new value at once.
 */
export const SETTINGS_SAVE_EFFECT = {
  // Turn context, history and compaction
  activeMemoryInlineBudgetMs: 'live',
  activeMemoryRetrievalMode: 'live',
  adaptiveContextBudgetsEnabled: 'live',
  compactionEmotionalSalienceThresholdPct: 'live',
  compactionThresholdPct: 'live',
  continuityMessageLimit: 'live',
  memoryRetrievalBudgetPct: 'live',
  observationMaskingWindow: 'live',
  reasoningEffort: 'live',
  sessionHistoryBudgetPct: 'live',
  sessionMirrorActiveWindowMs: 'live',
  sessionMirrorChannelOverrides: 'live',
  sessionMirrorEnabled: 'live',
  sessionMirrorMaxChars: 'live',
  // Memory
  biographicalCandidatePolicy: 'live',
  extractionInterval: 'live',
  extractionThresholdPct: 'live',
  memoryDeletionPolicy: 'live',
  memoryExtractionEmotionalIntensityWeight: 'live',
  memoryExtractionMaxWrites: 'live',
  memoryExtractionMinConfidence: 'live',
  memoryExtractionMinImportance: 'live',
  memoryExtractionMinNovelty: 'live',
  memoryExtractionTelemetryEnabled: 'live',
  memoryPresentationProfile: 'live',
  memoryRetrievalTelemetryEnabled: 'live',
  profileSynthesisCooldownMs: 'live',
  profileSynthesisEnabled: 'live',
  profileSynthesisMinConfidence: 'live',
  profileSynthesisMinImportance: 'live',
  profileSynthesisMinNovelty: 'live',
  profileSynthesisMinSourceMemories: 'live',
  profileSynthesisMinWrites: 'live',
  profileSynthesisRefreshIntervalMs: 'live',
  profileSynthesisSourceMemoryLimit: 'live',
  wikiRetrievalChatTokenCap: 'live',
  wikiRetrievalEnabled: 'live',
  wikiRetrievalFocusTokenCap: 'live',
  wikiRetrievalGroupSimilarityThreshold: 'live',
  wikiRetrievalGroupTokenCap: 'live',
  wikiRetrievalSimilarityThreshold: 'live',
  // Mixture of agents, shards, tools, disclosure checks
  cogSecPersonaConformance: 'live',
  moaAggregatorModel: 'live',
  moaEnabled: 'live',
  moaMaxRounds: 'live',
  moaMaxTokensPerRound: 'live',
  moaReferenceModels: 'live',
  moaTimeoutMs: 'live',
  promotedExtendedTools: 'live',
  shardToolsets: 'live',
  // Image choices: the companion sends them to the gateway with each request
  imageFalCreateModel: 'live',
  imageFalEditModel: 'live',
  imageProvider: 'live',
  imageSelfieEditModel: 'live',

  // The Garden page takes the theme from the settings API, which reads the file
  uiThemeId: 'file',
  // Nothing reads it any more
  chatApiBaseUrl: 'file',

  // Read in several places, and at least one of them keeps its startup value
  activeTimezone: 'restart', // the companion's clock changes at once, the gateway's does not
  biographicalDepthPolicy: 'restart', // refresh schedule
  compositionalPolicy: 'restart', // analysis workbench and post-turn work
  emosimProactivity: 'restart', // observer sidecar
  memoryRetrievalPolicy: 'restart', // session search limit
  modelPurposeSelection: 'restart', // gateway client and the gateway's intake screeners
  // Gateway: decisions, model routing, imports
  decisionBackend: 'restart',
  embeddingApiDims: 'restart',
  embeddingApiModel: 'restart',
  embeddingApiUrl: 'restart',
  embeddingDims: 'restart',
  embeddingModel: 'restart',
  embeddingOllamaUrl: 'restart',
  embeddingProvider: 'restart',
  importProcessingLocalEndpointUrl: 'restart',
  importProcessingLocalModel: 'restart',
  importProcessingRouteMode: 'restart',
  importProcessingStrictPolicy: 'restart',
  openRouterModelsApiUrl: 'restart',
  openRouterProviderOrder: 'restart',
  transformersCacheDir: 'restart',
  transformersModel: 'restart',
  // Gateway: tools, files and network
  documentIngestMaxBytes: 'restart',
  documentIngestPromptChars: 'restart',
  documentIngestSidecarChars: 'restart',
  documentIngestTextMaxBytes: 'restart',
  homeAssistantEnabled: 'restart',
  obsidianCliPath: 'restart',
  obsidianTimeoutMs: 'restart',
  obsidianVaultName: 'restart',
  shellExec: 'restart',
  webFetchAllowHttp: 'restart',
  webFetchAllowInternalNetwork: 'restart',
  webFetchDomainAllowlist: 'restart',
  webFetchTlsCaCertPaths: 'restart',
  // Gateway: image providers
  comfyUiBaseUrl: 'restart',
  imageComfyPollIntervalMs: 'restart',
  imageComfyTimeoutMs: 'restart',
  imageFalPollIntervalMs: 'restart',
  imageFalTimeoutMs: 'restart',
  imageWorkflows: 'restart',
  // Gateway: channels and voice
  deepgramListenEndpoint: 'restart',
  deepgramModel: 'restart',
  deepgramSttEndpoint: 'restart',
  discordTriggerListenWindowMs: 'restart',
  discordTriggerReactions: 'restart',
  discordTriggerWords: 'restart',
  echoTtsPreset: 'restart',
  echoTtsUrl: 'restart',
  echoTtsVoice: 'restart',
  elevenLabsEndpointBase: 'restart',
  elevenLabsModelId: 'restart',
  elevenLabsSttModelId: 'restart',
  speechServerSttModel: 'restart',
  speechServerTtsModel: 'restart',
  speechServerUrl: 'restart',
  speechServerVoice: 'restart',
  sttProvider: 'restart',
  telegramAuthorizedUsers: 'restart',
  telegramEnabled: 'restart',
  ttsProvider: 'restart',
  voiceEnabled: 'restart',
  voiceId: 'restart',
  voiceMaxFrameBytes: 'restart',
  voiceMaxPendingFrames: 'restart',
  voiceReadyCueText: 'restart',
  voiceReplySegmenter: 'restart',
  voiceSessionTimeoutMs: 'restart',
  voiceTargetGuildId: 'restart',
  voiceTargetUserId: 'restart',
  wyomingShardRouting: 'restart',
  // Built or copied at startup: stores, retention, sessions
  custodySnapshotRetentionDays: 'restart',
  healthEventStreamMaxRows: 'restart',
  ledgerReadChunkBytes: 'restart',
  ledgerReadMaxRowBytes: 'restart',
  ledgerReadYieldRows: 'restart',
  operationalMetadataRetentionDays: 'restart',
  postgresStoreReadinessRetryAttempts: 'restart',
  postgresStoreReadinessRetryBackoffMs: 'restart',
  sessionRestartBehavior: 'restart',
  sessionTailCache: 'restart',
  sessionTombstoneAuthorityOwners: 'restart',
  wikiStartupHydration: 'restart',
  // Built or copied at startup: memory and emotion
  emotionScoping: 'restart',
  groupMemory: 'restart',
  moodCongruenceWeight: 'restart',
  narrativeEmotionAppraisal: 'restart',
  observerEvalSidecar: 'restart',
  textEmotionCacheDir: 'restart',
  textEmotionDtype: 'restart',
  textEmotionModel: 'restart',
  // Built or copied at startup: tools, shards, alarms and lifecycle
  analysisWorkbenchDirectResponseTimeoutMs: 'restart',
  analysisWorkbenchExecutionTimeoutMs: 'restart',
  analysisWorkbenchMaxIterations: 'restart',
  analysisWorkbenchMaxSubQueries: 'restart',
  analysisWorkbenchMaxTokens: 'restart',
  analysisWorkbenchMaxWallTimeMs: 'restart',
  analysisWorkbenchOutputTruncation: 'restart',
  backgroundFailureEscalationThreshold: 'restart',
  fsReadMaxBytes: 'restart',
  intakeScreeningFailureAlertThreshold: 'restart',
  lifecycleKubernetes: 'restart',
  memoryRefreshFailureAlertThreshold: 'restart',
  retryBaseDelayMs: 'restart',
  retryMaxAttempts: 'restart',
  satelliteHeartbeatStaleAfterMs: 'restart',
  shardHeartbeatDisconnectAfterMs: 'restart',
  shardHeartbeatStaleAfterMs: 'restart',
  shardMaxConcurrent: 'restart',
  sharedWorkspaceListPageBytes: 'restart',
  sharedWorkspaceListPageSize: 'restart',
  subagentMaxConcurrent: 'restart',
} as const satisfies Record<SettingsFileKey, 'live' | 'file' | 'restart'>;

export const RESTART_REQUIRED_SETTINGS_FIELDS: readonly SettingsFileKey[] = (
  Object.keys(SETTINGS_SAVE_EFFECT) as SettingsFileKey[]
).filter(key => SETTINGS_SAVE_EFFECT[key] === 'restart');

const RESTART_REQUIRED_SETTINGS_FIELD_SET = new Set<string>(RESTART_REQUIRED_SETTINGS_FIELDS);

const STRUCTURED_SETTINGS_FIELD_KEYS = [...new Set<string>([
  ...RUNTIME_SETTINGS_KEYS,
  ...SETTINGS_OWNER_FILE_BY_FIELD.keys(),
])].sort();

const BASE_ENUM_VALUES_BY_FIELD = new Map<string, readonly string[]>([
  ['importProcessingRouteMode', IMPORT_PROCESSING_ROUTE_MODE_VALUES],
  ['sessionRestartBehavior', SESSION_RESTART_BEHAVIOR_VALUES],
  ['activeMemoryRetrievalMode', ACTIVE_MEMORY_RETRIEVAL_MODE_VALUES],
  ['capabilityTier', CAPABILITY_TIER_VALUES],
  ['embeddingProvider', ['ollama', 'transformers', 'api']],
  ['textEmotionDtype', ['auto', 'fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4', 'bnb4', 'q4f16']],
  ['imageProvider', IMAGE_PROVIDER_VALUES],
  ['imageFalCreateModel', FAL_CREATE_MODELS],
  ['imageFalEditModel', FAL_EDIT_MODELS],
  ['imageSelfieEditModel', FAL_EDIT_MODELS],
  ['episodeSynthesisTimezone', ['local', 'utc']],
]);

const EXTRA_NUMERIC_RANGES = new Map<string, { min?: number; max?: number }>([
  ['backgroundMaintenanceIntervalMs', { min: 1_000 }],
  ['episodicProcessingInactivityThresholdMinutes', { min: 1 }],
  ['episodeSynthesisTurnThreshold', { min: 1 }],
  ['moodCongruenceWeight', { min: 0, max: 1 }],
  ['memoryExtractionEmotionalIntensityWeight', { min: 0, max: 1 }],
  ['wikiRetrievalChatTokenCap', { min: 0, max: 16_000 }],
  ['wikiRetrievalGroupTokenCap', { min: 0, max: 16_000 }],
  ['wikiRetrievalFocusTokenCap', { min: 0, max: 16_000 }],
  ['wikiRetrievalSimilarityThreshold', { min: 0, max: 1 }],
  ['wikiRetrievalGroupSimilarityThreshold', { min: 0, max: 1 }],
]);

function resolveFieldType(field: string): SettingsFieldType {
  if (SETTINGS_BOOLEAN_FIELDS.has(field)) return 'boolean';
  if (SETTINGS_STRING_ARRAY_FIELDS.has(field)) return 'string_array';
  if (SETTINGS_OBJECT_FIELDS.has(field)) return 'object';
  if (SETTINGS_INTEGER_FIELDS.has(field)) return 'integer';
  if (SETTINGS_NUMBER_FIELDS.has(field)) return 'number';
  if (BASE_ENUM_VALUES_BY_FIELD.has(field) || field === 'sttProvider' || field === 'ttsProvider') return 'enum';
  return 'string';
}

function resolveFieldRange(field: string): { min?: number; max?: number } | undefined {
  const validationRange = (SETTINGS_VALIDATION as Partial<Record<string, { min: number; max: number }>>)[field];
  if (validationRange) {
    return {
      min: validationRange.min,
      max: validationRange.max,
    };
  }
  return EXTRA_NUMERIC_RANGES.get(field);
}

function resolveEnumValues(
  field: string,
  options: {
    sttProviderIds?: readonly string[];
    ttsProviderIds?: readonly string[];
  },
): string[] | undefined {
  if (field === 'sttProvider') {
    return ['disabled', ...new Set(options.sttProviderIds ?? [])].sort();
  }
  if (field === 'ttsProvider') {
    return ['disabled', ...new Set(options.ttsProviderIds ?? [])].sort();
  }
  const values = BASE_ENUM_VALUES_BY_FIELD.get(field);
  return values ? [...values] : undefined;
}

export function buildSettingsContractData(options: {
  sttProviderIds?: readonly string[];
  ttsProviderIds?: readonly string[];
} = {}): SettingsContractData {
  const fields: Record<string, SettingsContractField> = {};

  for (const key of STRUCTURED_SETTINGS_FIELD_KEYS) {
    const ownerSubsystem = SETTINGS_OWNER_SUBSYSTEM_BY_FIELD.get(key) ?? 'runtime';
    const ownerFile = SETTINGS_OWNER_FILE_BY_FIELD.get(key) ?? SETTINGS_FILE_NAME;
    const field: SettingsContractField = {
      key,
      ownerSubsystem,
      ownerFile,
      type: resolveFieldType(key),
      scope: isCompanionSettingsOverlayKey(key) ? 'perCompanion' : 'global',
    };
    const range = resolveFieldRange(key);
    if (range?.min !== undefined) field.minimum = range.min;
    if (range?.max !== undefined) field.maximum = range.max;
    const enumValues = resolveEnumValues(key, options);
    if (enumValues) field.enumValues = enumValues;
    if (DEPRECATED_SETTINGS_FIELDS.has(key)) field.deprecated = true;
    if (RESTART_REQUIRED_SETTINGS_FIELD_SET.has(key)) field.restartRequired = true;
    fields[key] = field;
  }

  return {
    schemaVersion: 1,
    subsystems: SETTINGS_SUBSYSTEMS,
    fields,
  };
}
