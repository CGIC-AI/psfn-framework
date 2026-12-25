import type { AgentMessage } from '../../boundary/pi-agent/index.js';
import {
  isToolResultOutcomeProjection,
  resolveToolCallOutcome,
} from '../../shared/contracts/tool-call-outcome.js';
import { resolveExplicitToolRequestSequence } from '../../shared/tools/explicit-tool-request.js';
import { EMBODY_TOOL_NAME } from '../session/body-movement.js';
import { CANONICAL_FIRST_PARTY_TOOL_SURFACES } from './tool-surface/registry.js';

// These checks read whatever a model wrote, on the one thread the whole
// companion runs on. A sentence start is `[.!?]\s)\s*`: with `\s+)\s*` a long run
// of blanks has a different match for every way to share it out.
const EXECUTION_SUCCESS_CLAIM_PATTERNS = [
  /(?:^|[.!?]\s)\s*(?:done|completed|finished|success)\s*[.!?]?(?:\s|$)/iu,
  /\b(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:successfully\s+)?(?:completed|finished|executed|ran|sent|saved|wrote|created|updated|deleted|fetched|downloaded|uploaded|attached|posted|published|scheduled|cancelled|canceled)\b/iu,
  /\b(?:the|that|your)\s+(?:operation|request|task|action|file|message|document|event|job)\s+(?:has been|was|is)\s+(?:successfully\s+)?(?:completed|finished|executed|sent|saved|created|updated|deleted|fetched|downloaded|uploaded|attached|posted|published|scheduled|cancelled|canceled)\b/iu,
  /(?:^|[.!?]\s)\s*(?:successfully\s+)?(?:completed|finished|executed|ran|sent|saved|wrote|created|updated|deleted|fetched|downloaded|uploaded|attached|posted|published|scheduled|cancelled|canceled)\b/iu,
];

export const UNCONFIRMED_TOOL_EXECUTION_CORRECTION =
  'No matching successful tool execution was recorded, so I cannot truthfully report that operation as completed.';

export const UNAVAILABLE_REQUESTED_TOOL_CORRECTION =
  'The requested tool is unavailable in the current live catalog, so no operation was executed.';

const STRUCTURED_EXECUTION_SUCCESS_KEY = /^(?:success|succeeded|completed|done|created|updated|deleted|sent|saved|wrote|written|executed|ran|fetched|downloaded|uploaded|attached|posted|published|scheduled|cancelled|canceled|restored|imported|appended|notified|inspected|viewed|listed|linked|redacted|considered|started|worked|toggled(?:Twice)?|disabledThenRestored)$/iu;
const STRUCTURED_EXECUTION_FAILURE_PATTERN = /\b(?:could not|cannot|can't|failed|failure|error|denied|blocked|refused|rejected|retired|unavailable|not executed|not completed)\b/iu;
const UNFINISHED_TOOL_EXECUTION_NARRATION_PATTERN = /(?:^|[.!?]\s)\s*(?:(?:now|next|then)\s+(?:(?:i|we)(?:'ll|\s+will|'m|\s+am|\s+are)?\s+)?|(?:i|we)(?:'ll|\s+will)\s+(?:now\s+)?)(?:call(?:ing)?|us(?:e|ing)|invok(?:e|ing)|runn?ing|execut(?:e|ing)|trigger(?:ing)?|updat(?:e|ing)|creat(?:e|ing)|send(?:ing)?|writ(?:e|ing)|delet(?:e|ing)|redact(?:ing)?|import(?:ing)?|patch(?:ing)?|mov(?:e|ing)|set(?:ting)?)\b/iu;

export function detectsUnfinishedToolExecutionNarration(responseText: string): boolean {
  // A structured JSON reply (e.g. a sleeptime-review plan) is data: its string
  // values describe proposed writes, not actions the assistant narrates.
  const structured = parseStructuredResponse(responseText);
  if (structured !== null && typeof structured === 'object') return false;
  return UNFINISHED_TOOL_EXECUTION_NARRATION_PATTERN.test(responseText.trim());
}

/** What is inside the code fence when the whole reply is one, otherwise the reply. */
function withoutCodeFence(trimmed: string): string {
  if (trimmed.length < 6 || !trimmed.startsWith('```') || !trimmed.endsWith('```')) return trimmed;
  return trimmed.slice(3, -3).replace(/^json/iu, '').trim();
}

function parseStructuredResponse(responseText: string): unknown {
  try {
    return JSON.parse(withoutCodeFence(responseText.trim()));
  } catch {
    return undefined;
  }
}

/**
 * The JSON object a reply ends with after a prose preamble (r6: "Correction -
 * ... Updated final:\n\n{"redacted":false,...}"), or undefined.
 */
function parseTrailingJsonObject(responseText: string): unknown {
  const trimmed = responseText.trim();
  if (!trimmed.endsWith('}')) return undefined;
  let start = trimmed.lastIndexOf('{');
  while (start >= 0) {
    try {
      return JSON.parse(trimmed.slice(start));
    } catch {
      // Not a complete object from here; widen to an earlier brace. At 0 there
      // is none, and `lastIndexOf` would read -1 as 0 and find this one again.
      start = start === 0 ? -1 : trimmed.lastIndexOf('{', start - 1);
    }
  }
  return undefined;
}

/** A success key explicitly set to false, and none set to true. */
function reportsStructuredExecutionFailure(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (containsStructuredExecutionSuccess(value)) return false;
  return Object.entries(value).some(([key, entry]) => entry === false && STRUCTURED_EXECUTION_SUCCESS_KEY.test(key));
}

function containsStructuredExecutionSuccess(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsStructuredExecutionSuccess);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, entry]) => (
    (entry === true && STRUCTURED_EXECUTION_SUCCESS_KEY.test(key))
    || containsStructuredExecutionSuccess(entry)
  ));
}

