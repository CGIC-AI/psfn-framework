import { randomUUID } from 'node:crypto';
import type { LLMProviderPort } from '../../core/agent/contracts.js';
import type { CompletionPurpose, ContextMessage, CorrelationMetadata, ObservabilityCallType } from '../../shared/contracts/runtime.js';
import { clampUnit } from '../../shared/utils/numeric.js';
import type { LLMCompletionOptions } from './client.js';
import { withModelCallPreemptionRetry } from './model-call-gate.js';
import type { RetryConfig } from './retry.js';

type DeliberationPurpose = Extract<CompletionPurpose, 'background' | 'reasoning'>;
export type DeliberationEpisodeKind = 'generic' | 'maintenance_reflection' | 'multi_model_consultation';
export type DeliberationEpisodeMode = 'foreground_blocking' | 'background_bounded';

const DEFAULT_VOICES: DeliberationPurpose[] = ['reasoning', 'background'];
const DEFAULT_AGGREGATOR_PURPOSE: DeliberationPurpose = 'reasoning';
const DEFAULT_EPISODE_KIND: DeliberationEpisodeKind = 'generic';
const DEFAULT_EPISODE_MODE: DeliberationEpisodeMode = 'foreground_blocking';

const DEFAULT_CAPS = {
  maxRounds: 4,
  maxTotalTokens: 8_000,
  maxWallTimeMs: 45_000,
};

/** The round count a deliberation runs to when its caller names none. */
export function defaultDeliberationMaxRounds(): number {
  return DEFAULT_CAPS.maxRounds;
}

const DEFAULT_FATIGUE = {
  noveltyFloor: 0.18,
  fatigueStep: 0.75,
  roundDrift: 0.08,
  minContinueProbability: 0.32,
};

const DEFAULT_COST = {
  inputUsdPerMillionTokens: 2,
  outputUsdPerMillionTokens: 8,
};

export type DeliberationStopReason =
  | 'fatigue_taper'
  | 'max_rounds'
  | 'token_cap'
  | 'time_cap';

export interface DeliberationCaps {
  maxRounds: number;
  maxTotalTokens: number;
  maxWallTimeMs: number;
  maxTokensPerRound?: number;
}

export interface DeliberationFatigueConfig {
  noveltyFloor: number;
  fatigueStep: number;
  roundDrift: number;
  minContinueProbability: number;
}

export interface DeliberationCostConfig {
  inputUsdPerMillionTokens: number;
  outputUsdPerMillionTokens: number;
}

export interface DeliberationEpisodeOptions {
  kind?: DeliberationEpisodeKind;
  mode?: DeliberationEpisodeMode;
}

export interface DeliberationEpisodeExit {
  reason: DeliberationStopReason;
  exhaustedBudget: boolean;
  maxRoundsReached: boolean;
  maxTotalTokensReached: boolean;
  maxWallTimeReached: boolean;
  maxTokensPerRoundReached: boolean;
  fatigueTapered: boolean;
}

export interface DeliberationEpisodeDescriptor {
  id: string;
  kind: DeliberationEpisodeKind;
  mode: DeliberationEpisodeMode;
  budget: DeliberationCaps;
  exit: DeliberationEpisodeExit;
}

