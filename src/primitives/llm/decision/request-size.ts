// What one request to the remote decision model may hold.

import type { DecisionRequest } from './types.js';

type DecisionContent = Pick<DecisionRequest, 'siteId' | 'state' | 'questions'>;

/** What the Decisions API reads of one request. */
const CONTEXT_TOKENS = 32_000;
// Counting the tokens of a long text blocks the process for up to a second, so
// they are estimated, rather too high: ASCII text has three to four characters
// to a token, the scripts that need the most tokens about two bytes to one.
const ASCII_CHARS_PER_TOKEN = 3;
const OTHER_BYTES_PER_TOKEN = 2;

function fitsRemoteModel(content: DecisionContent, maxChars: number): boolean {
  const json = JSON.stringify(content);
  const otherBytes = Buffer.byteLength(json) - json.length;
  return json.length <= maxChars
    && json.length / ASCII_CHARS_PER_TOKEN + otherBytes / OTHER_BYTES_PER_TOKEN <= CONTEXT_TOKENS;
}

/**
 * The content to send, or undefined when it is too long. Where the caller named
 * a text in `state` that may be shortened, the middle of it gives way until the
 * rest fits: what is asked stands at the beginning, the newest words at the end.
 */
export function fitRemoteContent(
  content: DecisionContent,
  maxChars: number,
  shortenable: string | undefined,
): DecisionContent | undefined {
  if (shortenable === undefined) return JSON.stringify(content).length <= maxChars ? content : undefined;
  if (fitsRemoteModel(content, maxChars)) return content;
  const text = content.state[shortenable];
  if (typeof text !== 'string') return undefined;

  const keeping = (chars: number): DecisionContent => {
    const tail = Math.floor(chars / 2);
    const kept = `${text.slice(0, chars - tail)}\n[...]\n${text.slice(text.length - tail)}`;
    return { ...content, state: { ...content.state, [shortenable]: kept.toWellFormed() } };
  };
  let fitting: DecisionContent | undefined;
  let low = 1;
  let high = Math.min(text.length, maxChars);
  while (low <= high) {
    const chars = Math.floor((low + high) / 2);
    const candidate = keeping(chars);
    if (fitsRemoteModel(candidate, maxChars)) {
      fitting = candidate;
      low = chars + 1;
    } else {
      high = chars - 1;
    }
  }
  return fitting;
}
