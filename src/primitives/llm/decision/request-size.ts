// What one request to the remote decision model may hold.

import type { DecisionRequest } from './types.js';

type DecisionContent = Pick<DecisionRequest, 'siteId' | 'state' | 'questions'>;

/** The tokens one request should stay within. */
const CONTEXT_TOKENS = 32_000;
// Counting the tokens of a long text blocks the process for up to a second, so
// they are estimated: three characters of ASCII text to a token, and two bytes
// of any other script. That can be far off, either way. So the estimate never
// stops a request, and a text it shortens keeps enough to ask with: what a
// search before an answer asks with is hardly ever longer.
const ASCII_CHARS_PER_TOKEN = 3;
const OTHER_BYTES_PER_TOKEN = 2;
const KEPT_CHARS = 6_000;

function estimateTokens(json: string): number {
  const otherBytes = Buffer.byteLength(json) - json.length;
  return json.length / ASCII_CHARS_PER_TOKEN + otherBytes / OTHER_BYTES_PER_TOKEN;
}

/**
 * The content to send, or undefined when it has more than `maxChars`. Where the
 * caller named a text in `state` that may be shortened, the middle of it gives
 * way until the rest fits: what is asked stands at the beginning, the newest
 * words at the end.
 */
export function fitRemoteContent(
  content: DecisionContent,
  maxChars: number,
  shortenable: string | undefined,
): DecisionContent | undefined {
  const text = shortenable === undefined ? undefined : content.state[shortenable];
  if (shortenable === undefined || typeof text !== 'string') {
    return JSON.stringify(content).length <= maxChars ? content : undefined;
  }
  const fits = (candidate: DecisionContent, textChars: number): boolean => {
    const json = JSON.stringify(candidate);
    return json.length <= maxChars && (textChars <= KEPT_CHARS || estimateTokens(json) <= CONTEXT_TOKENS);
  };
  if (fits(content, text.length)) return content;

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
    if (fits(candidate, chars)) {
      fitting = candidate;
      low = chars + 1;
    } else {
      high = chars - 1;
    }
  }
  return fitting;
}