export interface DeliberationVoiceTurn {
  purpose: DeliberationPurpose;
  requestedModel?: string;
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export interface DeliberationRound {
  index: number;
  /** Stage name when the round was produced by a fixed stage sequence. */
  stage?: string;
  voices: DeliberationVoiceTurn[];
  synthesis: string;
  aggregatorModel?: string;
  requestedAggregatorModel?: string;
  novelty: number;
  fatigue: number;
  continueProbability: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}

/** Context handed to a stage builder: the base prompt plus prior stage outputs. */
export interface DeliberationStageTurnContext {
  prompt: string;
  stageIndex: number;
  /** Trimmed outputs of previously completed stages, keyed by stage name. */
  stageOutputs: Readonly<Record<string, string>>;
}

/**
 * One step of a fixed stage sequence (e.g. evidence → synthesis →
 * contradiction). Each stage is exactly one completion; the shared budget
 * loop owns round counting, token/wall-time caps, cost accounting, and
 * per-stage correlation (`<originStage>.<stage name>`).
 */
export interface DeliberationStageDefinition {
  readonly name: string;
  readonly purpose: DeliberationPurpose;
  buildTurn(context: DeliberationStageTurnContext): {
    systemPrompt: string;
    messages: ContextMessage[];
  };
}

export interface DeliberationResult {
  sessionId: string;
  episode: DeliberationEpisodeDescriptor;
  output: string;
  stopReason: DeliberationStopReason;
  rounds: DeliberationRound[];
  voices: DeliberationPurpose[];
  caps: DeliberationCaps;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  startedAt: number;
  endedAt: number;
  durationMs: number;
}

export interface DeliberationOptions {
  sessionId?: string;
  episode?: DeliberationEpisodeOptions;
  /**
   * Canonical agent-owned identity and policy prompt. When present, it is
   * prepended to every provider system prompt while each voice/stage keeps its
   * own deliberation instruction as the lower-priority suffix.
   */
  authoritativeSystemPrompt?: string;
  voices?: DeliberationPurpose[];
  referenceModels?: string[];
  aggregatorModel?: string;
  aggregatorPurpose?: DeliberationPurpose;
  correlation?: Partial<CorrelationMetadata>;
  caps?: Partial<DeliberationCaps>;
  fatigue?: Partial<DeliberationFatigueConfig>;
  cost?: Partial<DeliberationCostConfig>;
  now?: () => number;
  /**
   * Fixed stage sequence mode: run each stage exactly once, in order, under
   * the shared caps (one stage = one round). Mutually exclusive with the
   * voices/aggregator/fatigue knobs — providing both fails closed.
   */
  stages?: readonly DeliberationStageDefinition[];
  /**
   * erv1q: the caller's LLM retry policy, bounding how often one voice, stage or
   * aggregator call that a model-call gate preemption interrupted is re-sent on
   * its model. Completed voices are kept across those retries; absent, the
   * shared retry defaults apply.
   */
  preemptionRetry?: RetryConfig;
}

interface DeliberationVoiceConfig {
  purpose: DeliberationPurpose;
  requestedModel?: string;
}

interface ResolvedDeliberationConfig {
  sessionId: string;
  episode: {
    kind: DeliberationEpisodeKind;
    mode: DeliberationEpisodeMode;
  };
  authoritativeSystemPrompt?: string;
  voices: DeliberationVoiceConfig[];
  aggregatorModel?: string;
  aggregatorPurpose: DeliberationPurpose;
  correlation?: Partial<CorrelationMetadata>;
  caps: DeliberationCaps;
  fatigue: DeliberationFatigueConfig;
  cost: DeliberationCostConfig;
  now: () => number;
  preemptionRetry?: RetryConfig;
}

function normalizePurposes(values: DeliberationPurpose[] | undefined): DeliberationPurpose[] {
  if (!Array.isArray(values) || values.length === 0) {
    return [...DEFAULT_VOICES];
  }

  const deduped: DeliberationPurpose[] = [];
  for (const purpose of values) {
    if (!deduped.includes(purpose)) deduped.push(purpose);
  }
  return deduped.length > 0 ? deduped : [...DEFAULT_VOICES];
}

function normalizeModelHints(values: string[] | undefined): string[] {
  if (!Array.isArray(values) || values.length === 0) return [];
  const hints: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || hints.includes(trimmed)) continue;
    hints.push(trimmed);
  }
  return hints;
}

function resolveVoiceConfigs(
  purposes: DeliberationPurpose[],
  referenceModels: string[],
): DeliberationVoiceConfig[] {
  if (referenceModels.length === 0) {
    return purposes.map(purpose => ({ purpose }));
  }

  return referenceModels.map((requestedModel, index) => {
    const purpose = purposes[index % purposes.length];
    if (!purpose) {
      throw new Error('Deliberation voice config requires at least one purpose');
    }
    return {
      purpose,
      requestedModel,
    };
  });
}

