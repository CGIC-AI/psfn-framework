import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentMessage } from '../../../boundary/pi-agent/index.js';
import {
  isToolResultOutcomeProjection,
  resolveToolCallOutcome,
  type ToolResultOutcomeProjection,
} from '../../../shared/contracts/tool-call-outcome.js';
import {
  healMissingImageAttachmentClaim,
  MISSING_IMAGE_ATTACHMENT_CORRECTION,
  rejectsMissingImageAttachmentClaim,
} from '../../../primitives/images/attachment-claim-guard.js';
import { createPseudoToolCallStreamGuard, detectPseudoToolCalls } from '../pseudo-tool-call-guard.js';
import { detectsUnfinishedToolExecutionNarration, rejectsUnconfirmedToolExecutionClaim } from '../tool-outcome-claim-guard.js';

// A reply can have several parts: what she writes before a tool, and what she
// writes after it. A check reads one part at a time, next to the results of the
// tools that belong to it, and what it finds wrong changes that part only.

/** The words of one message of hers. A reply without a transcript is one part without a message. */
export interface ReplyPart {
  text: string;
  message?: AssistantMessage;
}

export function joinReplyParts(parts: readonly ReplyPart[]): string {
  return parts.map(({ text }) => text).join('\n\n');
}

/** The reply with each part rewritten on its own; a part that has no words left is gone. */
export function rewriteReplyParts(
  parts: readonly ReplyPart[],
  rewrite: (text: string, part: ReplyPart) => string,
): ReplyPart[] {
  return parts
    .map(part => ({ ...part, text: rewrite(part.text, part) }))
    .filter(({ text }) => text.trim().length > 0);
}

function isResult(message: AgentMessage): message is AgentMessage & ToolResultOutcomeProjection {
  return isToolResultOutcomeProjection(message);
}

/** The tool results before a part and after it. All of them are before a part that has no place in the turn. */
function splitResults(part: ReplyPart, turnMessages: readonly AgentMessage[]) {
  const at = part.message ? turnMessages.indexOf(part.message) : -1;
  const place = at === -1 ? turnMessages.length : at;
  return {
    before: turnMessages.slice(0, place).filter(isResult),
    after: turnMessages.slice(place).filter(isResult),
  };
}

/** The tools that her last words call as text only. One that she called there as well has had its answer. */
export function findUnmadeToolCalls(
  parts: readonly ReplyPart[],
  turnMessages: readonly AgentMessage[],
  registeredToolNames: readonly string[],
): string[] {
  const last = parts.at(-1);
  if (!last) return [];
  const { after } = splitResults(last, turnMessages);
  return detectPseudoToolCalls(last.text, registeredToolNames)
    .filter(name => !after.some(({ toolName }) => toolName === name));
}

/** Without the calls written as text in front of a tool that ran. The stream has left them out too. */
export function dropPseudoToolCallsBeforeTools(
  parts: readonly ReplyPart[],
  turnMessages: readonly AgentMessage[],
  registeredToolNames: readonly string[],
): ReplyPart[] {
  return rewriteReplyParts(parts, (text, part) => {
    if (splitResults(part, turnMessages).after.length === 0) return text;
    const guard = createPseudoToolCallStreamGuard(registeredToolNames);
    return guard.push(text) + guard.flush();
  });
}

interface CheckedReply {
  parts: ReplyPart[];
  rejected: boolean;
}

/** Puts what `check` returns in the place of a part it finds wrong, and says a `correction` once. */
function correctReplyParts(
  parts: readonly ReplyPart[],
  correction: string,
  check: (part: ReplyPart) => string | null,
): CheckedReply {
  let rejected = false;
  let isCorrected = false;
  const checked = rewriteReplyParts(parts, (text, part) => {
    const instead = check(part);
    if (instead === null) return text;
    rejected = true;
    if (instead !== correction) return instead;
    if (isCorrected) return '';
    isCorrected = true;
    return correction;
  });
  return { parts: checked, rejected };
}

/** Pictures go out with the reply as a whole, so one of them backs a claim in any part. */
export function correctImageAttachmentClaims(parts: readonly ReplyPart[], attachmentCount: number): CheckedReply {
  return correctReplyParts(parts, MISSING_IMAGE_ATTACHMENT_CORRECTION, ({ text }) => (
    rejectsMissingImageAttachmentClaim({ responseText: text, attachmentCount })
      ? healMissingImageAttachmentClaim(text) || MISSING_IMAGE_ATTACHMENT_CORRECTION
      : null
  ));
}

/**
 * Her last words answer for the whole turn. What she wrote before them can only
 * tell of the tools before it, and a refusal that she got over later is no
 * evidence against it.
 */
export function correctToolExecutionClaims(parts: readonly ReplyPart[], input: {
  requestText: string;
  activeToolNames: readonly string[];
  turnMessages: readonly AgentMessage[];
  correction: string;
}): CheckedReply {
  const { requestText, activeToolNames, turnMessages, correction } = input;
  return correctReplyParts(parts, correction, (part) => {
    const isAnswer = part === parts.at(-1);
    const { before, after } = splitResults(part, turnMessages);
    const evidence = before.filter(({ toolName }) => !after.some(later => (
      later.toolName === toolName && resolveToolCallOutcome(later) === 'success'
    )));
    return rejectsUnconfirmedToolExecutionClaim({
      requestText,
      activeToolNames,
      responseText: part.text,
      turnMessages: isAnswer ? turnMessages : evidence,
      moreToCome: !isAnswer,
    }) ? correction : null;
  });
}

/** Whether the turn ends with words that announce an action. After words that a tool follows, she did act. */
export function endsWithUnfinishedNarration(parts: readonly ReplyPart[], turnMessages: readonly AgentMessage[]): boolean {
  const last = parts.at(-1);
  return last !== undefined
    && splitResults(last, turnMessages).after.length === 0
    && detectsUnfinishedToolExecutionNarration(last.text);
}
