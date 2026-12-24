/** Longer than any phrase, and short enough that a hostile text cannot keep the splitter busy. */
const PHRASE = '{1,300}?';

const LINK_TARGET = String.raw`\((?:[^()\n]|\([^()\n]${PHRASE}\))${PHRASE}\)`;
const IMAGE = new RegExp(String.raw`!\[[^\]\n]{0,300}\]${LINK_TARGET}`, 'gu');
const LINK = new RegExp(String.raw`\[([^\]\n]{0,300})\]${LINK_TARGET}`, 'gu');
/** One pair of single asterisks around a phrase, within one paragraph. */
const ASIDE = new RegExp(
  String.raw`(?<![*\p{L}\p{N}\\])\*(?![\s*])((?:[^*\n]|\n(?!\s*\n))${PHRASE})(?<![\s\\])\*(?![*\p{L}\p{N}])`, 'gu',
);

/**
 * Single asterisks hold what she does ("*smiles*") or a word she stresses. Only
 * the first may go: "do *not*" means the opposite without its word. It is an
 * action when it stands between sentences, or tells several words within one.
 */
function withoutActions(text: string): string {
  return text.replace(ASIDE, (span, words: string, at: number) => {
    const opens = /(?:^|[\n.!?…:"”'’)\]*—-])\s*$/u.test(text.slice(Math.max(0, at - 40), at));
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
    .replace(/(`+)([^`\n]{1,300})\1/gu, '$2')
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
    .replace(/[,;:]+(?=[.!?])|^[,;:]+ */gmu, '')
    // The sentence splitter looks for a space, which these languages do not write.
    .replace(/([。！？])(?=[\p{L}\p{N}])/gu, '$1\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return /[\p{L}\p{N}]/u.test(said) ? said : '';
}