function tokenizeForNovelty(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map(token => token.trim())
    .filter(token => token.length > 2);
  return new Set(tokens);
}

function jaccardSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let overlap = 0;
  for (const token of left) {
    if (right.has(token)) overlap += 1;
  }
  const denominator = left.size + right.size - overlap;
  if (denominator <= 0) return 0;
  return overlap / denominator;
}

function noveltyAgainstHistory(candidate: string, history: Set<string>[]): number {
  if (history.length === 0) return 1;
  const candidateTokens = tokenizeForNovelty(candidate);
  if (candidateTokens.size === 0) return 0;

  let maxSimilarity = 0;
  for (const prior of history) {
    maxSimilarity = Math.max(maxSimilarity, jaccardSimilarity(candidateTokens, prior));
  }
  return clampUnit(1 - maxSimilarity);
}

function estimateCostUsd(
  costConfig: DeliberationCostConfig,
  inputTokens: number,
  outputTokens: number,
): number {
  const inputRate = Math.max(0, costConfig.inputUsdPerMillionTokens);
  const outputRate = Math.max(0, costConfig.outputUsdPerMillionTokens);
  return ((inputTokens * inputRate) + (outputTokens * outputRate)) / 1_000_000;
}

function resolveDeliberationConfig(options: DeliberationOptions = {}): ResolvedDeliberationConfig {
  const authoritativeSystemPrompt = options.authoritativeSystemPrompt?.trim();
  if (options.authoritativeSystemPrompt !== undefined && !authoritativeSystemPrompt) {
    throw new Error('authoritativeSystemPrompt must be a non-empty string when provided');
  }
  const voices = normalizePurposes(options.voices);
  const referenceModels = normalizeModelHints(options.referenceModels);
  const aggregatorModel = options.aggregatorModel?.trim() || undefined;
  const episodeKind = options.episode?.kind ?? DEFAULT_EPISODE_KIND;
  const episodeMode = options.episode?.mode ?? DEFAULT_EPISODE_MODE;
  const caps: DeliberationCaps = {
    maxRounds: Math.max(1, Math.floor(options.caps?.maxRounds ?? DEFAULT_CAPS.maxRounds)),
    maxTotalTokens: Math.max(256, Math.floor(options.caps?.maxTotalTokens ?? DEFAULT_CAPS.maxTotalTokens)),
    maxWallTimeMs: Math.max(250, Math.floor(options.caps?.maxWallTimeMs ?? DEFAULT_CAPS.maxWallTimeMs)),
    ...(options.caps?.maxTokensPerRound !== undefined
      ? { maxTokensPerRound: Math.max(1, Math.floor(options.caps.maxTokensPerRound)) }
      : {}),
  };

  const fatigue: DeliberationFatigueConfig = {
    noveltyFloor: clampUnit(options.fatigue?.noveltyFloor ?? DEFAULT_FATIGUE.noveltyFloor),
    fatigueStep: Math.max(0, options.fatigue?.fatigueStep ?? DEFAULT_FATIGUE.fatigueStep),
    roundDrift: Math.max(0, options.fatigue?.roundDrift ?? DEFAULT_FATIGUE.roundDrift),
    minContinueProbability: clampUnit(
      options.fatigue?.minContinueProbability ?? DEFAULT_FATIGUE.minContinueProbability,
    ),
  };

  const cost: DeliberationCostConfig = {
    inputUsdPerMillionTokens: Math.max(
      0,
      options.cost?.inputUsdPerMillionTokens ?? DEFAULT_COST.inputUsdPerMillionTokens,
    ),
    outputUsdPerMillionTokens: Math.max(
      0,
      options.cost?.outputUsdPerMillionTokens ?? DEFAULT_COST.outputUsdPerMillionTokens,
    ),
  };

  return {
    sessionId: options.sessionId ?? randomUUID(),
    episode: {
      kind: episodeKind,
      mode: episodeMode,
    },
    ...(authoritativeSystemPrompt ? { authoritativeSystemPrompt } : {}),
    voices: resolveVoiceConfigs(voices, referenceModels),
    ...(aggregatorModel ? { aggregatorModel } : {}),
    aggregatorPurpose: options.aggregatorPurpose === 'background'
      ? 'background'
      : DEFAULT_AGGREGATOR_PURPOSE,
    ...(options.correlation ? { correlation: options.correlation } : {}),
    caps,
    fatigue,
    cost,
    now: options.now ?? Date.now,
    ...(options.preemptionRetry ? { preemptionRetry: options.preemptionRetry } : {}),
  };
}

