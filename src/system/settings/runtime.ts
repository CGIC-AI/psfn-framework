import {
  DEFAULT_MOOD_CONGRUENCE_WEIGHT,
  DEFAULT_UI_THEME_ID,
  createDefaultObserverEvalSidecarSettings,
  createDefaultEmoSimProactivitySettings,
  createDefaultSessionTailCacheSettings,
  type SubstrateConfig,
} from '../config/runtime-config-contracts.js';
import {
  cloneGroupMemorySettings,
  createDefaultGroupMemorySettings,
} from '../config/group-memory-config.js';
import {
  cloneEmotionScopingSettings,
  createDefaultEmotionScopingSettings,
} from '../config/emotion-scoping-config.js';
import {
  cloneNarrativeEmotionAppraisalSettings,
  createDefaultNarrativeEmotionAppraisalSettings,
} from '../config/narrative-emotion-appraisal-config.js';
import {
  cloneMemoryRetrievalPolicy,
  createDefaultMemoryRetrievalPolicy,
} from '../config/memory-retrieval-policy.js';
import {
  cloneBiographicalDepthPolicy,
  createDefaultBiographicalDepthPolicy,
} from '../config/biographical-depth-policy.js';
import {
  cloneBiographicalCandidatePolicy,
  createDefaultBiographicalCandidatePolicy,
} from '../config/biographical-candidate-policy.js';
import {
  cloneMemoryPresentationProfile,
  createDefaultMemoryPresentationProfile,
} from '../config/memory-presentation-profile.js';
import { cloneMemoryDeletionPolicy } from '../config/memory-deletion-policy.js';
import { createDefaultShellExecSettings } from '../config/shell-exec-config.js';
import { createDefaultDecisionBackendSettings } from '../config/decision-backend-config.js';
import { createDefaultReasoningEffortSettings } from '../config/reasoning-effort-config.js';
import { cloneCogSecPersonaConformanceSettings } from '../config/cogsec-persona-conformance-config.js';
import {
  cloneImageWorkflowSettings,
  normalizeFalCreateModelSetting,
  normalizeFalEditModelSetting,
  normalizeImageProviderSetting,
  normalizeImageWorkflowSettings,
} from '../../shared/contracts/image-config-contracts.js';
import { normalizeModelPurposeSelectionSetting } from '../config/model-selection-config.js';
import {
  resolveMemoryRetrievalBudgetPct,
  resolveSessionHistoryBudgetPct,
} from '../../shared/context-budget.js';
import {
  createDefaultCompositionalPolicyConfig,
  cloneCompositionalPolicyConfig,
} from '../capabilities/compositional-policy.js';
import { isCapabilityTier } from '../capabilities/tiers.js';
import {
  resolveActiveTimezone,
  setActiveTimezone,
  validateActiveTimezone,
} from '../../shared/time/active-timezone.js';
import { nonEmptyStringOrUndefined } from '../../shared/utils/strings.js';
import {
  normalizeSttProvider,
  normalizeTtsProvider,
  resolveRuntimeSttProvider,
  resolveRuntimeTtsProvider,
} from './coercion.js';
import {
  hasLegacyModelSettingsPayload,
  hasModelSettings,
  normalizeEditableSettings,
  toPromotedToolList,
} from './schema.js';
import {
  RUNTIME_SETTINGS_KEYS,
  type EditableSettings,
  type RuntimeSettingKey,
  type RuntimeSettingsSnapshot,
} from './contracts.js';

function mergeModelSettingsWithConfig(
  config: SubstrateConfig,
  settings: EditableSettings,
): EditableSettings {
  return {
    ...(settings.modelRegistry !== undefined
      ? { modelRegistry: settings.modelRegistry }
      : {}),
    ...(settings.modelRegistry === undefined &&
    config.modelRegistry !== undefined
      ? { modelRegistry: config.modelRegistry }
      : {}),
  };
}

type SnapshotSection<K extends RuntimeSettingKey> = Pick<
  RuntimeSettingsSnapshot,
  K
>;
type SharedConfigSettingKey = Extract<
  keyof EditableSettings & keyof SubstrateConfig,
  string
>;

const DIRECT_DEFINED_CONFIG_SETTINGS = [
  'sessionHistoryBudgetPct',
  'memoryRetrievalBudgetPct',
  'moodCongruenceWeight',
  'adaptiveContextBudgetsEnabled',
  'wikiRetrievalEnabled',
  'wikiRetrievalChatTokenCap',
  'wikiRetrievalGroupTokenCap',
  'wikiRetrievalFocusTokenCap',
  'wikiRetrievalSimilarityThreshold',
  'wikiRetrievalGroupSimilarityThreshold',
  'wikiStartupHydration',
  'lifecycleKubernetes',
  'sessionMirrorEnabled',
  'sessionMirrorMaxChars',
  'sessionMirrorActiveWindowMs',
  'continuityMessageLimit',
  'extractionInterval',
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
  'memoryExtractionMinImportance',
  'memoryExtractionMinConfidence',
  'memoryExtractionMinNovelty',
  'memoryExtractionEmotionalIntensityWeight',
  'memoryExtractionMaxWrites',
  'memoryExtractionTelemetryEnabled',
  'memoryRetrievalTelemetryEnabled',
  'memoryRefreshFailureAlertThreshold',
  'activeMemoryInlineBudgetMs',
  'intakeScreeningFailureAlertThreshold',
  'groupMemory',
  'emotionScoping',
  'narrativeEmotionAppraisal',
  'profileSynthesisEnabled',
  'profileSynthesisRefreshIntervalMs',
  'profileSynthesisCooldownMs',
  'profileSynthesisMinWrites',
  'profileSynthesisMinImportance',
  'profileSynthesisMinConfidence',
  'profileSynthesisMinNovelty',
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
  'shellExec',
  'decisionBackend',
  'reasoningEffort',
  'voiceSessionTimeoutMs',
  'voiceMaxFrameBytes',
  'voiceMaxPendingFrames',
  'voiceReplySegmenter',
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
  'retryMaxAttempts',
  'retryBaseDelayMs',
  'moaMaxRounds',
  'moaMaxTokensPerRound',
  'moaTimeoutMs',
] as const satisfies readonly SharedConfigSettingKey[];

