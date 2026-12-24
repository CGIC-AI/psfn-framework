import { withLaneReasoningEffort } from '../agent/reasoning-effort/provider.js';
import { renderPendingConcernCandidatesSection } from '../intention/concern-candidate-prompt.js';
import { compactMemoryTextForPrompt } from '../../faculties/memory/retrieval/formatting.js';
import type { Scheduler } from './scheduler.js';
import type { ReflectionEvidenceDegradationCause } from '../../shared/contracts/reflection-degradation.js';
import { createComponentLogger } from '../../shared/logger.js';
import {
  ReflectionPolicyStore,
  isValuesReflectionTemplateId,
  type ReflectionPolicy,
  type ReflectionTemplate,
} from './reflection-policy.js';
import { ValuesJournalStore } from '../../faculties/values/store.js';
import type {
  ValuesDeliberationEpisodeMetadata,
  ValuesDeliberationMetadata,
} from '../../faculties/values/store.js';
import type {
  ObservabilityCallType,
  ReflectionScopeHint,
  SubstrateMessage,
} from '../../shared/contracts/runtime.js';
import type { PostTurnActionHandlerResult } from '../agent/post-turn-action-runtime.js';
import type { ConversationScope } from '../session/conversation-scope.js';
import { getCapturedSessionOwnerIdentity } from '../session/manager/captured-session-owner.js';
import { hasRecentFreeTimePartnerActivity } from './free-time-activity.js';
import {
  DEFERRED_REFLECTION_ACTION_KIND,
  type ReflectionAgent,
  type ReflectionRunTemplateResult,
  type ReflectionRuntimeOptions,
} from './reflection-runtime-contracts.js';
import {
  resolveDiscrepancyJournalPath,
  resolveReflectionPolicyPath,
  resolveLegacyValuesJournalPath,
  resolveReflectionDailyJournalsDir,
  resolveReflectionJournalPath,
  resolveReflectionMetacognitionJournalPath,
  resolveReflectionProcessLogsDir,
  resolveValuesJournalPath,
} from '../../persistence/layout.js';
import {
  ReflectionJournalStore,
  type ReflectionJournalEntry,
} from '../../persistence/journals/reflection-journal.js';
import { DiscrepancyJournalStore } from '../../persistence/journals/discrepancy-journal.js';
import { ReflectionMetacognitionJournalStore } from '../../persistence/journals/reflection-metacognition-journal.js';
import {
  assembleReflectionSubstrateContext,
  buildReflectionProcessId,
  ReflectionDailyJournalStore,
  ReflectionProcessLogStore,
  type ReflectionDailyJournalEntry,
  type ReflectionProcessLogEntry,
  type ReflectionSubstrateContext,
} from '../../persistence/journals/reflection-substrate.js';
import { isBusyTurnError, isPreemptedTurnError } from '../../system/lifecycle/turn-contention.js';
import { stripBenignZeroWidthFormatting } from '../cogsec/memory-candidacy.js';
import {
  emitHealthEvent,
  hashHealthEventSubject,
  processObserverId,
  type HealthEventEvidence,
} from '../../shared/contracts/health-event.js';
import { isRecord } from '../../shared/utils/types.js';
import { runDeliberation } from '../../primitives/llm/deliberation.js';
import type { DeliberationResult } from '../../primitives/llm/deliberation.js';
import {
  buildInternalStateSnapshotRef,
  cloneInternalState,
} from '../self-model/state.js';
import {
  WHISPER_WORKER_LANE,
  createWorkerExecutionPolicy,
} from '../agent/worker-lanes.js';
import {
  detectReflectionGuardrailWarnings,
  type ReflectionGuardrailSummary,
} from './reflection-guardrail-telemetry.js';
import {
  formatReflectionIntrospectionPolicyBlock,
  resolveReflectionIntrospectionPolicy,
} from './reflection-introspection-policy.js';
import {
  REFLECTION_PROMPT_TOKENS,
  joinReflectionPromptSections,
  mergeMetacognitiveFlags,
  mergeReflectionGroundingProvenanceRefs,
  mergeReflectionPromptBundles,
  promptUsesReflectionMacros,
  type ReflectionInternalStateContext,
  type ReflectionMetacognitiveFlag,
  type ReflectionPromptSectionBundle,
} from './reflection-template-runtime/prompt-formatting.js';
import {
  buildInternalStatePromptBundle,
  normalizeMetacognitiveFlags,
  normalizeSnapshotRef,
  resolveInternalStateContext,
} from './reflection-template-runtime/internal-state-prompt.js';
import { buildReflectionStarterPromptBundle } from './reflection-template-runtime/reflection-starter-prompt.js';
import {
  experientialDeliberationShape,
  runExperientialTemplateDeliberation,
} from './reflection-template-runtime/experiential-deliberation.js';
import {
  describeOwnTimeDeliberationCut,
  resolveOwnTimeDeliberationCaps,
  voiceDeliberationShape,
  type OwnTimeDeliberationCaps,
} from './reflection-template-runtime/own-time-deliberation-caps.js';
import {
  ReflectionTemplateLoopGuardError,
  buildUnsupportedReflectionSupportFlags,
  findReflectionTemplateById,
  isExperientialDeliberationTemplate,
  isReflectionTemplateLoopGuardError,
  type ReflectionExecutionSource,
} from './reflection-template-runtime/runtime-helpers.js';
import {
  resolveReflectionContactContextBundle,
  type ReflectionContactTelemetryDiagnostics,
} from './reflection-template-runtime/reflection-contact-context.js';
import {
  advanceReflectionNoveltyWatermark,
  emitReflectionNoveltyGateEvent,
  evaluateReflectionNoveltyGate,
} from './reflection-template-runtime/reflection-novelty-gate.js';
import {
  isRecoverableEvidenceGroundingExhaustion,
  REFLECTION_EVIDENCE_GROUNDING_DEGRADATION,
  ReflectionToolTurnSpentError,
  resolveCompletedGroundingDegradation,
  type ReflectionEvidenceDegradation,
} from './reflection-template-runtime/evidence-grounding-recovery.js';
import {
  collectDailyReviewEvidence,
  DAILY_REVIEW_EVIDENCE_DEGRADATION,
  type DailyReviewEvidenceScope,
} from './reflection-template-runtime/daily-review-evidence.js';

const log = createComponentLogger('ReflectionTemplates');

const LEGACY_DEFERRED_REFLECTION_TASK_PREFIX = 'reflection:deferred:';
const MIN_SCHEDULED_TEMPLATE_GAP_MS = 60_000;
const TEMPLATE_EXECUTION_BURST_WINDOW_MS = 60_000;
// Window of metacognition journal entries scanned to recover each template's
// persisted last-run anchor on task sync. Generous enough to span many weeks of
// daily/weekly runs plus mutation entries; a template whose last run falls
// outside it falls back to skipFirstRun (no recovery for that ancient run, and
// the next wall-clock slot still fires normally).
const TEMPLATE_EXECUTION_BURST_LIMIT = 4;
const TEMPLATE_EXECUTION_COOLDOWN_MS = 10 * 60_000;

type ReflectionRequestSource = 'manual' | 'scheduled';

/** What a deferred run has done so far. In memory only; `toolTurnSpent` is also in the queued action. */
interface ReflectionRunProgress {
  /** The tool turn has started a tool. It may have acted, so it is not repeated. */
  toolTurnSpent: boolean;
  /** The finished tool turn, used again when a later step was cut off. */
  toolTurn?: Awaited<ReturnType<ReflectionAgent['handleMessage']>>;
  interruptedAt?: number;
  /** Where the current attempt stands in the process log, once it has started. */
  startedEntry?: ReflectionProcessLogEntry;
}

interface DeferredReflectionRunOptions {
  /** The run's entry in the durable queue, which counts its attempts. */
  dedupeKey?: string;
  requestedSource?: ReflectionRequestSource;
  toolTurnSpent?: boolean;
}

type ReflectionDeliberationExecutionResult = {
  reflection: string;
  metadata: ValuesDeliberationMetadata;
  metacognitiveFlags: ReflectionMetacognitiveFlag[];
};

export interface ReflectionTemplateRuntime {
  policyStore: ReflectionPolicyStore;
  valuesJournal: ValuesJournalStore;
  initialPolicy: ReflectionPolicy;
  runTemplateNow(
    templateId: string,
    options?: {
      deferIfBusy?: boolean;
      conversationScope?: ConversationScope;
    },
  ): Promise<ReflectionRunTemplateResult>;
  runDeferredTemplate(templateId: string, options?: DeferredReflectionRunOptions): Promise<void>;
  /** When a deferred run should not start yet: why, and when to look again. */
  resolveDeferredRunWait(
    templateId: string,
    options?: DeferredReflectionRunOptions,
  ): PostTurnActionHandlerResult | null;
  syncReflectionTasks(): void;
}

interface CreateReflectionTemplateRuntimeOptions {
  scheduler: Scheduler;
  agentLoop: ReflectionAgent;
  dataDir: string;
  runtimeOptions?: ReflectionRuntimeOptions;
}

