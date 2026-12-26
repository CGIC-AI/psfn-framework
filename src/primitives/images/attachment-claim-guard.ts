import type { AgentMessage } from '../../boundary/pi-agent/index.js';
import {
  hasSuccessfulToolCallOutcome,
  type ToolResultOutcomeProjection,
} from '../../shared/contracts/tool-call-outcome.js';
import { isRecord } from '../../shared/utils/types.js';
import { GENERATED_IMAGE_HASH_FILENAME_BODY } from './file-naming.js';

const UNBACKED_GENERATED_IMAGE_FILENAME = new RegExp(
  String.raw`(?<![A-Za-z0-9_/\\:=?&#@.-])${GENERATED_IMAGE_HASH_FILENAME_BODY}(?![A-Za-z0-9_/\\.-])`,
  'iu',
);
// Begins at the first `![` in front of a `]` only: the next ones would read the same line again.
const UNBACKED_GENERATED_IMAGE_MARKDOWN_REMOVAL = new RegExp(
  String.raw`[\t ]?(?<!!\[[^\n\]]*?)!\[[^\n\]]*\]\(${GENERATED_IMAGE_HASH_FILENAME_BODY}\)`,
  'giu',
);
const UNBACKED_GENERATED_IMAGE_FILENAME_REMOVAL = new RegExp(
  `[\\t ]?(?:\\*{1,3}|_{1,3}|\`|\\[)?(?<![A-Za-z0-9_/\\\\:=?&#@.-])${GENERATED_IMAGE_HASH_FILENAME_BODY}(?![A-Za-z0-9_/\\\\.-])(?:\\*{1,3}|_{1,3}|\`|\\])?`,
  'giu',
);