function getModelSettingsSnapshot(config: SubstrateConfig) {
  return {
    primaryModel: config.primaryModel,
    primaryProvider: config.primaryProvider,
    primaryMaxTokens: config.primaryMaxTokens,
    extractionModel: config.extractionModel,
    extractionProvider: config.extractionProvider,
    extractionMaxTokens: config.extractionMaxTokens,
  } satisfies SnapshotSection<
    | 'primaryModel'
    | 'primaryProvider'
    | 'primaryMaxTokens'
    | 'extractionModel'
    | 'extractionProvider'
    | 'extractionMaxTokens'
  >;
}

function getContextSettingsSnapshot(config: SubstrateConfig) {
  return {
    sessionHistoryBudgetPct: resolveSessionHistoryBudgetPct(config),
    memoryRetrievalBudgetPct: resolveMemoryRetrievalBudgetPct(config),
    moodCongruenceWeight:
      config.moodCongruenceWeight ?? DEFAULT_MOOD_CONGRUENCE_WEIGHT,
    adaptiveContextBudgetsEnabled:
      config.adaptiveContextBudgetsEnabled ?? false,
    wikiRetrievalEnabled: config.wikiRetrievalEnabled ?? true,
    wikiRetrievalChatTokenCap: config.wikiRetrievalChatTokenCap ?? 1000,
    wikiRetrievalGroupTokenCap: config.wikiRetrievalGroupTokenCap ?? 400,
    wikiRetrievalFocusTokenCap: config.wikiRetrievalFocusTokenCap ?? 2000,
    wikiRetrievalSimilarityThreshold:
      config.wikiRetrievalSimilarityThreshold ?? 0.6,
    wikiRetrievalGroupSimilarityThreshold:
      config.wikiRetrievalGroupSimilarityThreshold ?? 0.78,
    wikiStartupHydration: config.wikiStartupHydration
      ? structuredClone(config.wikiStartupHydration)
      : null,
    lifecycleKubernetes: config.lifecycleKubernetes
      ? structuredClone(config.lifecycleKubernetes)
      : null,
    cogSecPersonaConformance: config.cogSecPersonaConformance
      ? cloneCogSecPersonaConformanceSettings(config.cogSecPersonaConformance)
      : null,
    sessionMirrorEnabled: config.sessionMirrorEnabled ?? true,
    sessionMirrorMaxChars: config.sessionMirrorMaxChars ?? 220,
    sessionMirrorActiveWindowMs:
      config.sessionMirrorActiveWindowMs ?? 30 * 60 * 1000,
    sessionMirrorChannelOverrides: structuredClone(
      config.sessionMirrorChannelOverrides ?? {},
    ),
    continuityMessageLimit: config.continuityMessageLimit ?? 10,
    sessionRestartBehavior:
      config.sessionRestartBehavior ?? 'reuse_latest_session',
    extractionInterval: config.extractionInterval,
    extractionThresholdPct: config.extractionThresholdPct,
    compactionThresholdPct: config.compactionThresholdPct,
    observationMaskingWindow: config.observationMaskingWindow ?? 1,
    compactionEmotionalSalienceThresholdPct:
      config.compactionEmotionalSalienceThresholdPct ?? 75,
    backgroundFailureEscalationThreshold:
      config.backgroundFailureEscalationThreshold ?? null,
    healthEventStreamMaxRows: config.healthEventStreamMaxRows ?? null,
    operationalMetadataRetentionDays: config.operationalMetadataRetentionDays ?? null,
    postgresStoreReadinessRetryAttempts:
      config.postgresStoreReadinessRetryAttempts ?? null,
    postgresStoreReadinessRetryBackoffMs:
      config.postgresStoreReadinessRetryBackoffMs ?? null,
    custodySnapshotRetentionDays: config.custodySnapshotRetentionDays ?? null,
    sharedWorkspaceListPageSize: config.sharedWorkspaceListPageSize ?? null,
    sharedWorkspaceListPageBytes: config.sharedWorkspaceListPageBytes ?? null,
    sessionTailCache: structuredClone(
      config.sessionTailCache ?? createDefaultSessionTailCacheSettings(),
    ),
  } satisfies SnapshotSection<
    | 'sessionHistoryBudgetPct'
    | 'memoryRetrievalBudgetPct'
    | 'moodCongruenceWeight'
    | 'adaptiveContextBudgetsEnabled'
    | 'wikiRetrievalEnabled'
    | 'wikiRetrievalChatTokenCap'
    | 'wikiRetrievalGroupTokenCap'
    | 'wikiRetrievalFocusTokenCap'
    | 'wikiRetrievalSimilarityThreshold'
    | 'wikiRetrievalGroupSimilarityThreshold'
    | 'wikiStartupHydration'
    | 'lifecycleKubernetes'
    | 'cogSecPersonaConformance'
    | 'sessionMirrorEnabled'
    | 'sessionMirrorMaxChars'
    | 'sessionMirrorActiveWindowMs'
    | 'sessionMirrorChannelOverrides'
    | 'continuityMessageLimit'
    | 'sessionRestartBehavior'
    | 'extractionInterval'
    | 'extractionThresholdPct'
    | 'compactionThresholdPct'
    | 'observationMaskingWindow'
    | 'compactionEmotionalSalienceThresholdPct'
    | 'backgroundFailureEscalationThreshold'
    | 'healthEventStreamMaxRows'
    | 'operationalMetadataRetentionDays'
    | 'postgresStoreReadinessRetryAttempts'
    | 'postgresStoreReadinessRetryBackoffMs'
    | 'custodySnapshotRetentionDays'
    | 'sharedWorkspaceListPageSize'
    | 'sharedWorkspaceListPageBytes'
    | 'sessionTailCache'
  >;
}