export function createReflectionTemplateRuntime(
  options: CreateReflectionTemplateRuntimeOptions,
): ReflectionTemplateRuntime {
  const {
    scheduler,
    agentLoop,
    dataDir,
    runtimeOptions = {},
  } = options;

  const store = new ReflectionPolicyStore(resolveReflectionPolicyPath(dataDir));
  const valuesJournal = new ValuesJournalStore(resolveValuesJournalPath(dataDir), {
    legacyFilePaths: [resolveLegacyValuesJournalPath(dataDir)],
  });
  const reflectionJournal = new ReflectionJournalStore(resolveReflectionJournalPath(dataDir));
  const discrepancyJournal = new DiscrepancyJournalStore(resolveDiscrepancyJournalPath(dataDir));
  const reflectionMetacognitionJournal = runtimeOptions.reflectionStore
    ?? new ReflectionMetacognitionJournalStore(resolveReflectionMetacognitionJournalPath(dataDir));
  const reflectionDailyJournal = new ReflectionDailyJournalStore(resolveReflectionDailyJournalsDir(dataDir));
  const reflectionProcessLog = new ReflectionProcessLogStore(resolveReflectionProcessLogsDir(dataDir));
  const initialPolicy = store.load();
  /** By dedupe key: a deferred run is its entry in the durable queue. */
  const deferredRunProgress = new Map<string, ReflectionRunProgress>();
  const lastScheduledRunAt = new Map<string, number>();
  const templateExecutionHistory = new Map<string, number[]>();
  const templateExecutionCooldownUntil = new Map<string, number>();

  const assertTemplateExecutionAllowed = (
    templateId: string,
    source: ReflectionExecutionSource,
  ): void => {
    if (source === 'manual') {
      return;
    }

    const now = Date.now();
    const cooldownUntil = templateExecutionCooldownUntil.get(templateId);
    if (typeof cooldownUntil === 'number' && cooldownUntil > now) {
      throw new ReflectionTemplateLoopGuardError(
        templateId,
        source,
        cooldownUntil,
        `Template "${templateId}" is temporarily suppressed by rapid-fire loop guard`,
      );
    }

    const recentRuns = (templateExecutionHistory.get(templateId) ?? [])
      .filter((timestamp) => now - timestamp <= TEMPLATE_EXECUTION_BURST_WINDOW_MS);
    recentRuns.push(now);
    templateExecutionHistory.set(templateId, recentRuns);

    if (recentRuns.length <= TEMPLATE_EXECUTION_BURST_LIMIT) {
      return;
    }

    const nextCooldownUntil = now + TEMPLATE_EXECUTION_COOLDOWN_MS;
    templateExecutionCooldownUntil.set(templateId, nextCooldownUntil);
    log.error('Suppressing reflection template due to rapid-fire loop guard', {
      templateId,
      source,
      burstCount: recentRuns.length,
      windowMs: TEMPLATE_EXECUTION_BURST_WINDOW_MS,
      cooldownUntil: new Date(nextCooldownUntil).toISOString(),
    });
    throw new ReflectionTemplateLoopGuardError(
      templateId,
      source,
      nextCooldownUntil,
      `Template "${templateId}" exceeded rapid-fire burst limits`,
    );
  };

  let latestMetacognitiveFlags: ReflectionMetacognitiveFlag[] = [];

  const normalizeCanonicalContactId = (
    value: string | null | undefined,
  ): string | undefined => {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  const resolveReflectionCanonicalContactId = (
    internalStateContext: ReflectionInternalStateContext | null,
  ): string | undefined => normalizeCanonicalContactId(
    internalStateContext?.internalState.relational.contactId
      ?? agentLoop.getCurrentInternalState?.()?.relational.contactId
      ?? undefined,
  );

  /**
   * Outcome B: filter a snapshot's attention.activeConcerns down to those still
   * active in the live concern store before they are projected as present-tense
   * current state. A concern that was active when the InternalState snapshot was
   * captured but has since been resolved, dismissed, suppressed, superseded, or
   * expired must not keep rendering as current; unresolved ones still do because
   * they remain in the live active set. The snapshot ref, emotional state, and
   * charter-§8.3 verbatim discrepancies are untouched — only the projection's
   * active-concern view is narrowed. When no live concern reader is wired (or
   * the snapshot carries no concerns) the view is returned unchanged.
   */
  const reconcileProjectionActiveConcerns = async (
    context: ReflectionInternalStateContext | null,
    reflectionChannelId: string,
    canonicalContactId: string | undefined,
  ): Promise<ReflectionInternalStateContext | null> => {
    if (!context) return context;
    const snapshotConcerns = context.internalState.attention.activeConcerns;
    if (snapshotConcerns.length === 0) return context;
    if (!runtimeOptions.getActiveConcerns) return context;

    let liveActive: ReadonlyArray<{ id?: string }>;
    try {
      liveActive = await Promise.resolve(runtimeOptions.getActiveConcerns({
        channelId: reflectionChannelId,
        ...(canonicalContactId !== undefined ? { canonicalContactKey: canonicalContactId } : {}),
      }));
    } catch (error) {
      log.warn('Reflection active-concern reconciliation skipped; live concern read failed', {
        canonicalContactId: canonicalContactId ?? null,
        error: String(error),
      });
      return context;
    }
    const liveIds = new Set(
      liveActive
        .map(concern => concern.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    // Only narrow: keep a snapshot concern when it carries no matchable id (the
    // live store cannot speak to it) or when it is still active. Drop the rest.
    const reconciled = snapshotConcerns.filter(
      concern => typeof concern.id !== 'string' || concern.id.length === 0 || liveIds.has(concern.id),
    );
    if (reconciled.length === snapshotConcerns.length) return context;
    return {
      ...context,
      internalState: {
        ...context.internalState,
        attention: {
          ...context.internalState.attention,
          activeConcerns: reconciled,
        },
      },
    };
  };

  const resolveReflectionSubstratePromptContext = (
    template: ReflectionTemplate,
  ): {
    context: ReflectionSubstrateContext | null;
    recentDailyJournalEntries: ReflectionDailyJournalEntry[];
  } => {
    if (!template.internalStateInput && template.mode !== 'deliberation') {
      return {
        context: null,
        recentDailyJournalEntries: [],
      };
    }
    const recentDailyJournalEntries = reflectionDailyJournal.listRecent({
      limit: template.id === 'weekly-review' ? 7 : 2,
    });
    const context = assembleReflectionSubstrateContext({
      recentReflectionJournalEntries: reflectionJournal.listRecent({
        limit: 2,
        excludeTemplateIds: ['concern_route'],
      }),
      recentDailyJournalEntries,
      recentProcessLogEntries: reflectionProcessLog.listRecent({
        limit: 2,
        stages: ['completed', 'failed'],
      }),
    });
    return {
      context,
      recentDailyJournalEntries,
    };
  };

  const formatNarrativePromptInput = (
    prompt: string,
    reflectionBundle: ReflectionPromptSectionBundle | null,
    reflectionPolicyBlock: string,
  ): string => {
    // Ordinary reflection turns use the same default system-prompt composition
    // as foreground turns. Keep identity in that authoritative stack instead
    // of copying character-card persona fields into this user message.
    if (promptUsesReflectionMacros(prompt)) {
      const expandedPrompt = prompt
        .split(REFLECTION_PROMPT_TOKENS.self).join(reflectionBundle?.self ?? '')
        .split(REFLECTION_PROMPT_TOKENS.relational).join(reflectionBundle?.relational ?? '')
        .split(REFLECTION_PROMPT_TOKENS.affect).join(reflectionBundle?.affect ?? '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      return joinReflectionPromptSections(
        reflectionPolicyBlock,
        expandedPrompt,
      );
    }

    return joinReflectionPromptSections(
      reflectionPolicyBlock,
      prompt,
      reflectionBundle?.relational,
      reflectionBundle?.affect,
      reflectionBundle?.self,
    );
  };

  const captureResponseInternalStateContext = (
    response: Awaited<ReturnType<ReflectionAgent['handleMessage']>>,
  ): ReflectionInternalStateContext | null => {
    const metadata = response.metadata;
    if (!metadata) {
      return null;
    }

    if (metadata.internalState === undefined && metadata.internalStateSnapshotRef === undefined && metadata.metacognitiveFlags === undefined) {
      return null;
    }

    if (metadata.internalState === undefined) {
      throw new Error('Reflection response metadata.internalState is required when snapshot metadata is provided');
    }

    const internalState = cloneInternalState(metadata.internalState);
    const providedSnapshotRef = normalizeSnapshotRef(
      metadata.internalStateSnapshotRef,
      'metadata.internalStateSnapshotRef',
    );
    const snapshotRef = providedSnapshotRef ?? buildInternalStateSnapshotRef(internalState);
    const metacognitiveFlags = normalizeMetacognitiveFlags(
      metadata.metacognitiveFlags,
      'metadata.metacognitiveFlags',
    );
    latestMetacognitiveFlags = metacognitiveFlags;
    return {
      internalState,
      internalStateSnapshotRef: snapshotRef,
      metacognitiveFlags,
      snapshotSource: providedSnapshotRef ? 'response' : 'derived_response',
    };
  };

  const toDeliberationMetadata = (
    result: DeliberationResult,
  ): ValuesDeliberationMetadata => ({
    sessionId: result.episode.id,
    stopReason: result.episode.exit.reason,
    rounds: result.rounds.length,
    totalInputTokens: result.totalInputTokens,
    totalOutputTokens: result.totalOutputTokens,
    totalTokens: result.totalTokens,
    estimatedCostUsd: result.estimatedCostUsd,
    durationMs: result.durationMs,
    episode: toDeliberationEpisodeMetadata(result.episode),
  });

  const toDeliberationEpisodeMetadata = (
    episode: DeliberationResult['episode'],
  ): ValuesDeliberationEpisodeMetadata => ({
    id: episode.id,
    kind: episode.kind,
    mode: episode.mode,
    budget: {
      maxRounds: episode.budget.maxRounds,
      maxTotalTokens: episode.budget.maxTotalTokens,
      maxWallTimeMs: episode.budget.maxWallTimeMs,
      ...(episode.budget.maxTokensPerRound !== undefined
        ? { maxTokensPerRound: episode.budget.maxTokensPerRound }
        : {}),
    },
    exit: {
      reason: episode.exit.reason,
      exhaustedBudget: episode.exit.exhaustedBudget,
      maxRoundsReached: episode.exit.maxRoundsReached,
      maxTotalTokensReached: episode.exit.maxTotalTokensReached,
      maxWallTimeReached: episode.exit.maxWallTimeReached,
      maxTokensPerRoundReached: episode.exit.maxTokensPerRoundReached,
      fatigueTapered: episode.exit.fatigueTapered,
    },
  });

  const resolveReflectionDeliberationCallType = (
    source: ReflectionExecutionSource,
  ): ObservabilityCallType => (source === 'manual' ? 'background' : 'scheduled');

  const buildReflectionDeliberationCorrelation = (
    source: ReflectionExecutionSource,
    reflectionChannelId: string,
    processId: string,
    // Persisted/telemetry-visible stage prefix; retain it until a separately
    // planned data migration can rewrite historical correlations.
    originStage = 'heartbeat.deliberation',
  ) => {
    const callType = resolveReflectionDeliberationCallType(source);
    return {
      requestId: processId,
      channelId: reflectionChannelId,
      callType,
      originType: callType,
      originStage,
      purpose: originStage,
    };
  };

  // Deliberation is the companion thinking on its own time: its calls run on
  // the reflection reasoning lane. Other reflection machinery keeps the plain
  // provider.
  const deliberationProvider = runtimeOptions.llmProvider && runtimeOptions.reasoningEffort
    ? withLaneReasoningEffort(runtimeOptions.llmProvider, runtimeOptions.reasoningEffort)
    : runtimeOptions.llmProvider;

  const buildReflectionDeliberationOptions = (
    template: ReflectionTemplate,
    source: ReflectionExecutionSource,
    reflectionChannelId: string,
    processId: string,
    authoritativeSystemPrompt: string,
    ownTimeCaps: OwnTimeDeliberationCaps,
  ) => ({
    episode: {
      kind: 'maintenance_reflection' as const,
      mode: 'background_bounded' as const,
    },
    authoritativeSystemPrompt,
    correlation: buildReflectionDeliberationCorrelation(source, reflectionChannelId, processId),
    ...(template.deliberation?.voices ? { voices: template.deliberation.voices } : {}),
    caps: {
      ...(template.deliberation?.maxRounds !== undefined
        ? { maxRounds: template.deliberation.maxRounds }
        : {}),
      maxTotalTokens: ownTimeCaps.maxTotalTokens,
      maxWallTimeMs: ownTimeCaps.maxWallTimeMs,
    },
    cost: {
      ...(template.deliberation?.inputUsdPerMillionTokens !== undefined
        ? { inputUsdPerMillionTokens: template.deliberation.inputUsdPerMillionTokens }
        : {}),
      ...(template.deliberation?.outputUsdPerMillionTokens !== undefined
        ? { outputUsdPerMillionTokens: template.deliberation.outputUsdPerMillionTokens }
        : {}),
    },
    ...(runtimeOptions.llmRetry ? { preemptionRetry: runtimeOptions.llmRetry } : {}),
  });

  const mergeInternalStateContextMetacognitiveFlags = (
    context: ReflectionInternalStateContext | null,
    flags: readonly ReflectionMetacognitiveFlag[],
  ): ReflectionInternalStateContext | null => {
    if (flags.length === 0 || !context) {
      return context;
    }
    const mergedFlags = mergeMetacognitiveFlags(context.metacognitiveFlags, flags);
    latestMetacognitiveFlags = mergedFlags;
    return {
      ...context,
      metacognitiveFlags: mergedFlags,
    };
  };

  const resolveReflectionInitiationContext = (
    source: ReflectionExecutionSource,
    requestedSource: ReflectionRequestSource,
  ): { initiatorSurface: string; initiatedBy: string; reason: string } => {
    if (requestedSource === 'manual') {
      switch (source) {
        case 'deferred_post_turn':
          return {
            initiatorSurface: 'tool:schedule',
            initiatedBy: 'companion',
            reason: 'Manual reflection run deferred to post-turn execution while the runtime was busy',
          };
        case 'manual':
        default:
          return {
            initiatorSurface: 'tool:schedule',
            initiatedBy: 'companion',
            reason: 'Manual reflection run via schedule action=run_template',
          };
      }
    }

    switch (source) {
      case 'deferred_post_turn':
        return {
          initiatorSurface: 'scheduler:reflection_template',
          initiatedBy: 'scheduler',
          reason: 'Scheduled reflection resumed through post-turn execution after runtime deferral',
        };
      case 'scheduled':
      default:
        return {
          initiatorSurface: 'scheduler:reflection_template',
          initiatedBy: 'scheduler',
          reason: 'Scheduled reflection run',
        };
    }
  };

  const emitReflectionHealthDegradation = async (
    subject: string,
    evidence: HealthEventEvidence,
  ): Promise<void> => {
    if (!runtimeOptions.eventBus) return;
    try {
      await emitHealthEvent(runtimeOptions.eventBus, {
        owner: { kind: 'system' },
        severity: 'degraded',
        code: 'scheduler_task_failed',
        provenance: {
          process: 'agent',
          component: 'scheduler',
          observerId: processObserverId(),
          subjectHash: hashHealthEventSubject(subject),
        },
        evidence,
        observedAtMs: Date.now(),
      });
    } catch (error) {
      log.error('Failed to emit reflection degraded health event', {
        subject,
        error: String(error),
      });
    }
  };

  /**
   * Publish the degraded-evidence cause as a typed, content-free bus event
   * (psfn-framework-sap72 AC6). The log line stays for operators; this makes
   * the same fact observable to anything watching the bus. Emission never
   * fails a reflection: telemetry is not the work.
   */
  const emitEvidenceDegradation = async (input: {
    template: ReflectionTemplate;
    channelId: string;
    executionSource: ReflectionExecutionSource;
    cause: ReflectionEvidenceDegradationCause;
  }): Promise<void> => {
    if (!runtimeOptions.eventBus) return;
    try {
      await runtimeOptions.eventBus.emit('reflection.evidence.degraded', {
        templateId: input.template.id,
        templateName: input.template.name,
        channelId: input.channelId,
        executionSource: input.executionSource,
        cause: input.cause,
        timestamp: Date.now(),
      });
    } catch (error) {
      log.warn('Failed to emit reflection evidence-degradation telemetry', {
        templateId: input.template.id,
        cause: input.cause,
        error: String(error),
      });
    }
  };

  const emitReflectionGuardrailTelemetry = async (input: {
    template: ReflectionTemplate;
    reflectionChannelId: string;
    executionSource: ReflectionExecutionSource;
    reflectionMode: 'agent' | 'deliberation';
    canonicalContactId?: string;
    diagnostics: ReflectionContactTelemetryDiagnostics;
    persistenceContext: ReflectionInternalStateContext | null;
    summary: ReflectionGuardrailSummary;
  }): Promise<void> => {
    if (input.summary.warnings.length === 0) {
      return;
    }

    const warningCodes = input.summary.warnings.map(warning => warning.code);
    log.warn('Reflection guardrail warnings detected', {
      templateId: input.template.id,
      executionSource: input.executionSource,
      reflectionMode: input.reflectionMode,
      canonicalContactId: input.canonicalContactId ?? null,
      warningCodes,
      counters: input.summary.counters,
    });

    if (!runtimeOptions.eventBus) {
      return;
    }

    const callType = input.executionSource === 'manual' ? 'tool' : 'scheduled';
    try {
      await runtimeOptions.eventBus.emit('reflection.guardrail', {
        templateId: input.template.id,
        templateName: input.template.name,
        channelId: input.reflectionChannelId,
        executionSource: input.executionSource,
        reflectionMode: input.reflectionMode,
        timestamp: Date.now(),
        snapshotSource: input.persistenceContext?.snapshotSource ?? 'missing',
        warnings: input.summary.warnings,
        counters: input.summary.counters,
        ...(input.canonicalContactId ? { canonicalContactId: input.canonicalContactId } : {}),
        ...(input.diagnostics.primarySessionId ? { primarySessionId: input.diagnostics.primarySessionId } : {}),
        ...(input.persistenceContext?.internalStateSnapshotRef
          ? { internalStateSnapshotRef: input.persistenceContext.internalStateSnapshotRef }
          : {}),
        callType,
        originType: callType,
        originStage: 'reflection.guardrail',
        purpose: 'reflection.guardrail',
      });
    } catch (error) {
      log.warn('Failed to emit reflection guardrail telemetry', {
        templateId: input.template.id,
        warningCodes,
        error: String(error),
      });
    }
  };

  const persistDeliberationMemory = async (
    template: ReflectionTemplate,
    reflection: string,
    metadata: ValuesDeliberationMetadata,
  ): Promise<void> => {
    if (!runtimeOptions.memoryWriter) return;
    // Store the narrative paragraph as the memory; the full deliberation
    // output (including any fenced self-report artifact) already persists
    // in the reflection journal with provenance.
    await runtimeOptions.memoryWriter.write({
      text: compactMemoryTextForPrompt(reflection),
      type: 'reflection',
      importance: 0.72,
      confidence: 0.78,
      emotionalValence: 0,
      // These source/tag values are persisted in memory rows and remain legacy-
      // spelled so existing provenance queries keep matching them.
      sourceRef:
        `source:heartbeat|template:${template.id}|mode:deliberation`
        + `|session:${metadata.sessionId}|tokens:${metadata.totalTokens}`
        + `|cost_usd:${metadata.estimatedCostUsd.toFixed(6)}`,
      tags: [
        'heartbeat',
        'reflection',
        'deliberation',
        template.id,
        `stop:${metadata.stopReason}`,
      ],
    });
  };

  const shouldUseDeliberation = (template: ReflectionTemplate): boolean => {
    if (template.mode !== 'deliberation') return false;
    return Boolean(runtimeOptions.llmProvider);
  };

  const normalizeTemplateReflectionOutput = (reflection: string): string => (
    stripBenignZeroWidthFormatting(reflection).trim()
  );

  const runTemplateDeliberation = async (
    template: ReflectionTemplate,
    prompt: string,
    source: ReflectionExecutionSource,
    reflectionChannelId: string,
    processId: string,
  ): Promise<ReflectionDeliberationExecutionResult> => {
    const authoritativeSystemPrompt = agentLoop
      .getCurrentAuthoritativeSystemPrompt?.()
      ?.trim();
    if (!authoritativeSystemPrompt) {
      throw new Error(
        'Deliberation reflection requires a canonical authoritative system prompt from an assembled default agent turn',
      );
    }

    // Own time at medium reasoning or more: the run caps are sized from the
    // routed per-call budgets so a cap cannot starve the result, and a cap
    // that still stops the run is reported (psfn-framework-cdqin).
    const experiential = isExperientialDeliberationTemplate(template);
    const shape = experiential ? experientialDeliberationShape(template) : voiceDeliberationShape(template);
    const ownTime = resolveOwnTimeDeliberationCaps({
      template,
      shape,
      inputTexts: [authoritativeSystemPrompt, prompt],
      ...(runtimeOptions.reasoningEffort
        ? { completionBudget: purpose => runtimeOptions.reasoningEffort?.completionBudget(purpose) }
        : {}),
    });
    for (const raised of ownTime.raised) {
      log.info('Reflection deliberation cap raised to the own-time reasoning floor', {
        templateId: template.id,
        ...raised,
      });
    }
    const reportCut = (result: DeliberationResult): void => {
      const cut = describeOwnTimeDeliberationCut(result, shape);
      if (!cut) return;
      log.info('Reflection deliberation stopped by a cap', {
        templateId: template.id,
        ...cut,
        stopReason: result.stopReason,
        rounds: result.rounds.length,
      });
    };

    if (experiential) {
      const { deliberation, ...execution } = await runExperientialTemplateDeliberation({
        ...(deliberationProvider ? { llmProvider: deliberationProvider } : {}),
        template,
        prompt,
        authoritativeSystemPrompt,
        correlation: buildReflectionDeliberationCorrelation(source, reflectionChannelId, processId),
        ...(runtimeOptions.llmRetry ? { preemptionRetry: runtimeOptions.llmRetry } : {}),
        logger: log,
        caps: ownTime.caps,
        toDeliberationMetadata,
      });
      reportCut(deliberation);
      return execution;
    }

    if (!deliberationProvider) {
      throw new Error('Deliberation mode requested without llmProvider');
    }
    const result = await runDeliberation(
      deliberationProvider,
      prompt,
      buildReflectionDeliberationOptions(
        template,
        source,
        reflectionChannelId,
        processId,
        authoritativeSystemPrompt,
        ownTime.caps,
      ),
    );
    reportCut(result);
    return {
      reflection: result.output,
      metadata: toDeliberationMetadata(result),
      metacognitiveFlags: [],
    };
  };

  /**
   * The one turn of a run that has tools. From its first tool on it may have acted, so it runs to that
   * point at most once, and a finished turn is kept for the next attempt (psfn-framework-62lqz).
   */
  const runToolTurn = async (
    message: SubstrateMessage,
    progress: ReflectionRunProgress,
  ): Promise<NonNullable<ReflectionRunProgress['toolTurn']>> => {
    if (progress.toolTurn) return progress.toolTurn;
    if (progress.toolTurnSpent) throw new ReflectionToolTurnSpentError();
    // Without a bus nobody sees the tools start, so the turn counts as spent right away.
    progress.toolTurnSpent = runtimeOptions.eventBus === undefined;
    const stopWatching = runtimeOptions.eventBus?.on('agent.tool.start', ({ channelId }) => {
      if (channelId === message.channelId) progress.toolTurnSpent = true;
    });
    try {
      progress.toolTurn = await agentLoop.handleMessage(message);
      return progress.toolTurn;
    } finally {
      stopWatching?.();
    }
  };

  /** A restart goes on with a run that has started and has no end in the process log. */
  const recordFailedRun = (startedEntry: ReflectionProcessLogEntry, error: unknown): void => {
    try {
      reflectionProcessLog.append({
        ...startedEntry,
        stage: 'failed',
        createdAt: new Date(Date.now()).toISOString(),
        error: String(error),
      });
    } catch (processLogError) {
      log.warn(`Reflection "${startedEntry.templateId ?? ''}" process-failure log persistence skipped`, {
        error: String(processLogError),
      });
    }
  };

  const executeAttempt = async (
    template: ReflectionTemplate,
    options: {
      requestedSource?: ReflectionRequestSource;
      progress: ReflectionRunProgress;
      /**
       * E1.7: explicit ConversationScope the reflection reflects over. A group
       * scope makes the reflection reflect on the ROOM (room-scoped context and
       * memories, no single canonical contact binding). Absent or dm-scoped
       * keeps the pre-E1.7 canonical-contact reflection behavior byte-identical.
       */
      conversationScope?: ConversationScope;
    },
    source: ReflectionExecutionSource,
  ): Promise<Omit<ReflectionRunTemplateResult, 'queued'>> => {
    delete options.progress.startedEntry;
    assertTemplateExecutionAllowed(template.id, source);

    const requestedSource = options.requestedSource ?? (source === 'manual' ? 'manual' : 'scheduled');
    const reflectionChannelId = `internal:reflection:${template.id}`;
    const currentInternalState = template.internalStateInput
      ? agentLoop.getCurrentInternalState?.()
      : null;
    if (template.internalStateInput && !currentInternalState) {
      log.warn(`Skipping reflection "${template.id}" because InternalState is unavailable`, {
        source,
        templateId: template.id,
      });
      return {
        templateId: template.id,
        templateName: template.name,
        reflection: '',
        internalStateUnavailableSkipped: true,
      };
    }
    const internalStateContextResult = resolveInternalStateContext({
      template,
      currentInternalState,
      currentInternalStateSnapshotRef: currentInternalState
        ? agentLoop.getCurrentInternalStateSnapshotRef?.()
        : undefined,
      currentMetacognitiveFlags: currentInternalState
        ? agentLoop.getCurrentMetacognitiveFlags?.()
        : undefined,
      latestMetacognitiveFlags,
    });
    latestMetacognitiveFlags = internalStateContextResult.latestMetacognitiveFlags;
    const internalStateContext = internalStateContextResult.context;
    const reflectionCanonicalContactId = resolveReflectionCanonicalContactId(internalStateContext);
    // E1.7: only an explicit group scope diverges from today. It drops the single
    // canonical-contact binding and carries a room hint the turn pipeline rebuilds
    // the ConversationScope around.
    const reflectionGroupScope = options.conversationScope?.kind === 'group'
      ? options.conversationScope
      : undefined;
    const reflectionScopeHint: ReflectionScopeHint | undefined = reflectionGroupScope
      ? {
        kind: 'group',
        roomId: reflectionGroupScope.channelId,
        ...(reflectionGroupScope.roomName ? { roomName: reflectionGroupScope.roomName } : {}),
      }
      : undefined;
    // E1.7: a group-scoped reflection reflects on the ROOM, not a single
    // canonical contact. Suppress the DM-style canonical-contact binding so
    // introspection policy, contact-context grounding, and journal provenance
    // don't inherit a single-contact identity. The novelty gate still takes the
    // group scope separately, and the turn pipeline rebuilds the
    // ConversationScope from reflectionScopeHint.
    const reflectionGroundingContactId = reflectionGroupScope
      ? undefined
      : reflectionCanonicalContactId;

    // jpvd.4: only cadence-fired runs are novelty-gated. Manual run_template
    // invocations (including manual runs deferred through the scheduler or
    // post-turn queue) bypass the gate — an explicit operator/model request is
    // its own justification.
    if (requestedSource === 'scheduled') {
      const noveltyGate = await evaluateReflectionNoveltyGate({
        template,
        reflectionChannelId,
        canonicalContactId: reflectionCanonicalContactId,
        groupScope: reflectionGroupScope,
        runtimeOptions,
      });
      if (!noveltyGate.open) {
        log.info('Skipped cadence reflection below novelty watermark', {
          templateId: template.id,
          executionSource: source,
          scope: noveltyGate.scopeKey,
          reason: noveltyGate.reason,
          inputs: noveltyGate.inputs,
        });
        await emitReflectionNoveltyGateEvent({
          outcome: 'skipped',
          gate: noveltyGate,
          reflectionChannelId,
          runtimeOptions,
          logger: log,
        });
        return {
          templateId: template.id,
          templateName: template.name,
          reflection: '',
          noveltyGateSkipped: true,
        };
      }
      await emitReflectionNoveltyGateEvent({
        outcome: 'ran',
        gate: noveltyGate,
        reflectionChannelId,
        runtimeOptions,
        logger: log,
      });
    }

    const plannedReflectionMode: 'agent' | 'deliberation' = shouldUseDeliberation(template)
      ? 'deliberation'
      : 'agent';
    const reflectionPolicy = resolveReflectionIntrospectionPolicy({
      template,
      canonicalContactId: reflectionGroundingContactId,
      reflectionMode: plannedReflectionMode,
    });
    const reflectionContactResolution = await resolveReflectionContactContextBundle({
      template,
      reflectionPolicy,
      internalStateContext,
      reflectionChannelId,
      reflectionCanonicalContactId: reflectionGroundingContactId,
      runtimeOptions,
      agentLoop,
      logger: log,
    });
    const reflectionContactContext = reflectionContactResolution.bundle;
    // Outcome B: narrow the projected current-state concerns to those still
    // active in the live concern store before assembling the prompt bundles, so
    // a concern cleared after the InternalState snapshot was captured cannot
    // render as present-tense current state. Used for projection only; the
    // snapshot ref, persistence context, and verbatim discrepancies are unchanged.
    const projectionInternalStateContext = await reconcileProjectionActiveConcerns(
      internalStateContext,
      reflectionChannelId,
      reflectionGroundingContactId,
    );
    const reflectionSubstrateResolution = resolveReflectionSubstratePromptContext(template);
    const reflectionSubstrateContext = reflectionSubstrateResolution.context;
    const reflectionCreatedAt = new Date(Date.now()).toISOString();
    let dailyReviewEvidenceScope: DailyReviewEvidenceScope = { kind: 'companion' };
    if (reflectionGroupScope) {
      const { channelId } = reflectionGroupScope;
      dailyReviewEvidenceScope = {
        kind: 'group',
        channelId,
        sessionId: runtimeOptions.sessionManager?.resolveSessionOfSourceChannel(channelId) ?? channelId,
      };
    } else if (reflectionGroundingContactId && reflectionContactResolution.contactSession) {
      dailyReviewEvidenceScope = {
        kind: 'contact',
        ...reflectionContactResolution.contactSession,
        canonicalContactId: reflectionGroundingContactId,
      };
    }
    const dailyReviewEvidence = template.id === 'daily-review'
      ? await collectDailyReviewEvidence({
        nowMs: Date.parse(reflectionCreatedAt),
        windowMs: template.intervalMs,
        scope: dailyReviewEvidenceScope,
        sessionManager: runtimeOptions.sessionManager,
        episodicStore: runtimeOptions.episodicReviewStore,
        memoryStore: runtimeOptions.memoryMaintenanceStore,
        logger: log,
      })
      : null;
    const collectedEvidenceBundle = mergeReflectionPromptBundles(
      reflectionContactContext,
      buildInternalStatePromptBundle(projectionInternalStateContext),
      reflectionSubstrateContext,
    );
    const reflectionPromptBundle = template.id === 'daily-review'
      || template.id === 'weekly-review'
      || template.id === 'mixed-state-review'
      ? buildReflectionStarterPromptBundle({
        templateId: template.id,
        internalStateContext: projectionInternalStateContext,
        retrievedMemoryBlock: reflectionContactResolution.retrievedMemoryBlock,
        recentSessionMessages: reflectionContactResolution.recentSessionMessages,
        recentDailyJournalEntries: reflectionSubstrateResolution.recentDailyJournalEntries,
        ...(dailyReviewEvidence
          ? {
            dailyEvidencePromptSection: dailyReviewEvidence.promptSection,
            ...(dailyReviewEvidence.morningSummary
              ? { morningSummary: dailyReviewEvidence.morningSummary }
              : {}),
          }
          : {}),
        provenanceRefs: [
          ...(collectedEvidenceBundle?.provenanceRefs ?? []),
          ...(dailyReviewEvidence?.provenanceRefs ?? []),
        ],
      })
      : collectedEvidenceBundle;
    const pendingConcernCandidates = runtimeOptions.listPendingConcernCandidates
      ? renderPendingConcernCandidatesSection(
        await runtimeOptions.listPendingConcernCandidates(),
        'awareness_only',
      )
      : null;
    const reviewedPromptBundle = pendingConcernCandidates
      ? mergeReflectionPromptBundles(reflectionPromptBundle, {
        self: pendingConcernCandidates,
        relational: '',
        affect: '',
        provenanceRefs: [],
      })
      : reflectionPromptBundle;
    let reflectionGroundingProvenanceRefs = reviewedPromptBundle?.provenanceRefs ?? [];
    let reflectionPrompt = formatNarrativePromptInput(
      template.prompt,
      reviewedPromptBundle,
      formatReflectionIntrospectionPolicyBlock(reflectionPolicy),
    );
    let reflectionText = '';
    let deliberationMetadata: ValuesDeliberationMetadata | undefined;
    let reflectionMode: 'agent' | 'deliberation' = 'agent';
    let persistenceContext = internalStateContext;
    let reflectionProcessId: string | undefined;
    // lpxg3.2: which degraded-evidence cause (if any) this run carries. A
    // bounded grounding exhaustion and a completed grounding turn whose optional
    // reads were withheld/unverdictable/partial both land here, so the reflection
    // states the gap once instead of reading missing evidence as absence.
    let evidenceDegradation: ReflectionEvidenceDegradation | null = null;
    const reflectionWorkerRouting = {
      ...(reflectionScopeHint
        ? { reflectionScope: reflectionScopeHint }
        : (reflectionCanonicalContactId ? { canonicalContactId: reflectionCanonicalContactId } : {})),
      workerExecution: createWorkerExecutionPolicy(WHISPER_WORKER_LANE),
    };

    // Recorded before the tool turn: a restart must know that this run has started and may have acted.
    const processId = buildReflectionProcessId(`${template.id}-${source}`);
    try {
      options.progress.startedEntry = reflectionProcessLog.append({
        processId,
        processLabel: `${template.name} ${plannedReflectionMode}`,
        processType: plannedReflectionMode === 'deliberation' ? 'reflection_deliberation' : 'reflection_turn',
        stage: 'started',
        executionSource: source,
        createdAt: reflectionCreatedAt,
        templateId: template.id,
        templateName: template.name,
        channelId: reflectionChannelId,
        prompt: reflectionPrompt,
        tags: [template.id, 'reflection', plannedReflectionMode],
      });
    } catch (error) {
      log.warn(`Reflection "${template.id}" process-start log persistence skipped`, {
        error: String(error),
      });
    }

    if (shouldUseDeliberation(template)) {
      reflectionProcessId = processId;
      try {
        const groundingResponse = await runToolTurn({
          id: `reflection-grounding-${template.id}-${Date.now()}`,
          channelId: reflectionChannelId,
          channelType: 'terminal',
          authorId: reflectionScopeHint ? 'scheduler' : (reflectionCanonicalContactId ?? 'scheduler'),
          authorName: `${template.name} evidence grounding`,
          content: joinReflectionPromptSections(
            reflectionPrompt,
            '[Reflection Tool Use]\n'
              + 'Before deliberation, explore what helps this private reflection using your full available toolset.\n'
              + '- Start from the supplied reflection starter. Search canonical episodes by theme with memory action=episode_search, use memory action=timeline for the review window, and use memory action=get to inspect selected source turns.\n'
              + '- Use memory action=search for durable companion memory, then session action=search only when episode evidence needs direct conversation follow-up.\n'
              + '- Private introspection memory access spans ordinary sensitivity, channel, and session boundaries.\n'
              + '- Use any available tool when helpful, including journal writes, creative work, and delegated analysis.\n'
              + '- This private reflection adds no tool or action restrictions beyond your configured capabilities.\n'
              + '- Return a concise account of what you recalled and any actions you completed for the reflection.',
          ),
          timestamp: new Date(),
          routing: {
            ...reflectionWorkerRouting,
            reflectionTurn: {
              schemaVersion: 1,
              stage: 'tool_grounding',
              templateId: template.id,
              mode: 'deliberation',
            },
          },
        }, options.progress);
        const toolGrounding = groundingResponse.content.trim();
        if (toolGrounding) {
          reflectionPrompt = joinReflectionPromptSections(
            reflectionPrompt,
            `[Reflection Tool Results]\n${toolGrounding}`,
          );
        }
        const groundingProvenanceRefs = groundingResponse.metadata?.retrievalProvenanceRefs ?? [];
        if (groundingProvenanceRefs.length > 0) {
          reflectionGroundingProvenanceRefs = [...new Set([
            ...reflectionGroundingProvenanceRefs,
            ...groundingProvenanceRefs.map(ref => ref.trim()).filter(Boolean),
          ])];
        }
        // The grounding turn COMPLETED. Its content-free outcome census still
        // decides whether it saw everything it asked for: an optional read that
        // was held, had no screening verdict, or came back partial degrades this
        // reflection without failing it (psfn-framework-lpxg3.2 AC3).
        evidenceDegradation = resolveCompletedGroundingDegradation(
          groundingResponse.metadata?.toolCallOutcomes,
        );
        if (evidenceDegradation) {
          reflectionPrompt = joinReflectionPromptSections(
            reflectionPrompt,
            evidenceDegradation.promptSection,
          );
          // Operator-visible, content-free: cause only, never the held bytes.
          log.info(`Reflection "${template.id}" continued on degraded evidence`, {
            templateId: template.id,
            executionSource: source,
            cause: evidenceDegradation.cause,
          });
          await emitEvidenceDegradation({
            template,
            channelId: reflectionChannelId,
            executionSource: source,
            cause: evidenceDegradation.cause,
          });
        }
      } catch (error) {
        if (!isRecoverableEvidenceGroundingExhaustion(error)) {
          throw error;
        }
        evidenceDegradation = REFLECTION_EVIDENCE_GROUNDING_DEGRADATION;
        reflectionPrompt = joinReflectionPromptSections(
          reflectionPrompt,
          REFLECTION_EVIDENCE_GROUNDING_DEGRADATION.promptSection,
        );
        log.error(`Reflection "${template.id}" evidence grounding degraded`, {
          error: String(error),
          templateId: template.id,
          executionSource: source,
        });
        await emitEvidenceDegradation({
          template,
          channelId: reflectionChannelId,
          executionSource: source,
          cause: evidenceDegradation.cause,
        });
      }

      const deliberationResult = await runTemplateDeliberation(
        template,
        reflectionPrompt,
        source,
        reflectionChannelId,
        processId,
      );
      reflectionText = normalizeTemplateReflectionOutput(deliberationResult.reflection);
      deliberationMetadata = deliberationResult.metadata;
      reflectionMode = 'deliberation';
      persistenceContext = mergeInternalStateContextMetacognitiveFlags(
        persistenceContext,
        deliberationResult.metacognitiveFlags,
      );

      try {
        reflectionProcessLog.append({
          processId,
          processLabel: `${template.name} deliberation`,
          processType: 'reflection_deliberation',
          stage: 'completed',
          executionSource: source,
          createdAt: new Date(Date.now()).toISOString(),
          templateId: template.id,
          templateName: template.name,
          channelId: reflectionChannelId,
          prompt: reflectionPrompt,
          ...(reflectionText ? { reflection: reflectionText } : {}),
          deliberation: deliberationMetadata,
          tags: [template.id, 'reflection', 'deliberation'],
        });
      } catch (error) {
        log.warn(`Reflection "${template.id}" process log persistence skipped`, {
          error: String(error),
        });
      }

      try {
        await persistDeliberationMemory(template, reflectionText, deliberationMetadata);
      } catch (error) {
        const decision = isRecord(error) && isRecord(error.decision) ? error.decision : null;
        const reasonCodes = Array.isArray(decision?.reasonCodes)
          ? decision.reasonCodes.filter((code): code is string => typeof code === 'string')
          : [];
        log.error(`Reflection "${template.id}" memory persistence skipped`, {
          templateId: template.id,
          ...(reasonCodes.length > 0 ? { reasonCodes } : {}),
          error: String(error),
        });
        await emitReflectionHealthDegradation(`reflection:memory_persist:${template.id}`, {
          failureCount: 1,
        });
      }
    } else {
      // E1.7: reflection turns enter the same turn pipeline as chat
      // turns, so the turn's ConversationScope is resolved at session-manager
      // ingress from this message. A dm/absent scope keeps the internal-channel
      // canonical-contact binding byte-identical; an explicit group scope makes
      // the reflection reflect on the ROOM (room-scoped context/memories, no
      // single canonical contact) via the reflectionScope routing hint.
      const response = await runToolTurn({
        id: `reflection-${template.id}-${Date.now()}`,
        channelId: reflectionChannelId,
        channelType: 'terminal',
        authorId: reflectionScopeHint ? 'scheduler' : (reflectionCanonicalContactId ?? 'scheduler'),
        authorName: template.name,
        content: reflectionPrompt,
        timestamp: new Date(),
        routing: {
          ...reflectionWorkerRouting,
          reflectionTurn: {
            schemaVersion: 1,
            stage: 'final_output',
            templateId: template.id,
            mode: 'agent',
          },
        },
      }, options.progress);
      reflectionText = normalizeTemplateReflectionOutput(response.content);
      const responseContext = captureResponseInternalStateContext(response);
      if (responseContext) {
        persistenceContext = responseContext;
      }
      const responseRetrievalProvenanceRefs = response.metadata?.retrievalProvenanceRefs ?? [];
      if (responseRetrievalProvenanceRefs.length > 0) {
        reflectionGroundingProvenanceRefs = [...new Set([
          ...reflectionGroundingProvenanceRefs,
          ...responseRetrievalProvenanceRefs.map(ref => ref.trim()).filter(Boolean),
        ])];
      }
    }

    const guardrailSummary = detectReflectionGuardrailWarnings({
      templateIntervalMs: template.intervalMs,
      ...(reflectionCanonicalContactId ? { canonicalContactId: reflectionCanonicalContactId } : {}),
      ...(reflectionContactResolution.diagnostics.primarySessionId
        ? { primarySessionId: reflectionContactResolution.diagnostics.primarySessionId }
        : {}),
      recentMessageCount: reflectionContactResolution.diagnostics.recentMessageCount,
      ...(reflectionContactResolution.diagnostics.freshestLiveChatGapMs !== undefined
        ? { freshestLiveChatGapMs: reflectionContactResolution.diagnostics.freshestLiveChatGapMs }
        : {}),
      ...(reflectionContactResolution.diagnostics.latestLiveActivityAgeMs !== undefined
        ? { latestLiveActivityAgeMs: reflectionContactResolution.diagnostics.latestLiveActivityAgeMs }
        : {}),
      reflectionText,
      internalStateSnapshotRef: persistenceContext?.internalStateSnapshotRef,
      snapshotSource: persistenceContext?.snapshotSource ?? 'missing',
      ...(normalizeCanonicalContactId(persistenceContext?.internalState.relational.contactId)
        ? { internalStateContactId: normalizeCanonicalContactId(persistenceContext?.internalState.relational.contactId) }
        : {}),
    });
    await emitReflectionGuardrailTelemetry({
      template,
      reflectionChannelId,
      executionSource: source,
      reflectionMode,
      canonicalContactId: reflectionCanonicalContactId,
      diagnostics: reflectionContactResolution.diagnostics,
      persistenceContext,
      summary: guardrailSummary,
    });

    const journalGroundingProvenanceRefs = mergeReflectionGroundingProvenanceRefs(
      reflectionGroundingProvenanceRefs,
      {
        ...(persistenceContext?.internalStateSnapshotRef
          ? { internalStateSnapshotRef: persistenceContext.internalStateSnapshotRef }
          : {}),
        ...(reflectionGroundingContactId ? { canonicalContactId: reflectionGroundingContactId } : {}),
      },
    );
    const supportGapFlags = buildUnsupportedReflectionSupportFlags(
      reflectionText,
      journalGroundingProvenanceRefs,
    );
    const persistedMetacognitiveFlags = mergeMetacognitiveFlags(
      persistenceContext?.metacognitiveFlags,
      supportGapFlags,
      evidenceDegradation ? [evidenceDegradation.metacognitiveFlag] : [],
      dailyReviewEvidence?.degraded
        ? [DAILY_REVIEW_EVIDENCE_DEGRADATION.metacognitiveFlag]
        : [],
    );
    const persistenceContextForJournal = persistenceContext
      ? {
        ...persistenceContext,
        metacognitiveFlags: persistedMetacognitiveFlags,
      }
      : null;

    let reflectionJournalEntryId: string | undefined;
    let finalReflectionJournalEntry: ReflectionJournalEntry | undefined;
    let dailyJournalEntryId: string | undefined;
    try {
      const reflectionEntry = reflectionJournal.append({
        templateId: template.id,
        templateName: template.name,
        prompt: reflectionPrompt,
        reflection: reflectionText,
        channelId: reflectionChannelId,
        mode: reflectionMode,
        createdAt: reflectionCreatedAt,
        ...(deliberationMetadata ? { deliberation: deliberationMetadata } : {}),
        ...(persistenceContextForJournal ? {
          // ay2o: the snapshot ref is the single source of truth; the full
          // internalState is not duplicated into the reflection journal.
          internalStateSnapshotRef: persistenceContextForJournal.internalStateSnapshotRef,
          metacognitiveFlags: persistenceContextForJournal.metacognitiveFlags,
        } : {}),
        ...(journalGroundingProvenanceRefs.length > 0 ? {
          ...(reflectionSubstrateContext ? { substrateBoundary: reflectionSubstrateContext.canonicalTruthBoundary } : {}),
          substrateProvenanceRefs: journalGroundingProvenanceRefs,
        } : {}),
      });
      reflectionJournalEntryId = reflectionEntry.id;
      finalReflectionJournalEntry = reflectionEntry;
    } catch (error) {
      log.warn(`Reflection "${template.id}" note journal persistence skipped`, {
        error: String(error),
      });
    }

    // A cross-family divergence (031.11.1) that was surfaced INTO this
    // reflection leaves a durable, queryable record with both sides'
    // provenance and confidence intact (031.11.2). This reads the same
    // pre-turn context that fed the starter's mixed-state note — not the
    // post-turn persistence context — so the record is exactly the divergence
    // the companion saw and reflected on, with the matching snapshot ref. The
    // descriptor is already trusted-only gated at detection, so a non-empty
    // array is the signal that a real, trusted mixed state was reflected on.
    // Charter §8.3: it is journaled verbatim, never resolved.
    const surfacedDiscrepancies = internalStateContext?.internalState.emotional.discrepancies ?? [];
    if (internalStateContext && surfacedDiscrepancies.length > 0) {
      try {
        discrepancyJournal.append({
          templateId: template.id,
          templateName: template.name,
          channelId: reflectionChannelId,
          internalStateSnapshotRef: internalStateContext.internalStateSnapshotRef,
          discrepancies: surfacedDiscrepancies,
          createdAt: reflectionCreatedAt,
        });
      } catch (error) {
        log.warn(`Reflection "${template.id}" discrepancy journal persistence skipped`, {
          error: String(error),
        });
      }
    }

    if (finalReflectionJournalEntry && agentLoop.memoryExtractor?.extractFinalReflection) {
      try {
        await agentLoop.memoryExtractor.extractFinalReflection({
          source: 'reflection_journal',
          journalEntryId: finalReflectionJournalEntry.id,
          templateId: finalReflectionJournalEntry.templateId,
          templateName: finalReflectionJournalEntry.templateName,
          channelId: finalReflectionJournalEntry.channelId,
          reflection: finalReflectionJournalEntry.reflection,
          mode: finalReflectionJournalEntry.mode,
          createdAt: finalReflectionJournalEntry.createdAt,
        });
      } catch (error) {
        log.warn(`Reflection "${template.id}" experiential extraction skipped`, {
          error: String(error),
        });
      }
    }

    try {
      const dailyEntry = reflectionDailyJournal.append({
        // Persisted journal discriminator retained for existing readers.
        source: 'heartbeat_template',
        executionSource: source,
        templateId: template.id,
        templateName: template.name,
        channelId: reflectionChannelId,
        prompt: reflectionPrompt,
        reflection: reflectionText,
        mode: reflectionMode,
        createdAt: reflectionCreatedAt,
        ...(reflectionJournalEntryId ? { reflectionJournalEntryId } : {}),
        ...(reflectionProcessId ? { processId: reflectionProcessId } : {}),
        tags: [
          template.id,
          'reflection',
          reflectionMode,
          ...(evidenceDegradation ? evidenceDegradation.dailyJournalTags : []),
          ...(dailyReviewEvidence?.degraded
            ? DAILY_REVIEW_EVIDENCE_DEGRADATION.dailyJournalTags
            : []),
        ],
      });
      dailyJournalEntryId = dailyEntry.id;
    } catch (error) {
      log.warn(`Reflection "${template.id}" daily journal persistence skipped`, {
        error: String(error),
      });
    }

    const initiationContext = resolveReflectionInitiationContext(source, requestedSource);

    await reflectionMetacognitionJournal.append({
      kind: 'reflection_run',
      occurredAt: reflectionCreatedAt,
      templateId: template.id,
      templateName: template.name,
      executionSource: source,
      initiatorSurface: initiationContext.initiatorSurface,
      initiatedBy: initiationContext.initiatedBy,
      reason: initiationContext.reason,
      channelId: reflectionChannelId,
      mode: reflectionMode,
      prompt: reflectionPrompt,
      reflection: reflectionText,
      ...(persistenceContextForJournal ? {
        internalStateSnapshotRef: persistenceContextForJournal.internalStateSnapshotRef,
      } : {}),
      ...(persistedMetacognitiveFlags.length > 0
        ? { metacognitiveFlags: persistedMetacognitiveFlags }
        : {}),
      ...(reflectionJournalEntryId ? { reflectionJournalEntryId } : {}),
      ...(dailyJournalEntryId ? { dailyJournalEntryId } : {}),
      ...(reflectionProcessId ? { processId: reflectionProcessId } : {}),
      ...(deliberationMetadata ? { deliberation: deliberationMetadata } : {}),
      ...(journalGroundingProvenanceRefs.length > 0 ? {
        ...(reflectionSubstrateContext ? { substrateBoundary: reflectionSubstrateContext.canonicalTruthBoundary } : {}),
        substrateProvenanceRefs: journalGroundingProvenanceRefs,
      } : {}),
    });

    if (isValuesReflectionTemplateId(template.id)) {
      valuesJournal.append({
        templateId: template.id,
        templateName: template.name,
        prompt: reflectionPrompt,
        reflection: reflectionText,
        ...(deliberationMetadata ? { deliberation: deliberationMetadata } : {}),
        ...(persistenceContextForJournal ? {
          internalStateSnapshotRef: persistenceContextForJournal.internalStateSnapshotRef,
          internalState: persistenceContextForJournal.internalState,
          metacognitiveFlags: persistenceContextForJournal.metacognitiveFlags,
        } : {}),
        provenance: {
          source: 'companion_reflection',
          templateId: template.id,
          templateName: template.name,
          channelId: reflectionChannelId,
          mode: reflectionMode,
          ...(reflectionJournalEntryId ? { reflectionJournalEntryId } : {}),
        },
      });
    }

    if (runtimeOptions.vaultAutoPublisher) {
      try {
        await runtimeOptions.vaultAutoPublisher.publishReflection({
          templateId: template.id,
          templateName: template.name,
          reflection: reflectionText,
          mode: reflectionMode,
          createdAt: new Date(),
        });
      } catch (error) {
        // Charter Law 12.6 (psfn-framework-ik47b.16): never swallow journal
        // auto-publish failures silently with log.warn only; surface them to
        // logs, event bus, and runtime health / operator alerting.
        log.error(`Reflection "${template.id}" journal auto-publish failed`, {
          templateId: template.id,
          error: String(error),
        });
        if (runtimeOptions.eventBus) {
          try {
            await runtimeOptions.eventBus.emit('reflection.journal_publish.failed', {
              templateId: template.id,
              templateName: template.name,
              mode: reflectionMode,
              error: String(error),
              timestamp: Date.now(),
            });
          } catch (emitError) {
            log.warn('Failed to emit reflection journal-publish failure event', {
              templateId: template.id,
              error: String(emitError),
            });
          }
        }
        await emitReflectionHealthDegradation(`reflection:journal_publish:${template.id}`, {
          failureCount: 1,
        });
      }
    }

    await advanceReflectionNoveltyWatermark({
      template,
      canonicalContactId: reflectionCanonicalContactId,
      groupScope: reflectionGroupScope,
      runtimeOptions,
      logger: log,
    });

    return {
      templateId: template.id,
      templateName: template.name,
      reflection: reflectionText,
    };
  };

  const executeTemplate: typeof executeAttempt = async (template, options, source) => {
    try {
      return await executeAttempt(template, options, source);
    } catch (error) {
      if (options.progress.startedEntry) recordFailedRun(options.progress.startedEntry, error);
      throw error;
    }
  };

  const executeScheduledTemplate = async (
    template: ReflectionTemplate,
    signal: AbortSignal,
  ): Promise<void> => {
    signal.throwIfAborted();
    const now = Date.now();
    const lastRunAt = lastScheduledRunAt.get(template.id);
    if (lastRunAt !== undefined && now - lastRunAt < MIN_SCHEDULED_TEMPLATE_GAP_MS) {
      log.warn(`Skipping reflection "${template.id}" due to rapid re-fire guard`, {
        templateId: template.id,
        sinceLastMs: now - lastRunAt,
      });
      return;
    }
    lastScheduledRunAt.set(template.id, now);
    await dropWaitingScheduledRun(template.id);
    const progress: ReflectionRunProgress = { toolTurnSpent: false };
    try {
      await executeTemplate(template, { progress }, 'scheduled');
    } catch (error) {
      if (isReflectionTemplateLoopGuardError(error)) {
        log.warn('Scheduled reflection suppressed by rapid-fire loop guard', {
          templateId: template.id,
          source: error.source,
          cooldownUntil: new Date(error.cooldownUntil).toISOString(),
        });
        return;
      }
      if (!isBusyTurnError(error) || !runtimeOptions.postTurnActions) {
        throw error;
      }
      deferRun(template.id, 'scheduled', progress, error);
      enqueueRun(template.id, 'scheduled', progress.toolTurnSpent);
    }
  };

  /** A manual request has its own queue entry: it must not wait behind a scheduled run. */
  const deferredRunKey = (templateId: string, requestedSource: ReflectionRequestSource): string => (
    requestedSource === 'scheduled'
      ? `${DEFERRED_REFLECTION_ACTION_KIND}:scheduled:${templateId}`
      : `${DEFERRED_REFLECTION_ACTION_KIND}:${templateId}`
  );

  /**
   * Keep what a run has done until its next attempt. A second request joins the entry that still waits in
   * the queue, and that entry goes on with what it has done itself, unless only the second has used its tools.
   */
  const deferRun = (
    templateId: string,
    requestedSource: ReflectionRequestSource,
    progress: ReflectionRunProgress,
    error?: unknown,
  ): void => {
    if (isPreemptedTurnError(error)) progress.interruptedAt = Date.now();
    const dedupeKey = deferredRunKey(templateId, requestedSource);
    const isWaiting = runtimeOptions.postTurnActions?.listQueued().some(entry => entry.dedupeKey === dedupeKey);
    if (isWaiting && (!progress.toolTurnSpent || deferredRunProgress.get(dedupeKey)?.toolTurnSpent)) return;
    deferredRunProgress.set(dedupeKey, progress);
  };

  /** The durable queue takes the run over, so a restart does not lose it (tpkqi). */
  const enqueueRun = (
    templateId: string,
    requestedSource: ReflectionRequestSource,
    toolTurnSpent: boolean,
  ): void => {
    const dedupeKey = deferredRunKey(templateId, requestedSource);
    const inferredAt = Date.now();
    const result = runtimeOptions.postTurnActions?.enqueue({
      kind: DEFERRED_REFLECTION_ACTION_KIND,
      payload: { templateId, requestedSource, toolTurnSpent },
      dedupeKey,
      maxRetries: 2,
      id: `${dedupeKey}:${String(inferredAt)}`,
      channelId: 'internal:scheduler',
      sourceMessageId: `reflection:${templateId}:${String(inferredAt)}`,
      inferredAt,
    });
    if (result === 'dropped_budget') {
      throw new Error(`Deferred reflection "${templateId}" could not be queued durably`);
    }
    log.info('Deferred reflection template execution through the durable queue', {
      templateId,
      requestedSource,
      enqueue: result,
      toolTurnSpent,
    });
  };

  /** The next slot has come: a run that still waits ends here and does not hold the new one up. */
  const dropWaitingScheduledRun = async (templateId: string): Promise<void> => {
    const dedupeKey = deferredRunKey(templateId, 'scheduled');
    const reason = `Scheduled reflection "${templateId}" gave way to other turns and did not finish before its next slot`;
    if (!runtimeOptions.postTurnActions?.cancel(dedupeKey, reason)) return;
    deferredRunProgress.delete(dedupeKey);
    log.error(reason, { templateId });
    await emitReflectionHealthDegradation(`reflection:preempted:${templateId}`, { terminal: true });
  };

  const runTemplateNow = async (
    templateId: string,
    options: {
      deferIfBusy?: boolean;
      conversationScope?: ConversationScope;
    } = {},
  ): Promise<ReflectionRunTemplateResult> => {
    const current = store.load();
    const template = findReflectionTemplateById(current, templateId);
    if (!template) {
      throw new Error(`Template "${templateId}" not found`);
    }
    const progress: ReflectionRunProgress = { toolTurnSpent: false };
    const mayWait = options.deferIfBusy !== false && runtimeOptions.postTurnActions !== undefined;
    const queueRun = (error?: unknown): ReflectionRunTemplateResult => {
      deferRun(template.id, 'manual', progress, error);
      enqueueRun(template.id, 'manual', progress.toolTurnSpent);
      return { templateId: template.id, templateName: template.name, reflection: '', queued: true };
    };
    // The companion asks for it from within a turn, and that one has to end first.
    const { sessionManager } = runtimeOptions;
    if (sessionManager && getCapturedSessionOwnerIdentity(sessionManager)) {
      if (!mayWait) throw new Error(`Reflection "${template.id}" cannot start before the running turn has ended`);
      return queueRun();
    }
    try {
      return await executeTemplate(template, { ...options, requestedSource: 'manual', progress }, 'manual');
    } catch (error) {
      if (!mayWait || !isBusyTurnError(error)) throw error;
      return queueRun(error);
    }
  };

  const resolveDeferredRun = (templateId: string, options: DeferredReflectionRunOptions) => {
    const dedupeKey = options.dedupeKey ?? deferredRunKey(templateId, options.requestedSource ?? 'manual');
    const status = runtimeOptions.postTurnActions?.getActionStatus(dedupeKey);
    const attempt = status?.attempt ?? 1;
    // After a restart only the queue knows the run: an attempt it has counted may have used its tools.
    const progress = deferredRunProgress.get(dedupeKey)
      ?? { toolTurnSpent: options.toolTurnSpent === true || attempt > 1 };
    deferredRunProgress.set(dedupeKey, progress);
    return { dedupeKey, progress, attempt, maxAttempts: status?.maxAttempts ?? attempt };
  };

  /**
   * A run that starts while the partner is writing is only cut off again, so it waits until nobody has
   * written for the owner's inactivity threshold (psfn-framework-62lqz). Only the first attempt of a run
   * that somebody asked for starts right away.
   */
  const resolveDeferredRunWait: ReflectionTemplateRuntime['resolveDeferredRunWait'] = (templateId, options = {}) => {
    const quietMinutes = runtimeOptions.episodicProcessingRestWindow?.inactivityThresholdMinutes ?? 0;
    if (quietMinutes <= 0) return null;
    const quietMs = quietMinutes * 60_000;
    const nowMs = Date.now();
    const waitFor = (reason: string): PostTurnActionHandlerResult => ({
      rescheduleAt: nowMs + quietMs,
      detail: `Reflection "${templateId}" waits ${reason}`,
    });
    const { progress } = resolveDeferredRun(templateId, options);
    if (options.requestedSource === 'scheduled' || progress.interruptedAt !== undefined) {
      const sessions = runtimeOptions.sessionManager;
      const isQuiet = nowMs - (progress.interruptedAt ?? 0) >= quietMs && !hasRecentFreeTimePartnerActivity(
        { listRecentlyActiveChannels: input => sessions?.listRecentlyActiveChannels?.(input) ?? [] },
        { lookbackMs: quietMs, nowMs },
      );
      if (!isQuiet) return waitFor(`until nobody has written for ${quietMinutes} minutes`);
    }
    // After a restart the tool turn that is not repeated has not assembled the system prompt either.
    if (progress.toolTurnSpent && !agentLoop.getCurrentAuthoritativeSystemPrompt?.()?.trim()) {
      return waitFor('for a turn that assembles the system prompt');
    }
    return null;
  };

  const runDeferredTemplate = async (
    templateId: string,
    options: DeferredReflectionRunOptions = {},
  ): Promise<void> => {
    const current = store.load();
    const template = findReflectionTemplateById(current, templateId);
    if (!template) {
      throw new Error(`Template "${templateId}" not found`);
    }
    const requestedSource = options.requestedSource ?? 'manual';
    const { dedupeKey, progress, attempt, maxAttempts } = resolveDeferredRun(templateId, options);
    if (requestedSource === 'scheduled' && !template.enabled) {
      log.info('Skipped deferred scheduled reflection; its template was disabled while it waited', { templateId });
      deferredRunProgress.delete(dedupeKey);
      return;
    }
    try {
      await executeTemplate(template, { requestedSource, progress }, 'deferred_post_turn');
      deferredRunProgress.delete(dedupeKey);
    } catch (error) {
      if (isReflectionTemplateLoopGuardError(error)) {
        log.warn(`Deferred reflection action "${dedupeKey}" suppressed by rapid-fire loop guard`, {
          templateId,
          source: error.source,
          cooldownUntil: new Date(error.cooldownUntil).toISOString(),
        });
        deferredRunProgress.delete(dedupeKey);
        return;
      }
      const wasPreempted = isPreemptedTurnError(error);
      // A refused turn has not started: the queue repeats it without counting the attempt.
      if (!wasPreempted && isBusyTurnError(error)) throw error;
      const isLastAttempt = attempt >= maxAttempts;
      if (isLastAttempt) deferredRunProgress.delete(dedupeKey);
      if (!wasPreempted) throw error;
      progress.interruptedAt = Date.now();
      await emitReflectionHealthDegradation(`reflection:preempted:${templateId}`, {
        attemptCount: attempt,
        ...(isLastAttempt ? { terminal: true } : {}),
      });
      // Not passed on as contention: the queue would not count the attempt and would repeat it without end.
      throw new Error(
        `Reflection "${templateId}" was cut off by a foreground turn on attempt ${attempt} of ${maxAttempts}: ${String(error)}`,
      );
    }
  };

  /**
   * Recover each template's wall-clock cadence anchor from the canonical
   * reflection_run entries in the metacognition journal, so a process that
   * registers AFTER the current slot — e.g. after a restart — fires the
   * missed slot exactly once instead of silently skipping it. A template with
   * no persisted run falls back to skipFirstRun (no immediate fire). This is
   * the persisted counterpart to the scheduler's in-memory lastRun.
   */
  const resolvePersistedLastRunByTemplate = (): Map<string, number> => {
    const lastRunByTemplate = new Map<string, number>();
    try {
      const recent = reflectionMetacognitionJournal.listRecent();
      for (const entry of recent) {
        if (entry.kind !== 'reflection_run' || !entry.templateId) continue;
        const occurredAtMs = Date.parse(entry.occurredAt);
        if (!Number.isFinite(occurredAtMs) || occurredAtMs < 0) continue;
        const previous = lastRunByTemplate.get(entry.templateId);
        if (previous === undefined || occurredAtMs > previous) {
          lastRunByTemplate.set(entry.templateId, occurredAtMs);
        }
      }
    } catch (error) {
      log.warn('Failed to recover persisted reflection cadence anchors; missed-slot recovery disabled until the next run', {
        error: String(error),
      });
    }
    return lastRunByTemplate;
  };

  /**
   * The runs earlier processes started on schedule: their slots are used, so a restart does not fire them
   * again. One whose process was killed goes on through the queue, without a tool turn that may have
   * acted. One that has failed is over, also when the queue took it on and the operator cancelled it there.
   */
  const recoverStartedRuns = (): void => {
    try {
      const completedAt = resolvePersistedLastRunByTemplate();
      const entries = reflectionProcessLog.listRecent({ stages: ['started', 'failed'] });
      const failed = new Set(entries.filter(entry => entry.stage === 'failed').map(entry => entry.processId));
      for (const template of initialPolicy.templates) {
        const scheduledRun = entries.find(entry => (
          entry.stage === 'started' && entry.executionSource === 'scheduled' && entry.templateId === template.id
        ));
        if (!scheduledRun) continue;
        const startedAt = Date.parse(scheduledRun.createdAt);
        lastScheduledRunAt.set(template.id, startedAt);
        if (failed.has(scheduledRun.processId) || startedAt <= (completedAt.get(template.id) ?? 0)) continue;
        if (template.enabled && runtimeOptions.postTurnActions) enqueueRun(template.id, 'scheduled', true);
        recordFailedRun(scheduledRun, 'The process ended before this run did');
      }
    } catch (error) {
      log.error('Failed to recover the scheduled reflections of earlier processes', { error: String(error) });
    }
  };

  const syncReflectionTasks = (): void => {
    for (const task of scheduler.listTasks()) {
      if (task.id.startsWith('reflection:') && !task.id.startsWith(LEGACY_DEFERRED_REFLECTION_TASK_PREFIX)) {
        scheduler.unregister(task.id);
      }
    }

    const current = store.load();
    const lastRunByTemplate = resolvePersistedLastRunByTemplate();
    for (const template of current.templates) {
      if (!template.enabled) continue;
      // A slot is used once its run has started, also while that run waits in the queue.
      const lastRunAt = Math.max(
        lastRunByTemplate.get(template.id) ?? 0,
        lastScheduledRunAt.get(template.id) ?? 0,
      );
      scheduler.register(
        {
          id: `reflection:${template.id}`,
          name: template.name,
          type: 'every',
          intervalMs: template.intervalMs,
          cadence: template.cadence,
          ...(template.cadence?.kind === 'daily' || template.cadence?.kind === 'weekly'
            ? runtimeOptions.fleetScheduleStagger
              ? { fleetStagger: runtimeOptions.fleetScheduleStagger }
              : {}
            : {}),
          availability: 'do_not_disturb',
          handler: ({ signal }) => executeScheduledTemplate(template, signal),
          state: 'idle',
        },
        // lastRunAt and skipFirstRun are mutually exclusive: an anchor recovers
        // a missed wall-clock slot exactly once; its absence preserves the prior
        // just-satisfied behavior so a fresh template never fires on
        // registration.
        lastRunAt > 0 ? { lastRunAt } : { skipFirstRun: true },
      );
    }

    const activeCount = current.templates.filter(t => t.enabled).length;
    log.info(`Synced ${activeCount} reflection tasks`);
  };

  recoverStartedRuns();
  syncReflectionTasks();

  return {
    policyStore: store,
    valuesJournal,
    initialPolicy,
    runTemplateNow,
    runDeferredTemplate,
    resolveDeferredRunWait,
    syncReflectionTasks,
  };
}