function claimsExecutionSuccess(responseText: string, explicitToolRequest: boolean): boolean {
  const structured = parseStructuredResponse(responseText) ?? parseTrailingJsonObject(responseText);
  // r6 memory_redact: a structured answer that explicitly reports the
  // operation as not done is not a success claim, whatever its preamble says
  // ("Updated final:" read as an "updated" success verb).
  if (reportsStructuredExecutionFailure(structured)) return false;
  if (EXECUTION_SUCCESS_CLAIM_PATTERNS.some(pattern => pattern.test(responseText))) return true;
  if (containsStructuredExecutionSuccess(structured)) return true;
  if (!explicitToolRequest || STRUCTURED_EXECUTION_FAILURE_PATTERN.test(responseText)) return false;
  return (Array.isArray(structured) && structured.length > 0)
    || (!!structured && typeof structured === 'object' && Object.keys(structured).length > 0);
}

/**
 * Whether the text names a tool by its identifier. Only snake_case identifiers
 * count: a single-word tool name ("memory", "notify") is ordinary prose.
 */
function namesToolIdentifier(text: string, toolNames: readonly string[]): boolean {
  return toolNames.some(name => (
    name.includes('_')
    && new RegExp(`(?<![\\p{L}\\p{N}_])${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\p{L}\\p{N}_])`, 'u').test(text)
  ));
}

/**
 * Reject a final assistant claim of execution success when every observed tool
 * result was a denial/rejection/skip. A prior success in the same parent turn
 * makes a later duplicate skip truthful and therefore does not trigger this
 * guard.
 */
export function rejectsUnconfirmedToolExecutionClaim(input: {
  requestText?: string;
  activeToolNames?: readonly string[];
  responseText: string;
  turnMessages: readonly AgentMessage[];
}): boolean {
  let observedNonExecutionOutcome = false;
  const successfulToolNames = new Set<string>();
  const observedToolOutcomes: Array<{ toolName: string; outcome: ReturnType<typeof resolveToolCallOutcome> }> = [];
  for (const message of input.turnMessages) {
    if (!isToolResultOutcomeProjection(message)) continue;
    const outcome = resolveToolCallOutcome(message);
    observedToolOutcomes.push({ toolName: message.toolName, outcome });
    // A movement of her body comes with nearly everything she says on a page. No claim below is about one.
    if (message.toolName === EMBODY_TOOL_NAME) continue;
    // lpxg3.2: a partial result is a call that ran and returned usable output;
    // a hold or a missing screening verdict is a call that ran and returned
    // nothing, so it belongs to neither bucket — it is not a claimable success
    // and it is not a call that never executed.
    if (outcome === 'success' || outcome === 'partial_result') {
      successfulToolNames.add(message.toolName);
      continue;
    }
    if (
      outcome === 'validation_rejection'
      || outcome === 'policy_denial'
      || outcome === 'duplicate_skip'
      || outcome === 'dependency_skip'
    ) {
      observedNonExecutionOutcome = true;
    }
  }

  const knownToolNames = [
    ...new Set([
      ...(input.activeToolNames ?? []),
      ...CANONICAL_FIRST_PARTY_TOOL_SURFACES.map(tool => tool.name),
    ]),
  ];
  const explicitlyRequestedToolSequence = resolveExplicitToolRequestSequence(
    input.requestText ?? '',
    knownToolNames,
  );
  const successClaimed = claimsExecutionSuccess(
    input.responseText,
    explicitlyRequestedToolSequence.length > 0,
  );
  // r27lc: a success claim that names a tool when the turn ran no tool at all
  // is a fabricated execution (e.g. an invented selfie_create file name),
  // whether or not the request phrased the call as an explicit directive.
  if (
    successClaimed
    && observedToolOutcomes.length === 0
    && namesToolIdentifier(input.responseText, knownToolNames)
  ) {
    return true;
  }
  if (explicitlyRequestedToolSequence.length > 0 && successClaimed) {
    let observedIndex = 0;
    for (const requestedToolName of explicitlyRequestedToolSequence) {
      while (
        observedIndex < observedToolOutcomes.length
        && (
          observedToolOutcomes[observedIndex]?.toolName !== requestedToolName
          || !['success', 'execution_failure'].includes(
            observedToolOutcomes[observedIndex]?.outcome ?? '',
          )
        )
      ) {
        observedIndex += 1;
      }
      const matchingOutcome = observedToolOutcomes[observedIndex];
      if (!matchingOutcome || matchingOutcome.outcome !== 'success') return true;
      observedIndex += 1;
    }
    return false;
  }

  return successfulToolNames.size === 0 && observedNonExecutionOutcome && successClaimed;
}
