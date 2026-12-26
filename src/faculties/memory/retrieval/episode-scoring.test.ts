import { describe, expect, it } from 'vitest';
import { parseEpisode, type Episode } from '../../../shared/contracts/episodic-memory.js';
import { createEpisodeScorer, createWordMatcher } from './episode-scoring.js';

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function pickFrom<Item>(random: () => number, items: ArrayLike<Item>): Item {
  return items[Math.floor(random() * items.length)]!;
}

/** Few letters and many derived words, so that plurals and words inside other words come up all the time. */
function randomWords(random: () => number, count: number): string[] {
  const words = ['', 's', 'ies', 'stories', 'story', 'dishes', 'dish', 'glass', 'glasses', 'late_night', 'x-ray'];
  const known = (): string => pickFrom(random, words);
  const shapes: Array<() => string> = [
    () => Array.from({ length: 1 + Math.floor(random() * 12) }, () => pickFrom(random, 'aeis01_-')).join(''),
    () => `${known()}${pickFrom(random, ['s', 'es', 'ies', 'y'])}`,
    () => `${known()}${pickFrom(random, ['', '_', '-'])}${known()}`,
    () => known().slice(Math.floor(random() * 6)),
    () => known().repeat(2),
  ];
  while (words.length < count) words.push(pickFrom(random, shapes)().slice(0, 300));
  return words;
}

function singular(word: string): string {
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('es') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && word.length > 4) return word.slice(0, -1);
  return word;
}

/** The rule for two words. Looking words up must answer as if every pair had been compared. */
function wordsMatch(left: string, right: string): boolean {
  return singular(left) === singular(right)
    || (left.length >= 5 && right.length >= 5 && (left.includes(right) || right.includes(left)));
}

describe('createWordMatcher', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('finds what comparing every pair of words finds (%i)', (seed) => {
    const random = seededRandom(seed);
    const words = randomWords(random, 500);
    const textWords = words.filter(() => random() < 0.4);
    const matching = createWordMatcher(textWords);

    let matches = 0;
    // Twice, because the second answer comes from memory.
    for (const word of [...words, ...words]) {
      const expected = [...textWords.keys()].filter(position => wordsMatch(word, textWords[position]!));
      expect([...matching(word)].sort((left, right) => left - right), word).toEqual(expected);
      matches += expected.length;
    }
    expect(matches).toBeGreaterThan(words.length);
  });
});

describe('createEpisodeScorer', () => {
  function normalized(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9_-]+/g, ' ').trim();
  }

  function longWords(text: string): string[] {
    return normalized(text).match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [];
  }

  /** The score written down plainly: per query word, its heaviest field with a matching word. */
  function plainScore(episode: Episode, text: string, inScope: boolean) {
    const fields = [
      { weight: 2.4, words: longWords(episode.themes.join(' ')) },
      { weight: 2.0, words: longWords(`${episode.title} ${episode.meaning?.text ?? ''}`) },
      { weight: 1.3, words: longWords(episode.landmark) },
      { weight: 0.8, words: longWords(episode.affect.labels.join(' ')) },
    ];
    const queryWords = [...new Set(longWords(text))];
    const matchedTerms: string[] = [];
    let weightedMatches = 0;
    for (const queryWord of queryWords) {
      const weight = Math.max(0, ...fields
        .filter(field => field.words.some(word => wordsMatch(word, queryWord)))
        .map(field => field.weight));
      if (weight === 0) continue;
      matchedTerms.push(queryWord);
      weightedMatches += weight;
    }
    if (matchedTerms.length === 0 && !inScope) return null;
    const everything = normalized([
      episode.title,
      episode.landmark,
      ...episode.themes,
      ...episode.affect.labels,
      episode.meaning?.text ?? '',
    ].join(' '));
    const phrase = normalized(text);
    const phraseBoost = phrase.length >= 6 && everything.includes(phrase) ? 0.25 : 0;
    const lexicalScore = Math.min(1, (weightedMatches / Math.max(1, queryWords.length * 2.4)) + phraseBoost);
    const score = Math.min(1, lexicalScore + (episode.salience.score * 0.22) + (inScope ? 0.18 : 0));
    return { episode, score, lexicalScore, matchedTerms };
  }

  function randomText(random: () => number, words: readonly string[], count: number): string {
    return Array.from({ length: count }, () => (
      `${pickFrom(random, words)}${pickFrom(random, [' ', ' ', ', ', '. ', ' \u00e9 ', '\n'])}`
    )).join('');
  }

  function episodeWith(content: Pick<Episode, 'title' | 'landmark'> & Partial<Episode>): Episode {
    return parseEpisode({
      schemaVersion: 2,
      id: 'episode',
      startedAt: '2026-06-01T18:00:00.000Z',
      endedAt: '2026-06-01T20:00:00.000Z',
      participantContactIds: [],
      salience: { score: 0.5 },
      affect: { labels: [] },
      themes: [],
      spanRefs: [{ spanId: 'span' }],
      artifactRefs: [],
      provenanceRefs: [],
      createdAt: '2026-06-01T20:00:00.000Z',
      updatedAt: '2026-06-01T20:00:00.000Z',
      ...content,
    });
  }

  function randomEpisode(random: () => number, words: readonly string[]): Episode {
    const list = (most: number): string[] => (
      Array.from({ length: Math.floor(random() * most) }, () => `x${pickFrom(random, words)}`)
    );
    return episodeWith({
      title: `A ${randomText(random, words, 4)}`,
      landmark: `Later ${randomText(random, words, 12).toUpperCase()}`,
      salience: { score: random() },
      affect: { labels: list(4) },
      themes: [...list(5), ...(random() < 0.3 ? ['Late Night'] : [])],
      ...(random() < 0.5
        ? {
            meaning: {
              text: `I ${randomText(random, words, 8)}`,
              recordedAt: '2026-06-02T04:00:00.000Z',
              source: 'companion_direct',
            },
          }
        : {}),
    });
  }

  it.each([11, 12, 13, 14])('gives the plain score to the last bit, with its terms in the order of the text (%i)', (seed) => {
    const random = seededRandom(seed);
    const words = randomWords(random, 300);
    const episodes = Array.from({ length: 60 }, () => randomEpisode(random, words));
    for (let round = 0; round < 30; round += 1) {
      const source = pickFrom(random, episodes);
      // A piece out of an episode, across the border of its title and landmark, or words of any episode.
      const text = round % 3 === 0
        ? `${source.title} ${source.landmark}`.slice(3, 3 + Math.floor(random() * 60))
        : randomText(random, words, 1 + Math.floor(random() * 60));
      const scoped = round % 2 === 0;
      const scorer = createEpisodeScorer(text, scoped ? { mode: 'prefer', tags: ['late night'] } : undefined);
      for (const episode of episodes) {
        const inScope = scoped && episode.themes.includes('Late Night');
        expect(scorer.score(episode)).toEqual(plainScore(episode, text, inScope));
      }
    }
  });

  it('counts the whole text as a phrase, also across the border of two fields', () => {
    const planter = episodeWith({ title: 'Repairing the cedar planter', landmark: 'We fitted the corner.' });
    const lexicalScore = (text: string): number => createEpisodeScorer(text).score(planter)!.lexicalScore;
    expect(lexicalScore('cedar planter we fitted') - lexicalScore('fitted we planter cedar')).toBeCloseTo(0.25);
  });

  it('looks for no word in a text of small talk', () => {
    expect(createEpisodeScorer('What about you?').hasWords).toBe(false);
    expect(createEpisodeScorer('What about the violin?').hasWords).toBe(true);
  });
});