function buildProviderSystemPrompt(
  authoritativeSystemPrompt: string | undefined,
  deliberationInstruction: string,
): string {
  return [authoritativeSystemPrompt, deliberationInstruction.trim()]
    .filter((section): section is string => typeof section === 'string' && section.length > 0)
    .join('\n\n');
}

function buildVoiceMessages(
  prompt: string,
  previousSynthesis: string | null,
  roundIndex: number,
): ContextMessage[] {
  const messages: ContextMessage[] = [
    {
      role: 'user',
      content: `Reflection topic:\n${prompt}`,
    },
  ];

  if (previousSynthesis) {
    messages.push({
      role: 'assistant',
      content: `Previous round synthesis:\n${previousSynthesis}`,
    });
    messages.push({
      role: 'user',
      content: `Round ${roundIndex}: contribute only genuinely new angles or tensions.`,
    });
  } else {
    messages.push({
      role: 'user',
      content: `Round ${roundIndex}: share a strong perspective in 2-4 sentences.`,
    });
  }

  return messages;
}

function buildVoiceSystemPrompt(purpose: DeliberationPurpose): string {
  if (purpose === 'background') {
    return 'You are an intuitive inner voice. Focus on feelings, lived context, and practical implications. Keep it concise.';
  }
  return 'You are an analytical inner voice. Focus on structure, tradeoffs, and contradiction checks. Keep it concise.';
}

function buildAggregatorMessages(
  prompt: string,
  voiceTurns: DeliberationVoiceTurn[],
  previousSynthesis: string | null,
): ContextMessage[] {
  const voiceBlock = voiceTurns
    .map((voice, index) => `Voice ${index + 1} (${voice.purpose}):\n${voice.content}`)
    .join('\n\n');

  const content = [
    `Original reflection topic:\n${prompt}`,
    voiceBlock,
    previousSynthesis
      ? `Previous synthesis:\n${previousSynthesis}`
      : null,
    'Synthesize the strongest insights into one coherent reflection (2-5 sentences).',
  ]
    .filter(section => section != null)
    .join('\n\n');

  return [{ role: 'user', content }];
}

interface DeliberationCompletionProvider {
  complete(
    context: { systemPrompt: string; messages: ContextMessage[] },
    purpose: CompletionPurpose,
    options?: LLMCompletionOptions,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
  }>;
}

/**
 * One deliberation model call. A gate preemption re-sends this call on the same
 * model (erv1q) rather than throwing away the voices already completed; only a
 * preemption past the retry bound surfaces, as a yield the caller defers.
 */
async function completeForDeliberation(
  llmProvider: LLMProviderPort,
  context: { systemPrompt: string; messages: ContextMessage[] },
  purpose: CompletionPurpose,
  options: LLMCompletionOptions | undefined,
  preemptionRetry: RetryConfig | undefined,
): Promise<{
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}> {
  const completionProvider = llmProvider as DeliberationCompletionProvider;
  return await withModelCallPreemptionRetry(
    () => completionProvider.complete(context, purpose, options),
    preemptionRetry,
  );
}