function getMemorySettingsSnapshot(config: SubstrateConfig) {
  return {
    memoryExtractionMinImportance: config.memoryExtractionMinImportance ?? null,
    memoryExtractionMinConfidence: config.memoryExtractionMinConfidence ?? null,
    memoryExtractionMinNovelty: config.memoryExtractionMinNovelty ?? null,
    memoryExtractionEmotionalIntensityWeight:
      config.memoryExtractionEmotionalIntensityWeight ?? null,
    memoryExtractionMaxWrites: config.memoryExtractionMaxWrites ?? null,
    memoryExtractionTelemetryEnabled:
      config.memoryExtractionTelemetryEnabled ?? true,
    memoryRetrievalTelemetryEnabled:
      config.memoryRetrievalTelemetryEnabled ?? true,
    memoryDeletionPolicy: config.memoryDeletionPolicy
      ? cloneMemoryDeletionPolicy(config.memoryDeletionPolicy)
      : null,
    memoryRetrievalPolicy: cloneMemoryRetrievalPolicy(
      config.memoryRetrievalPolicy ?? createDefaultMemoryRetrievalPolicy(),
    ),
    biographicalDepthPolicy: cloneBiographicalDepthPolicy(
      config.biographicalDepthPolicy ?? createDefaultBiographicalDepthPolicy(),
    ),
    biographicalCandidatePolicy: cloneBiographicalCandidatePolicy(
      config.biographicalCandidatePolicy ?? createDefaultBiographicalCandidatePolicy(),
    ),
    memoryPresentationProfile: cloneMemoryPresentationProfile(
      config.memoryPresentationProfile ?? createDefaultMemoryPresentationProfile(),
    ),
    memoryRefreshFailureAlertThreshold:
      config.memoryRefreshFailureAlertThreshold ?? null,
    activeMemoryRetrievalMode: config.activeMemoryRetrievalMode ?? 'inline',
    activeMemoryInlineBudgetMs: config.activeMemoryInlineBudgetMs ?? null,
    groupMemory: cloneGroupMemorySettings(
      config.groupMemory ?? createDefaultGroupMemorySettings(),
    ),
    emotionScoping: cloneEmotionScopingSettings(
      config.emotionScoping ?? createDefaultEmotionScopingSettings(),
    ),
    narrativeEmotionAppraisal: cloneNarrativeEmotionAppraisalSettings(
      config.narrativeEmotionAppraisal ?? createDefaultNarrativeEmotionAppraisalSettings(),
    ),
    profileSynthesisEnabled: config.profileSynthesisEnabled ?? true,
    profileSynthesisRefreshIntervalMs:
      config.profileSynthesisRefreshIntervalMs ?? null,
    profileSynthesisCooldownMs: config.profileSynthesisCooldownMs ?? null,
    profileSynthesisMinWrites: config.profileSynthesisMinWrites ?? null,
    profileSynthesisMinImportance: config.profileSynthesisMinImportance ?? null,
    profileSynthesisMinConfidence: config.profileSynthesisMinConfidence ?? null,
    profileSynthesisMinNovelty: config.profileSynthesisMinNovelty ?? null,
    profileSynthesisSourceMemoryLimit:
      config.profileSynthesisSourceMemoryLimit ?? null,
    profileSynthesisMinSourceMemories:
      config.profileSynthesisMinSourceMemories ?? null,
    analysisWorkbenchMaxTokens: config.analysisWorkbenchMaxTokens ?? null,
    analysisWorkbenchMaxWallTimeMs: config.analysisWorkbenchMaxWallTimeMs ?? null,
    analysisWorkbenchDirectResponseTimeoutMs:
      config.analysisWorkbenchDirectResponseTimeoutMs ?? null,
    analysisWorkbenchMaxSubQueries: config.analysisWorkbenchMaxSubQueries ?? null,
    analysisWorkbenchMaxIterations: config.analysisWorkbenchMaxIterations ?? null,
    analysisWorkbenchExecutionTimeoutMs:
      config.analysisWorkbenchExecutionTimeoutMs ?? null,
    analysisWorkbenchOutputTruncation:
      config.analysisWorkbenchOutputTruncation ?? null,
    observerEvalSidecar: structuredClone(
      config.observerEvalSidecar ?? createDefaultObserverEvalSidecarSettings(),
    ),
    emosimProactivity: structuredClone(
      config.emosimProactivity ?? createDefaultEmoSimProactivitySettings(),
    ),
    retryMaxAttempts: config.retryMaxAttempts ?? null,
    retryBaseDelayMs: config.retryBaseDelayMs ?? null,
  } satisfies SnapshotSection<
    | 'memoryExtractionMinImportance'
    | 'memoryExtractionMinConfidence'
    | 'memoryExtractionMinNovelty'
    | 'memoryExtractionEmotionalIntensityWeight'
    | 'memoryExtractionMaxWrites'
    | 'memoryExtractionTelemetryEnabled'
    | 'memoryRetrievalTelemetryEnabled'
    | 'memoryDeletionPolicy'
    | 'memoryRetrievalPolicy'
    | 'biographicalDepthPolicy'
    | 'biographicalCandidatePolicy'
    | 'memoryPresentationProfile'
    | 'memoryRefreshFailureAlertThreshold'
    | 'activeMemoryRetrievalMode'
    | 'activeMemoryInlineBudgetMs'
    | 'groupMemory'
    | 'emotionScoping'
    | 'narrativeEmotionAppraisal'
    | 'profileSynthesisEnabled'
    | 'profileSynthesisRefreshIntervalMs'
    | 'profileSynthesisCooldownMs'
    | 'profileSynthesisMinWrites'
    | 'profileSynthesisMinImportance'
    | 'profileSynthesisMinConfidence'
    | 'profileSynthesisMinNovelty'
    | 'profileSynthesisSourceMemoryLimit'
    | 'profileSynthesisMinSourceMemories'
    | 'analysisWorkbenchMaxTokens'
    | 'analysisWorkbenchMaxWallTimeMs'
    | 'analysisWorkbenchDirectResponseTimeoutMs'
    | 'analysisWorkbenchMaxSubQueries'
    | 'analysisWorkbenchMaxIterations'
    | 'analysisWorkbenchExecutionTimeoutMs'
    | 'analysisWorkbenchOutputTruncation'
    | 'observerEvalSidecar'
    | 'emosimProactivity'
    | 'retryMaxAttempts'
    | 'retryBaseDelayMs'
  >;
}

function getFilesystemSettingsSnapshot(config: SubstrateConfig) {
  return {
    fsReadMaxBytes: config.fsReadMaxBytes ?? null,
  } satisfies SnapshotSection<'fsReadMaxBytes'>;
}

function getCogSecSettingsSnapshot(config: SubstrateConfig) {
  return {
    intakeScreeningFailureAlertThreshold:
      config.intakeScreeningFailureAlertThreshold ?? null,
  } satisfies SnapshotSection<'intakeScreeningFailureAlertThreshold'>;
}

