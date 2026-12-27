/** A missing closing marker means an action is still being written. */
const ASIDE = /(?<![\\*])\*(?![\s*])[^*]*\*?|(?<![\\_\p{L}\p{N}])_(?![\s_])[^_]*_?|\[[^\]]*\]?|\([^)]*\)?/gu;
// Apostrophes inside a word belong to that word, even within single quotes.
const DIALOGUE = /"([^"]*)"?|“([^”]*)”?|«([^»]*)»?|(?<![\p{L}\p{N}])['‘]((?:[^’']|['’](?=\p{L}))*)['’]?/gu;
const CUE = /[.!?…:—]$|\b(?:says|said|asks|asked|whispers|whispered|replies|replied|murmurs|murmured),?$/iu;

/** Subtitles and voice on the HUD share this view of the original, unmodified reply. */
export function hudSpeech(text: string, streaming = false): string {
  const words = text
    .replace(/\[([^\]\n]{1,300})\]\(https?:\/\/[^)\s]*\)/gu, '$1')
    .replace(ASIDE, aside => {
      // Losing an emphasized negative can reverse advice.
      const emphasis = /^([*_])((?:do |must |should |can )?not|never|no|\p{L}+n['’]t)\1$/iu.exec(aside);
      return emphasis?.[2] ?? ' ';
    })
    .replace(/\*\*|__/gu, '')
    .trim();

  // Dialogue starts on its own or after a narration cue. Leave quotes within
  // ordinary sentences intact, e.g. Tap “Next” to continue.
  const quotes = [...words.matchAll(DIALOGUE)];
  const first = quotes[0];
  const before = first && words.slice(words.lastIndexOf('\n', first.index) + 1, first.index).trimEnd();
  const direct = first && (!before || CUE.test(before));
  // A leading sentence may be narration. Only commit unquoted prose at the end.
  const speech = direct ? quotes.map(match => match[1] ?? match[2] ?? match[3] ?? match[4]).join(' ') : streaming ? '' : words;
  return speech.replace(/\s+/gu, ' ').replace(/ ([,.;:!?])/gu, '$1').trim();
}