function buildCompletionOptions(
  requestedModel: string | undefined,
  maxTokens: number | undefined,
  correlation?: Partial<CorrelationMetadata>,
): LLMCompletionOptions | undefined {
  if (!requestedModel && maxTokens === undefined && !correlation) return undefined;
  return {
    ...(requestedModel || maxTokens !== undefined
      ? {
        modelHint: {
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        },
      }
      : {}),
    ...(correlation ? { correlation } : {}),
  };
}

function buildDeliberationCorrelation(
  baseCorrelation: Partial<CorrelationMetadata> | undefined,
  stageSuffix: string,
  fallbackOriginType: ObservabilityCallType,
): Partial<CorrelationMetadata> {
  const baseOriginStage = baseCorrelation?.originStage?.trim();
  const originStage = baseOriginStage
    ? `${baseOriginStage}.${stageSuffix}`
    : `deliberation.${stageSuffix}`;
  const pinnedCallType = baseCorrelation?.callType ?? baseCorrelation?.originType;
  const resolvedCallType = pinnedCallType ?? fallbackOriginType;
  const shouldInferCallType = pinnedCallType === undefined
    && typeof baseCorrelation?.channelId === 'string'
    && baseCorrelation.channelId.trim().length > 0;
  return {
    ...(baseCorrelation?.turnId ? { turnId: baseCorrelation.turnId } : {}),
    ...(baseCorrelation?.requestId ? { requestId: baseCorrelation.requestId } : {}),
    ...(baseCorrelation?.channelId ? { channelId: baseCorrelation.channelId } : {}),
    ...(baseCorrelation?.toolName ? { toolName: baseCorrelation.toolName } : {}),
    ...(baseCorrelation?.toolCallId ? { toolCallId: baseCorrelation.toolCallId } : {}),
    ...(!shouldInferCallType ? { callType: resolvedCallType } : {}),
    purpose: originStage,
    ...(!shouldInferCallType ? { originType: resolvedCallType } : {}),
    originStage,
  };
}

function buildDeliberationEpisodeExit(
  caps: DeliberationCaps,
  stopReason: DeliberationStopReason,
  rounds: readonly DeliberationRound[],
  totalTokens: number,
): DeliberationEpisodeExit {
  const lastRound = rounds.at(-1);
  const lastRoundTokens = (lastRound?.inputTokens ?? 0) + (lastRound?.outputTokens ?? 0);
  const maxRoundsReached = stopReason === 'max_rounds';
  const maxWallTimeReached = stopReason === 'time_cap';
  const maxTotalTokensReached = stopReason === 'token_cap' && totalTokens >= caps.maxTotalTokens;
  const maxTokensPerRoundReached = stopReason === 'token_cap'
    && caps.maxTokensPerRound !== undefined
    && lastRoundTokens >= caps.maxTokensPerRound;
  const fatigueTapered = stopReason === 'fatigue_taper';

  return {
    reason: stopReason,
    exhaustedBudget:
      maxRoundsReached || maxWallTimeReached || maxTotalTokensReached || maxTokensPerRoundReached,
    maxRoundsReached,
    maxTotalTokensReached,
    maxWallTimeReached,
    maxTokensPerRoundReached,
    fatigueTapered,
  };
}

function validateDeliberationStages(
  options: DeliberationOptions,
): readonly DeliberationStageDefinition[] {
  const stages = options.stages ?? [];
  if (stages.length === 0) {
    throw new Error('Staged deliberation requires at least one stage');
  }

  const conflictingOptions = [
    options.voices !== undefined ? 'voices' : null,
    options.referenceModels !== undefined ? 'referenceModels' : null,
    options.aggregatorModel !== undefined ? 'aggregatorModel' : null,
    options.aggregatorPurpose !== undefined ? 'aggregatorPurpose' : null,
    options.fatigue !== undefined ? 'fatigue' : null,
  ].filter((name): name is string => name !== null);
  if (conflictingOptions.length > 0) {
    throw new Error(
      `Staged deliberation owns the stage sequence; remove unsupported options: ${conflictingOptions.join(', ')}`,
    );
  }

  const seenNames = new Set<string>();
  for (const stage of stages) {
    const name = typeof stage.name === 'string' ? stage.name.trim() : '';
    if (!name) {
      throw new Error('Staged deliberation stage names must be non-empty strings');
    }
    if (seenNames.has(name)) {
      throw new Error(`Staged deliberation stage name "${name}" is duplicated`);
    }
    seenNames.add(name);
  }

  return stages;
}