function getProviderSettingsSnapshot(config: SubstrateConfig) {
  return {
    openRouterProviderOrder: config.openRouterProviderOrder ?? [],
    openRouterModelsApiUrl: config.openRouterModelsApiUrl ?? null,
    importProcessingRouteMode: config.importProcessingRouteMode ?? 'background',
    importProcessingStrictPolicy: config.importProcessingStrictPolicy ?? false,
    importProcessingLocalEndpointUrl:
      config.importProcessingLocalEndpointUrl ?? null,
    importProcessingLocalModel: config.importProcessingLocalModel ?? null,
    embeddingProvider: config.embeddingProvider ?? 'transformers',
    embeddingModel: config.embeddingModel ?? null,
    embeddingDims: config.embeddingDims ?? null,
    embeddingOllamaUrl: config.embeddingOllamaUrl ?? null,
    transformersModel: config.transformersModel ?? null,
    transformersCacheDir: config.transformersCacheDir ?? null,
    textEmotionModel: config.textEmotionModel ?? null,
    textEmotionCacheDir: config.textEmotionCacheDir ?? null,
    textEmotionDtype: config.textEmotionDtype ?? null,
    embeddingApiUrl: config.embeddingApiUrl ?? null,
    embeddingApiModel: config.embeddingApiModel ?? null,
    embeddingApiDims: config.embeddingApiDims ?? null,
  } satisfies SnapshotSection<
    | 'openRouterProviderOrder'
    | 'openRouterModelsApiUrl'
    | 'importProcessingRouteMode'
    | 'importProcessingStrictPolicy'
    | 'importProcessingLocalEndpointUrl'
    | 'importProcessingLocalModel'
    | 'embeddingProvider'
    | 'embeddingModel'
    | 'embeddingDims'
    | 'embeddingOllamaUrl'
    | 'transformersModel'
    | 'transformersCacheDir'
    | 'textEmotionModel'
    | 'textEmotionCacheDir'
    | 'textEmotionDtype'
    | 'embeddingApiUrl'
    | 'embeddingApiModel'
    | 'embeddingApiDims'
  >;
}

function getWebAndGardenSettingsSnapshot(config: SubstrateConfig) {
  return {
    compositionalPolicy: cloneCompositionalPolicyConfig(
      config.compositionalPolicy ?? createDefaultCompositionalPolicyConfig(),
    ),
    webFetchAllowHttp: config.webFetchAllowHttp ?? false,
    webFetchDomainAllowlist: config.webFetchDomainAllowlist ?? [],
    webFetchAllowInternalNetwork: config.webFetchAllowInternalNetwork ?? false,
    homeAssistantEnabled: config.homeAssistantEnabled ?? false,
    webFetchTlsCaCertPaths: config.webFetchTlsCaCertPaths ?? [],
    capabilityTier: config.capabilityTier ?? 'autonomous',
    promotedExtendedTools: config.promotedExtendedTools ?? [],
    shellExec: structuredClone(
      config.shellExec ?? createDefaultShellExecSettings(),
    ),
    decisionBackend: structuredClone(
      config.decisionBackend ?? createDefaultDecisionBackendSettings(),
    ),
    reasoningEffort: {
      ...(config.reasoningEffort ?? createDefaultReasoningEffortSettings()),
    },
    chatApiBaseUrl:
      (config as SubstrateConfig & { chatApiBaseUrl?: string })
        .chatApiBaseUrl ?? null,
    comfyUiBaseUrl: config.comfyUiBaseUrl ?? null,
    imageProvider: config.imageProvider ?? null,
    imageFalCreateModel: config.imageFalCreateModel ?? null,
    imageFalEditModel: config.imageFalEditModel ?? null,
    imageSelfieEditModel: config.imageSelfieEditModel ?? null,
    modelPurposeSelection: config.modelPurposeSelection
      ? { ...config.modelPurposeSelection }
      : null,
    imageWorkflows: cloneImageWorkflowSettings(config.imageWorkflows),
    activeTimezone: config.activeTimezone ?? resolveActiveTimezone(),
    uiThemeId: nonEmptyStringOrUndefined(config.uiThemeId) ?? DEFAULT_UI_THEME_ID,
  } satisfies SnapshotSection<
    | 'compositionalPolicy'
    | 'webFetchAllowHttp'
    | 'webFetchDomainAllowlist'
    | 'webFetchAllowInternalNetwork'
    | 'homeAssistantEnabled'
    | 'webFetchTlsCaCertPaths'
    | 'capabilityTier'
    | 'promotedExtendedTools'
    | 'shellExec'
    | 'decisionBackend'
    | 'reasoningEffort'
    | 'chatApiBaseUrl'
    | 'comfyUiBaseUrl'
    | 'imageProvider'
    | 'imageFalCreateModel'
    | 'imageFalEditModel'
    | 'imageSelfieEditModel'
    | 'modelPurposeSelection'
    | 'imageWorkflows'
    | 'activeTimezone'
    | 'uiThemeId'
  >;
}

function getVoiceSettingsSnapshot(config: SubstrateConfig) {
  return {
    voiceEnabled: config.voiceEnabled ?? false,
    ttsProvider: resolveRuntimeTtsProvider(config),
    voiceId: config.elevenLabsVoiceId ?? '',
    voiceTargetGuildId: config.voiceTargetGuildId ?? '',
    voiceTargetUserId: config.voiceTargetUserId ?? '',
    voiceReadyCueText: config.voiceReadyCueText ?? '',
    echoTtsUrl: config.echoTtsUrl ?? '',
    echoTtsVoice: config.echoTtsVoice ?? '',
    echoTtsPreset: config.echoTtsPreset ?? '',
    sttProvider: resolveRuntimeSttProvider(config),
    deepgramModel: config.deepgramModel ?? null,
    deepgramSttEndpoint: config.deepgramSttEndpoint ?? null,
    deepgramListenEndpoint: config.deepgramListenEndpoint ?? null,
    elevenLabsModelId: config.elevenLabsModelId ?? null,
    elevenLabsSttModelId: config.elevenLabsSttModelId ?? null,
    elevenLabsEndpointBase: config.elevenLabsEndpointBase ?? null,
    speechServerUrl: config.speechServerUrl ?? '',
    speechServerSttModel: config.speechServerSttModel ?? null,
    speechServerTtsModel: config.speechServerTtsModel ?? null,
    speechServerVoice: config.speechServerVoice ?? null,
    voiceSessionTimeoutMs: config.voiceSessionTimeoutMs ?? null,
    voiceMaxFrameBytes: config.voiceMaxFrameBytes ?? null,
    voiceMaxPendingFrames: config.voiceMaxPendingFrames ?? null,
    voiceReplySegmenter: config.voiceReplySegmenter
      ? structuredClone(config.voiceReplySegmenter)
      : null,
  } satisfies SnapshotSection<
    | 'voiceEnabled'
    | 'ttsProvider'
    | 'voiceId'
    | 'voiceTargetGuildId'
    | 'voiceTargetUserId'
    | 'voiceReadyCueText'
    | 'echoTtsUrl'
    | 'echoTtsVoice'
    | 'echoTtsPreset'
    | 'sttProvider'
    | 'deepgramModel'
    | 'deepgramSttEndpoint'
    | 'deepgramListenEndpoint'
    | 'elevenLabsModelId'
    | 'elevenLabsSttModelId'
    | 'elevenLabsEndpointBase'
    | 'speechServerUrl'
    | 'speechServerSttModel'
    | 'speechServerTtsModel'
    | 'speechServerVoice'
    | 'voiceSessionTimeoutMs'
    | 'voiceMaxFrameBytes'
    | 'voiceMaxPendingFrames'
    | 'voiceReplySegmenter'
  >;
}

