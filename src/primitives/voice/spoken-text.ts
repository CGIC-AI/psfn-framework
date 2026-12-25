/** Longer than any name of a link, and short enough that a hostile text cannot keep us busy. */
const PHRASE = '{1,300}?';

const LINK_TARGET = String.raw`\((?:[^()\n]|\([^()\n]${PHRASE}\))${PHRASE}\)`;
const IMAGE = new RegExp(String.raw`!\[[^\]\n]{0,300}\]${LINK_TARGET}`, 'gu');
const LINK = new RegExp(String.raw`\[([^\]\n]{0,300})\]${LINK_TARGET}`, 'gu');
/** One pair of single asterisks and what is between them, within one paragraph. */
const ASIDE = /(?<![*\p{L}\p{N}\\])\*(?![\s*])((?:[^*\n]|\n(?!\s*\n))+?)(?<![\s\\])\*(?![*\p{L}\p{N}])/gu;

/** What people write of themselves in one word, also in the middle of a sentence: "Oh *giggles* you did". */
const GESTURE = new RegExp(`^(?:${[
  'beams', 'blinks', 'blushes', 'bows', 'chuckles', 'cries', 'cuddles', 'frowns', 'gasps', 'giggles', 'glances', 'grins',
  'groans', 'growls', 'hugs', 'hums', 'kisses', 'laughs', 'meows', 'nods', 'nuzzles', 'pauses', 'pouts', 'purrs', 'shivers',
  'shrugs', 'sighs', 'smiles', 'smirks', 'sniffles', 'sniffs', 'snorts', 'snuggles', 'sobs', 'squeaks', 'squeals', 'squirms',
  'stretches', 'waves', 'whimpers', 'whispers', 'wiggles', 'winces', 'winks', 'yawns',
].join('|')})[.!~…]*$`, 'iu');
/** The same word belongs to the sentence after one of these: "he *laughs* at it", "your *smiles*". */
const SOMEBODYS = /(?<!\p{L})(?:he|she|it|who|that|the|my|your|his|her|its|our|their|these|those)\s+$/iu;

/**
 * Single asterisks hold what she does ("*smiles*") or a word she stresses. Only
 * the first may go: "do *not*" means the opposite without its word. It is an
 * action when it stands between sentences, tells several words within one, or
 * is a word for nothing else.
 */
function withoutActions(text: string): string {
  return text.replace(ASIDE, (span, words: string, at: number) => {
    const before = text.slice(Math.max(0, at - 40), at);
    if (GESTURE.test(words) && !SOMEBODYS.test(before)) return '';
    const opens = /(?:^|[\n.!?…:"”'’)\]*—-])\s*$/u.test(before);
    const goesOn = /^(?:[ \t]*\p{Ll}|[,;:!?'’-]|\.(?!\.))/u.test(text.slice(at + span.length, at + span.length + 40));
    if (opens && !goesOn) return '';
    return /^\p{Ll}.*\s/su.test(words) ? '' : words;
  });
}

/**
 * What of a written reply is said when it is read aloud: her words, without
 * markup, code blocks, web addresses, emoji and stage directions. A new line
 * stays one, and is a pause. Empty when nothing is left to say.
 */
export function spokenText(reply: string): string {
  const prose = reply
    .replace(/\r\n?/gu, '\n')
    // A code block that is never closed runs to the end.
    .replace(/^[ \t]*(```|~~~)[^\n]*(?:\n(?![ \t]*\1)[^\n]*)*(?:\n[ \t]*\1[^\n]*)?/gmu, '')
    .replace(/`+/gu, '')
    .replace(IMAGE, '')
    .replace(LINK, '$1')
    .replace(/<(?:https?:|mailto:|www\.)[^<>\s]*>/giu, '')
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>]*[^\s<>.,;:!?)\]}'"»”’*_]/giu, '')
    .replace(/<\/?[a-z][^<>\n]{0,300}>/giu, ' ')
    // Line by line: quotes, rules, headings, bullets, numbers, tables.
    .replace(/^[ \t]*(?:>[ \t]?)+/gmu, '')
    .replace(/^[ \t]*([-*_=])(?:[ \t]*\1){2,}[ \t]*$/gmu, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gmu, '')
    .replace(/^[ \t]*[-*+•][ \t]+(?:\[[ xX]\][ \t]+)?/gmu, '')
    .replace(/^[ \t]*(\d{1,3})[.)][ \t]+/gmu, '$1, ')
    .replace(/^[ \t]*\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/gmu, '')
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gmu, (_, cells: string) => (
      cells.split('|').map(cell => cell.trim()).filter(Boolean).join(', ')
    ))
    .replace(/\*{2,}|~~/gu, '')
    .replace(/(?<![\p{L}\p{N}\\])_{1,3}(?=\S)|(?<=[^\s\\])_{1,3}(?![\p{L}\p{N}])/gu, '');

  const said = withoutActions(prose)
    .replace(/(?<=[^\s\\])\*|(?<!\\)\*(?=\S)/gu, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/gu, '$1')
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}][\p{Extended_Pictographic}\p{Emoji_Modifier}\u200D\uFE0E\uFE0F]*/gu, ' ')
    .replace(/[\uFE0E\uFE0F\u20E3]/gu, '')
    .replace(/(?<=^|\s)[:;]-?[)(DP](?=$|[\s.,!?])/gmu, '')
    // What was cut out leaves gaps, and signs with nothing before them.
    .replace(/[([]\s*[)\]]/gu, '')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/ (?=[\n,.;:!?])|(?<=\n) /gu, '')
    .replace(/(?<![,;:])[,;:]+(?=[.!?])|^[,;:]+ */gmu, '')
    // The sentence splitter looks for a space, which these languages do not write.
    .replace(/([。！？])(?=[\p{L}\p{N}])/gu, '$1\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return /[\p{L}\p{N}]/u.test(said) ? said : '';
}