/**
 * Fixed-stage execution: each stage runs once, in order, under the shared
 * caps. Budget semantics match the multi-voice loop: pre-checks (wall time,
 * rounds, total tokens — in that order) skip the remaining stages, and a cap
 * crossed by a completed stage records its stop reason. A sequence that
 * finishes without hitting a cap exits as `max_rounds` (budgeted sequence
 * completed), never `fatigue_taper`.
 */
async function runStagedDeliberation(
  llmProvider: LLMProviderPort,
  prompt: string,
  options: DeliberationOptions,
): Promise<DeliberationResult> {
  const stages = validateDeliberationStages(options);
  const config = resolveDeliberationConfig(options);
  const startedAt = config.now();

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let estimatedCostUsd = 0;
  let output = '';
  let stopReason: DeliberationStopReason | null = null;
  const stageOutputs: Record<string, string> = {};
  const noveltyHistory: Set<string>[] = [];
  const rounds: DeliberationRound[] = [];

  for (const [stageIndex, stage] of stages.entries()) {
    if (config.now() - startedAt >= config.caps.maxWallTimeMs) {
      stopReason = 'time_cap';
      break;
    }
    if (rounds.length >= config.caps.maxRounds) {
      stopReason = 'max_rounds';
      break;
    }
    if (totalInputTokens + totalOutputTokens >= config.caps.maxTotalTokens) {
      stopReason = 'token_cap';
      break;
    }

    const roundStartedAt = config.now();
    const { systemPrompt, messages } = stage.buildTurn({ prompt, stageIndex, stageOutputs });
    const response = await completeForDeliberation(
      llmProvider,
      {
        systemPrompt: buildProviderSystemPrompt(config.authoritativeSystemPrompt, systemPrompt),
        messages,
      },
      stage.purpose,
      buildCompletionOptions(
        undefined,
        config.caps.maxTokensPerRound,
        buildDeliberationCorrelation(
          config.correlation,
          stage.name,
          stage.purpose === 'background' ? 'background' : 'tool',
        ),
      ),
      config.preemptionRetry,
    );

    const content = response.content.trim();
    totalInputTokens += response.inputTokens;
    totalOutputTokens += response.outputTokens;
    estimatedCostUsd += estimateCostUsd(config.cost, response.inputTokens, response.outputTokens);
    stageOutputs[stage.name] = content;

    const novelty = noveltyAgainstHistory(content, noveltyHistory);
    noveltyHistory.push(tokenizeForNovelty(content));

    rounds.push({
      index: rounds.length + 1,
      stage: stage.name,
      voices: [{
        purpose: stage.purpose,
        content,
        model: response.model,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
      }],
      synthesis: content,
      novelty,
      fatigue: 0,
      continueProbability: 1,
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      durationMs: config.now() - roundStartedAt,
    });
    output = content;

    if (config.now() - startedAt >= config.caps.maxWallTimeMs) {
      stopReason = 'time_cap';
    } else if (totalInputTokens + totalOutputTokens >= config.caps.maxTotalTokens) {
      stopReason = 'token_cap';
    } else if (
      config.caps.maxTokensPerRound !== undefined
      && response.inputTokens + response.outputTokens >= config.caps.maxTokensPerRound
    ) {
      stopReason = 'token_cap';
    }
  }

  if (!stopReason) {
    stopReason = 'max_rounds';
  }

  const endedAt = config.now();
  const totalTokens = totalInputTokens + totalOutputTokens;
  const exit = buildDeliberationEpisodeExit(config.caps, stopReason, rounds, totalTokens);
  return {
    sessionId: config.sessionId,
    episode: {
      id: config.sessionId,
      kind: config.episode.kind,
      mode: config.episode.mode,
      budget: config.caps,
      exit,
    },
    output,
    stopReason,
    rounds,
    voices: stages.map(stage => stage.purpose),
    caps: config.caps,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    estimatedCostUsd,
    startedAt,
    endedAt,
    durationMs: Math.max(0, endedAt - startedAt),
  };
}