function getChannelSettingsSnapshot(config: SubstrateConfig) {
  return {
    discordTriggerWords: config.discordTriggerWords?.join(', ') ?? null,
    discordTriggerReactions: config.discordTriggerReactions?.join(', ') ?? '👆',
    discordTriggerListenWindowMs:
      config.discordTriggerListenWindowMs ?? 120_000,
    telegramEnabled: config.telegramEnabled ?? false,
    telegramAuthorizedUsers: config.telegramAuthorizedUsers?.join(', ') ?? null,
    wyomingShardRouting: structuredClone(
      config.wyomingShardRouting ?? { enabled: false },
    ),
    shardToolsets: structuredClone(config.shardToolsets ?? {}),
  } satisfies SnapshotSection<
    | 'discordTriggerWords'
    | 'discordTriggerReactions'
    | 'discordTriggerListenWindowMs'
    | 'telegramEnabled'
    | 'telegramAuthorizedUsers'
    | 'wyomingShardRouting'
    | 'shardToolsets'
  >;
}

function getObsidianAndMoaSettingsSnapshot(config: SubstrateConfig) {
  return {
    obsidianVaultName: config.obsidianVaultName ?? null,
    obsidianCliPath: config.obsidianCliPath ?? 'obsidian',
    obsidianTimeoutMs: config.obsidianTimeoutMs ?? 10000,
    moaEnabled: config.moaEnabled ?? false,
    moaReferenceModels: config.moaReferenceModels ?? [],
    moaAggregatorModel: config.moaAggregatorModel ?? null,
    moaMaxRounds: config.moaMaxRounds ?? null,
    moaMaxTokensPerRound: config.moaMaxTokensPerRound ?? null,
    moaTimeoutMs: config.moaTimeoutMs ?? null,
  } satisfies SnapshotSection<
    | 'obsidianVaultName'
    | 'obsidianCliPath'
    | 'obsidianTimeoutMs'
    | 'moaEnabled'
    | 'moaReferenceModels'
    | 'moaAggregatorModel'
    | 'moaMaxRounds'
    | 'moaMaxTokensPerRound'
    | 'moaTimeoutMs'
  >;
}

// Tier 2 tuning knobs (zet.7): compositional concurrency, document ingest
// caps, and image polling limits. Null means "not set — compiled default".
function getTier2TuningSnapshot(config: SubstrateConfig) {
  return {
    subagentMaxConcurrent: config.subagentMaxConcurrent ?? null,
    shardMaxConcurrent: config.shardMaxConcurrent ?? null,
    shardHeartbeatStaleAfterMs: config.shardHeartbeatStaleAfterMs ?? null,
    shardHeartbeatDisconnectAfterMs:
      config.shardHeartbeatDisconnectAfterMs ?? null,
    satelliteHeartbeatStaleAfterMs: config.satelliteHeartbeatStaleAfterMs ?? null,
    documentIngestMaxBytes: config.documentIngestMaxBytes ?? null,
    documentIngestTextMaxBytes: config.documentIngestTextMaxBytes ?? null,
    documentIngestPromptChars: config.documentIngestPromptChars ?? null,
    documentIngestSidecarChars: config.documentIngestSidecarChars ?? null,
    ledgerReadChunkBytes: config.ledgerReadChunkBytes ?? null,
    ledgerReadMaxRowBytes: config.ledgerReadMaxRowBytes ?? null,
    ledgerReadYieldRows: config.ledgerReadYieldRows ?? null,
    sessionTombstoneAuthorityOwners: config.sessionTombstoneAuthorityOwners ?? null,
    imageFalTimeoutMs: config.imageFalTimeoutMs ?? null,
    imageFalPollIntervalMs: config.imageFalPollIntervalMs ?? null,
    imageComfyTimeoutMs: config.imageComfyTimeoutMs ?? null,
    imageComfyPollIntervalMs: config.imageComfyPollIntervalMs ?? null,
  } satisfies SnapshotSection<
    | 'subagentMaxConcurrent'
    | 'shardMaxConcurrent'
    | 'shardHeartbeatStaleAfterMs'
    | 'shardHeartbeatDisconnectAfterMs'
    | 'satelliteHeartbeatStaleAfterMs'
    | 'documentIngestMaxBytes'
    | 'documentIngestTextMaxBytes'
    | 'documentIngestPromptChars'
    | 'documentIngestSidecarChars'
    | 'ledgerReadChunkBytes'
    | 'ledgerReadMaxRowBytes'
    | 'ledgerReadYieldRows'
    | 'sessionTombstoneAuthorityOwners'
    | 'imageFalTimeoutMs'
    | 'imageFalPollIntervalMs'
    | 'imageComfyTimeoutMs'
    | 'imageComfyPollIntervalMs'
  >;
}

function hasSetting(settings: EditableSettings, key: string): boolean {
  return key in settings;
}

function setConfigValue(
  config: SubstrateConfig,
  key: string,
  value: unknown,
): void {
  (config as Record<string, unknown>)[key] = value;
}

function copyDefinedConfigSettings(
  config: SubstrateConfig,
  settings: EditableSettings,
  keys: readonly SharedConfigSettingKey[],
): void {
  for (const key of keys) {
    const value = settings[key];
    if (value !== undefined) {
      setConfigValue(config, key, value);
    }
  }
}

function copyListOrClear(value: string[] | undefined): string[] | undefined {
  return value && value.length > 0 ? [...value] : undefined;
}

