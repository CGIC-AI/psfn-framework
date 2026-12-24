import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Api,
  type Model,
  type ThinkingLevelMap,
} from '@earendil-works/pi-ai';
import {
  MODEL_THINKING_EFFORT_VALUES,
  type ModelThinkingEffort,
} from '../../shared/contracts/runtime-base.js';
import { reasoningCannotBeDisabled } from './declared-reasoning.js';
import {
  resolveRegisteredReasoningMetadata,
  type ModelLookupRuntime,
  type OpenAICompatibleEndpointModelConfig,
} from './models.js';
import type { RoutingCandidate } from './routing.js';

export type ReasoningSupportSource =
  | 'tuning_disabled'
  | 'registry_capability'
  | 'tuning_enabled'
  | 'catalogue'
  | 'undeclared';

export interface CandidateReasoningSupport {
  /** True when a reasoning effort sent for this candidate reaches the provider. */
  reasoning: boolean;
  /** Effort levels the bound model accepts, least to most. Empty when it cannot reason. */
  levels: readonly ModelThinkingEffort[];
  /**
   * Provider level names: the card's own map when it declares one, otherwise
   * the catalogue's, so routed endpoints map levels the same way.
   */
  thinkingLevelMap?: ThinkingLevelMap;
  source: ReasoningSupportSource;
}

type ReasoningCandidate = Pick<
  RoutingCandidate,
  'provider' | 'model' | 'supportsReasoning' | 'thinkingEnabled' | 'thinkingOffByDefault' | 'thinkingLevelMap'
>;

function supportedEfforts(thinkingLevelMap: ThinkingLevelMap | undefined): ModelThinkingEffort[] {
  const levels = getSupportedThinkingLevels({ reasoning: true, thinkingLevelMap } as Model<Api>);
  return MODEL_THINKING_EFFORT_VALUES.filter(level => levels.includes(level));
}

/**
 * Whether a candidate can carry a reasoning effort, and which levels it takes.
 *
 * An explicit models.json `capabilities.supportsReasoning` (implied by a
 * `capabilities.thinkingLevelMap`, whose level names then win over the
 * catalogue's) or `tuning.thinkingEnabled` is the owner's statement and wins. Without one, the
 * provider catalogue entry for the same provider/model decides, so a routed
 * OpenRouter slot that never declared the capability still reasons when the
 * catalogue says it can. `tuning.thinkingEnabled: false` always disables it.
 */
export function resolveCandidateReasoningSupport(
  catalogue: ModelLookupRuntime,
  candidate: ReasoningCandidate,
): CandidateReasoningSupport {
  if (candidate.thinkingEnabled === false) {
    return { reasoning: false, levels: [], source: 'tuning_disabled' };
  }
  const catalogueModel = resolveRegisteredReasoningMetadata(catalogue, candidate.provider, candidate.model);
  const thinkingLevelMap: ThinkingLevelMap | undefined = candidate.thinkingLevelMap
    ?? catalogueModel?.thinkingLevelMap;
  const supported = (source: ReasoningSupportSource): CandidateReasoningSupport => ({
    reasoning: true,
    levels: supportedEfforts(thinkingLevelMap),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    source,
  });
  if (typeof candidate.supportsReasoning === 'boolean') {
    return candidate.supportsReasoning
      ? supported('registry_capability')
      : { reasoning: false, levels: [], source: 'registry_capability' };
  }
  if (candidate.thinkingEnabled === true) return supported('tuning_enabled');
  if (catalogueModel?.reasoning === true) return supported('catalogue');
  return { reasoning: false, levels: [], source: 'undeclared' };
}

/**
 * How a routed call describes its model's reasoning to pi-ai, which then sends the requested effort or,
 * without one, the model's off control. The off control goes out only when the card asks for no reasoning
 * (`thinkingEnabled: false`, `thinkingEffort: none`, or a declared reasoning model that names no effort)
 * and the model can stop: one that always reasons refuses it. Any other call without an effort carries no
 * control and keeps the provider default (psfn-framework-xzt46, psfn-framework-rb7v1).
 */
export function resolveRoutedReasoning(
  catalogue: ModelLookupRuntime,
  candidate: ReasoningCandidate,
  effortRequested: boolean,
): Pick<
  OpenAICompatibleEndpointModelConfig,
  'reasoning' | 'thinkingLevelMap' | 'supportsReasoningEffort' | 'requiresReasoningContent'
> {
  const registered = resolveRegisteredReasoningMetadata(catalogue, candidate.provider, candidate.model);
  const requiresReasoningContent = registered?.requiresReasoningContent === true;
  const thinkingLevelMap = candidate.thinkingLevelMap ?? registered?.thinkingLevelMap;
  const describe = (levels: ThinkingLevelMap | undefined) => ({
    reasoning: true,
    ...(levels ? { thinkingLevelMap: levels } : {}),
    ...(candidate.thinkingLevelMap ? { supportsReasoningEffort: true } : {}),
    ...(requiresReasoningContent ? { requiresReasoningContent } : {}),
  });

  if (effortRequested) {
    return resolveCandidateReasoningSupport(catalogue, candidate).reasoning
      ? describe(thinkingLevelMap)
      : { reasoning: false };
  }
  const asksForNone = candidate.supportsReasoning
    ?? ((candidate.thinkingEnabled === false || candidate.thinkingOffByDefault) && registered?.reasoning === true);
  if (asksForNone && !reasoningCannotBeDisabled(thinkingLevelMap)) return describe(thinkingLevelMap);
  // Kept at its default the model may well reason, and pi-ai adds the content such a model requires only
  // when it is described as reasoning; `off: null` then keeps the off control out.
  return requiresReasoningContent && candidate.supportsReasoning !== false
    ? describe({ ...thinkingLevelMap, off: null })
    : { reasoning: false };
}

/** Bound a requested level to what the model accepts (pi-ai's own clamping order). */
export function clampEffortToSupport(
  requested: ModelThinkingEffort,
  support: CandidateReasoningSupport,
): ModelThinkingEffort | undefined {
  if (!support.reasoning || support.levels.length === 0) return undefined;
  if (support.levels.includes(requested)) return requested;
  const clamped = clampThinkingLevel(
    { reasoning: true, thinkingLevelMap: support.thinkingLevelMap } as Model<Api>,
    requested,
  );
  return support.levels.find(level => level === clamped);
}
