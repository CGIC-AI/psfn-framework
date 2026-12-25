import type { Episode } from '../../../shared/contracts/episodic-memory.js';
import type { MemoryScopeQuery } from '../types.js';

export interface EpisodeCandidate {
  episode: Episode;
  score: number;
  lexicalScore: number;
  matchedTerms: string[];
}

export interface EpisodeScorer {
  /** False when the text holds no word worth looking for. */
  readonly hasWords: boolean;
  /** Null when neither a word of the text nor the requested scope matches. */
  score(episode: Episode): EpisodeCandidate | null;
  /** Whether a word matches any word of the text. */
  matches(word: string): boolean;
}

const QUERY_STOP_WORDS = new Set([
  'about',
  'again',
  'all',
  'also',
  'and',
  'anything',
  'are',
  'been',
  'being',
  'but',
  'can',
  'chain',
  'could',
  'did',
  'does',
  'for',
  'from',
  'had',
  'happen',
  'happened',
  'has',
  'have',
  'her',
  'him',
  'his',
  'how',
  'into',
  'its',
  'just',
  'know',
  'memory',
  'more',
  'not',
  'now',
  'our',
  'out',
  'please',
  'recall',
  'remember',
  'she',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'they',
  'this',
  'through',
  'too',
  'very',
  'was',
  'were',
  'what',
  'when',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

/** Shorter words match only as a whole: "art" is not a part of "start". */
const PART_LENGTH = 5;

/**
 * Scores episodes against one text. The words of the text are prepared once and
 * each episode is taken apart once, so make one scorer per search and let it go
 * with the search.
 */
export function createEpisodeScorer(text: string, scopeQuery?: MemoryScopeQuery): EpisodeScorer {
  const phrase = normalizeSearchText(text);
  const queryWords = [...new Set(wordsOf(phrase).filter(word => !QUERY_STOP_WORDS.has(word)))];
  const matchingPositions = createWordMatcher(queryWords);
  const queryDenominator = Math.max(1, queryWords.length * 2.4);
  const scored = new Map<Episode, EpisodeCandidate | null>();

  const scoreEpisode = (episode: Episode): EpisodeCandidate | null => {
    const themes = normalizeSearchText(episode.themes.join(' '));
    const title = normalizeSearchText(episode.title);
    const meaning = normalizeSearchText(episode.meaning?.text ?? '');
    const landmark = normalizeSearchText(episode.landmark);
    const labels = normalizeSearchText(episode.affect.labels.join(' '));

    // Heaviest first, so the first weight a query word gets is its best one.
    const bestWeights = new Float64Array(queryWords.length);
    for (const [weight, field] of [
      [2.4, themes],
      [2.0, title],
      [2.0, meaning],
      [1.3, landmark],
      [0.8, labels],
    ] as const) {
      for (const word of wordsOf(field)) {
        for (const position of matchingPositions(word)) {
          if (bestWeights[position] === 0) bestWeights[position] = weight;
        }
      }
    }
    const matchedTerms: string[] = [];
    let weightedMatches = 0;
    bestWeights.forEach((weight, position) => {
      if (weight === 0) return;
      matchedTerms.push(queryWords[position]!);
      weightedMatches += weight;
    });

    const scopeMatch = episodeMatchesScopeQuery(episode, scopeQuery);
    if (matchedTerms.length === 0 && !scopeMatch) return null;

    const searchableText = [title, landmark, themes, labels, meaning].filter(Boolean).join(' ');
    const phraseBoost = phrase.length >= 6 && searchableText.includes(phrase) ? 0.25 : 0;
    const lexicalScore = Math.min(1, (weightedMatches / queryDenominator) + phraseBoost);
    const score = Math.min(
      1,
      lexicalScore
        + (episode.salience.score * 0.22)
        + (scopeMatch ? 0.18 : 0),
    );
    return { episode, score, lexicalScore, matchedTerms };
  };

  return {
    hasWords: queryWords.length > 0,
    score: (episode) => {
      const known = scored.get(episode);
      if (known !== undefined) return known;
      const candidate = scoreEpisode(episode);
      scored.set(episode, candidate);
      return candidate;
    },
    matches: word => matchingPositions(word).length > 0,
  };
}

/**
 * Finds which words of a text match a word, as positions in `textWords`: the
 * same word, its singular or plural, or, among longer words, one that is part of
 * the other. A shorter word can only be part of a longer one where its first
 * letters are, so both directions are looked up by those instead of comparing
 * each pair. Every answer is kept, because episodes share most of their words.
 */
export function createWordMatcher(textWords: readonly string[]): (word: string) => readonly number[] {
  const byStem = new Map<string, number[]>();
  const byFirstLetters = new Map<string, number[]>();
  const byAnyLetters = new Map<string, number[]>();
  const add = (index: Map<string, number[]>, key: string, position: number): void => {
    const positions = index.get(key);
    if (positions) positions.push(position);
    else index.set(key, [position]);
  };
  for (const [position, textWord] of textWords.entries()) {
    add(byStem, singularizeWord(textWord), position);
    const letters = lettersOf(textWord);
    if (letters.length > 0) add(byFirstLetters, letters[0]!, position);
    for (const key of new Set(letters)) add(byAnyLetters, key, position);
  }

  const answers = new Map<string, readonly number[]>();
  return (word) => {
    const known = answers.get(word);
    if (known) return known;
    const positions = new Set(byStem.get(singularizeWord(word)));
    const letters = lettersOf(word);
    for (const position of byAnyLetters.get(letters[0] ?? '') ?? []) {
      if (textWords[position]!.includes(word)) positions.add(position);
    }
    for (const [offset, key] of letters.entries()) {
      for (const position of byFirstLetters.get(key) ?? []) {
        if (word.startsWith(textWords[position]!, offset)) positions.add(position);
      }
    }
    const answer = [...positions];
    answers.set(word, answer);
    return answer;
  };
}

/** Every run of `PART_LENGTH` letters in a word, in order; none in a shorter word. */
function lettersOf(word: string): string[] {
  const runs: string[] = [];
  for (let offset = 0; offset + PART_LENGTH <= word.length; offset += 1) {
    runs.push(word.slice(offset, offset + PART_LENGTH));
  }
  return runs;
}

function singularizeWord(word: string): string {
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('es') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && word.length > 4) return word.slice(0, -1);
  return word;
}

export function episodeMatchesScopeQuery(
  episode: Episode,
  scopeQuery: MemoryScopeQuery | undefined,
): boolean {
  if (!scopeQuery) return false;
  const refMatch = scopeQuery.refs?.some((ref) => {
    if (ref.kind === 'conversation') {
      return episode.threadId === ref.id || episode.channelId === ref.id;
    }
    if (ref.kind === 'contact') {
      return episode.participantContactIds.includes(ref.id);
    }
    return false;
  }) ?? false;
  if (refMatch) return true;

  const episodeThemeSet = new Set(episode.themes.map(normalizeTheme));
  return scopeQuery.tags?.some(tag => episodeThemeSet.has(normalizeTheme(tag))) ?? false;
}

export function normalizeTheme(value: string): string {
  return normalizeSearchText(value).replaceAll(' ', '_');
}

/** Lowercase words separated by single spaces, so texts joined by a space normalize to their joined parts. */
function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, ' ').trim();
}

/** The words of a normalized text that are long enough to mean something. */
function wordsOf(normalized: string): string[] {
  return normalized.match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [];
}