/** Whether an action, a code block or a link has begun in this text and not ended. */
function isOpen(text: string): boolean {
  let fence: string | null = null;
  let after = 0;
  for (const line of text.matchAll(/^[ \t]*(```|~~~)[^\n]*\n?/gmu)) {
    if (fence !== null && fence !== line[1]) continue;
    fence = fence === null ? line[1]! : null;
    after = line.index + line[0].length;
  }
  if (fence !== null) return true;
  // An action or a link ends with its paragraph at the latest.
  const paragraph = text.slice(after).split(/\n\s*\n/u).at(-1)!.replace(/\*{2,}/gu, '');
  return /(?<![\p{L}\p{N}\\])\*(?![\s*])/u.test(paragraph.replace(ASIDE, ''))
    || /\[[^\]\n]*$|\]\([^)\n]*$/u.test(paragraph);
}

export interface SpokenTextStream {
  /** Takes the next whole sentences as written; returns what can be said by now, or an empty text. */
  push(sentences: string): string;
  /** The reply is complete: what is said of the rest. */
  flush(): string;
}

/** {@link spokenText} for a reply that is still being written. Holds back what has begun and not ended. */
export function createSpokenTextStream(): SpokenTextStream {
  let held = '';
  const say = (): string => {
    const said = spokenText(held);
    const gap = held.slice(held.trimEnd().length);
    held = '';
    return said && said + gap;
  };
  return {
    push(sentences) {
      held += sentences;
      return isOpen(held) ? '' : say();
    },
    flush: say,
  };
}

/**
 * What of a complete spoken text is left to say after `said`. Pieces she said
 * early may be missing from it, such as words before a tool was used. Null when
 * it does not go on from anything she said: it is another reply.
 */
export function unsaidText(text: string, said: readonly string[]): string | null {
  const letters = (part: string): string => part.replace(/[^\p{L}\p{N}]/gu, '');
  if (said.length === 0) return text;
  const whole = letters(text);
  const pieces = said.map(letters);
  const from = pieces.findIndex((_, index) => whole.startsWith(pieces.slice(index).join('')));
  if (from === -1) return null;
  let left = pieces.slice(from).join('').length;
  let at = 0;
  while (left > 0) {
    if (/[\p{L}\p{N}]/u.test(String.fromCodePoint(text.codePointAt(at)!))) left -= text.codePointAt(at)! > 0xffff ? 2 : 1;
    at += text.codePointAt(at)! > 0xffff ? 2 : 1;
  }
  return text.slice(at).replace(/^[^\p{L}\p{N}\s]+/u, '').trimStart();
}
