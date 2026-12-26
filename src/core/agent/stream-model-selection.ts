import type { SubstrateStreamContext } from '../../boundary/pi-agent/index.js';
import type { CorrelationMetadata } from '../../shared/contracts/runtime.js';
import type { CoreSubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  resolveCandidates,
  resolveModelSelectionSlotForPurpose,
} from '../../primitives/llm/model-hint-routing.js';
import {
  resolveRoutingCandidates,
  type RoutingCandidate,
  type RoutingPurpose,
} from '../../primitives/llm/routing.js';

export interface CompanionStreamRoute {
  candidates: RoutingCandidate[];
  selectedSlotKey?: string;
}

/**
 * Resolve the per-companion selection before the shared fleet model is mounted.
 * The selected chain must lead interactive chat even while pi-agent state still
 * identifies the shared default; ordinary fallback candidates stay attached.
 */
export function resolveCompanionStreamRoute(
  config: CoreSubstrateConfig,
  purpose: RoutingPurpose,
): CompanionStreamRoute {
  const selectedSlotKey = resolveModelSelectionSlotForPurpose(
    config.modelPurposeSelection,
    purpose,
  );
  if (!selectedSlotKey) {
    return { candidates: resolveRoutingCandidates(config, purpose) };
  }
  return {
    candidates: resolveCandidates(config, purpose, { slotKey: selectedSlotKey }),
    selectedSlotKey,
  };
}

/** The chain one model call of a turn walks, and the lane the call counts for. */
export interface TurnStreamRoute extends CompanionStreamRoute {
  purpose: RoutingPurpose;
}

/**
 * The chain for the next model call of the turn under way.
 *
 * A turn with a picture belongs to the vision lane, with the chat lane behind it: once the picture has been put into
 * words any chat model can answer, but only one that sees while the request carries the picture itself.
 * On every other lane the companion's choice for that lane leads. Where she made none, and where the message names its
 * model, the mounted model does. Her choice for chat is only a fallback there: nobody made it for reflections or
 * delegated work.
 */
export function resolveTurnStreamRoute(
  config: CoreSubstrateConfig,
  turn: Partial<CorrelationMetadata> | undefined,
  messages: SubstrateStreamContext['messages'],
): TurnStreamRoute {
  const lane = turn?.modelLane;
  if (lane === undefined || lane === 'chat') {
    const purpose = lane ?? resolvePurposeOfStage(turn);
    return { purpose, ...resolveCompanionStreamRoute(config, purpose) };
  }
  if (lane === 'vision') {
    const vision = resolveCompanionStreamRoute(config, 'vision');
    const mustSee = messages.some(({ content }) => (
      Array.isArray(content) && content.some(block => block.type === 'image')
    ));
    const behind = resolveCompanionStreamRoute(config, 'chat').candidates.filter(candidate => (
      (!mustSee || candidate.supportsVision === true)
      && !vision.candidates.some(({ slotKey }) => slotKey === candidate.slotKey)
    ));
    return { ...vision, purpose: 'vision', candidates: [...vision.candidates, ...behind] };
  }
  if (lane !== 'named') {
    const own = resolveCompanionStreamRoute(config, lane);
    if (own.selectedSlotKey) return { purpose: lane, ...own };
  }
  return { purpose: 'chat', candidates: resolveCompanionStreamRoute(config, 'chat').candidates };
}

/** What a call outside the lanes of the turn loop is for, by the name of its stage. */
function resolvePurposeOfStage(context: Partial<CorrelationMetadata> | undefined): RoutingPurpose {
  const raw = context?.purpose?.toLowerCase() ?? '';
  if (raw.includes('vision')) return 'vision';
  if (raw.includes('reasoning')) return 'reasoning';
  if (raw.includes('summary')) return 'summary';
  if (raw.includes('extraction')) return 'extraction';
  if (raw.includes('import')) return 'import_processing';
  if (raw.includes('background')) return 'background';
  if (raw.includes('context')) return 'context';
  if (raw.includes('longcontext') || raw.includes('long_context')) return 'context';
  return 'chat';
}

/** Whether this companion chose the candidate's slot for the lane, so nothing may stand in for it. */
export function isCompanionSelectedSlot(
  config: CoreSubstrateConfig,
  purpose: RoutingPurpose,
  candidate: RoutingCandidate,
): boolean {
  return candidate.slotKey !== undefined
    && candidate.slotKey === resolveModelSelectionSlotForPurpose(config.modelPurposeSelection, purpose);
}
