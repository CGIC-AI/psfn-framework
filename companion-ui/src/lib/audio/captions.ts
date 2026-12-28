/** A square lens fits three short lines. Leave room for word wrapping and wide glyphs. */
export function captionPages(content: string): string[] {
  const pages: string[] = [];
  const text = content.trim().replace(/\s+/gu, ' ');
  // Keep punctuation with the preceding sentence. Do not split decimal numbers.
  for (const sentence of text.split(/(?<=[.!?…])\s+|(?<=[。！？])/u)) {
    let page = '';
    let width = 0;
    for (const word of sentence.split(' ')) {
      const letters = Array.from(word);
      const size = (c: string): number => /[\p{Script=Han}\p{Script=Hangul}\p{Extended_Pictographic}\u3000-\u30ff]/u.test(c) ? 2
        : /[MW@%]/u.test(c) ? 1.5 : 1;
      const units = letters.reduce((sum, c) => sum + size(c), 0);
      if (page && width + units + 1 > 65) {
        pages.push(page);
        page = '';
        width = 0;
      }
      if (page) { page += ' '; width++; }
      for (const letter of letters) {
        if (width + size(letter) > 65) {
          pages.push(page);
          page = '';
          width = 0;
        }
        page += letter;
        width += size(letter);
      }
    }
    if (page.trim()) pages.push(page.trim());
  }
  return pages;
}

/**
 * A clip corresponds to a TTS request. Longer clips need several pages. Space
 * them by the amount of voiced audio so a pause does not advance the text.
 */
export function captionTrack(text: string, envelope: readonly number[]): string[] {
  const pages = captionPages(text);
  if (pages.length === 0) return [];
  const weights = pages.map(page => Math.max(4, Array.from(page).length));
  const total = weights.reduce((sum, value) => sum + value, 0);
  const progress = envelope.map(level => level > 0.08 ? 1 : 0);
  const spoken = progress.reduce<number>((sum, value) => sum + value, 0);
  let page = 0;
  let end = weights[0]!;
  let heard = 0;
  return progress.map((step, index) => {
    const position = spoken ? heard / spoken : index / progress.length;
    while (page + 1 < pages.length && position * total >= end) end += weights[++page]!;
    heard += step;
    return pages[page]!;
  });
}