function getRawSetting(settings: EditableSettings, key: string): unknown {
  return (settings as Record<string, unknown>)[key];
}

function trimmedSetting(settings: EditableSettings, key: string): string {
  const value = getRawSetting(settings, key);
  return typeof value === 'string' ? value.trim() : '';
}

function applyTrimmedSetting(
  config: SubstrateConfig,
  configKey: string,
  settings: EditableSettings,
  settingsKey: string,
  emptyValue: string | undefined = undefined,
): void {
  if (!hasSetting(settings, settingsKey)) return;
  setConfigValue(
    config,
    configKey,
    trimmedSetting(settings, settingsKey) || emptyValue,
  );
}

function parseCsvList(value: string | undefined): string[] {
  const csv = value?.trim() ?? '';
  return csv
    ? [
        ...new Set(
          csv
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ]
    : [];
}

export function isRuntimeSettingKey(value: string): value is RuntimeSettingKey {
  return (RUNTIME_SETTINGS_KEYS as readonly string[]).includes(value);
}

export function getRuntimeSettingsSnapshot(
  config: SubstrateConfig,
): RuntimeSettingsSnapshot {
  return {
    ...getModelSettingsSnapshot(config),
    ...getContextSettingsSnapshot(config),
    ...getMemorySettingsSnapshot(config),
    ...getCogSecSettingsSnapshot(config),
    ...getFilesystemSettingsSnapshot(config),
    ...getProviderSettingsSnapshot(config),
    ...getWebAndGardenSettingsSnapshot(config),
    ...getVoiceSettingsSnapshot(config),
    ...getChannelSettingsSnapshot(config),
    ...getObsidianAndMoaSettingsSnapshot(config),
    ...getTier2TuningSnapshot(config),
  };
}

function applyCoreSettings(
  config: SubstrateConfig,
  settings: EditableSettings,
): void {
  copyDefinedConfigSettings(config, settings, DIRECT_DEFINED_CONFIG_SETTINGS);
  if ('sessionMirrorChannelOverrides' in settings) {
    config.sessionMirrorChannelOverrides = structuredClone(
      settings.sessionMirrorChannelOverrides ?? {},
    );
  }
  if ('wikiStartupHydration' in settings) {
    config.wikiStartupHydration = settings.wikiStartupHydration
      ? structuredClone(settings.wikiStartupHydration)
      : undefined;
  }
  if ('lifecycleKubernetes' in settings) {
    config.lifecycleKubernetes = settings.lifecycleKubernetes
      ? structuredClone(settings.lifecycleKubernetes)
      : undefined;
  }
  if ('cogSecPersonaConformance' in settings) {
    config.cogSecPersonaConformance = settings.cogSecPersonaConformance
      ? cloneCogSecPersonaConformanceSettings(settings.cogSecPersonaConformance)
      : undefined;
  }
  if ('sessionTailCache' in settings) {
    config.sessionTailCache = structuredClone(
      settings.sessionTailCache ?? createDefaultSessionTailCacheSettings(),
    );
  }
  if ('groupMemory' in settings) {
    config.groupMemory = cloneGroupMemorySettings(
      settings.groupMemory ?? createDefaultGroupMemorySettings(),
    );
  }
  if ('emotionScoping' in settings) {
    config.emotionScoping = cloneEmotionScopingSettings(
      settings.emotionScoping ?? createDefaultEmotionScopingSettings(),
    );
  }
  if ('narrativeEmotionAppraisal' in settings) {
    config.narrativeEmotionAppraisal = cloneNarrativeEmotionAppraisalSettings(
      settings.narrativeEmotionAppraisal ?? createDefaultNarrativeEmotionAppraisalSettings(),
    );
  }
  if ('memoryRetrievalPolicy' in settings) {
    config.memoryRetrievalPolicy = cloneMemoryRetrievalPolicy(
      settings.memoryRetrievalPolicy ?? createDefaultMemoryRetrievalPolicy(),
    );
  }
  if ('biographicalDepthPolicy' in settings) {
    config.biographicalDepthPolicy = cloneBiographicalDepthPolicy(
      settings.biographicalDepthPolicy ?? createDefaultBiographicalDepthPolicy(),
    );
  }
  if ('biographicalCandidatePolicy' in settings) {
    config.biographicalCandidatePolicy = cloneBiographicalCandidatePolicy(
      settings.biographicalCandidatePolicy ?? createDefaultBiographicalCandidatePolicy(),
    );
  }
  if ('memoryDeletionPolicy' in settings) {
    config.memoryDeletionPolicy = settings.memoryDeletionPolicy
      ? cloneMemoryDeletionPolicy(settings.memoryDeletionPolicy)
      : undefined;
  }
  if ('memoryPresentationProfile' in settings) {
    config.memoryPresentationProfile = cloneMemoryPresentationProfile(
      settings.memoryPresentationProfile ?? createDefaultMemoryPresentationProfile(),
    );
  }
  if ('sessionRestartBehavior' in settings) {
    const behavior = settings.sessionRestartBehavior;
    config.sessionRestartBehavior =
      behavior === 'new_session' ? 'new_session' : 'reuse_latest_session';
  }
  if ('activeMemoryRetrievalMode' in settings) {
    config.activeMemoryRetrievalMode =
      settings.activeMemoryRetrievalMode === 'inline' ? 'inline' : 'background';
  }
}

function applyProviderSettings(
  config: SubstrateConfig,
  settings: EditableSettings,
): void {
  if ('openRouterProviderOrder' in settings) {
    config.openRouterProviderOrder = copyListOrClear(
      settings.openRouterProviderOrder,
    );
  }
  applyTrimmedSetting(
    config,
    'openRouterModelsApiUrl',
    settings,
    'openRouterModelsApiUrl',
  );
  if ('importProcessingRouteMode' in settings) {
    config.importProcessingRouteMode =
      settings.importProcessingRouteMode ?? 'background';
  }
  if ('importProcessingStrictPolicy' in settings) {
    config.importProcessingStrictPolicy =
      settings.importProcessingStrictPolicy ?? false;
  }
  applyTrimmedSetting(
    config,
    'importProcessingLocalEndpointUrl',
    settings,
    'importProcessingLocalEndpointUrl',
  );
  applyTrimmedSetting(
    config,
    'importProcessingLocalModel',
    settings,
    'importProcessingLocalModel',
  );
  if ('embeddingProvider' in settings) {
    config.embeddingProvider = settings.embeddingProvider ?? 'transformers';
  }
  applyTrimmedSetting(config, 'embeddingModel', settings, 'embeddingModel');
  if ('embeddingDims' in settings) {
    config.embeddingDims = settings.embeddingDims ?? undefined;
  }
  applyTrimmedSetting(
    config,
    'embeddingOllamaUrl',
    settings,
    'embeddingOllamaUrl',
  );
  applyTrimmedSetting(
    config,
    'transformersModel',
    settings,
    'transformersModel',
  );
  applyTrimmedSetting(
    config,
    'transformersCacheDir',
    settings,
    'transformersCacheDir',
  );
  applyTrimmedSetting(config, 'textEmotionModel', settings, 'textEmotionModel');
  applyTrimmedSetting(
    config,
    'textEmotionCacheDir',
    settings,
    'textEmotionCacheDir',
  );
  if ('textEmotionDtype' in settings) {
    config.textEmotionDtype = settings.textEmotionDtype ?? undefined;
  }
  applyTrimmedSetting(config, 'embeddingApiUrl', settings, 'embeddingApiUrl');
  applyTrimmedSetting(
    config,
    'embeddingApiModel',
    settings,
    'embeddingApiModel',
  );
  if ('embeddingApiDims' in settings) {
    config.embeddingApiDims = settings.embeddingApiDims ?? undefined;
  }
  if ('compositionalPolicy' in settings) {
    config.compositionalPolicy = cloneCompositionalPolicyConfig(
      settings.compositionalPolicy,
    );
  }
}

function applyWebAndGardenSettings(
  config: SubstrateConfig,
  settings: EditableSettings,
): void {
  if ('webFetchAllowHttp' in settings) {
    config.webFetchAllowHttp = settings.webFetchAllowHttp ?? false;
  }
  if ('webFetchDomainAllowlist' in settings) {
    config.webFetchDomainAllowlist = copyListOrClear(
      settings.webFetchDomainAllowlist,
    );
  }
  if ('webFetchAllowInternalNetwork' in settings) {
    config.webFetchAllowInternalNetwork =
      settings.webFetchAllowInternalNetwork ?? false;
  }
  if ('homeAssistantEnabled' in settings) {
    config.homeAssistantEnabled = settings.homeAssistantEnabled ?? false;
  }
  if ('webFetchTlsCaCertPaths' in settings) {
    config.webFetchTlsCaCertPaths = copyListOrClear(
      settings.webFetchTlsCaCertPaths,
    );
  }

  if (
    settings.capabilityTier !== undefined &&
    isCapabilityTier(settings.capabilityTier)
  ) {
    config.capabilityTier = settings.capabilityTier;
  }
  if ('promotedExtendedTools' in settings) {
    config.promotedExtendedTools = toPromotedToolList(
      settings.promotedExtendedTools,
    );
  }
  applyTrimmedSetting(config, 'chatApiBaseUrl', settings, 'chatApiBaseUrl');
  applyTrimmedSetting(config, 'comfyUiBaseUrl', settings, 'comfyUiBaseUrl');
  if ('imageProvider' in settings) {
    config.imageProvider = normalizeImageProviderSetting(settings.imageProvider);
  }
  if ('imageFalCreateModel' in settings) {
    config.imageFalCreateModel = normalizeFalCreateModelSetting(
      settings.imageFalCreateModel,
    );
  }
  if ('imageFalEditModel' in settings) {
    config.imageFalEditModel = normalizeFalEditModelSetting(
      settings.imageFalEditModel,
    );
  }
  if ('imageSelfieEditModel' in settings) {
    config.imageSelfieEditModel = normalizeFalEditModelSetting(
      settings.imageSelfieEditModel,
      'imageSelfieEditModel',
    );
  }
  if ('modelPurposeSelection' in settings) {
    config.modelPurposeSelection = normalizeModelPurposeSelectionSetting(
      settings.modelPurposeSelection,
    );
  }
  if ('imageWorkflows' in settings) {
    config.imageWorkflows = normalizeImageWorkflowSettings(
      settings.imageWorkflows,
    );
  }
  if ('observerEvalSidecar' in settings) {
    config.observerEvalSidecar = structuredClone(settings.observerEvalSidecar);
  }
  if ('emosimProactivity' in settings) {
    config.emosimProactivity = structuredClone(settings.emosimProactivity);
  }
  if ('activeTimezone' in settings) {
    const activeTimezone = settings.activeTimezone?.trim();
    if (activeTimezone) {
      // Fail closed: setActiveTimezone validates the IANA name and throws on
      // invalid input. Installs the override so every consumer of
      // resolveActiveTimezone reflects the settings value (startup + hot reload).
      config.activeTimezone = setActiveTimezone(activeTimezone);
    }
  }
  if ('uiThemeId' in settings) {
    const trimmedThemeId = settings.uiThemeId?.trim() ?? '';
    config.uiThemeId = trimmedThemeId || DEFAULT_UI_THEME_ID;
  }
}

function applyVoiceSettings(
  config: SubstrateConfig,
  settings: EditableSettings,
): void {
  if ('voiceEnabled' in settings) {
    const voiceEnabled = getRawSetting(settings, 'voiceEnabled');
    if (voiceEnabled !== undefined) {
      setConfigValue(config, 'voiceEnabled', voiceEnabled);
    }
  }
  if ('ttsProvider' in settings) {
    config.ttsProvider = normalizeTtsProvider(settings.ttsProvider);
  }
  applyTrimmedSetting(config, 'elevenLabsVoiceId', settings, 'voiceId');
  applyTrimmedSetting(
    config,
    'voiceTargetGuildId',
    settings,
    'voiceTargetGuildId',
    '',
  );
  applyTrimmedSetting(
    config,
    'voiceTargetUserId',
    settings,
    'voiceTargetUserId',
    '',
  );
  applyTrimmedSetting(
    config,
    'voiceReadyCueText',
    settings,
    'voiceReadyCueText',
    '',
  );
  applyTrimmedSetting(config, 'echoTtsUrl', settings, 'echoTtsUrl');
  applyTrimmedSetting(config, 'echoTtsVoice', settings, 'echoTtsVoice');
  applyTrimmedSetting(config, 'echoTtsPreset', settings, 'echoTtsPreset');
  if ('sttProvider' in settings) {
    config.sttProvider = normalizeSttProvider(settings.sttProvider);
  }
  applyTrimmedSetting(config, 'deepgramModel', settings, 'deepgramModel');
  applyTrimmedSetting(
    config,
    'deepgramSttEndpoint',
    settings,
    'deepgramSttEndpoint',
  );
  applyTrimmedSetting(
    config,
    'deepgramListenEndpoint',
    settings,
    'deepgramListenEndpoint',
  );
  applyTrimmedSetting(
    config,
    'elevenLabsModelId',
    settings,
    'elevenLabsModelId',
  );
  applyTrimmedSetting(
    config,
    'elevenLabsSttModelId',
    settings,
    'elevenLabsSttModelId',
  );
  applyTrimmedSetting(
    config,
    'elevenLabsEndpointBase',
    settings,
    'elevenLabsEndpointBase',
  );
  applyTrimmedSetting(config, 'speechServerUrl', settings, 'speechServerUrl');
  applyTrimmedSetting(
    config,
    'speechServerSttModel',
    settings,
    'speechServerSttModel',
  );
  applyTrimmedSetting(
    config,
    'speechServerTtsModel',
    settings,
    'speechServerTtsModel',
  );
  applyTrimmedSetting(
    config,
    'speechServerVoice',
    settings,
    'speechServerVoice',
  );
  if ('voiceReplySegmenter' in settings) {
    config.voiceReplySegmenter = settings.voiceReplySegmenter
      ? structuredClone(settings.voiceReplySegmenter)
      : undefined;
  }
  if ('wyomingShardRouting' in settings) {
    config.wyomingShardRouting = structuredClone(
      (getRawSetting(
        settings,
        'wyomingShardRouting',
      ) as SubstrateConfig['wyomingShardRouting']) ?? { enabled: false },
    );
  }
  if ('shardToolsets' in settings) {
    config.shardToolsets = structuredClone(
      getRawSetting(
        settings,
        'shardToolsets',
      ) as SubstrateConfig['shardToolsets'],
    );
  }
}

function applyChannelSettings(
  config: SubstrateConfig,
  settings: EditableSettings,
): void {
  if ('discordTriggerWords' in settings) {
    config.discordTriggerWords = parseCsvList(settings.discordTriggerWords);
  }
  if ('discordTriggerReactions' in settings) {
    const reactions = parseCsvList(settings.discordTriggerReactions);
    config.discordTriggerReactions = reactions.length > 0 ? reactions : ['👆'];
  }
  if ('discordTriggerListenWindowMs' in settings) {
    config.discordTriggerListenWindowMs =
      settings.discordTriggerListenWindowMs ?? 120_000;
  }
  if ('telegramEnabled' in settings) {
    config.telegramEnabled = settings.telegramEnabled ?? false;
  }
  if ('telegramAuthorizedUsers' in settings) {
    config.telegramAuthorizedUsers = copyListOrClear(
      parseCsvList(settings.telegramAuthorizedUsers),
    );
  }
}

function applyObsidianAndMoaSettings(
  config: SubstrateConfig,
  settings: EditableSettings,
): void {
  applyTrimmedSetting(
    config,
    'obsidianVaultName',
    settings,
    'obsidianVaultName',
  );
  applyTrimmedSetting(config, 'obsidianCliPath', settings, 'obsidianCliPath');
  if ('obsidianTimeoutMs' in settings) {
    config.obsidianTimeoutMs = settings.obsidianTimeoutMs;
  }

  if ('moaEnabled' in settings) {
    config.moaEnabled = settings.moaEnabled ?? false;
  }
  if ('moaReferenceModels' in settings) {
    config.moaReferenceModels = copyListOrClear(settings.moaReferenceModels);
  }
  applyTrimmedSetting(
    config,
    'moaAggregatorModel',
    settings,
    'moaAggregatorModel',
  );
}

function applyModelSettings(
  config: SubstrateConfig,
  settings: EditableSettings,
): void {
  if (
    hasLegacyModelSettingsPayload(settings) &&
    settings.modelRegistry === undefined
  ) {
    throw new Error(
      'Legacy model settings payloads are unsupported; use modelRegistry',
    );
  }

  const shouldSyncModels =
    hasModelSettings(settings) || config.modelRegistry !== undefined;

  if (!shouldSyncModels) return;

  const merged = mergeModelSettingsWithConfig(config, settings);
  const normalized = normalizeEditableSettings(merged, {
    defaultContextWindow: config.defaultContextWindow,
  });

  if (normalized.primaryModel !== undefined)
    config.primaryModel = normalized.primaryModel;
  if (normalized.primaryProvider !== undefined)
    config.primaryProvider = normalized.primaryProvider;
  if (normalized.primaryMaxTokens !== undefined)
    config.primaryMaxTokens = normalized.primaryMaxTokens;

  if (normalized.extractionModel !== undefined)
    config.extractionModel = normalized.extractionModel;
  if (normalized.extractionProvider !== undefined)
    config.extractionProvider = normalized.extractionProvider;
  if (normalized.extractionMaxTokens !== undefined)
    config.extractionMaxTokens = normalized.extractionMaxTokens;

  if (normalized.modelRegistry !== undefined)
    config.modelRegistry = normalized.modelRegistry;
  if (normalized.modelRoster !== undefined)
    config.modelRoster = normalized.modelRoster;
  if (normalized.modelCatalog !== undefined)
    config.modelCatalog = normalized.modelCatalog;
  if (normalized.modelRoleAssignments !== undefined) {
    config.modelRoleAssignments = normalized.modelRoleAssignments;
  }
}

/** Mutate config in place with defined settings values. */
export function applySettings(
  config: SubstrateConfig,
  settings: EditableSettings,
): void {
  applyCoreSettings(config, settings);
  applyProviderSettings(config, settings);
  applyWebAndGardenSettings(config, settings);
  applyVoiceSettings(config, settings);
  applyChannelSettings(config, settings);
  applyObsidianAndMoaSettings(config, settings);
  applyModelSettings(config, settings);
}

/**
 * A copy of the config with these settings. applySettings would move the clock
 * of the whole process along with the timezone, so here it is only checked.
 */
export function withSettings(
  config: SubstrateConfig,
  settings: EditableSettings,
): SubstrateConfig {
  const { activeTimezone, ...rest } = settings;
  const copy = { ...config };
  const timezone = activeTimezone?.trim();
  if (timezone) {
    validateActiveTimezone(timezone);
    copy.activeTimezone = timezone;
  }
  applySettings(copy, rest);
  return copy;
}