// Every reply passes these. A run of blanks before a claim can be read in one
// way only, or a long one would take the square of its length.
const IMAGE_ATTACHMENT_CLAIM_PATTERNS = [
  {
    pattern: /(?:^\s*|\n[^\S\n]*)(?:\*{1,3}|_{1,3})\s*(?:image|photo|selfie)\s+(?:is\s+)?attached\s*(?:\*{1,3}|_{1,3})(?=\s|$)/iu,
    healing: 'marker',
  },
  {
    pattern: /(?:^\s*|\n[^\S\n]*)\[(?:image|photo|selfie)\s+(?:is\s+)?attached\](?=\s|$)/iu,
    healing: 'marker',
  },
  {
    pattern: UNBACKED_GENERATED_IMAGE_FILENAME,
    healing: 'marker',
  },
  {
    pattern: /(?:^|[.!?]\s)\s*here(?:'s| is)\s+(?:(?:(?:the|your|my|an?)\s+)?attached\s+(?:image|photo|selfie)(?!\s+(?:prompt|description|instructions?|caption|concept|idea|brief|analysis|text)\b)|(?:(?:the|your|my|an?)\s+)?(?:image|photo|selfie)(?=\s*(?:[.!?]|$)|\s+(?:below|here|for you)\b))/iu,
    healing: 'sentence',
  },
  {
    pattern: /(?:^|[.!?]\s)\s*attached\s+is\s+(?:(?:the|your|my|an?)\s+)?(?:image|photo|selfie)(?!\s+(?:prompt|description|instructions?|caption|concept|idea|brief|analysis|text)\b)/iu,
    healing: 'sentence',
  },
  {
    pattern: /(?:^|[.!?]\s)\s*(?:your|the|my|an?)\s+(?:image|photo|selfie)\s+is\s+attached(?:\s+(?:below|here))?\b/iu,
    healing: 'sentence',
  },
  {
    pattern: /(?:^|[.!?]\s)\s*(?:please\s+)?(?:see|find|view|open)\s+(?:(?:the|your|my|an?)\s+)?attached\s+(?:image|photo|selfie)(?!\s+(?:prompt|description|instructions?|caption|concept|idea|brief|analysis|text)\b)/iu,
    healing: 'sentence',
  },
  {
    pattern: /(?:^|[.!?]\s)\s*(?:(?:the|your|my|an?)\s+)?attached\s+(?:image|photo|selfie)(?!\s+(?:prompt|description|instructions?|caption|concept|idea|brief|analysis|text)\b)(?:\s+is)?\s+(?:below|here)\b/iu,
    healing: 'sentence',
  },
  {
    pattern: /(?:^|[.!?]\s)\s*i(?:'ve| have)?\s+(?:attached|included|added)\s+(?:(?:an?|the|your|my)\s+)?(?:image|photo|selfie)(?!\s+(?:prompt|description|instructions?|caption|concept|idea|brief|analysis|text|yesterday|earlier|last\s+(?:night|week|month|year)|in\s+(?:my|the)\s+(?:previous|prior|last)\s+message))(?:\s+(?:below|here|with this message))?\b/iu,
    healing: 'sentence',
  },
] as const;

const IMAGE_ATTACHMENT_MARKER_REMOVAL_PATTERNS = [
  /[\t ]?(?:\*{1,3}|_{1,3})\s*(?:image|photo|selfie)\s+(?:is\s+)?attached\s*(?:\*{1,3}|_{1,3})(?=\s|$)/giu,
  /[\t ]?\[(?:image|photo|selfie)\s+(?:is\s+)?attached\](?=\s|$)/giu,
  UNBACKED_GENERATED_IMAGE_MARKDOWN_REMOVAL,
  UNBACKED_GENERATED_IMAGE_FILENAME_REMOVAL,
] as const;

export const MISSING_IMAGE_ATTACHMENT_CORRECTION =
  'I could not attach an image because no image tool completed successfully this turn. '
  + 'I need to call selfie_create or generate_image before saying an image is attached.';

const IMAGE_EDIT_TOOL_NAMES = new Set([
  'generate_image',
  'media',
  'image_edit',
]);

const IMAGE_EDIT_ACTION = String.raw`(?:edit|modify|retouch|crop|resize|remove|replace|change|adjust|make)`;
const IMAGE_EDIT_REQUEST_MARKER = new RegExp(
  String.raw`(?:\b(?:please|can you|could you|would you|will you|i (?:want|need|would like) you to)\b|^\s*${IMAGE_EDIT_ACTION}\b)`,
  'iu',
);
const IMAGE_EDIT_ACTION_PATTERN = new RegExp(String.raw`\b${IMAGE_EDIT_ACTION}\b`, 'iu');
const NEGATED_IMAGE_EDIT_PATTERN = new RegExp(
  String.raw`\b(?:do not|don't|not asking you to|no need to)\s+(?:\w+\s+){0,2}${IMAGE_EDIT_ACTION}\b`,
  'iu',
);
const IMAGE_EDIT_INSTRUCTION_REQUEST_PATTERN =
  /\b(?:tell|explain|show)\s+me\s+how\s+to\b/iu;
const IMAGE_SUBJECT_PATTERN = /\b(?:image|photo|picture|selfie)\b/iu;

export const UNFULFILLED_IMAGE_EDIT_REQUEST_CORRECTION =
  'image_edit_execution_unconfirmed: I could not confirm that the requested image edit completed '
  + 'because no successful generate_image action="edit" result was recorded this turn.';

function isSuccessfulImageEditResult(result: ToolResultOutcomeProjection): boolean {
  if (!IMAGE_EDIT_TOOL_NAMES.has(result.toolName) || !isRecord(result.details)) {
    return false;
  }
  const imageResult = isRecord(result.details.mediaResult)
    ? result.details.mediaResult
    : isRecord(result.details.imageResult)
      ? result.details.imageResult
      : null;
  return imageResult?.mode === 'edit';
}

export function rejectsUnfulfilledImageEditRequest(input: {
  requestText: string;
  requestHasImageInput: boolean;
  /**
   * True only when a live user authored this turn's request. System-authored
   * turns (sleeptime review, reflection, scheduler prompts) quote historical
   * transcripts and task instructions; an edit phrase inside them is evidence
   * text, not a request to edit an image now.
   */
  requestAuthoredByUser: boolean;
  turnMessages: readonly AgentMessage[];
}): boolean {
  if (!input.requestAuthoredByUser) return false;
  const requestText = input.requestText.trim();
  const isWellFormedEditRequest = (
    IMAGE_EDIT_REQUEST_MARKER.test(requestText)
    && IMAGE_EDIT_ACTION_PATTERN.test(requestText)
    && (input.requestHasImageInput || IMAGE_SUBJECT_PATTERN.test(requestText))
    && !NEGATED_IMAGE_EDIT_PATTERN.test(requestText)
    && !IMAGE_EDIT_INSTRUCTION_REQUEST_PATTERN.test(requestText)
  );
  if (!isWellFormedEditRequest) return false;

  return !hasSuccessfulToolCallOutcome(
    input.turnMessages,
    isSuccessfulImageEditResult,
  );
}

export function rejectsMissingImageAttachmentClaim(input: {
  responseText: string;
  attachmentCount: number;
}): boolean {
  if (input.attachmentCount > 0) return false;
  return hasImageAttachmentClaim(input.responseText);
}

export function healMissingImageAttachmentClaim(responseText: string): string {
  const units = splitSentenceUnits(responseText);
  const healedUnits = units.map((unit) => {
    let healedUnit = unit;
    let removedClaim = false;

    while (hasImageAttachmentClaim(healedUnit)) {
      const sentenceClaim = IMAGE_ATTACHMENT_CLAIM_PATTERNS.some(
        claim => claim.healing === 'sentence' && claim.pattern.test(healedUnit),
      );
      if (sentenceClaim) {
        healedUnit = '';
        removedClaim = true;
        break;
      }

      const markerClaim = IMAGE_ATTACHMENT_CLAIM_PATTERNS.find(
        claim => claim.healing === 'marker' && claim.pattern.test(healedUnit),
      );
      if (!markerClaim) break;
      healedUnit = IMAGE_ATTACHMENT_MARKER_REMOVAL_PATTERNS.reduce(
        (text, pattern) => text.replace(pattern, ''),
        healedUnit,
      ).replace(/^[\t ]+/u, '');
      removedClaim = true;
    }

    if (removedClaim && healedUnit.trim().length === 0) {
      healedUnit = '';
    }
    return {
      responseText: healedUnit,
      removedAny: removedClaim,
      removedEntireUnit: removedClaim && healedUnit.length === 0,
    };
  });

  const anyRemoved = healedUnits.some(unit => unit.removedAny);
  let healedResponse = healedUnits.map(unit => unit.responseText).join('');
  if (hasImageAttachmentClaim(healedResponse)) return '';
  if (healedResponse.trim().length === 0) return '';
  if (!anyRemoved) return healedResponse;
  healedResponse = healedResponse.replace(/\n{3,}/gu, '\n\n');
  if (healedUnits[0]?.removedEntireUnit === true) {
    healedResponse = healedResponse.replace(/^\n+/u, '');
  }
  const lastHealedUnit = healedUnits.at(-1);
  return lastHealedUnit?.removedEntireUnit === true ? healedResponse.trimEnd() : healedResponse;
}

const IMAGE_GENERATION_TOOL_NAMES = new Set([
  'selfie_create',
  'generate_image',
  'media',
  'image_create',
  'image_edit',
]);

const NEGATED_SELFIE_REQUEST_MATCH =
  /\b(?:do not|don't|never|stop|not asking(?: you)? (?:to|for)|no need (?:to|for)|no)\s+(?:\w+\s+){0,3}(?:selfie|pic|photo|picture)s?\b/iu;
const SELFIE_HOW_TO_MATCH =
  /\b(?:tell|explain|show)\s+me\s+how\s+to\b|\bhow\s+do\s+(?:i|you)\s+take\b/iu;
const EXPLICIT_SELFIE_REQUEST_MATCH = new RegExp(
  [
    String.raw`\b(?:send|take|snap|share|show|give|post|make|generate|create|shoot|grab|drop)\s+(?:me\s+)?(?:a\s+|an\s+|another\s+|one\s+more\s+|one\s+|your\s+|the\s+)?(?:\w+\s+){0,3}selfies?\b`,
    String.raw`\b(?:can\s+i|could\s+i|may\s+i|i(?:'d| would)?\s+(?:love|like|want|need))\s+(?:to\s+)?(?:get|have|see)?\s*(?:a\s+|an\s+|another\s+|one\s+more\s+)?(?:\w+\s+){0,3}selfies?\b`,
    String.raw`(?:^\s*selfies?\s*(?:please|pls|[!?])?\s*$|\bselfies?\s+(?:please|pls)\b|\b(?:another|one\s+more|how\s+about\s+a|got\s+a)\s+(?:\w+\s+){0,2}selfies?\b)`,
  ].join('|'),
  'iu',
);
const SELFIE_ROLEPLAY_EMOTE_MATCH = new RegExp(
  [
    String.raw`(?:\*|_)\s*(?:(?:a|an)\s+)?(?:(?:quick|candid|mirror|new|fresh|cute|cozy)\s+){0,2}selfie\b[^\n*_]{0,120}(?:\*|_)`,
    String.raw`(?:\*|_)[^\n*_]{0,80}\b(?:snaps?|snapping|takes?|taking|sends?|sending|shoots?|shooting|captures?|capturing|poses?|posing|clicks?|clicking)\b[^\n*_]{0,60}\b(?:selfie|photo|pic|picture|shot|camera|shutter)\b[^\n*_]{0,80}(?:\*|_)`,
    String.raw`\[\s*(?:(?:(?:a|an)\s+)?(?:(?:quick|candid|mirror|new|fresh|cute|cozy)\s+){0,2}selfie\b[^\n\]]{0,120}|[^\n\]]{0,60}\b(?:snaps?|snapping|takes?|taking|sends?|sending|shoots?|shooting|captures?|capturing|poses?|posing|clicks?|clicking)\b[^\n\]]{0,60}\b(?:selfie|photo|pic|picture|shot|camera|shutter)\b[^\n\]]{0,60})\]`,
  ].join('|'),
  'iu',
);
// Pictures come up in much ordinary talk. These are requests only where nothing but her follows the word.
const PICTURE_ASKED_FOR = String.raw`(?:(?:a|an|another|one more|the|your|some|more)\s+)?(?:(?!look\b)\w+\s+)?(?:pic|photo|picture)s?(?=\s*(?:of (?:you|yourself|her|herself)\b|please\b|pls\b|now\b|[.!?,]|$))`;
const EXPLICIT_PICTURE_REQUEST_MATCH = new RegExp(
  [
    // "I'll take a picture" is no request.
    String.raw`(?<!\b(?:i|we|i'll|we'll|i'm|i've|let me) (?:\w+ ){0,2})\b(?:send|take|snap|share|show|give|post|shoot|grab|drop)\s+(?:me\s+|us\s+)?${PICTURE_ASKED_FOR}`,
    String.raw`\b(?:can i|could i|may i|i(?:'d| would)? (?:love|like|want|need))\s+(?:to\s+)?(?:(?:get|have|see)\s+)?${PICTURE_ASKED_FOR}`,
    String.raw`^(?:how about\s+|and\s+|now\s+)?${PICTURE_ASKED_FOR}\s*(?:please|pls)?[!?.]*$`,
  ].join('|'),
  'iu',
);
// Names nothing, so it counts only where she then acts out a picture by that name.
const FOLLOW_UP_REQUEST_MATCH =
  /(?:^|[.!?,] ?|\b(?:send|take|snap|share|show|give|post|shoot) (?:me )?)(?:another one|one more)(?= ?(?:please|pls)? ?(?:[.!?,]|$))/iu;
const PICTURE_ROLEPLAY = String.raw`\b(?:(?:snaps?|snapping|takes?|taking|sends?|sending|shoots?|shooting|captures?|capturing|attaches|attaching)\b[^\n*_\]]{0,40}\b(?:selfie|photo|pic|picture)s?|(?:selfie|photo|pic|picture) (?:is )?(?:sent|attached|taken|incoming|delivered))\b`;
const CAMERA_ROLEPLAY = String.raw`\b(?:(?:holds?|holding|lifts?|lifting|raises?|raising|angles?|angling|tilts?|tilting) (?:(?:up|out) )?(?:the|her|his|my|their) (?:phone|camera)|pos(?:es|ing) for the camera)\b`;
const acted = (...ways: string[]): RegExp => new RegExp(
  String.raw`(?:[*_]|\[)[^\n*_\]]{0,80}(?:${ways.join('|')})[^\n*_\]]{0,80}[*_\]]`,
  'iu',
);
const PICTURE_ROLEPLAY_MATCH = acted(PICTURE_ROLEPLAY);
const CAMERA_ROLEPLAY_MATCH = acted(PICTURE_ROLEPLAY, CAMERA_ROLEPLAY);

/** `execute` lists what its script called; a picture that failed there was still tried. */
function isPictureMadeInScript(toolName: string, details: unknown): boolean {
  return toolName === 'execute'
    && isRecord(details)
    && Array.isArray(details.innerCalls)
    && details.innerCalls.some(call => isRecord(call) && (
      call.tool === 'selfie_create' || call.tool === 'generate_image'
    ));
}

function isAnalyzeOnlyImageToolCall(name: string, args: unknown): boolean {
  if (name !== 'generate_image' && name !== 'media') return false;
  return isRecord(args) && args.action === 'analyze';
}

function isAnalyzeOnlyImageToolResult(message: {
  toolName: string;
  details?: unknown;
  isError?: boolean;
  content?: unknown;
}): boolean {
  if (message.toolName !== 'generate_image' && message.toolName !== 'media') {
    return false;
  }
  if (isRecord(message.details)) {
    const hasMediaResult = isRecord(message.details.mediaResult) || isRecord(message.details.imageResult);
    if (hasMediaResult) return false;
    if (isRecord(message.details.visionReview) || typeof message.details.visionReviewError === 'string') {
      return true;
    }
  }
  if (message.isError === true && Array.isArray(message.content)) {
    const text = message.content
      .filter((part): part is { type: string; text: string } => (
        isRecord(part) && part.type === 'text' && typeof part.text === 'string'
      ))
      .map(part => part.text)
      .join(' ');
    if (/\banalyze\b/iu.test(text) && !/\b(?:generate|edit)\b/iu.test(text)) {
      return true;
    }
  }
  return false;
}

export function hasImageGenerationToolCallInTurn(
  turnMessages: readonly AgentMessage[],
): boolean {
  for (const message of turnMessages) {
    const record = message as {
      role?: unknown;
      content?: unknown;
      toolName?: unknown;
      details?: unknown;
      isError?: unknown;
    };
    if (record.role === 'assistant' && Array.isArray(record.content)) {
      for (const block of record.content) {
        if (!isRecord(block) || block.type !== 'toolCall' || typeof block.name !== 'string') {
          continue;
        }
        if (!IMAGE_GENERATION_TOOL_NAMES.has(block.name)) continue;
        if (isAnalyzeOnlyImageToolCall(block.name, block.arguments)) continue;
        return true;
      }
      continue;
    }
    if (record.role === 'toolResult' && typeof record.toolName === 'string') {
      if (isPictureMadeInScript(record.toolName, record.details)) return true;
      if (!IMAGE_GENERATION_TOOL_NAMES.has(record.toolName)) continue;
      if (isAnalyzeOnlyImageToolResult({
        toolName: record.toolName,
        details: record.details,
        isError: record.isError === true,
        content: record.content,
      })) {
        continue;
      }
      return true;
    }
  }
  return false;
}

export function detectsUnbackedSelfieRoleplay(input: {
  requestText: string;
  responseText: string;
  requestAuthoredByUser: boolean;
}): boolean {
  if (!input.requestAuthoredByUser) return false;
  const requestText = input.requestText.trim().replace(/\s+/gu, ' ');
  if (NEGATED_SELFIE_REQUEST_MATCH.test(requestText) || SELFIE_HOW_TO_MATCH.test(requestText)) {
    return false;
  }
  const { responseText } = input;
  if (EXPLICIT_SELFIE_REQUEST_MATCH.test(requestText)) {
    return SELFIE_ROLEPLAY_EMOTE_MATCH.test(responseText) || CAMERA_ROLEPLAY_MATCH.test(responseText);
  }
  if (EXPLICIT_PICTURE_REQUEST_MATCH.test(requestText)) return CAMERA_ROLEPLAY_MATCH.test(responseText);
  return FOLLOW_UP_REQUEST_MATCH.test(requestText) && PICTURE_ROLEPLAY_MATCH.test(responseText);
}

export function buildMissingImageToolCorrectionContent(input: {
  availableImageTools: readonly string[];
  reason: 'attachment_claim' | 'selfie_roleplay';
}): string {
  const preferredTools = input.availableImageTools.length > 0
    ? input.availableImageTools.join(' or ')
    : 'selfie_create or generate_image';
  const diagnosis = input.reason === 'selfie_roleplay'
    ? 'your last reply roleplayed taking or sending a selfie without calling an image tool.'
    : 'your last reply claimed an image was attached or wrote a raw image filename without calling an image tool.';
  return `Runtime correction: ${diagnosis} `
    + 'Writing text, roleplay actions, or a filename never creates or attaches an image, so no image was created or sent. '
    + `If you intend to send an image now, call ${preferredTools} through the tool-calling interface and then write a normal reply without printing the raw fileName. `
    + 'Otherwise reply normally without claiming an image is attached, roleplaying taking one, or writing a generated image filename.';
}

function hasImageAttachmentClaim(responseText: string): boolean {
  return IMAGE_ATTACHMENT_CLAIM_PATTERNS.some(claim => claim.pattern.test(responseText));
}

function splitSentenceUnits(responseText: string): string[] {
  const units: string[] = [];
  let unitStart = 0;

  for (let index = 0; index < responseText.length; index += 1) {
    const character = responseText[index]!;
    const nextCharacter = responseText[index + 1] ?? '';
    const endsSentence = (
      (character === '.' || character === '!' || character === '?')
      && (index === responseText.length - 1 || /\s/u.test(nextCharacter))
    );
    const endsLine = character === '\n';
    if (!endsSentence && !endsLine) continue;

    let unitEnd = index + 1;
    if (endsSentence) {
      while (unitEnd < responseText.length && /\s/u.test(responseText[unitEnd] ?? '')) {
        unitEnd += 1;
      }
    }
    units.push(responseText.slice(unitStart, unitEnd));
    unitStart = unitEnd;
    index = unitEnd - 1;
  }

  if (unitStart < responseText.length) {
    units.push(responseText.slice(unitStart));
  }
  return units;
}