export async function runDeliberation(
  llmProvider: LLMProviderPort,
  prompt: string,
  options: DeliberationOptions = {},
): Promise<DeliberationResult> {
  if (options.stages !== undefined) {
    return runStagedDeliberation(llmProvider, prompt, options);
  }

  const config = resolveDeliberationConfig(options);
  const startedAt = config.now();

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let estimatedCostUsd = 0;
  let fatigue = 0;
  let output = '';
  let stopReason: DeliberationStopReason | null = null;
  let previousSynthesis: string | null = null;
  const noveltyHistory: Set<string>[] = [];
  const rounds: DeliberationRound[] = [];

  for (let roundIndex = 1; roundIndex <= config.caps.maxRounds; roundIndex += 1) {
    const elapsedBeforeRound = config.now() - startedAt;
    if (elapsedBeforeRound >= config.caps.maxWallTimeMs) {
      stopReason = 'time_cap';
      break;
    }
    if (totalInputTokens + totalOutputTokens >= config.caps.maxTotalTokens) {
      stopReason = 'token_cap';
      break;
    }

    const roundStartedAt = config.now();
    const voices: DeliberationVoiceTurn[] = [];
    let roundInputTokens = 0;
    let roundOutputTokens = 0;
    let aggregatorModel: string | undefined;

    for (const voice of config.voices) {
      const roundRemainingTokens = config.caps.maxTokensPerRound !== undefined
        ? Math.max(1, config.caps.maxTokensPerRound - (roundInputTokens + roundOutputTokens))
        : undefined;
      if (roundRemainingTokens !== undefined && roundRemainingTokens <= 0) {
        stopReason = 'token_cap';
        break;
      }

      const response = await completeForDeliberation(
        llmProvider,
        {
          systemPrompt: buildProviderSystemPrompt(
            config.authoritativeSystemPrompt,
            buildVoiceSystemPrompt(voice.purpose),
          ),
          messages: buildVoiceMessages(prompt, previousSynthesis, roundIndex),
        },
        voice.purpose,
        buildCompletionOptions(
          voice.requestedModel,
          roundRemainingTokens,
          buildDeliberationCorrelation(
            config.correlation,
            `voice.${voice.purpose}`,
            voice.purpose === 'background' ? 'background' : 'tool',
          ),
        ),
        config.preemptionRetry,
      );

      totalInputTokens += response.inputTokens;
      totalOutputTokens += response.outputTokens;
      estimatedCostUsd += estimateCostUsd(config.cost, response.inputTokens, response.outputTokens);
      roundInputTokens += response.inputTokens;
      roundOutputTokens += response.outputTokens;

      voices.push({
        purpose: voice.purpose,
        ...(voice.requestedModel ? { requestedModel: voice.requestedModel } : {}),
        content: response.content.trim(),
        model: response.model,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
      });

      if (config.now() - startedAt >= config.caps.maxWallTimeMs) {
        stopReason = 'time_cap';
        break;
      }
      if (totalInputTokens + totalOutputTokens >= config.caps.maxTotalTokens) {
        stopReason = 'token_cap';
        break;
      }
      if (
        config.caps.maxTokensPerRound !== undefined
        && roundInputTokens + roundOutputTokens >= config.caps.maxTokensPerRound
      ) {
        stopReason = 'token_cap';
        break;
      }
    }

    if (voices.length === 0) {
      stopReason = stopReason ?? 'token_cap';
      break;
    }

    let synthesis = voices[voices.length - 1]!.content;

    if (!stopReason) {
      const roundRemainingTokens = config.caps.maxTokensPerRound !== undefined
        ? Math.max(1, config.caps.maxTokensPerRound - (roundInputTokens + roundOutputTokens))
        : undefined;
      if (roundRemainingTokens !== undefined && roundRemainingTokens <= 0) {
        stopReason = 'token_cap';
      } else {
        const synthesisResponse = await completeForDeliberation(
          llmProvider,
          {
            systemPrompt: buildProviderSystemPrompt(
              config.authoritativeSystemPrompt,
              'You are an inner synthesis layer. Merge multiple perspectives into a single reflection that preserves nuance and avoids repetition.',
            ),
            messages: buildAggregatorMessages(prompt, voices, previousSynthesis),
          },
          config.aggregatorPurpose,
          buildCompletionOptions(
            config.aggregatorModel,
            roundRemainingTokens,
            buildDeliberationCorrelation(
              config.correlation,
              'aggregator',
              'summary',
            ),
          ),
          config.preemptionRetry,
        );
        synthesis = synthesisResponse.content.trim();
        aggregatorModel = synthesisResponse.model;
        totalInputTokens += synthesisResponse.inputTokens;
        totalOutputTokens += synthesisResponse.outputTokens;
        estimatedCostUsd += estimateCostUsd(
          config.cost,
          synthesisResponse.inputTokens,
          synthesisResponse.outputTokens,
        );
        roundInputTokens += synthesisResponse.inputTokens;
        roundOutputTokens += synthesisResponse.outputTokens;

        if (config.now() - startedAt >= config.caps.maxWallTimeMs) {
          stopReason = 'time_cap';
        } else if (totalInputTokens + totalOutputTokens >= config.caps.maxTotalTokens) {
          stopReason = 'token_cap';
        } else if (
          config.caps.maxTokensPerRound !== undefined
          && roundInputTokens + roundOutputTokens >= config.caps.maxTokensPerRound
        ) {
          stopReason = 'token_cap';
        }
      }
    }

    const novelty = noveltyAgainstHistory(synthesis, noveltyHistory);
    noveltyHistory.push(tokenizeForNovelty(synthesis));
    fatigue = clampUnit(
      fatigue
      + ((1 - novelty) * config.fatigue.fatigueStep)
      + (roundIndex > 1 ? config.fatigue.roundDrift : 0),
    );
    const continueProbability = clampUnit(1 - fatigue);

    rounds.push({
      index: roundIndex,
      voices,
      synthesis,
      ...(aggregatorModel ? { aggregatorModel } : {}),
      ...(config.aggregatorModel ? { requestedAggregatorModel: config.aggregatorModel } : {}),
      novelty,
      fatigue,
      continueProbability,
      inputTokens: roundInputTokens,
      outputTokens: roundOutputTokens,
      durationMs: config.now() - roundStartedAt,
    });
    output = synthesis;
    previousSynthesis = synthesis;

    if (stopReason) break;

    if (
      novelty <= config.fatigue.noveltyFloor
      || continueProbability <= config.fatigue.minContinueProbability
    ) {
      stopReason = 'fatigue_taper';
      break;
    }
  }

  if (!stopReason) {
    stopReason = rounds.length >= config.caps.maxRounds ? 'max_rounds' : 'fatigue_taper';
  }

  const endedAt = config.now();
  const totalTokens = totalInputTokens + totalOutputTokens;
  const exit = buildDeliberationEpisodeExit(config.caps, stopReason, rounds, totalTokens);
  return {
    sessionId: config.sessionId,
    episode: {
      id: config.sessionId,
      kind: config.episode.kind,
      mode: config.episode.mode,
      budget: config.caps,
      exit,
    },
    output,
    stopReason,
    rounds,
    voices: config.voices.map(voice => voice.purpose),
    caps: config.caps,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    estimatedCostUsd,
    startedAt,
    endedAt,
    durationMs: Math.max(0, endedAt - startedAt),
  };
}
