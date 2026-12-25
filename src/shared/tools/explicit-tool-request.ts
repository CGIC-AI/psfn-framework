const EXPLICIT_TOOL_VERBS = '(?:call|use|invoke|run|execute|trigger|attempt)';

/**
 * Document ingest appends runtime-derived attachment data after this boundary.
 * Only the participant-authored prefix may opt into forced tool execution.
 */
export const DERIVED_ATTACHMENT_CONTEXT_BOUNDARY =
  '[Runtime note] The following attachment context was derived by the runtime from Participant-provided files.';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// r27lc: the lookahead needs the capital that STARTS the directive's own
// sentence, so the boundaries are looked for in the whole text and not in the
// text before the directive, which cuts that capital off.
const SENTENCE_BOUNDARY = /[.!?]["')\]]*\s+(?=[\p{Lu}\p{Lt}])/gu;
const PROHIBITION = /\b(?:no|not|never|avoid|forbid|forbidden|prohibit|prohibited|refrain|without)\b|n['’]t\b/iu;
const OPTIONAL = /\b(?:if|when)\s+(?:it\s+is\s+)?(?:needed|necessary|required|helpful|useful|appropriate)\b|\bas\s+needed\b|\boptionally\b/giu;
const OPTIONAL_JUST_BEFORE = /(?<=(?:\b(?:if|when)\s+(?:it\s+is\s+)?(?:needed|necessary|required|helpful|useful|appropriate)|\bas\s+needed|\boptionally)(?:\s*,)?\s*)/iuy;
const CLAUSE_END = /[,;.!?]|\bthen\b/giu;
const STEP_END = /[.;!?]/gu;
const TWICE = /\btwice\b/giu;
const WITH_ACTION = /\bwith\s+action\s+(?:"[^"]+"|'[^']+'|[\w-]+)/iu;

// A message can name a tool thousands of times. The two functions below are
// asked for one directive after the other and read the text once in all.

/** Whether the sentence at a place forbids what it names. */
function prohibitionFinder(text: string): (index: number) => boolean {
  const starts = [0, ...Array.from(text.matchAll(SENTENCE_BOUNDARY), boundary => boundary.index + boundary[0].length)];
  const prohibited: boolean[] = [];
  let sentence = 0;
  return (index) => {
    if ((starts[sentence] ?? 0) > index) sentence = 0;
    while ((starts[sentence + 1] ?? Infinity) <= index) sentence += 1;
    return prohibited[sentence] ??= PROHIBITION.test(text.slice(starts[sentence], starts[sentence + 1]));
  };
}

/** Where a pattern begins first from a place on; Infinity when it does not. */
function forwardFinder(text: string, pattern: RegExp): (from: number) => number {
  let searchedFrom = 0;
  let foundAt = -1;
  return (from) => {
    if (from < searchedFrom || from > foundAt) {
      pattern.lastIndex = from;
      searchedFrom = from;
      foundAt = pattern.exec(text)?.index ?? Infinity;
    }
    return foundAt;
  };
}

function isSameActionArgumentRestatement(
  requestText: string,
  previous: { name: string; end: number; explicit: boolean },
  current: { name: string; index: number; end: number; explicit: boolean },
  currentClauseEnd: number,
): boolean {
  if (!previous.explicit || !current.explicit || previous.name !== current.name) return false;
  const betweenDirectives = requestText.slice(previous.end, current.index);
  if (/\b(?:then|next|again|afterwards?|subsequently|second(?:ly)?|another|twice)\b/iu.test(betweenDirectives)) {
    return false;
  }
  if (!WITH_ACTION.test(betweenDirectives)) return false;
  // Asked first of the clause: of many directives in one clause only the last gets past it.
  const currentClause = requestText.slice(current.end, currentClauseEnd);
  if (WITH_ACTION.test(currentClause) || /\bother\b/iu.test(currentClause)) return false;
  if (/\bfirst\b/iu.test(betweenDirectives) && /\bsecond\b/iu.test(currentClause)) {
    return false;
  }
  const namedReferent = /\b(?:the\s+)?(?:same|exact|that)\s+([\p{L}\p{N}_-]+)\b/iu
    .exec(currentClause)?.[1];
  if (namedReferent) {
    return new RegExp(`\\b${escapeRegExp(namedReferent)}\\b`, 'iu').test(betweenDirectives);
  }
  return /\b(?:it|that)\b/iu.test(currentClause);
}

/**
 * Resolve active tools that the participant explicitly instructed the agent to
 * execute. Merely mentioning or asking about a tool is intentionally excluded.
 */
export function resolveExplicitlyRequestedToolNames(
  requestText: string,
  activeToolNames: readonly string[],
): string[] {
  return [...new Set(resolveExplicitToolRequestSequence(requestText, activeToolNames))];
}

/** Preserve every explicitly requested step, including repeated calls to one tool. */
export function resolveExplicitToolRequestSequence(
  requestText: string,
  activeToolNames: readonly string[],
): string[] {
  const attachmentBoundaryIndex = requestText.indexOf(DERIVED_ATTACHMENT_CONTEXT_BOUNDARY);
  const participantRequestText = attachmentBoundaryIndex >= 0
    ? requestText.slice(0, attachmentBoundaryIndex)
    : requestText;
  const isProhibitedAt = prohibitionFinder(participantRequestText);
  const optionalFrom = forwardFinder(participantRequestText, OPTIONAL);
  const clauseEndFrom = forwardFinder(participantRequestText, CLAUSE_END);
  const twiceFrom = forwardFinder(participantRequestText, TWICE);
  const stepEndFrom = forwardFinder(participantRequestText, STEP_END);
  const matches: Array<{
    name: string;
    index: number;
    end: number;
    repeatCount: number;
    explicit: boolean;
  }> = [];
  for (const rawName of activeToolNames) {
    const name = rawName.trim();
    if (!name) continue;
    const pattern = new RegExp(
      `\\b${EXPLICIT_TOOL_VERBS}\\s+(?:the\\s+)?(?:tool\\s+)?[\u0060]?${escapeRegExp(name)}[\u0060]?(?=\\s|[.,;:!?)]|$)`,
      'giu',
    );
    const explicitMatches: typeof matches = [];
    for (const match of participantRequestText.matchAll(pattern)) {
      const matchEnd = match.index + match[0].length;
      OPTIONAL_JUST_BEFORE.lastIndex = match.index;
      if (
        isProhibitedAt(match.index)
        || optionalFrom(matchEnd) < clauseEndFrom(matchEnd)
        || OPTIONAL_JUST_BEFORE.test(participantRequestText)
      ) {
        continue;
      }
      const directive = {
        name,
        index: match.index,
        end: matchEnd,
        repeatCount: twiceFrom(matchEnd) < stepEndFrom(matchEnd) ? 2 : 1,
        explicit: true,
      };
      matches.push(directive);
      explicitMatches.push(directive);
    }

    // One leading imperative can govern a comma-separated series of actions
    // on the same tool: "use orient with action A, orient with action B, and
    // orient with action C". Preserve those elided steps without treating an
    // arbitrary later mention as another invocation.
    const actionPattern = new RegExp(
      `[\u0060]?${escapeRegExp(name)}[\u0060]?\\s+with\\s+action\\s+(?:"[^"]+"|'[^']+'|[\\w-]+)`,
      'giu',
    );
    const actionMatches = [...participantRequestText.matchAll(actionPattern)];
    let activeSeries = false;
    let previousActionEnd = -1;
    let nextExplicit = 0;
    for (const actionMatch of actionMatches) {
      const actionIndex = actionMatch.index;
      const actionEnd = actionIndex + actionMatch[0].length;
      while ((explicitMatches[nextExplicit]?.end ?? Infinity) < actionIndex + name.length) nextExplicit += 1;
      const coveredByExplicitMatch = (explicitMatches[nextExplicit]?.index ?? Infinity) <= actionIndex;
      const connector = previousActionEnd >= 0
        ? participantRequestText.slice(previousActionEnd, actionIndex)
        : '';
      const continuesSeries: boolean = activeSeries
        && /^\s*,\s*(?:and\s+)?$/iu.test(connector);
      if (!coveredByExplicitMatch && continuesSeries) {
        matches.push({
          name,
          index: actionIndex,
          end: actionEnd,
          repeatCount: 1,
          explicit: false,
        });
      }
      activeSeries = coveredByExplicitMatch || continuesSeries;
      previousActionEnd = actionEnd;
    }
  }
  const orderedMatches = matches
    .sort((left, right) => left.index - right.index || left.name.localeCompare(right.name));
  const distinctSteps = orderedMatches.filter((match, index) => {
    const previous = orderedMatches[index - 1];
    return !previous
      || !isSameActionArgumentRestatement(participantRequestText, previous, match, stepEndFrom(match.end));
  });
  return distinctSteps
    .flatMap(match => Array.from({ length: match.repeatCount }, () => match.name));
}
